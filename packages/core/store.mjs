import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { sha256Hex } from "./canonical.mjs";
import { normalizePolicy } from "./policy.mjs";

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function emptyState() {
  return {
    version: 1,
    shops: {},
    policies: {},
    plans: {},
    snapshots: {},
    receipts: {},
    apiTokens: {},
  };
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

function normalizeDomain(shopDomain) {
  if (typeof shopDomain !== "string" || !shopDomain.trim()) {
    throw new TypeError("shopDomain must be a non-empty string");
  }
  return shopDomain.trim().toLowerCase();
}

/**
 * Create an in-memory store with optional atomic JSON file persistence.
 *
 * @param {{ persistPath?: string }} [options]
 */
export function createMemoryStore({ persistPath } = {}) {
  let state = emptyState();
  const planLocks = new Set();
  const snapshotLocks = new Set();

  if (persistPath && existsSync(persistPath)) {
    const raw = readFileSync(persistPath, "utf8");
    if (raw.trim()) {
      const parsed = JSON.parse(raw);
      state = {
        ...emptyState(),
        ...parsed,
        shops: parsed.shops ?? {},
        policies: parsed.policies ?? {},
        plans: parsed.plans ?? {},
        snapshots: parsed.snapshots ?? {},
        receipts: parsed.receipts ?? {},
        apiTokens: parsed.apiTokens ?? {},
      };
    }
  }

  function persist() {
    if (!persistPath) {
      return;
    }
    const dir = dirname(persistPath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = `${persistPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    try {
      writeFileSync(tmpPath, serialized, "utf8");
      renameSync(tmpPath, persistPath);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) {
          unlinkSync(tmpPath);
        }
      } catch {
        // Ignore cleanup failure when surfacing original write error.
      }
      throw err;
    }
  }

  return {
    getShop(shopDomain) {
      const key = normalizeDomain(shopDomain);
      return state.shops[key] ? clone(state.shops[key]) : null;
    },

    upsertShop(shopRecord) {
      if (!shopRecord || typeof shopRecord !== "object") {
        throw new TypeError("upsertShop requires a shopRecord object");
      }
      const domain = normalizeDomain(shopRecord.shopDomain ?? shopRecord.domain);
      const now = new Date().toISOString();
      const existing = state.shops[domain] ?? {};
      const hasNewAccessToken =
        typeof shopRecord.accessToken === "string" && shopRecord.accessToken.trim().length > 0;
      const next = {
        ...existing,
        ...clone(shopRecord),
        shopDomain: domain,
        ...(hasNewAccessToken ? { uninstalledAt: null } : {}),
        createdAt: existing.createdAt ?? shopRecord.createdAt ?? now,
        updatedAt: now,
      };
      state.shops[domain] = next;
      persist();
      return clone(next);
    },

    clearShopAccessToken(shopDomain) {
      const domain = normalizeDomain(shopDomain);
      const existing = state.shops[domain];
      const now = new Date().toISOString();
      let revokedTokensCount = 0;
      for (const record of Object.values(state.apiTokens)) {
        if (record.shopDomain === domain && !record.revokedAt) {
          record.revokedAt = now;
          revokedTokensCount += 1;
        }
      }
      if (!existing) {
        if (revokedTokensCount > 0) {
          persist();
        }
        return { cleared: false, shopDomain: domain, revokedTokensCount };
      }
      state.shops[domain] = {
        ...existing,
        accessToken: null,
        refreshToken: null,
        expiresAt: null,
        refreshTokenExpiresAt: null,
        billingCache: null,
        uninstalledAt: now,
        updatedAt: now,
      };
      persist();
      return { cleared: true, shopDomain: domain, uninstalledAt: now, revokedTokensCount };
    },

    getPolicy(shopDomain) {
      const key = normalizeDomain(shopDomain);
      return state.policies[key] ? clone(state.policies[key]) : null;
    },

    setPolicy(shopDomain, policy) {
      const key = normalizeDomain(shopDomain);
      const normalized = normalizePolicy(policy);
      state.policies[key] = normalized;
      persist();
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
      persist();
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
      if (shopDomain !== undefined && shopDomain !== null && String(shopDomain).trim() !== "") {
        if (record.shopDomain !== normalizeDomain(shopDomain)) {
          return null;
        }
      }
      return clone(record);
    },

    claimPlanForCommit(shopDomain, planId) {
      const domain = normalizeDomain(shopDomain);
      const plan = state.plans[planId];
      if (!plan || plan.shopDomain !== domain) {
        return { claimed: false, status: "NOT_FOUND" };
      }
      if (plan.status === "COMMITTED" || plan.status === "COMMITTED_WITH_DRIFT") {
        return { claimed: false, status: plan.status };
      }
      if (planLocks.has(planId)) {
        return { claimed: false, status: "IN_PROGRESS" };
      }
      planLocks.add(planId);
      return { claimed: true, status: plan.status };
    },

    releasePlanLock(shopDomain, planId) {
      normalizeDomain(shopDomain);
      planLocks.delete(planId);
      return { released: true };
    },

    listPlans(shopDomain) {
      const filterDomain = shopDomain ? normalizeDomain(shopDomain) : null;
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
      persist();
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
      if (shopDomain !== undefined && shopDomain !== null && String(shopDomain).trim() !== "") {
        if (record.shopDomain !== normalizeDomain(shopDomain)) {
          return null;
        }
      }
      return clone(record);
    },

    claimSnapshotForRollback(shopDomain, snapshotId) {
      const domain = normalizeDomain(shopDomain);
      const snapshot = state.snapshots[snapshotId];
      if (!snapshot || snapshot.shopDomain !== domain) {
        return { claimed: false, status: "NOT_FOUND" };
      }
      if (snapshot.status === "ROLLED_BACK") {
        return { claimed: false, status: "ROLLED_BACK" };
      }
      if (snapshotLocks.has(snapshotId)) {
        return { claimed: false, status: "IN_PROGRESS" };
      }
      snapshotLocks.add(snapshotId);
      return { claimed: true, status: snapshot.status };
    },

    releaseSnapshotLock(shopDomain, snapshotId) {
      normalizeDomain(shopDomain);
      snapshotLocks.delete(snapshotId);
      return { released: true };
    },

    listSnapshots(shopDomain) {
      const filterDomain = shopDomain ? normalizeDomain(shopDomain) : null;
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
      persist();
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
      if (shopDomain !== undefined && shopDomain !== null && String(shopDomain).trim() !== "") {
        if (record.shopDomain !== normalizeDomain(shopDomain)) {
          return null;
        }
      }
      return clone(record);
    },

    listReceipts(shopDomain) {
      const filterDomain = shopDomain ? normalizeDomain(shopDomain) : null;
      const results = [];
      for (const receiptRecord of Object.values(state.receipts)) {
        if (!filterDomain || receiptRecord.shopDomain === filterDomain) {
          results.push(clone(receiptRecord));
        }
      }
      return sortNewestFirst(results);
    },

    createApiToken(shopDomain, label = "default") {
      const domain = normalizeDomain(shopDomain);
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
      persist();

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
        const storedBuf = Buffer.from(record.tokenHash, "utf8");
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

    listApiTokens(shopDomain) {
      const filterDomain = shopDomain ? normalizeDomain(shopDomain) : null;
      const results = [];
      for (const record of Object.values(state.apiTokens)) {
        if (!filterDomain || record.shopDomain === filterDomain) {
          results.push({
            tokenId: record.tokenId,
            shopDomain: record.shopDomain,
            label: record.label,
            prefix: record.prefix,
            createdAt: record.createdAt,
            revokedAt: record.revokedAt,
            active: record.revokedAt === null,
          });
        }
      }
      return sortNewestFirst(results);
    },

    revokeApiToken(shopDomain, tokenId) {
      const domain = normalizeDomain(shopDomain);
      const record = state.apiTokens[tokenId];
      if (!record || record.shopDomain !== domain) {
        return { revoked: false, tokenId, reason: "API token not found for shop" };
      }
      if (record.revokedAt) {
        return { revoked: false, tokenId, alreadyRevoked: true, revokedAt: record.revokedAt };
      }
      record.revokedAt = new Date().toISOString();
      persist();
      return { revoked: true, tokenId, revokedAt: record.revokedAt };
    },

    deleteShopData(shopDomain) {
      const domain = normalizeDomain(shopDomain);
      delete state.shops[domain];
      delete state.policies[domain];
      for (const [id, item] of Object.entries(state.plans)) {
        if (item.shopDomain === domain) delete state.plans[id];
      }
      for (const [id, item] of Object.entries(state.snapshots)) {
        if (item.shopDomain === domain) delete state.snapshots[id];
      }
      for (const [id, item] of Object.entries(state.receipts)) {
        if (item.shopDomain === domain) delete state.receipts[id];
      }
      for (const [id, item] of Object.entries(state.apiTokens)) {
        if (item.shopDomain === domain) delete state.apiTokens[id];
      }
      persist();
      return { deleted: true, shopDomain: domain };
    },
  };
}
