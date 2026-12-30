import { randomBytes, timingSafeEqual } from "node:crypto";
import { sha256Hex } from "../../packages/core/canonical.mjs";
import { normalizePolicy } from "../../packages/core/policy.mjs";

const SIGNING_KEYS_META_KEY = "signing_keys";
const OAUTH_STATE_PREFIX = "oauth_state:";
const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function normalizeDomain(shopDomain) {
  if (typeof shopDomain !== "string" || !shopDomain.trim()) {
    throw new TypeError("shopDomain must be a non-empty string");
  }
  return shopDomain.trim().toLowerCase();
}

function sortNewestFirst(items) {
  return items.sort((a, b) => {
    const ta = a.createdAt || a.timestamp || "";
    const tb = b.createdAt || b.timestamp || "";
    if (ta === tb) {
      return 0;
    }
    return ta < tb ? 1 : -1;
  });
}

function parseJsonRow(row, column = "data_json") {
  if (!row || typeof row[column] !== "string") {
    return null;
  }
  return JSON.parse(row[column]);
}

function extractRows(queryResult) {
  if (!queryResult) {
    return [];
  }
  if (Array.isArray(queryResult.results)) {
    return queryResult.results;
  }
  if (Array.isArray(queryResult)) {
    return queryResult;
  }
  return [];
}

async function runBatch(db, statements) {
  if (!statements || statements.length === 0) {
    return [];
  }
  if (typeof db.batch === "function") {
    return db.batch(statements);
  }
  const results = [];
  for (const stmt of statements) {
    results.push(await stmt.run());
  }
  return results;
}

function formatTokenListItem(record) {
  return {
    tokenId: record.tokenId,
    shopDomain: record.shopDomain,
    label: record.label,
    prefix: record.prefix,
    createdAt: record.createdAt,
    revokedAt: record.revokedAt,
    active: record.revokedAt === null,
  };
}

function prepareShopUpsert(db, domain, record) {
  const updatedAt = record.updatedAt || new Date().toISOString();
  return db
    .prepare(
      "INSERT INTO shops (shop_domain, data_json, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(shop_domain) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at",
    )
    .bind(domain, JSON.stringify(record), updatedAt);
}

function preparePolicyUpsert(db, domain, policy) {
  const updatedAt = new Date().toISOString();
  return db
    .prepare(
      "INSERT INTO policies (shop_domain, data_json, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(shop_domain) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at",
    )
    .bind(domain, JSON.stringify(policy), updatedAt);
}

function preparePlanUpsert(db, record) {
  const createdAt = record.createdAt || new Date().toISOString();
  const domain = record.shopDomain || "";
  return db
    .prepare(
      "INSERT INTO plans (plan_id, shop_domain, data_json, created_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(plan_id) DO UPDATE SET shop_domain = excluded.shop_domain, data_json = excluded.data_json, created_at = excluded.created_at",
    )
    .bind(record.planId, domain, JSON.stringify(record), createdAt);
}

function prepareSnapshotUpsert(db, record) {
  const createdAt = record.createdAt || record.capturedAt || new Date().toISOString();
  const domain = record.shopDomain || "";
  return db
    .prepare(
      "INSERT INTO snapshots (snapshot_id, shop_domain, data_json, created_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(snapshot_id) DO UPDATE SET shop_domain = excluded.shop_domain, data_json = excluded.data_json, created_at = excluded.created_at",
    )
    .bind(record.snapshotId, domain, JSON.stringify(record), createdAt);
}

function prepareReceiptUpsert(db, record) {
  const createdAt = record.createdAt || record.timestamp || new Date().toISOString();
  const domain = record.shopDomain || "";
  return db
    .prepare(
      "INSERT INTO receipts (receipt_id, shop_domain, data_json, created_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(receipt_id) DO UPDATE SET shop_domain = excluded.shop_domain, data_json = excluded.data_json, created_at = excluded.created_at",
    )
    .bind(record.receiptId, domain, JSON.stringify(record), createdAt);
}

