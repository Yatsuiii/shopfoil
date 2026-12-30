import { canonicalStringify, sha256Hex } from "./canonical.mjs";

function roundPct(value) {
  return Number(value.toFixed(4));
}

function normalizeChange(change) {
  if (!change || typeof change !== "object" || Array.isArray(change)) {
    throw new TypeError("Each diff change entry must be a plain object");
  }

  const normalized = {
    ...change,
    entityType: change.entityType,
    entityId: change.entityId,
    label: change.label ?? String(change.entityId ?? ""),
    tags: Array.isArray(change.tags) ? [...change.tags] : [],
    collectionHandles: Array.isArray(change.collectionHandles) ? [...change.collectionHandles] : [],
    field: change.field,
    before: change.before,
    after: change.after,
  };

  if (change.field === "priceCents" || change.field === "price") {
    if (
      typeof change.before === "number" &&
      Number.isFinite(change.before) &&
      change.before > 0 &&
      typeof change.after === "number" &&
      Number.isFinite(change.after)
    ) {
      normalized.priceDeltaPct = roundPct(((change.after - change.before) / change.before) * 100);
    }
  }

  if (
    change.entityType === "discount" ||
    change.field === "discountPct" ||
    change.field === "percentage"
  ) {
    if (typeof change.discountPct === "number" && Number.isFinite(change.discountPct)) {
      normalized.discountPct = roundPct(change.discountPct);
    } else if (
      (change.field === "discountPct" || change.field === "percentage") &&
      typeof change.after === "number" &&
      Number.isFinite(change.after)
    ) {
      normalized.discountPct = roundPct(change.after);
    } else if (change.after && typeof change.after === "object") {
      const candidate =
        change.after.discountPct ?? change.after.percentage ?? change.after.value;
      if (typeof candidate === "number" && Number.isFinite(candidate)) {
        normalized.discountPct = roundPct(candidate);
      }
    }
  }

  return normalized;
}

/**
 * Build a deterministic, content-hashed diff object from normalized change entries.
 * Preserves adapter metadata fields while normalizing tags, collections, and delta metrics.
 *
 * @param {{ operation: string, shopDomain: string, changes: Array<Record<string, unknown>> }} params
 */
export function buildDiff({ operation, shopDomain, changes }) {
  if (typeof operation !== "string" || !operation.trim()) {
    throw new TypeError("buildDiff requires a non-empty operation string");
  }
  if (typeof shopDomain !== "string" || !shopDomain.trim()) {
    throw new TypeError("buildDiff requires a non-empty shopDomain string");
  }
  if (!Array.isArray(changes)) {
    throw new TypeError("buildDiff requires a changes array");
  }

  const normalizedChanges = changes.map(normalizeChange);
  const diffBody = {
    operation: operation.trim(),
    shopDomain: shopDomain.trim(),
    entityCount: normalizedChanges.length,
    changes: normalizedChanges,
  };
  const diffHash = sha256Hex(canonicalStringify(diffBody));

  return {
    ...diffBody,
    diffHash,
  };
}
