import { randomBytes, timingSafeEqual } from "node:crypto";
import { sha256Hex } from "../../packages/core/canonical.mjs";
import { normalizePolicy } from "../../packages/core/policy.mjs";
import { decryptSecretValue, encryptSecretValue } from "../shopify-admin/auth.mjs";

const SIGNING_KEYS_META_KEY = "signing_keys";
const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_WEBHOOK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_OAUTH_STATES_PER_SHOP = 10;
const MAX_OAUTH_STATES_GLOBAL = 5000;
const EXECUTION_LOCK_TTL_MS = 300 * 1000;
const CREATE_EXECUTION_LOCKS_SQL =
  "CREATE TABLE IF NOT EXISTS execution_locks (" +
  "lock_key TEXT PRIMARY KEY, " +
  "owner_id TEXT NOT NULL, " +
  "expires_at INTEGER NOT NULL" +
  ")";
const CREATE_OAUTH_STATES_SQL =
  "CREATE TABLE IF NOT EXISTS oauth_states (" +
  "state TEXT PRIMARY KEY, " +
  "shop_domain TEXT NOT NULL, " +
  "data_json TEXT NOT NULL, " +
  "expires_at INTEGER NOT NULL" +
  ")";
const CREATE_OAUTH_STATES_EXPIRES_IDX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states (expires_at)";
const CREATE_OAUTH_STATES_SHOP_IDX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_oauth_states_shop ON oauth_states (shop_domain)";
const CREATE_PROCESSED_WEBHOOKS_SQL =
  "CREATE TABLE IF NOT EXISTS processed_webhooks (" +
  "webhook_id TEXT PRIMARY KEY, " +
  "topic TEXT NOT NULL, " +
  "shop_domain TEXT, " +
  "received_at INTEGER NOT NULL, " +
  "expires_at INTEGER NOT NULL" +
  ")";
const CREATE_PROCESSED_WEBHOOKS_EXPIRES_IDX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_processed_webhooks_expires ON processed_webhooks (expires_at)";
const TERMINAL_PLAN_STATUSES = new Set([
  "COMMITTING",
  "COMMITTED",
  "COMMITTED_WITH_DRIFT",
  "DENIED",
  "REJECTED",
  "PARTIAL_FAILURE",
  "STALE_PLAN_CONFLICT",
]);
const initializedExecutionLockDbs = new WeakSet();
const initializedOAuthStatesDbs = new WeakSet();
const initializedProcessedWebhooksDbs = new WeakSet();

function encryptSecretField(value, encryptionKey, aad) {
  if (!encryptionKey || typeof value !== "string" || value.length === 0) {
    return value;
  }
  if (value.startsWith("enc:v1:")) {
    return value;
  }
  return encryptSecretValue(value, encryptionKey, aad);
}

function decryptSecretField(value, encryptionKey, aad) {
  if (typeof value !== "string" || value.length === 0) {
    return value;
  }
  if (!encryptionKey && !value.startsWith("enc:v1:")) {
    return value;
  }
  return decryptSecretValue(value, encryptionKey, aad);
}

function encryptShopRecord(domain, record, encryptionKey) {
  const persisted = clone(record);
  if (!encryptionKey || !persisted || typeof persisted !== "object") {
    return persisted;
  }
  const aad = `shop:${domain}`;
  if (typeof persisted.accessToken === "string" && persisted.accessToken.length > 0) {
    persisted.accessToken = encryptSecretField(persisted.accessToken, encryptionKey, aad);
  }
  if (typeof persisted.refreshToken === "string" && persisted.refreshToken.length > 0) {
    persisted.refreshToken = encryptSecretField(persisted.refreshToken, encryptionKey, aad);
  }
  return persisted;
}

function decryptShopRecord(domain, record, encryptionKey) {
  if (!record || typeof record !== "object") {
    return record;
  }
  const decrypted = clone(record);
  const aad = `shop:${domain}`;
  if (typeof decrypted.accessToken === "string" && decrypted.accessToken.length > 0) {
    decrypted.accessToken = decryptSecretField(decrypted.accessToken, encryptionKey, aad);
  }
  if (typeof decrypted.refreshToken === "string" && decrypted.refreshToken.length > 0) {
    decrypted.refreshToken = decryptSecretField(decrypted.refreshToken, encryptionKey, aad);
  }
  return decrypted;
}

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

function prepareShopUpsert(db, domain, record, encryptionKey = "") {
  const updatedAt = record.updatedAt || new Date().toISOString();
  const persisted = encryptShopRecord(domain, record, encryptionKey);
  return db
    .prepare(
      "INSERT INTO shops (shop_domain, data_json, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(shop_domain) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at",
    )
    .bind(domain, JSON.stringify(persisted), updatedAt);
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
    db.prepare("DELETE FROM execution_locks WHERE lock_key LIKE ?").bind(`plan_commit:${domain}:%`),
    db.prepare("DELETE FROM execution_locks WHERE lock_key LIKE ?").bind(`snapshot_rollback:${domain}:%`),
    db.prepare("DELETE FROM execution_locks WHERE lock_key = ?").bind(`token_refresh:${domain}`),
    db.prepare("DELETE FROM oauth_states WHERE shop_domain = ?").bind(domain),
    db.prepare("DELETE FROM processed_webhooks WHERE shop_domain = ?").bind(domain),
    db.prepare("DELETE FROM kv_meta WHERE key = ?").bind(`demo_seeded:${domain}`),
    db.prepare("DELETE FROM kv_meta WHERE key = ?").bind(`demo_catalog:${domain}`),
    db.prepare("DELETE FROM kv_meta WHERE key = ?").bind(`demo_fault_mode:${domain}`),
  ];
}

function isBillingOnlyShopPatch(shopRecord) {
  if (!shopRecord || typeof shopRecord !== "object") {
    return false;
  }
  const keys = Object.keys(shopRecord).filter(
    (k) => k !== "shopDomain" && k !== "domain" && k !== "updatedAt",
  );
  return keys.length === 1 && keys[0] === "billingCache";
}