function prepareTokenUpsert(db, record) {
  const createdAt = record.createdAt || new Date().toISOString();
  return db
    .prepare(
      "INSERT INTO api_tokens (token_id, shop_domain, token_hash, data_json, created_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(token_id) DO UPDATE SET shop_domain = excluded.shop_domain, token_hash = excluded.token_hash, data_json = excluded.data_json, created_at = excluded.created_at",
    )
    .bind(record.tokenId, record.shopDomain, record.tokenHash, JSON.stringify(record), createdAt);
}

function prepareDeleteShopStatements(db, domain) {
  return [
    db.prepare("DELETE FROM shops WHERE shop_domain = ?").bind(domain),
    db.prepare("DELETE FROM policies WHERE shop_domain = ?").bind(domain),
    db.prepare("DELETE FROM plans WHERE shop_domain = ?").bind(domain),
    db.prepare("DELETE FROM snapshots WHERE shop_domain = ?").bind(domain),
    db.prepare("DELETE FROM receipts WHERE shop_domain = ?").bind(domain),
    db.prepare("DELETE FROM api_tokens WHERE shop_domain = ?").bind(domain),
    db.prepare("DELETE FROM kv_meta WHERE key = ?").bind(`demo_seeded:${domain}`),
    db.prepare("DELETE FROM kv_meta WHERE key = ?").bind(`demo_catalog:${domain}`),
    db.prepare("DELETE FROM kv_meta WHERE key = ?").bind(`demo_fault_mode:${domain}`),
  ];
}

/**
 * Create a Cloudflare D1-backed ShopFoil store with both direct async methods
 * and a request-scoped synchronous mirror (hydrateShopCache) for engine.mjs.
 *
 * @param {any} d1Binding
 */
export function createD1Store(d1Binding) {
  if (!d1Binding || typeof d1Binding.prepare !== "function") {
    throw new TypeError("createD1Store requires a valid Cloudflare D1 binding");
  }

  async function getMeta(key) {
    if (typeof key !== "string" || !key.trim()) {
      return null;
    }
    const row = await d1Binding
      .prepare("SELECT value_json FROM kv_meta WHERE key = ?")
      .bind(key)
      .first();
    return parseJsonRow(row, "value_json");
  }

  async function setMeta(key, value) {
    if (typeof key !== "string" || !key.trim()) {
      throw new TypeError("setMeta requires a non-empty key string");
    }
    const now = new Date().toISOString();
    await d1Binding
      .prepare(
        "INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
      )
      .bind(key, JSON.stringify(value), now)
      .run();
    return clone(value);
  }

  async function deleteMeta(key) {
    if (typeof key !== "string" || !key.trim()) {
      return;
    }
    await d1Binding.prepare("DELETE FROM kv_meta WHERE key = ?").bind(key).run();
  }

  async function getShop(shopDomain) {
    const domain = normalizeDomain(shopDomain);
    const row = await d1Binding
      .prepare("SELECT data_json FROM shops WHERE shop_domain = ?")
      .bind(domain)
      .first();
    const parsed = parseJsonRow(row);
    return parsed ? clone(parsed) : null;
  }

  async function upsertShop(shopRecord) {
    if (!shopRecord || typeof shopRecord !== "object") {
      throw new TypeError("upsertShop requires a shopRecord object");
    }
    const domain = normalizeDomain(shopRecord.shopDomain ?? shopRecord.domain);
    const existing = (await getShop(domain)) ?? {};
    const now = new Date().toISOString();
    const next = {
      ...existing,
      ...clone(shopRecord),
      shopDomain: domain,
      createdAt: existing.createdAt ?? shopRecord.createdAt ?? now,
      updatedAt: now,
    };
    await prepareShopUpsert(d1Binding, domain, next).run();
    return clone(next);
  }

  async function clearShopAccessToken(shopDomain) {
    const domain = normalizeDomain(shopDomain);
    const existing = await getShop(domain);
    if (!existing) {
      return { cleared: false, shopDomain: domain };
    }
    const now = new Date().toISOString();
    const next = {
      ...existing,
      accessToken: null,
      uninstalledAt: now,
      updatedAt: now,
    };
    await prepareShopUpsert(d1Binding, domain, next).run();
    return { cleared: true, shopDomain: domain, uninstalledAt: now };
  }

  async function getPolicy(shopDomain) {
    const domain = normalizeDomain(shopDomain);
    const row = await d1Binding
      .prepare("SELECT data_json FROM policies WHERE shop_domain = ?")
      .bind(domain)
      .first();
    const parsed = parseJsonRow(row);
    return parsed ? clone(parsed) : null;
  }

  async function setPolicy(shopDomain, policy) {
    const domain = normalizeDomain(shopDomain);
    const normalized = normalizePolicy(policy);
    await preparePolicyUpsert(d1Binding, domain, normalized).run();
    return clone(normalized);
  }

  async function savePlan(plan) {
    if (!plan || typeof plan !== "object" || typeof plan.planId !== "string" || !plan.planId.trim()) {
      throw new TypeError("savePlan requires a plan object with a non-empty planId");
    }
    const record = clone(plan);
    if (record.shopDomain) {
      record.shopDomain = normalizeDomain(record.shopDomain);
    }
    await preparePlanUpsert(d1Binding, record).run();
    return clone(record);
  }

  async function getPlan(planId) {
    if (typeof planId !== "string" || !planId.trim()) {
      return null;
    }
    const row = await d1Binding
      .prepare("SELECT data_json FROM plans WHERE plan_id = ?")
      .bind(planId)
      .first();
    const parsed = parseJsonRow(row);
    return parsed ? clone(parsed) : null;
  }

  async function listPlans(shopDomain) {
    const filterDomain = shopDomain ? normalizeDomain(shopDomain) : null;
    const res = filterDomain
      ? await d1Binding
          .prepare("SELECT data_json FROM plans WHERE shop_domain = ?")
          .bind(filterDomain)
          .all()
      : await d1Binding.prepare("SELECT data_json FROM plans").all();
    const items = extractRows(res)
      .map((row) => parseJsonRow(row))
      .filter(Boolean);
    return sortNewestFirst(items);
  }

  async function saveSnapshot(snapshot) {
    if (
      !snapshot ||
      typeof snapshot !== "object" ||
      typeof snapshot.snapshotId !== "string" ||
      !snapshot.snapshotId.trim()
    ) {
      throw new TypeError("saveSnapshot requires a snapshot object with a non-empty snapshotId");
    }
    const record = clone(snapshot);
    if (record.shopDomain) {
      record.shopDomain = normalizeDomain(record.shopDomain);
    }
    await prepareSnapshotUpsert(d1Binding, record).run();
    return clone(record);
  }

  async function getSnapshot(snapshotId) {
    if (typeof snapshotId !== "string" || !snapshotId.trim()) {
      return null;
    }
    const row = await d1Binding
      .prepare("SELECT data_json FROM snapshots WHERE snapshot_id = ?")
      .bind(snapshotId)
      .first();
    const parsed = parseJsonRow(row);
    return parsed ? clone(parsed) : null;
  }

  async function listSnapshots(shopDomain) {
    const filterDomain = shopDomain ? normalizeDomain(shopDomain) : null;
    const res = filterDomain
      ? await d1Binding
          .prepare("SELECT data_json FROM snapshots WHERE shop_domain = ?")
          .bind(filterDomain)
          .all()
      : await d1Binding.prepare("SELECT data_json FROM snapshots").all();
    const items = extractRows(res)
      .map((row) => parseJsonRow(row))
      .filter(Boolean);
    return sortNewestFirst(items);
  }

  async function saveReceipt(receiptRecord) {
    if (
      !receiptRecord ||
      typeof receiptRecord !== "object" ||
      typeof receiptRecord.receiptId !== "string" ||
      !receiptRecord.receiptId.trim()
    ) {
      throw new TypeError("saveReceipt requires a receiptRecord with a non-empty receiptId");
    }
    const record = clone(receiptRecord);
    if (record.shopDomain) {
      record.shopDomain = normalizeDomain(record.shopDomain);
    }
    await prepareReceiptUpsert(d1Binding, record).run();
    return clone(record);
  }

  async function getReceipt(receiptId) {
    if (typeof receiptId !== "string" || !receiptId.trim()) {
      return null;
    }
    const row = await d1Binding
      .prepare("SELECT data_json FROM receipts WHERE receipt_id = ?")
      .bind(receiptId)
      .first();
    const parsed = parseJsonRow(row);
    return parsed ? clone(parsed) : null;
  }

  async function listReceipts(shopDomain) {
    const filterDomain = shopDomain ? normalizeDomain(shopDomain) : null;
    const res = filterDomain
      ? await d1Binding
          .prepare("SELECT data_json FROM receipts WHERE shop_domain = ?")
          .bind(filterDomain)
          .all()
      : await d1Binding.prepare("SELECT data_json FROM receipts").all();
    const items = extractRows(res)
      .map((row) => parseJsonRow(row))
      .filter(Boolean);
    return sortNewestFirst(items);
  }

  async function createApiToken(shopDomain, label = "default") {
    const domain = normalizeDomain(shopDomain);
    const tokenId = `tok_${randomBytes(8).toString("hex")}`;
    const token = `sf_tok_${randomBytes(24).toString("hex")}`;
    const tokenHash = sha256Hex(token);
    const prefix = token.slice(0, 14);
    const createdAt = new Date().toISOString();
    const safeLabel = typeof label === "string" && label.trim() ? label.trim() : "default";

    const record = {
      tokenId,
      shopDomain: domain,
      label: safeLabel,
      tokenHash,
      prefix,
      createdAt,
      revokedAt: null,
    };

    await prepareTokenUpsert(d1Binding, record).run();

    return {
      tokenId,
      token,
      tokenHash,
      prefix,
      label: safeLabel,
      shopDomain: domain,
      createdAt,
    };
  }

  async function resolveApiToken(token) {
    if (typeof token !== "string" || !token.trim()) {
      return null;
    }
    const candidateHash = sha256Hex(token.trim());
    const row = await d1Binding
      .prepare("SELECT data_json FROM api_tokens WHERE token_hash = ?")
      .bind(candidateHash)
      .first();
    const record = parseJsonRow(row);
    if (!record || record.revokedAt) {
      return null;
    }
    const storedBuf = Buffer.from(String(record.tokenHash || ""), "utf8");
    const candidateBuf = Buffer.from(candidateHash, "utf8");
    if (storedBuf.length !== candidateBuf.length || !timingSafeEqual(storedBuf, candidateBuf)) {
      return null;
    }
    return {
      tokenId: record.tokenId,
      shopDomain: record.shopDomain,
      label: record.label,
      prefix: record.prefix,
      createdAt: record.createdAt,
    };
  }

  async function listApiTokens(shopDomain) {
    const filterDomain = shopDomain ? normalizeDomain(shopDomain) : null;
    const res = filterDomain
      ? await d1Binding
          .prepare("SELECT data_json FROM api_tokens WHERE shop_domain = ?")
          .bind(filterDomain)
          .all()
      : await d1Binding.prepare("SELECT data_json FROM api_tokens").all();
    const items = extractRows(res)
      .map((row) => parseJsonRow(row))
      .filter(Boolean)
      .map(formatTokenListItem);
    return sortNewestFirst(items);
  }

  async function revokeApiToken(shopDomain, tokenId) {
    const domain = normalizeDomain(shopDomain);
    if (typeof tokenId !== "string" || !tokenId.trim()) {
      return { revoked: false, tokenId, reason: "API token not found for shop" };
    }
    const row = await d1Binding
      .prepare("SELECT data_json FROM api_tokens WHERE token_id = ?")
      .bind(tokenId)
      .first();
    const record = parseJsonRow(row);
    if (!record || record.shopDomain !== domain) {
      return { revoked: false, tokenId, reason: "API token not found for shop" };
    }
    if (record.revokedAt) {
      return { revoked: false, tokenId, alreadyRevoked: true, revokedAt: record.revokedAt };
    }
    record.revokedAt = new Date().toISOString();
    await prepareTokenUpsert(d1Binding, record).run();
    return { revoked: true, tokenId, revokedAt: record.revokedAt };
  }

  async function deleteShopData(shopDomain) {
    const domain = normalizeDomain(shopDomain);
    await runBatch(d1Binding, prepareDeleteShopStatements(d1Binding, domain));
    return { deleted: true, shopDomain: domain };
  }

  async function getOrCreateSigningKeys(generateSigningKeyPair) {
    const existing = await getMeta(SIGNING_KEYS_META_KEY);
    if (
      existing &&
      typeof existing.publicKeyPem === "string" &&
      typeof existing.privateKeyPem === "string" &&
      typeof existing.keyId === "string"
    ) {
      return clone(existing);
    }

    if (typeof generateSigningKeyPair !== "function") {
      throw new TypeError("getOrCreateSigningKeys requires a generateSigningKeyPair function");
    }

    const generated = generateSigningKeyPair();
    const payload = {
      publicKeyPem: generated.publicKeyPem,
      privateKeyPem: generated.privateKeyPem,
      keyId: generated.keyId,
    };
    const now = new Date().toISOString();
    await d1Binding
      .prepare(
        "INSERT OR IGNORE INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)",
      )
      .bind(SIGNING_KEYS_META_KEY, JSON.stringify(payload), now)
      .run();

    const stored = await getMeta(SIGNING_KEYS_META_KEY);
    return clone(stored || payload);
  }

  async function putOAuthState(state, meta = {}, ttlMs = DEFAULT_OAUTH_STATE_TTL_MS) {
    if (typeof state !== "string" || !state.trim()) {
      throw new TypeError("putOAuthState requires a non-empty state string");
    }
    const createdAt = typeof meta?.createdAt === "number" ? meta.createdAt : Date.now();
    const expiresAt = createdAt + Math.max(1000, Number(ttlMs) || DEFAULT_OAUTH_STATE_TTL_MS);
    const record = {
      ...clone(meta),
      state: state.trim(),
      createdAt,
      expiresAt,
    };
    await setMeta(`${OAUTH_STATE_PREFIX}${state.trim()}`, record);
    return record;
  }

  async function consumeOAuthState(state) {
    if (typeof state !== "string" || !state.trim()) {
      return null;
    }
    const key = `${OAUTH_STATE_PREFIX}${state.trim()}`;
    const stored = await getMeta(key);
    if (!stored) {
      return null;
    }
    await deleteMeta(key);
    if (typeof stored.expiresAt !== "number" || Date.now() > stored.expiresAt) {
      return null;
    }
    return clone(stored);
  }

  /**
   * Preload a single shop's state from D1 into a fresh, request-scoped
   * synchronous store mirror compatible with packages/core/engine.mjs.
   * Call flush() before returning the Response to persist all dirty writes.
   *
   * @param {string | null} shopDomain
   */
  async function hydrateShopCache(shopDomain) {
    const state = {
      shops: {},
      policies: {},
      plans: {},
      snapshots: {},
      receipts: {},
      apiTokens: {},
    };

    const normalizedShop =
      typeof shopDomain === "string" && shopDomain.trim() ? normalizeDomain(shopDomain) : null;

    if (normalizedShop) {
      const queries = [
        d1Binding.prepare("SELECT data_json FROM shops WHERE shop_domain = ?").bind(normalizedShop),
        d1Binding.prepare("SELECT data_json FROM policies WHERE shop_domain = ?").bind(normalizedShop),
        d1Binding.prepare("SELECT data_json FROM plans WHERE shop_domain = ?").bind(normalizedShop),
        d1Binding.prepare("SELECT data_json FROM snapshots WHERE shop_domain = ?").bind(normalizedShop),
        d1Binding.prepare("SELECT data_json FROM receipts WHERE shop_domain = ?").bind(normalizedShop),
        d1Binding.prepare("SELECT data_json FROM api_tokens WHERE shop_domain = ?").bind(normalizedShop),
      ];

      let batchResults;
      if (typeof d1Binding.batch === "function") {
        batchResults = await d1Binding.batch(queries);
      } else {
        batchResults = await Promise.all(queries.map((q) => q.all()));
      }

      const shopRows = extractRows(batchResults[0]);
      if (shopRows[0]) {
        const parsed = parseJsonRow(shopRows[0]);
        if (parsed) state.shops[normalizedShop] = parsed;
      }

      const policyRows = extractRows(batchResults[1]);
      if (policyRows[0]) {
        const parsed = parseJsonRow(policyRows[0]);
        if (parsed) state.policies[normalizedShop] = parsed;
      }

      for (const row of extractRows(batchResults[2])) {
        const parsed = parseJsonRow(row);
        if (parsed && parsed.planId) {
          state.plans[parsed.planId] = parsed;
        }
      }

      for (const row of extractRows(batchResults[3])) {
        const parsed = parseJsonRow(row);
        if (parsed && parsed.snapshotId) {
          state.snapshots[parsed.snapshotId] = parsed;
        }
      }

      for (const row of extractRows(batchResults[4])) {
        const parsed = parseJsonRow(row);
        if (parsed && parsed.receiptId) {
          state.receipts[parsed.receiptId] = parsed;
        }
      }

      for (const row of extractRows(batchResults[5])) {
        const parsed = parseJsonRow(row);
        if (parsed && parsed.tokenId) {
          state.apiTokens[parsed.tokenId] = parsed;
        }
      }
    }

    const dirtyShops = new Set();
    const dirtyPolicies = new Set();
    const dirtyPlans = new Set();
    const dirtySnapshots = new Set();
    const dirtyReceipts = new Set();
    const dirtyTokens = new Set();
    const deletedShops = new Set();

    const syncStore = {
      getShop(domainInput) {
        const key = normalizeDomain(domainInput);
        return state.shops[key] ? clone(state.shops[key]) : null;
      },

      upsertShop(shopRecord) {
        if (!shopRecord || typeof shopRecord !== "object") {
          throw new TypeError("upsertShop requires a shopRecord object");
        }
        const domain = normalizeDomain(shopRecord.shopDomain ?? shopRecord.domain);
        const now = new Date().toISOString();
        const existing = state.shops[domain] ?? {};
        const next = {
          ...existing,
          ...clone(shopRecord),
          shopDomain: domain,
          createdAt: existing.createdAt ?? shopRecord.createdAt ?? now,
          updatedAt: now,
        };
        state.shops[domain] = next;
        dirtyShops.add(domain);
        return clone(next);
      },

      clearShopAccessToken(domainInput) {
        const domain = normalizeDomain(domainInput);
        const existing = state.shops[domain];
        if (!existing) {
          return { cleared: false, shopDomain: domain };
        }
        const now = new Date().toISOString();
        state.shops[domain] = {
          ...existing,
          accessToken: null,
          uninstalledAt: now,
          updatedAt: now,
        };
        dirtyShops.add(domain);
        return { cleared: true, shopDomain: domain, uninstalledAt: now };
      },

      getPolicy(domainInput) {
        const key = normalizeDomain(domainInput);
        return state.policies[key] ? clone(state.policies[key]) : null;
      },

      setPolicy(domainInput, policy) {
        const key = normalizeDomain(domainInput);
        const normalized = normalizePolicy(policy);
        state.policies[key] = normalized;
        dirtyPolicies.add(key);
        return clone(normalized);
      },

      savePlan(plan) {
        if (!plan || typeof plan !== "object" || typeof plan.planId !== "string" || !plan.planId.trim()) {
          throw new TypeError("savePlan requires a plan object with a non-empty planId");
        }
        const record = clone(plan);
        if (record.shopDomain) {
          record.shopDomain = normalizeDomain(record.shopDomain);
        }
        state.plans[record.planId] = record;
        dirtyPlans.add(record.planId);
        return clone(record);
      },

      getPlan(planId) {
        if (typeof planId !== "string" || !planId.trim()) {
          return null;
        }
        return state.plans[planId] ? clone(state.plans[planId]) : null;
      },

      listPlans(domainInput) {
        const filterDomain = domainInput ? normalizeDomain(domainInput) : null;
        const results = [];
        for (const plan of Object.values(state.plans)) {
          if (!filterDomain || plan.shopDomain === filterDomain) {
            results.push(clone(plan));
          }
        }
        return sortNewestFirst(results);
      },

      saveSnapshot(snapshot) {
        if (
          !snapshot ||
          typeof snapshot !== "object" ||
          typeof snapshot.snapshotId !== "string" ||
          !snapshot.snapshotId.trim()
        ) {
          throw new TypeError("saveSnapshot requires a snapshot object with a non-empty snapshotId");
        }
        const record = clone(snapshot);
        if (record.shopDomain) {
          record.shopDomain = normalizeDomain(record.shopDomain);
        }
        state.snapshots[record.snapshotId] = record;
        dirtySnapshots.add(record.snapshotId);
        return clone(record);
      },

      getSnapshot(snapshotId) {
        if (typeof snapshotId !== "string" || !snapshotId.trim()) {
          return null;
        }
        return state.snapshots[snapshotId] ? clone(state.snapshots[snapshotId]) : null;
      },

      listSnapshots(domainInput) {
        const filterDomain = domainInput ? normalizeDomain(domainInput) : null;
        const results = [];
        for (const snapshot of Object.values(state.snapshots)) {
          if (!filterDomain || snapshot.shopDomain === filterDomain) {
            results.push(clone(snapshot));
          }
        }
        return sortNewestFirst(results);
      },

      saveReceipt(receiptRecord) {
        if (
          !receiptRecord ||
          typeof receiptRecord !== "object" ||
          typeof receiptRecord.receiptId !== "string" ||
          !receiptRecord.receiptId.trim()
        ) {
          throw new TypeError("saveReceipt requires a receiptRecord with a non-empty receiptId");
        }
        const record = clone(receiptRecord);
        if (record.shopDomain) {
          record.shopDomain = normalizeDomain(record.shopDomain);
        }
        state.receipts[record.receiptId] = record;
        dirtyReceipts.add(record.receiptId);
        return clone(record);
      },

      getReceipt(receiptId) {
        if (typeof receiptId !== "string" || !receiptId.trim()) {
          return null;
        }
        return state.receipts[receiptId] ? clone(state.receipts[receiptId]) : null;
      },

      listReceipts(domainInput) {
        const filterDomain = domainInput ? normalizeDomain(domainInput) : null;
        const results = [];
        for (const receiptRecord of Object.values(state.receipts)) {
          if (!filterDomain || receiptRecord.shopDomain === filterDomain) {
            results.push(clone(receiptRecord));
          }
        }
        return sortNewestFirst(results);
      },

      createApiToken(domainInput, label = "default") {
        const domain = normalizeDomain(domainInput);
        const tokenId = `tok_${randomBytes(8).toString("hex")}`;
        const token = `sf_tok_${randomBytes(24).toString("hex")}`;
        const tokenHash = sha256Hex(token);
        const prefix = token.slice(0, 14);
        const createdAt = new Date().toISOString();
        const safeLabel = typeof label === "string" && label.trim() ? label.trim() : "default";

        state.apiTokens[tokenId] = {
          tokenId,
          shopDomain: domain,
          label: safeLabel,
          tokenHash,
          prefix,
          createdAt,
          revokedAt: null,
        };
        dirtyTokens.add(tokenId);

        return {
          tokenId,
          token,
          tokenHash,
          prefix,
          label: safeLabel,
          shopDomain: domain,
          createdAt,
        };
      },

      resolveApiToken(token) {
        if (typeof token !== "string" || !token.trim()) {
          return null;
        }
        const candidateBuf = Buffer.from(sha256Hex(token.trim()), "utf8");
        for (const record of Object.values(state.apiTokens)) {
          if (record.revokedAt) {
            continue;
          }
          const storedBuf = Buffer.from(String(record.tokenHash || ""), "utf8");
          if (storedBuf.length === candidateBuf.length && timingSafeEqual(storedBuf, candidateBuf)) {
            return {
              tokenId: record.tokenId,
              shopDomain: record.shopDomain,
              label: record.label,
              prefix: record.prefix,
              createdAt: record.createdAt,
            };
          }
        }
        return null;
      },

      listApiTokens(domainInput) {
        const filterDomain = domainInput ? normalizeDomain(domainInput) : null;
        const results = [];
        for (const record of Object.values(state.apiTokens)) {
          if (!filterDomain || record.shopDomain === filterDomain) {
            results.push(formatTokenListItem(record));
          }
        }
        return sortNewestFirst(results);
      },

      revokeApiToken(domainInput, tokenId) {
        const domain = normalizeDomain(domainInput);
        const record = state.apiTokens[tokenId];
        if (!record || record.shopDomain !== domain) {
          return { revoked: false, tokenId, reason: "API token not found for shop" };
        }
        if (record.revokedAt) {
          return { revoked: false, tokenId, alreadyRevoked: true, revokedAt: record.revokedAt };
        }
        record.revokedAt = new Date().toISOString();
        dirtyTokens.add(tokenId);
        return { revoked: true, tokenId, revokedAt: record.revokedAt };
      },

      deleteShopData(domainInput) {
        const domain = normalizeDomain(domainInput);
        delete state.shops[domain];
        delete state.policies[domain];
        dirtyShops.delete(domain);
        dirtyPolicies.delete(domain);

        for (const [id, item] of Object.entries(state.plans)) {
          if (item.shopDomain === domain) {
            delete state.plans[id];
            dirtyPlans.delete(id);
          }
        }
        for (const [id, item] of Object.entries(state.snapshots)) {
          if (item.shopDomain === domain) {
            delete state.snapshots[id];
            dirtySnapshots.delete(id);
          }
        }
        for (const [id, item] of Object.entries(state.receipts)) {
          if (item.shopDomain === domain) {
            delete state.receipts[id];
            dirtyReceipts.delete(id);
          }
        }
        for (const [id, item] of Object.entries(state.apiTokens)) {
          if (item.shopDomain === domain) {
            delete state.apiTokens[id];
            dirtyTokens.delete(id);
          }
        }

        deletedShops.add(domain);
        return { deleted: true, shopDomain: domain };
      },
    };

    function hasDirtyWrites() {
      return (
        deletedShops.size > 0 ||
        dirtyShops.size > 0 ||
        dirtyPolicies.size > 0 ||
        dirtyPlans.size > 0 ||
        dirtySnapshots.size > 0 ||
        dirtyReceipts.size > 0 ||
        dirtyTokens.size > 0
      );
    }

    async function flush() {
      if (!hasDirtyWrites()) {
        return { flushedStatements: 0, deletedShops: [] };
      }

      const statements = [];
      const flushedDeletedShops = Array.from(deletedShops);

      for (const domain of deletedShops) {
        statements.push(...prepareDeleteShopStatements(d1Binding, domain));
      }

      for (const domain of dirtyShops) {
        const record = state.shops[domain];
        if (record) {
          statements.push(prepareShopUpsert(d1Binding, domain, record));
        }
      }

      for (const domain of dirtyPolicies) {
        const policy = state.policies[domain];
        if (policy) {
          statements.push(preparePolicyUpsert(d1Binding, domain, policy));
        }
      }

      for (const planId of dirtyPlans) {
        const plan = state.plans[planId];
        if (plan) {
          statements.push(preparePlanUpsert(d1Binding, plan));
        }
      }

      for (const snapshotId of dirtySnapshots) {
        const snapshot = state.snapshots[snapshotId];
        if (snapshot) {
          statements.push(prepareSnapshotUpsert(d1Binding, snapshot));
        }
      }

      for (const receiptId of dirtyReceipts) {
        const receipt = state.receipts[receiptId];
        if (receipt) {
          statements.push(prepareReceiptUpsert(d1Binding, receipt));
        }
      }

      for (const tokenId of dirtyTokens) {
        const token = state.apiTokens[tokenId];
        if (token) {
          statements.push(prepareTokenUpsert(d1Binding, token));
        }
      }

      await runBatch(d1Binding, statements);

      deletedShops.clear();
      dirtyShops.clear();
      dirtyPolicies.clear();
      dirtyPlans.clear();
      dirtySnapshots.clear();
      dirtyReceipts.clear();
      dirtyTokens.clear();

      return { flushedStatements: statements.length, deletedShops: flushedDeletedShops };
    }

    return {
      store: syncStore,
      hydratedShopDomain: normalizedShop,
      hasDirtyWrites,
      wasShopDeleted(domainInput) {
        if (!domainInput) return false;
        return deletedShops.has(normalizeDomain(domainInput));
      },
      flush,
    };
  }

  return {
    getShop,
    upsertShop,
    clearShopAccessToken,
    getPolicy,
    setPolicy,
    savePlan,
    getPlan,
    listPlans,
    saveSnapshot,
    getSnapshot,
    listSnapshots,
    saveReceipt,
    getReceipt,
    listReceipts,
    createApiToken,
    resolveApiToken,
    listApiTokens,
    revokeApiToken,
    deleteShopData,
    getMeta,
    setMeta,
    deleteMeta,
    getOrCreateSigningKeys,
    putOAuthState,
    consumeOAuthState,
    hydrateShopCache,
  };
}