/**
 * Create a Cloudflare D1-backed ShopFoil store with both direct async methods
 * and a request-scoped synchronous mirror (hydrateShopCache) for engine.mjs.
 *
 * @param {any} d1Binding
 * @param {{ encryptionKey?: string }} [options]
 */
export function createD1Store(d1Binding, options = {}) {
  if (!d1Binding || typeof d1Binding.prepare !== "function") {
    throw new TypeError("createD1Store requires a valid Cloudflare D1 binding");
  }

  const encryptionKey = typeof options?.encryptionKey === "string" ? options.encryptionKey.trim() : "";

  async function ensureExecutionLocksTable() {
    if (initializedExecutionLockDbs.has(d1Binding)) {
      return;
    }
    await d1Binding.prepare(CREATE_EXECUTION_LOCKS_SQL).run();
    initializedExecutionLockDbs.add(d1Binding);
  }

  async function ensureOAuthStatesTable() {
    if (initializedOAuthStatesDbs.has(d1Binding)) {
      return;
    }
    await runBatch(d1Binding, [
      d1Binding.prepare(CREATE_OAUTH_STATES_SQL),
      d1Binding.prepare(CREATE_OAUTH_STATES_EXPIRES_IDX_SQL),
      d1Binding.prepare(CREATE_OAUTH_STATES_SHOP_IDX_SQL),
    ]);
    initializedOAuthStatesDbs.add(d1Binding);
  }

  async function ensureProcessedWebhooksTable() {
    if (initializedProcessedWebhooksDbs.has(d1Binding)) {
      return;
    }
    await runBatch(d1Binding, [
      d1Binding.prepare(CREATE_PROCESSED_WEBHOOKS_SQL),
      d1Binding.prepare(CREATE_PROCESSED_WEBHOOKS_EXPIRES_IDX_SQL),
    ]);
    initializedProcessedWebhooksDbs.add(d1Binding);
  }

  async function acquireLock(lockKey, ttlMs = EXECUTION_LOCK_TTL_MS) {
    if (typeof lockKey !== "string" || !lockKey.trim()) {
      throw new TypeError("acquireLock requires a non-empty lockKey");
    }
    const key = lockKey.trim();
    const ownerId = `lock_${randomBytes(12).toString("hex")}`;
    const nowMs = Date.now();
    const effectiveTtl = Math.max(1000, Number(ttlMs) || EXECUTION_LOCK_TTL_MS);
    const expiresAt = nowMs + effectiveTtl;

    await ensureExecutionLocksTable();
    await d1Binding
      .prepare("DELETE FROM execution_locks WHERE lock_key = ? AND expires_at <= ?")
      .bind(key, nowMs)
      .run();

    const insertRes = await d1Binding
      .prepare("INSERT OR IGNORE INTO execution_locks (lock_key, owner_id, expires_at) VALUES (?, ?, ?)")
      .bind(key, ownerId, expiresAt)
      .run();

    if (Number(insertRes?.meta?.changes ?? 0) !== 1) {
      return { acquired: false, lockKey: key, ownerId: null, expiresAt: null };
    }
    return { acquired: true, lockKey: key, ownerId, expiresAt };
  }

  async function releaseLock(lockKey, ownerId) {
    if (typeof lockKey !== "string" || !lockKey.trim() || typeof ownerId !== "string" || !ownerId.trim()) {
      return { released: false };
    }
    const key = lockKey.trim();
    await ensureExecutionLocksTable();
    const delRes = await d1Binding
      .prepare("DELETE FROM execution_locks WHERE lock_key = ? AND owner_id = ?")
      .bind(key, ownerId)
      .run();
    return { released: Number(delRes?.meta?.changes ?? 0) > 0, lockKey: key };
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

  async function getShop(shopDomain, opts = {}) {
    const domain = normalizeDomain(shopDomain);
    const skipSecretDecrypt = Boolean(opts?.skipSecretDecrypt);
    const row = await d1Binding
      .prepare("SELECT data_json FROM shops WHERE shop_domain = ?")
      .bind(domain)
      .first();
    const parsed = parseJsonRow(row);
    if (!parsed) {
      return null;
    }
    return skipSecretDecrypt ? clone(parsed) : decryptShopRecord(domain, parsed, encryptionKey);
  }

  async function updateShopBillingCache(shopDomain, billingCache) {
    const domain = normalizeDomain(shopDomain);
    const row = await d1Binding
      .prepare("SELECT data_json FROM shops WHERE shop_domain = ?")
      .bind(domain)
      .first();
    const freshRaw = parseJsonRow(row);
    if (!freshRaw || freshRaw.uninstalledAt) {
      return null;
    }
    const now = new Date().toISOString();
    const nextRaw = {
      ...freshRaw,
      shopDomain: domain,
      billingCache: billingCache === undefined ? null : clone(billingCache),
      updatedAt: now,
    };
    await prepareShopUpsert(d1Binding, domain, nextRaw, encryptionKey).run();
    try {
      return decryptShopRecord(domain, nextRaw, encryptionKey);
    } catch {
      return clone(nextRaw);
    }
  }

  async function upsertShop(shopRecord) {
    if (!shopRecord || typeof shopRecord !== "object") {
      throw new TypeError("upsertShop requires a shopRecord object");
    }
    const domain = normalizeDomain(shopRecord.shopDomain ?? shopRecord.domain);
    if (isBillingOnlyShopPatch(shopRecord)) {
      return updateShopBillingCache(domain, shopRecord.billingCache);
    }
    const hasFreshAccessToken =
      typeof shopRecord.accessToken === "string" && shopRecord.accessToken.trim().length > 0;
    let existing = {};
    try {
      existing = (await getShop(domain)) ?? {};
    } catch (err) {
      if (hasFreshAccessToken) {
        existing = { shopDomain: domain };
      } else {
        throw err;
      }
    }
    const now = new Date().toISOString();
    const next = {
      ...existing,
      ...clone(shopRecord),
      shopDomain: domain,
      createdAt: existing.createdAt ?? shopRecord.createdAt ?? now,
      updatedAt: now,
    };
    if (hasFreshAccessToken) {
      next.uninstalledAt = null;
    }
    await prepareShopUpsert(d1Binding, domain, next, encryptionKey).run();
    return clone(next);
  }

  async function clearShopAccessToken(shopDomain) {
    const domain = normalizeDomain(shopDomain);
    const now = new Date().toISOString();
    const existing = await getShop(domain, { skipSecretDecrypt: true });

    const statements = [];
    let revokedTokens = 0;

    const tokenRes = await d1Binding
      .prepare("SELECT data_json FROM api_tokens WHERE shop_domain = ?")
      .bind(domain)
      .all();
    for (const row of extractRows(tokenRes)) {
      const tokenRecord = parseJsonRow(row);
      if (tokenRecord && !tokenRecord.revokedAt) {
        tokenRecord.revokedAt = now;
        statements.push(prepareTokenUpsert(d1Binding, tokenRecord));
        revokedTokens += 1;
      }
    }

    if (!existing) {
      if (statements.length > 0) {
        await runBatch(d1Binding, statements);
      }
      return { cleared: false, shopDomain: domain, revokedTokens };
    }

    const next = {
      ...existing,
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      refreshTokenExpiresAt: null,
      billingCache: null,
      uninstalledAt: now,
      updatedAt: now,
    };
    statements.unshift(prepareShopUpsert(d1Binding, domain, next, encryptionKey));
    await runBatch(d1Binding, statements);
    return { cleared: true, shopDomain: domain, uninstalledAt: now, revokedTokens };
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

  async function getPlan(planId, shopDomain) {
    if (typeof planId !== "string" || !planId.trim()) {
      return null;
    }
    const row = await d1Binding
      .prepare("SELECT data_json FROM plans WHERE plan_id = ?")
      .bind(planId)
      .first();
    const parsed = parseJsonRow(row);
    if (!parsed) {
      return null;
    }
    if (shopDomain && String(parsed.shopDomain || "").toLowerCase() !== normalizeDomain(shopDomain)) {
      return null;
    }
    return clone(parsed);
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

  async function getSnapshot(snapshotId, shopDomain) {
    if (typeof snapshotId !== "string" || !snapshotId.trim()) {
      return null;
    }
    const row = await d1Binding
      .prepare("SELECT data_json FROM snapshots WHERE snapshot_id = ?")
      .bind(snapshotId)
      .first();
    const parsed = parseJsonRow(row);
    if (!parsed) {
      return null;
    }
    if (shopDomain && String(parsed.shopDomain || "").toLowerCase() !== normalizeDomain(shopDomain)) {
      return null;
    }
    return clone(parsed);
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

  async function getReceipt(receiptId, shopDomain) {
    if (typeof receiptId !== "string" || !receiptId.trim()) {
      return null;
    }
    const row = await d1Binding
      .prepare("SELECT data_json FROM receipts WHERE receipt_id = ?")
      .bind(receiptId)
      .first();
    const parsed = parseJsonRow(row);
    if (!parsed) {
      return null;
    }
    if (shopDomain && String(parsed.shopDomain || "").toLowerCase() !== normalizeDomain(shopDomain)) {
      return null;
    }
    return clone(parsed);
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
    await ensureExecutionLocksTable();
    await ensureOAuthStatesTable();
    await ensureProcessedWebhooksTable();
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
      const decrypted = clone(existing);
      if (encryptionKey && !existing.privateKeyPem.startsWith("enc:v1:")) {
        const upgraded = {
          ...existing,
          privateKeyPem: encryptSecretField(
            existing.privateKeyPem,
            encryptionKey,
            `signing_keys:${existing.keyId}`,
          ),
        };
        await setMeta(SIGNING_KEYS_META_KEY, upgraded);
      } else {
        decrypted.privateKeyPem = decryptSecretField(
          decrypted.privateKeyPem,
          encryptionKey,
          `signing_keys:${decrypted.keyId}`,
        );
      }
      return decrypted;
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
    const persistedPayload = {
      ...payload,
      privateKeyPem: encryptSecretField(
        payload.privateKeyPem,
        encryptionKey,
        `signing_keys:${payload.keyId}`,
      ),
    };
    const now = new Date().toISOString();
    await d1Binding
      .prepare(
        "INSERT OR IGNORE INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)",
      )
      .bind(SIGNING_KEYS_META_KEY, JSON.stringify(persistedPayload), now)
      .run();

    const stored = await getMeta(SIGNING_KEYS_META_KEY);
    if (
      stored &&
      typeof stored.publicKeyPem === "string" &&
      typeof stored.privateKeyPem === "string" &&
      typeof stored.keyId === "string"
    ) {
      const decrypted = clone(stored);
      if (encryptionKey && !stored.privateKeyPem.startsWith("enc:v1:")) {
        const upgraded = {
          ...stored,
          privateKeyPem: encryptSecretField(
            stored.privateKeyPem,
            encryptionKey,
            `signing_keys:${stored.keyId}`,
          ),
        };
        await setMeta(SIGNING_KEYS_META_KEY, upgraded);
      } else {
        decrypted.privateKeyPem = decryptSecretField(
          decrypted.privateKeyPem,
          encryptionKey,
          `signing_keys:${decrypted.keyId}`,
        );
      }
      return decrypted;
    }
    return clone(payload);
  }

  async function putOAuthState(state, meta = {}, ttlMs = DEFAULT_OAUTH_STATE_TTL_MS) {
    if (typeof state !== "string" || !state.trim()) {
      throw new TypeError("putOAuthState requires a non-empty state string");
    }
    const normalizedState = state.trim();
    const nowMs = Date.now();
    const createdAt = typeof meta?.createdAt === "number" ? meta.createdAt : nowMs;
    const expiresAt = createdAt + Math.max(1000, Number(ttlMs) || DEFAULT_OAUTH_STATE_TTL_MS);
    const shopDomain =
      String(meta?.shop || meta?.shopDomain || "unknown").trim().toLowerCase() || "unknown";

    await ensureOAuthStatesTable();
    await d1Binding.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").bind(nowMs).run();

    const shopRowsRes = await d1Binding
      .prepare(
        "SELECT state FROM oauth_states WHERE shop_domain = ? AND expires_at > ? ORDER BY expires_at ASC",
      )
      .bind(shopDomain, nowMs)
      .all();
    const activeShopRows = extractRows(shopRowsRes).filter(
      (row) => row && typeof row.state === "string" && row.state !== normalizedState,
    );
    if (activeShopRows.length >= MAX_OAUTH_STATES_PER_SHOP) {
      const evictCount = activeShopRows.length - MAX_OAUTH_STATES_PER_SHOP + 1;
      const evictStatements = activeShopRows
        .slice(0, evictCount)
        .map((row) => d1Binding.prepare("DELETE FROM oauth_states WHERE state = ?").bind(row.state));
      if (evictStatements.length > 0) {
        await runBatch(d1Binding, evictStatements);
      }
    }

    const globalCountRow = await d1Binding
      .prepare("SELECT COUNT(*) AS cnt FROM oauth_states WHERE expires_at > ?")
      .bind(nowMs)
      .first();
    const activeGlobalCount = Number(globalCountRow?.cnt ?? 0);
    if (activeGlobalCount >= MAX_OAUTH_STATES_GLOBAL) {
      const err = new Error("Too many pending OAuth states");
      err.statusCode = 429;
      throw err;
    }

    const record = {
      ...clone(meta),
      state: normalizedState,
      shopDomain,
      createdAt,
      expiresAt,
    };
    await d1Binding
      .prepare(
        "INSERT INTO oauth_states (state, shop_domain, data_json, expires_at) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(state) DO UPDATE SET shop_domain = excluded.shop_domain, data_json = excluded.data_json, expires_at = excluded.expires_at",
      )
      .bind(normalizedState, shopDomain, JSON.stringify(record), expiresAt)
      .run();
    return record;
  }

  async function consumeOAuthState(state) {
    if (typeof state !== "string" || !state.trim()) {
      return null;
    }
    const normalizedState = state.trim();
    await ensureOAuthStatesTable();
    let stored = null;
    try {
      const row = await d1Binding
        .prepare("DELETE FROM oauth_states WHERE state = ? RETURNING data_json")
        .bind(normalizedState)
        .first();
      stored = parseJsonRow(row, "data_json");
    } catch (err) {
      const msg = String(err?.message || "").toLowerCase();
      if (msg.includes("returning") || msg.includes("syntax")) {
        const row = await d1Binding
          .prepare("SELECT data_json FROM oauth_states WHERE state = ?")
          .bind(normalizedState)
          .first();
        stored = parseJsonRow(row, "data_json");
        if (stored) {
          await d1Binding
            .prepare("DELETE FROM oauth_states WHERE state = ?")
            .bind(normalizedState)
            .run();
        }
      } else {
        throw err;
      }
    }
    if (!stored) {
      return null;
    }
    if (typeof stored.expiresAt !== "number" || stored.expiresAt <= Date.now()) {
      return null;
    }
    return clone(stored);
  }

  async function claimWebhookDelivery(
    webhookId,
    topic,
    shopDomain = null,
    ttlMs = DEFAULT_WEBHOOK_TTL_MS,
  ) {
    if (typeof webhookId !== "string" || !webhookId.trim()) {
      throw new TypeError("claimWebhookDelivery requires a non-empty webhookId string");
    }
    const normalizedWebhookId = webhookId.trim();
    const normalizedTopic = typeof topic === "string" && topic.trim() ? topic.trim() : "unknown";
    const normalizedShop =
      typeof shopDomain === "string" && shopDomain.trim()
        ? shopDomain.trim().toLowerCase()
        : null;
    const nowMs = Date.now();
    const effectiveTtl = Math.max(1000, Number(ttlMs) || DEFAULT_WEBHOOK_TTL_MS);
    const expiresAt = nowMs + effectiveTtl;

    await ensureProcessedWebhooksTable();
    try {
      await d1Binding
        .prepare("DELETE FROM processed_webhooks WHERE expires_at <= ?")
        .bind(nowMs)
        .run();
    } catch {
      // Best-effort pruning; never block webhook idempotency claim
    }

    const res = await d1Binding
      .prepare(
        "INSERT OR IGNORE INTO processed_webhooks (webhook_id, topic, shop_domain, received_at, expires_at) " +
          "VALUES (?, ?, ?, ?, ?)",
      )
      .bind(normalizedWebhookId, normalizedTopic, normalizedShop, nowMs, expiresAt)
      .run();

    const changed = Number(res?.meta?.changes ?? 0);
    return {
      claimed: changed === 1,
      duplicate: changed !== 1,
    };
  }

  /**
   * Preload a single shop's state from D1 into a fresh, request-scoped
   * synchronous store mirror compatible with packages/core/engine.mjs.
   * Call flush() before returning the Response to persist all dirty writes.
   *
   * @param {string | null} shopDomain
   * @param {{
   *   skipSecretDecrypt?: boolean,
   *   scope?: string,
   *   targetPlanId?: string | null,
   *   targetSnapshotId?: string | null,
   *   targetReceiptId?: string | null,
   *   listLimit?: number,
   * }} [opts]
   */
  async function hydrateShopCache(shopDomain, opts = {}) {
    const skipSecretDecrypt = Boolean(opts?.skipSecretDecrypt);
    const scope = typeof opts?.scope === "string" && opts.scope.trim() ? opts.scope.trim() : "full";
    const targetPlanId =
      typeof opts?.targetPlanId === "string" && opts.targetPlanId.trim()
        ? opts.targetPlanId.trim()
        : null;
    const targetSnapshotId =
      typeof opts?.targetSnapshotId === "string" && opts.targetSnapshotId.trim()
        ? opts.targetSnapshotId.trim()
        : null;
    const targetReceiptId =
      typeof opts?.targetReceiptId === "string" && opts.targetReceiptId.trim()
        ? opts.targetReceiptId.trim()
        : null;
    const rawLimit = Number(opts?.listLimit);
    const listLimit =
      Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 1000) : 200;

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
      const querySpecs = [
        {
          kind: "shops",
          stmt: d1Binding.prepare("SELECT data_json FROM shops WHERE shop_domain = ?").bind(normalizedShop),
        },
        {
          kind: "policies",
          stmt: d1Binding.prepare("SELECT data_json FROM policies WHERE shop_domain = ?").bind(normalizedShop),
        },
        {
          kind: "api_tokens",
          stmt: d1Binding.prepare("SELECT data_json FROM api_tokens WHERE shop_domain = ?").bind(normalizedShop),
        },
      ];

      if (scope === "plan_preview") {
        querySpecs.push({
          kind: "snapshots",
          stmt: d1Binding
            .prepare("SELECT data_json FROM snapshots WHERE shop_domain = ? ORDER BY created_at DESC LIMIT ?")
            .bind(normalizedShop, listLimit),
        });
      } else if (scope === "single_plan") {
        if (targetPlanId) {
          querySpecs.push({
            kind: "plans",
            stmt: d1Binding
              .prepare("SELECT data_json FROM plans WHERE plan_id = ? AND shop_domain = ?")
              .bind(targetPlanId, normalizedShop),
          });
        }
        querySpecs.push({
          kind: "snapshots",
          stmt: d1Binding
            .prepare("SELECT data_json FROM snapshots WHERE shop_domain = ? ORDER BY created_at DESC LIMIT ?")
            .bind(normalizedShop, listLimit),
        });
      } else if (scope === "single_snapshot") {
        if (targetSnapshotId) {
          querySpecs.push({
            kind: "snapshots",
            stmt: d1Binding
              .prepare("SELECT data_json FROM snapshots WHERE snapshot_id = ? AND shop_domain = ?")
              .bind(targetSnapshotId, normalizedShop),
          });
        }
      } else if (scope === "single_receipt") {
        if (targetReceiptId) {
          querySpecs.push({
            kind: "receipts",
            stmt: d1Binding
              .prepare("SELECT data_json FROM receipts WHERE receipt_id = ? AND shop_domain = ?")
              .bind(targetReceiptId, normalizedShop),
          });
        }
      } else if (scope !== "webhook_redact" && scope !== "minimal") {
        querySpecs.push(
          {
            kind: "plans",
            stmt: d1Binding
              .prepare("SELECT data_json FROM plans WHERE shop_domain = ? ORDER BY created_at DESC LIMIT ?")
              .bind(normalizedShop, listLimit),
          },
          {
            kind: "snapshots",
            stmt: d1Binding
              .prepare("SELECT data_json FROM snapshots WHERE shop_domain = ? ORDER BY created_at DESC LIMIT ?")
              .bind(normalizedShop, listLimit),
          },
          {
            kind: "receipts",
            stmt: d1Binding
              .prepare("SELECT data_json FROM receipts WHERE shop_domain = ? ORDER BY created_at DESC LIMIT ?")
              .bind(normalizedShop, listLimit),
          },
        );
      }

      const queries = querySpecs.map((spec) => spec.stmt);
      let batchResults;
      if (typeof d1Binding.batch === "function") {
        batchResults = await d1Binding.batch(queries);
      } else {
        batchResults = await Promise.all(queries.map((q) => q.all()));
      }

      for (let i = 0; i < querySpecs.length; i += 1) {
        const spec = querySpecs[i];
        const rows = extractRows(batchResults[i]);
        if (spec.kind === "shops") {
          if (rows[0]) {
            const parsed = parseJsonRow(rows[0]);
            if (parsed) {
              state.shops[normalizedShop] = skipSecretDecrypt
                ? clone(parsed)
                : decryptShopRecord(normalizedShop, parsed, encryptionKey);
            }
          }
        } else if (spec.kind === "policies") {
          if (rows[0]) {
            const parsed = parseJsonRow(rows[0]);
            if (parsed) {
              state.policies[normalizedShop] = parsed;
            }
          }
        } else if (spec.kind === "api_tokens") {
          for (const row of rows) {
            const parsed = parseJsonRow(row);
            if (parsed && parsed.tokenId) {
              state.apiTokens[parsed.tokenId] = parsed;
            }
          }
        } else if (spec.kind === "plans") {
          for (const row of rows) {
            const parsed = parseJsonRow(row);
            if (parsed && parsed.planId) {
              state.plans[parsed.planId] = parsed;
            }
          }
        } else if (spec.kind === "snapshots") {
          for (const row of rows) {
            const parsed = parseJsonRow(row);
            if (parsed && parsed.snapshotId) {
              state.snapshots[parsed.snapshotId] = parsed;
            }
          }
        } else if (spec.kind === "receipts") {
          for (const row of rows) {
            const parsed = parseJsonRow(row);
            if (parsed && parsed.receiptId) {
              state.receipts[parsed.receiptId] = parsed;
            }
          }
        }
      }

      if (scope === "single_snapshot" && targetSnapshotId) {
        const loadedSnapshot = state.snapshots[targetSnapshotId];
        if (loadedSnapshot && typeof loadedSnapshot.planId === "string" && loadedSnapshot.planId.trim()) {
          const planRow = await d1Binding
            .prepare("SELECT data_json FROM plans WHERE plan_id = ? AND shop_domain = ?")
            .bind(loadedSnapshot.planId.trim(), normalizedShop)
            .first();
          const parsedPlan = parseJsonRow(planRow);
          if (parsedPlan && parsedPlan.planId) {
            state.plans[parsedPlan.planId] = parsedPlan;
          }
        }
      }
    }

    const dirtyShops = new Set();
    const dirtyShopPatches = new Map();
    const dirtyPolicies = new Set();
    const dirtyPlans = new Set();
    const dirtySnapshots = new Set();
    const dirtyReceipts = new Set();
    const dirtyTokens = new Set();
    const deletedShops = new Set();
    const lockOwnerId = `req_${randomBytes(12).toString("hex")}`;

    const syncStore = {
      getShop(domainInput) {
        const key = normalizeDomain(domainInput);
        return state.shops[key] ? clone(state.shops[key]) : null;
      },

      updateShopBillingCache(domainInput, billingCache) {
        const domain = normalizeDomain(domainInput);
        if (deletedShops.has(domain)) {
          return null;
        }
        const now = new Date().toISOString();
        const nextBillingCache = billingCache === undefined ? null : clone(billingCache);
        const existing = state.shops[domain];
        if (existing && !existing.uninstalledAt) {
          state.shops[domain] = {
            ...existing,
            billingCache: nextBillingCache,
            updatedAt: now,
          };
        }
        const prevPatch = dirtyShopPatches.get(domain);
        if (prevPatch) {
          prevPatch.fields.billingCache = nextBillingCache;
          prevPatch.fields.updatedAt = now;
        } else {
          dirtyShopPatches.set(domain, {
            mode: "billing_only",
            fields: {
              billingCache: nextBillingCache,
              updatedAt: now,
            },
          });
        }
        dirtyShops.add(domain);
        return state.shops[domain] ? clone(state.shops[domain]) : null;
      },

      upsertShop(shopRecord) {
        if (!shopRecord || typeof shopRecord !== "object") {
          throw new TypeError("upsertShop requires a shopRecord object");
        }
        const domain = normalizeDomain(shopRecord.shopDomain ?? shopRecord.domain);
        if (isBillingOnlyShopPatch(shopRecord)) {
          return syncStore.updateShopBillingCache(domain, shopRecord.billingCache);
        }
        const now = new Date().toISOString();
        const clonedInput = clone(shopRecord);
        const patchFields = {};
        for (const [k, v] of Object.entries(clonedInput)) {
          if (k === "domain") {
            continue;
          }
          patchFields[k] = v;
        }
        patchFields.shopDomain = domain;
        patchFields.updatedAt = now;
        const hasFreshAccessToken =
          typeof clonedInput.accessToken === "string" && clonedInput.accessToken.trim().length > 0;
        if (hasFreshAccessToken) {
          patchFields.uninstalledAt = null;
        }

        const existing = state.shops[domain] ?? {};
        const next = {
          ...existing,
          ...patchFields,
          shopDomain: domain,
          createdAt: existing.createdAt ?? clonedInput.createdAt ?? now,
          updatedAt: now,
        };
        deletedShops.delete(domain);
        state.shops[domain] = next;

        const prevPatch = dirtyShopPatches.get(domain);
        dirtyShopPatches.set(domain, {
          mode: "patch",
          fields: {
            ...(prevPatch?.fields ?? {}),
            ...patchFields,
          },
        });
        dirtyShops.add(domain);
        return clone(next);
      },

      clearShopAccessToken(domainInput) {
        const domain = normalizeDomain(domainInput);
        const now = new Date().toISOString();
        let revokedTokens = 0;

        for (const [tokenId, record] of Object.entries(state.apiTokens)) {
          if (record && record.shopDomain === domain && !record.revokedAt) {
            record.revokedAt = now;
            dirtyTokens.add(tokenId);
            revokedTokens += 1;
          }
        }

        const existing = state.shops[domain];
        if (!existing) {
          return { cleared: false, shopDomain: domain, revokedTokens };
        }
        const clearFields = {
          shopDomain: domain,
          accessToken: null,
          refreshToken: null,
          expiresAt: null,
          refreshTokenExpiresAt: null,
          billingCache: null,
          uninstalledAt: now,
          updatedAt: now,
        };
        state.shops[domain] = {
          ...existing,
          ...clearFields,
        };
        dirtyShopPatches.set(domain, {
          mode: "clear_tokens",
          fields: clearFields,
        });
        dirtyShops.add(domain);
        return { cleared: true, shopDomain: domain, uninstalledAt: now, revokedTokens };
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

      getPlan(planId, shopDomain) {
        if (typeof planId !== "string" || !planId.trim()) {
          return null;
        }
        const record = state.plans[planId];
        if (!record) {
          return null;
        }
        if (shopDomain && String(record.shopDomain || "").toLowerCase() !== normalizeDomain(shopDomain)) {
          return null;
        }
        return clone(record);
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

      getSnapshot(snapshotId, shopDomain) {
        if (typeof snapshotId !== "string" || !snapshotId.trim()) {
          return null;
        }
        const record = state.snapshots[snapshotId];
        if (!record) {
          return null;
        }
        if (shopDomain && String(record.shopDomain || "").toLowerCase() !== normalizeDomain(shopDomain)) {
          return null;
        }
        return clone(record);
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

      getReceipt(receiptId, shopDomain) {
        if (typeof receiptId !== "string" || !receiptId.trim()) {
          return null;
        }
        const record = state.receipts[receiptId];
        if (!record) {
          return null;
        }
        if (shopDomain && String(record.shopDomain || "").toLowerCase() !== normalizeDomain(shopDomain)) {
          return null;
        }
        return clone(record);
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
        dirtyShopPatches.delete(domain);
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

      async claimPlanForCommit(domainInput, planId, opts = {}) {
        const domain = normalizeDomain(domainInput);
        if (typeof planId !== "string" || !planId.trim()) {
          return { claimed: false, reason: "Invalid planId" };
        }
        const mode = opts?.mode === "reject" ? "reject" : "commit";
        const lockKey = `plan_commit:${domain}:${planId}`;
        const nowMs = Date.now();
        const expiresAt = nowMs + EXECUTION_LOCK_TTL_MS;

        await ensureExecutionLocksTable();
        await d1Binding
          .prepare("DELETE FROM execution_locks WHERE lock_key = ? AND expires_at <= ?")
          .bind(lockKey, nowMs)
          .run();

        const insertRes = await d1Binding
          .prepare("INSERT OR IGNORE INTO execution_locks (lock_key, owner_id, expires_at) VALUES (?, ?, ?)")
          .bind(lockKey, lockOwnerId, expiresAt)
          .run();

        if (Number(insertRes?.meta?.changes ?? 0) !== 1) {
          return { claimed: false, reason: "Plan commit is already in progress" };
        }

        const readQueries = [
          d1Binding.prepare("SELECT data_json FROM plans WHERE plan_id = ?").bind(planId),
          d1Binding.prepare("SELECT data_json FROM policies WHERE shop_domain = ?").bind(domain),
        ];
        let readResults;
        if (typeof d1Binding.batch === "function") {
          readResults = await d1Binding.batch(readQueries);
        } else {
          readResults = await Promise.all(readQueries.map((q) => q.all()));
        }
        const freshPlanRows = extractRows(readResults[0]);
        const freshPlanFromDb = freshPlanRows[0] ? parseJsonRow(freshPlanRows[0]) : null;
        const freshPlan =
          freshPlanFromDb ?? (dirtyPlans.has(planId) ? (state.plans[planId] ?? null) : null);
        const freshPolicyRows = extractRows(readResults[1]);
        const freshPolicy = freshPolicyRows[0] ? parseJsonRow(freshPolicyRows[0]) : null;

        if (
          !freshPlan ||
          String(freshPlan.shopDomain || "").toLowerCase() !== domain ||
          TERMINAL_PLAN_STATUSES.has(freshPlan.status) ||
          (freshPlan.status !== "PLANNED" && freshPlan.status !== "PENDING_APPROVAL")
        ) {
          await d1Binding
            .prepare("DELETE FROM execution_locks WHERE lock_key = ? AND owner_id = ?")
            .bind(lockKey, lockOwnerId)
            .run();
          return {
            claimed: false,
            status: !freshPlan ? "NOT_FOUND" : freshPlan.status,
            reason: !freshPlan
              ? "Plan not found in D1"
              : String(freshPlan.shopDomain || "").toLowerCase() !== domain
                ? "Plan does not belong to shop"
                : freshPlan.status === "COMMITTING"
                  ? "Plan commit is already in progress (COMMITTING)"
                  : TERMINAL_PLAN_STATUSES.has(freshPlan.status)
                    ? `Plan is already in terminal status ${freshPlan.status}`
                    : `Plan cannot be claimed from status ${freshPlan.status}`,
          };
        }

        if (mode === "commit") {
          const committingPlan = {
            ...freshPlan,
            status: "COMMITTING",
            preCommitStatus: freshPlan.status,
            committingStartedAt: new Date().toISOString(),
          };
          try {
            await preparePlanUpsert(d1Binding, committingPlan).run();
          } catch (err) {
            await d1Binding
              .prepare("DELETE FROM execution_locks WHERE lock_key = ? AND owner_id = ?")
              .bind(lockKey, lockOwnerId)
              .run();
            throw err;
          }
        }

        state.plans[planId] = freshPlan;
        if (!dirtyPolicies.has(domain)) {
          if (freshPolicy) {
            state.policies[domain] = freshPolicy;
          } else {
            delete state.policies[domain];
          }
        }

        return { claimed: true, lockKey, ownerId: lockOwnerId, expiresAt };
      },

      async releasePlanLock(domainInput, planId) {
        const domain = normalizeDomain(domainInput);
        if (typeof planId !== "string" || !planId.trim()) {
          return { released: false };
        }
        const lockKey = `plan_commit:${domain}:${planId}`;
        try {
          await flush();
        } catch (err) {
          console.error(
            `[shopfoil-d1] flush failed before releasing plan lock ${lockKey}; keeping lock until TTL:`,
            err,
          );
          throw err;
        }
        await ensureExecutionLocksTable();
        await d1Binding
          .prepare("DELETE FROM execution_locks WHERE lock_key = ? AND owner_id = ?")
          .bind(lockKey, lockOwnerId)
          .run();
        return { released: true, lockKey };
      },

      async claimSnapshotForRollback(domainInput, snapshotId) {
        const domain = normalizeDomain(domainInput);
        if (typeof snapshotId !== "string" || !snapshotId.trim()) {
          return { claimed: false, reason: "Invalid snapshotId" };
        }
        const lockKey = `snapshot_rollback:${domain}:${snapshotId}`;
        const nowMs = Date.now();
        const expiresAt = nowMs + EXECUTION_LOCK_TTL_MS;

        await ensureExecutionLocksTable();
        await d1Binding
          .prepare("DELETE FROM execution_locks WHERE lock_key = ? AND expires_at <= ?")
          .bind(lockKey, nowMs)
          .run();

        const insertRes = await d1Binding
          .prepare("INSERT OR IGNORE INTO execution_locks (lock_key, owner_id, expires_at) VALUES (?, ?, ?)")
          .bind(lockKey, lockOwnerId, expiresAt)
          .run();

        if (Number(insertRes?.meta?.changes ?? 0) !== 1) {
          return { claimed: false, reason: "Snapshot rollback is already in progress" };
        }

        const freshRow = await d1Binding
          .prepare("SELECT data_json FROM snapshots WHERE snapshot_id = ?")
          .bind(snapshotId)
          .first();
        const freshSnapshotFromDb = parseJsonRow(freshRow);
        const freshSnapshot =
          freshSnapshotFromDb ??
          (dirtySnapshots.has(snapshotId) ? (state.snapshots[snapshotId] ?? null) : null);
        if (
          !freshSnapshot ||
          String(freshSnapshot.shopDomain || "").toLowerCase() !== domain ||
          freshSnapshot.status === "COMMITTING" ||
          freshSnapshot.status === "ROLLED_BACK" ||
          Boolean(freshSnapshot.rolledBackAt)
        ) {
          await d1Binding
            .prepare("DELETE FROM execution_locks WHERE lock_key = ? AND owner_id = ?")
            .bind(lockKey, lockOwnerId)
            .run();
          if (
            freshSnapshot &&
            String(freshSnapshot.shopDomain || "").toLowerCase() === domain &&
            freshSnapshot.status === "COMMITTING"
          ) {
            return {
              claimed: false,
              status: "COMMIT_IN_PROGRESS",
              reason: "Commit is still in progress for this snapshot",
            };
          }
          return {
            claimed: false,
            status: !freshSnapshot ? "NOT_FOUND" : freshSnapshot.status || "ROLLED_BACK",
            reason: !freshSnapshot
              ? "Snapshot not found in D1"
              : String(freshSnapshot.shopDomain || "").toLowerCase() !== domain
                ? "Snapshot does not belong to shop"
                : "Snapshot has already been rolled back",
          };
        }

        state.snapshots[snapshotId] = freshSnapshot;

        return { claimed: true, lockKey, ownerId: lockOwnerId, expiresAt };
      },

      async releaseSnapshotLock(domainInput, snapshotId) {
        const domain = normalizeDomain(domainInput);
        if (typeof snapshotId !== "string" || !snapshotId.trim()) {
          return { released: false };
        }
        const lockKey = `snapshot_rollback:${domain}:${snapshotId}`;
        try {
          await flush();
        } catch (err) {
          console.error(
            `[shopfoil-d1] flush failed before releasing snapshot lock ${lockKey}; keeping lock until TTL:`,
            err,
          );
          throw err;
        }
        await ensureExecutionLocksTable();
        await d1Binding
          .prepare("DELETE FROM execution_locks WHERE lock_key = ? AND owner_id = ?")
          .bind(lockKey, lockOwnerId)
          .run();
        return { released: true, lockKey };
      },

      async persistSnapshotImmediately(snapshotRecord) {
        if (
          !snapshotRecord ||
          typeof snapshotRecord !== "object" ||
          typeof snapshotRecord.snapshotId !== "string" ||
          !snapshotRecord.snapshotId.trim()
        ) {
          throw new TypeError(
            "persistSnapshotImmediately requires a snapshotRecord with a non-empty snapshotId",
          );
        }
        const record = clone(snapshotRecord);
        if (record.shopDomain) {
          record.shopDomain = normalizeDomain(record.shopDomain);
        }
        state.snapshots[record.snapshotId] = record;
        await prepareSnapshotUpsert(d1Binding, record).run();
        dirtySnapshots.delete(record.snapshotId);
        return clone(record);
      },

      claimWebhookDelivery,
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

      if (deletedShops.size > 0) {
        await ensureExecutionLocksTable();
        await ensureOAuthStatesTable();
        await ensureProcessedWebhooksTable();
      }
      for (const domain of deletedShops) {
        statements.push(...prepareDeleteShopStatements(d1Binding, domain));
      }

      for (const domain of dirtyShops) {
        if (deletedShops.has(domain)) {
          continue;
        }
        const patch = dirtyShopPatches.get(domain);
        const freshRow = await d1Binding
          .prepare("SELECT data_json FROM shops WHERE shop_domain = ?")
          .bind(domain)
          .first();
        const freshRaw = parseJsonRow(freshRow);

        if (patch && patch.mode === "billing_only") {
          if (!freshRaw || freshRaw.uninstalledAt) {
            continue;
          }
          const merged = {
            ...freshRaw,
            shopDomain: domain,
            billingCache: clone(patch.fields.billingCache),
            updatedAt: patch.fields.updatedAt || new Date().toISOString(),
          };
          statements.push(prepareShopUpsert(d1Binding, domain, merged, encryptionKey));
          continue;
        }

        if (patch && patch.mode === "clear_tokens") {
          if (!freshRaw) {
            continue;
          }
          const merged = {
            ...freshRaw,
            ...clone(patch.fields),
            shopDomain: domain,
          };
          statements.push(prepareShopUpsert(d1Binding, domain, merged, encryptionKey));
          continue;
        }

        if (patch && patch.mode === "patch") {
          const now = patch.fields.updatedAt || new Date().toISOString();
          const base = freshRaw ?? {};
          const merged = {
            ...base,
            ...clone(patch.fields),
            shopDomain: domain,
            createdAt: base.createdAt ?? patch.fields.createdAt ?? now,
            updatedAt: now,
          };
          statements.push(prepareShopUpsert(d1Binding, domain, merged, encryptionKey));
          continue;
        }

        const record = state.shops[domain];
        if (record) {
          statements.push(prepareShopUpsert(d1Binding, domain, record, encryptionKey));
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

      if (statements.length > 0) {
        await runBatch(d1Binding, statements);
      }

      deletedShops.clear();
      dirtyShops.clear();
      dirtyShopPatches.clear();
      dirtyPolicies.clear();
      dirtyPlans.clear();
      dirtySnapshots.clear();
      dirtyReceipts.clear();
      dirtyTokens.clear();

      return { flushedStatements: statements.length, deletedShops: flushedDeletedShops };
    }

    function syncShopCache(shopRecord) {
      if (!shopRecord || typeof shopRecord !== "object") {
        return;
      }
      const domain = normalizeDomain(shopRecord.shopDomain ?? shopRecord.domain);
      state.shops[domain] = clone(shopRecord);
    }

    return {
      store: syncStore,
      hydratedShopDomain: normalizedShop,
      hasDirtyWrites,
      syncShopCache,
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
    updateShopBillingCache,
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
    claimWebhookDelivery,
    acquireLock,
    releaseLock,
    hydrateShopCache,
  };
}
