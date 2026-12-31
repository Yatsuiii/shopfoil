export const DEFAULT_POLICY = Object.freeze({
  maxPriceDropPct: 20,
  maxPriceIncreasePct: 100,
  minPriceCents: 100,
  maxEntitiesPerBatch: 50,
  maxDiscountPct: 30,
  approvalThresholdEntities: 10,
  approvalPriceDropPct: 10,
  protectedTags: Object.freeze(["vip-locked", "map-enforced", "do-not-discount"]),
  protectedCollectionHandles: Object.freeze(["flagship-locked"]),
  allowArchivedDeletion: false,
  requireHumanApprovalAllWrites: false,
});

const NUMERIC_POLICY_SPECS = Object.freeze({
  maxPriceDropPct: { min: 0, max: 100, integer: false },
  maxPriceIncreasePct: { min: 0, max: Infinity, integer: false },
  minPriceCents: { min: 0, max: Infinity, integer: true },
  maxEntitiesPerBatch: { min: 1, max: Infinity, integer: true },
  maxDiscountPct: { min: 0, max: 100, integer: false },
  approvalThresholdEntities: { min: 0, max: Infinity, integer: true },
  approvalPriceDropPct: { min: 0, max: 100, integer: false },
});

const NUMERIC_FIELD_SUFFIXES = [
  "Cents",
  "Pct",
  "Amount",
  "Quantity",
  "Price",
  "Discount",
  "Percentage",
];

const NULLABLE_NUMERIC_FIELDS = new Set(["compareAtPriceCents"]);

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function roundPct(value) {
  return Number(value.toFixed(4));
}

function cleanPctForCompare(value) {
  return Number(value.toFixed(6));
}

function countUniqueEntities(changes) {
  const uniqueIds = new Set();
  for (let i = 0; i < changes.length; i += 1) {
    const ch = changes[i];
    if (ch && typeof ch === "object" && typeof ch.entityId === "string" && ch.entityId.trim()) {
      uniqueIds.add(ch.entityId.trim());
    } else {
      uniqueIds.add(`__row_${i}`);
    }
  }
  return uniqueIds.size;
}

function normalizeStringList(value, fieldName) {
  if (!Array.isArray(value)) {
    throw new TypeError(`Policy field '${fieldName}' must be an array of strings`);
  }
  const seen = new Set();
  const result = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new TypeError(`Policy field '${fieldName}' must contain only strings`);
    }
    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(trimmed);
    }
  }
  return result;
}

function validateNumericPolicyValue(key, value) {
  const spec = NUMERIC_POLICY_SPECS[key];
  if (!isFiniteNumber(value)) {
    return `Policy field '${key}' must be a finite number`;
  }
  if (value < spec.min || value > spec.max) {
    return `Policy field '${key}' must be between ${spec.min} and ${spec.max}`;
  }
  if (spec.integer && !Number.isInteger(value)) {
    return `Policy field '${key}' must be an integer`;
  }
  return null;
}

/**
 * Validate and normalize a full or partial store guardrail policy.
 * Unknown keys are ignored so stored metadata fields do not break updates.
 *
 * @param {Record<string, unknown>} [partial]
 */
export function normalizePolicy(partial = {}) {
  if (partial !== null && partial !== undefined && (typeof partial !== "object" || Array.isArray(partial))) {
    throw new TypeError("Policy must be a plain object");
  }
  const input = partial ?? {};

  const normalized = {
    maxPriceDropPct: DEFAULT_POLICY.maxPriceDropPct,
    maxPriceIncreasePct: DEFAULT_POLICY.maxPriceIncreasePct,
    minPriceCents: DEFAULT_POLICY.minPriceCents,
    maxEntitiesPerBatch: DEFAULT_POLICY.maxEntitiesPerBatch,
    maxDiscountPct: DEFAULT_POLICY.maxDiscountPct,
    approvalThresholdEntities: DEFAULT_POLICY.approvalThresholdEntities,
    approvalPriceDropPct: DEFAULT_POLICY.approvalPriceDropPct,
    protectedTags: [...DEFAULT_POLICY.protectedTags],
    protectedCollectionHandles: [...DEFAULT_POLICY.protectedCollectionHandles],
    allowArchivedDeletion: DEFAULT_POLICY.allowArchivedDeletion,
    requireHumanApprovalAllWrites: DEFAULT_POLICY.requireHumanApprovalAllWrites,
  };

  for (const key of Object.keys(NUMERIC_POLICY_SPECS)) {
    if (Object.prototype.hasOwnProperty.call(input, key)) {
      const err = validateNumericPolicyValue(key, input[key]);
      if (err) {
        throw new RangeError(err);
      }
      normalized[key] = input[key];
    }
  }

  if (Object.prototype.hasOwnProperty.call(input, "protectedTags")) {
    normalized.protectedTags = normalizeStringList(input.protectedTags, "protectedTags");
  }

  if (Object.prototype.hasOwnProperty.call(input, "protectedCollectionHandles")) {
    normalized.protectedCollectionHandles = normalizeStringList(
      input.protectedCollectionHandles,
      "protectedCollectionHandles",
    );
  }

  if (Object.prototype.hasOwnProperty.call(input, "allowArchivedDeletion")) {
    if (typeof input.allowArchivedDeletion !== "boolean") {
      throw new TypeError("Policy field 'allowArchivedDeletion' must be a boolean");
    }
    normalized.allowArchivedDeletion = input.allowArchivedDeletion;
  }

  if (Object.prototype.hasOwnProperty.call(input, "requireHumanApprovalAllWrites")) {
    if (typeof input.requireHumanApprovalAllWrites !== "boolean") {
      throw new TypeError("Policy field 'requireHumanApprovalAllWrites' must be a boolean");
    }
    normalized.requireHumanApprovalAllWrites = input.requireHumanApprovalAllWrites;
  }

  return normalized;
}

function isNumericLookingField(field) {
  if (typeof field !== "string" || !field) {
    return false;
  }
  if (field.startsWith("metafield:")) {
    return false;
  }
  const lower = field.toLowerCase();
  if (lower === "price" || lower === "discount" || lower === "percentage") {
    return true;
  }
  return NUMERIC_FIELD_SUFFIXES.some((suffix) => field.endsWith(suffix));
}

function lookupRollingBaseline(rollingBaselines, entityId) {
  if (!rollingBaselines || !entityId) {
    return null;
  }
  if (rollingBaselines instanceof Map) {
    return rollingBaselines.get(entityId) ?? null;
  }
  if (
    typeof rollingBaselines === "object" &&
    Object.prototype.hasOwnProperty.call(rollingBaselines, entityId)
  ) {
    return rollingBaselines[entityId] ?? null;
  }
  return null;
}

function extractDiscountPct(change) {
  if (Object.prototype.hasOwnProperty.call(change, "discountPct")) {
    return { present: true, value: change.discountPct };
  }
  if (change.field === "discountPct" || change.field === "percentage") {
    return { present: true, value: change.after };
  }
  if (change.entityType === "discount") {
    if (typeof change.after === "number") {
      return { present: true, value: change.after };
    }
    if (change.after && typeof change.after === "object") {
      if (Object.prototype.hasOwnProperty.call(change.after, "discountPct")) {
        return { present: true, value: change.after.discountPct };
      }
      if (Object.prototype.hasOwnProperty.call(change.after, "percentage")) {
        return { present: true, value: change.after.percentage };
      }
      if (Object.prototype.hasOwnProperty.call(change.after, "value")) {
        return { present: true, value: change.after.value };
      }
    }
    if (change.field === "discount" || change.field === "value") {
      return { present: true, value: change.after };
    }
  }
  return { present: false, value: undefined };
}

function makeViolation(code, severity, entityId, message, field, before, after) {
  return {
    code,
    severity,
    entityId: entityId ?? null,
    message,
    field: field ?? null,
    before: before === undefined ? null : before,
    after: after === undefined ? null : after,
  };
}

/**
 * Evaluate a normalized diff against a store guardrail policy.
 * Always fails closed (DENY) on missing, NaN, negative, or malformed numeric fields
 * and on malformed policy or diff objects.
 *
 * @param {Record<string, unknown>} policy
 * @param {{ operation?: string, changes?: Array<Record<string, unknown>> }} diff
 * @param {{ rollingBaselines?: Record<string, { baselinePriceCents: number, since?: string } | number> | Map<string, { baselinePriceCents: number, since?: string } | number> }} [options]
 */
export function evaluatePolicy(policy, diff, options = {}) {
  const rollingBaselines = options?.rollingBaselines ?? null;
  const violations = [];
  let maxPriceDropPctObserved = 0;
  let maxDiscountPctObserved = 0;
  let protectedHits = 0;

  let effectivePolicy;
  try {
    if (policy === null || policy === undefined || typeof policy !== "object" || Array.isArray(policy)) {
      throw new TypeError("Policy must be a non-null object");
    }
    effectivePolicy = normalizePolicy(policy);
  } catch (err) {
    violations.push(
      makeViolation(
        "INVALID_POLICY",
        "DENY",
        null,
        `Invalid store guardrail policy: ${err.message}`,
        "policy",
        null,
        null,
      ),
    );
    return {
      decision: "DENY",
      violations,
      summary: {
        entityCount: Array.isArray(diff?.changes) ? diff.changes.length : 0,
        maxPriceDropPctObserved: 0,
        maxDiscountPctObserved: 0,
        protectedHits: 0,
      },
    };
  }

  if (!diff || typeof diff !== "object" || !Array.isArray(diff.changes)) {
    violations.push(
      makeViolation(
        "INVALID_DIFF",
        "DENY",
        null,
        "Diff must be an object containing a changes array",
        "diff",
        null,
        null,
      ),
    );
    return {
      decision: "DENY",
      violations,
      summary: {
        entityCount: 0,
        maxPriceDropPctObserved: 0,
        maxDiscountPctObserved: 0,
        protectedHits: 0,
      },
    };
  }

  const changes = diff.changes;
  const uniqueEntityCount = countUniqueEntities(changes);
  const protectedTagSet = new Set(effectivePolicy.protectedTags.map((t) => t.toLowerCase()));
  const protectedCollectionSet = new Set(
    effectivePolicy.protectedCollectionHandles.map((h) => h.toLowerCase()),
  );

  if (uniqueEntityCount > effectivePolicy.maxEntitiesPerBatch) {
    violations.push(
      makeViolation(
        "BATCH_EXCEEDS_MAX_ENTITIES",
        "DENY",
        null,
        `Batch modifies ${uniqueEntityCount} entities, exceeding hard limit of ${effectivePolicy.maxEntitiesPerBatch}`,
        "batchSize",
        0,
        uniqueEntityCount,
      ),
    );
  } else if (uniqueEntityCount > effectivePolicy.approvalThresholdEntities) {
    violations.push(
      makeViolation(
        "BATCH_EXCEEDS_APPROVAL_THRESHOLD",
        "NEEDS_APPROVAL",
        null,
        `Batch modifies ${uniqueEntityCount} entities, exceeding human approval threshold of ${effectivePolicy.approvalThresholdEntities}`,
        "batchSize",
        0,
        uniqueEntityCount,
      ),
    );
  }

  const diffOpUpper = typeof diff.operation === "string" ? diff.operation.toUpperCase() : "";

  for (const change of changes) {
    if (!change || typeof change !== "object") {
      violations.push(
        makeViolation(
          "MALFORMED_CHANGE",
          "DENY",
          null,
          "Change entry must be a non-null object",
          null,
          null,
          change,
        ),
      );
      continue;
    }

    const entityId = change.entityId ?? null;
    const field = change.field ?? null;

    // 1. Protected tags and protected collections
    const matchedTags = Array.isArray(change.tags)
      ? change.tags.filter((t) => typeof t === "string" && protectedTagSet.has(t.trim().toLowerCase()))
      : [];
    const matchedCollections = Array.isArray(change.collectionHandles)
      ? change.collectionHandles.filter(
          (h) => typeof h === "string" && protectedCollectionSet.has(h.trim().toLowerCase()),
        )
      : [];

    if (matchedTags.length > 0 || matchedCollections.length > 0) {
      protectedHits += 1;
      const reasons = [];
      if (matchedTags.length > 0) {
        reasons.push(`protected tag(s): ${matchedTags.join(", ")}`);
      }
      if (matchedCollections.length > 0) {
        reasons.push(`protected collection(s): ${matchedCollections.join(", ")}`);
      }
      violations.push(
        makeViolation(
          "PROTECTED_ENTITY_BLOCKED",
          "DENY",
          entityId,
          `Entity '${change.label || entityId || "unknown"}' is blocked by ${reasons.join(" and ")}`,
          field,
          change.before,
          change.after,
        ),
      );
    }

    // 2. Archived / Deletion protection
    if (!effectivePolicy.allowArchivedDeletion) {
      const afterUpper = typeof change.after === "string" ? change.after.trim().toUpperCase() : "";
      const isStatusArchiveOrDelete =
        field === "status" && (afterUpper === "ARCHIVED" || afterUpper === "DELETE" || afterUpper === "DELETED");
      const isDeleteOp = diffOpUpper.includes("DELETE") || afterUpper === "DELETE";
      if (isStatusArchiveOrDelete || isDeleteOp) {
        violations.push(
          makeViolation(
            "ARCHIVED_DELETION_BLOCKED",
            "DENY",
            entityId,
            `Archiving or deleting '${change.label || entityId || "entity"}' is blocked by store policy`,
            field || "status",
            change.before,
            change.after,
          ),
        );
      }
    }

    // 3. Fail closed on non-finite numeric values anywhere in before/after/priceDeltaPct
    if (typeof change.before === "number" && !Number.isFinite(change.before)) {
      violations.push(
        makeViolation(
          "MALFORMED_NUMERIC_FIELD",
          "DENY",
          entityId,
          `Non-finite 'before' numeric value on field '${field}'`,
          field,
          change.before,
          change.after,
        ),
      );
      continue;
    }
    if (typeof change.after === "number" && !Number.isFinite(change.after)) {
      violations.push(
        makeViolation(
          "MALFORMED_NUMERIC_FIELD",
          "DENY",
          entityId,
          `Non-finite 'after' numeric value on field '${field}'`,
          field,
          change.before,
          change.after,
        ),
      );
      continue;
    }
    if (
      Object.prototype.hasOwnProperty.call(change, "priceDeltaPct") &&
      change.priceDeltaPct !== undefined &&
      !isFiniteNumber(change.priceDeltaPct)
    ) {
      violations.push(
        makeViolation(
          "MALFORMED_NUMERIC_FIELD",
          "DENY",
          entityId,
          `Malformed priceDeltaPct value on '${change.label || entityId || "entity"}'`,
          "priceDeltaPct",
          change.before,
          change.priceDeltaPct,
        ),
      );
    }

    // 4. Price rules (fail closed on missing, NaN, negative, or non-numeric prices)
    if (field === "priceCents" || field === "price") {
      const scale = field === "price" ? 100 : 1;
      const beforeRaw = change.before;
      const afterRaw = change.after;

      if (!isFiniteNumber(afterRaw)) {
        violations.push(
          makeViolation(
            "MALFORMED_NUMERIC_FIELD",
            "DENY",
            entityId,
            `Missing or non-numeric target price on '${change.label || entityId || "variant"}'`,
            field,
            beforeRaw,
            afterRaw,
          ),
        );
        continue;
      }

      const afterCents = afterRaw * scale;
      if (afterCents < effectivePolicy.minPriceCents || afterCents < 0) {
        violations.push(
          makeViolation(
            "PRICE_BELOW_MIN_FLOOR",
            "DENY",
            entityId,
            `Target price ${afterCents} cents is below minimum floor of ${effectivePolicy.minPriceCents} cents`,
            field,
            beforeRaw,
            afterRaw,
          ),
        );
      }

      if (!isFiniteNumber(beforeRaw) || beforeRaw < 0) {
        violations.push(
          makeViolation(
            "MALFORMED_NUMERIC_FIELD",
            "DENY",
            entityId,
            `Missing, negative, or non-numeric baseline price on '${change.label || entityId || "variant"}'`,
            field,
            beforeRaw,
            afterRaw,
          ),
        );
        continue;
      }

      const beforeCents = beforeRaw * scale;
      if (beforeCents === 0) {
        if (afterCents > 0) {
          violations.push(
            makeViolation(
              "PRICE_INCREASE_EXCEEDS_MAX",
              "DENY",
              entityId,
              `Cannot safely evaluate percentage increase from baseline price of 0 cents`,
              field,
              beforeRaw,
              afterRaw,
            ),
          );
        }
      } else {
        const deltaPct = ((afterCents - beforeCents) / beforeCents) * 100;
        if (deltaPct < 0) {
          const dropPct = Math.abs(deltaPct);
          const compareDrop = cleanPctForCompare(dropPct);
          const roundedDrop = roundPct(dropPct);
          if (roundedDrop > maxPriceDropPctObserved) {
            maxPriceDropPctObserved = roundedDrop;
          }
          if (compareDrop > effectivePolicy.maxPriceDropPct) {
            violations.push(
              makeViolation(
                "PRICE_DROP_EXCEEDS_MAX",
                "DENY",
                entityId,
                `Price drop of ${roundedDrop}% exceeds hard limit of ${effectivePolicy.maxPriceDropPct}%`,
                field,
                beforeRaw,
                afterRaw,
              ),
            );
          } else if (compareDrop > effectivePolicy.approvalPriceDropPct) {
            violations.push(
              makeViolation(
                "PRICE_DROP_REQUIRES_APPROVAL",
                "NEEDS_APPROVAL",
                entityId,
                `Price drop of ${roundedDrop}% exceeds approval threshold of ${effectivePolicy.approvalPriceDropPct}%`,
                field,
                beforeRaw,
                afterRaw,
              ),
            );
          }

          const baselineEntry = lookupRollingBaseline(rollingBaselines, entityId);
          const baselinePriceCents =
            typeof baselineEntry === "number"
              ? baselineEntry
              : baselineEntry?.baselinePriceCents;
          if (isFiniteNumber(baselinePriceCents) && baselinePriceCents > beforeCents) {
            const cumulativeDropPct =
              ((baselinePriceCents - afterCents) / baselinePriceCents) * 100;
            const compareCumulativeDrop = cleanPctForCompare(cumulativeDropPct);
            const roundedCumulativeDrop = roundPct(cumulativeDropPct);
            if (roundedCumulativeDrop > maxPriceDropPctObserved) {
              maxPriceDropPctObserved = roundedCumulativeDrop;
            }
            if (compareCumulativeDrop > effectivePolicy.maxPriceDropPct) {
              violations.push(
                makeViolation(
                  "CUMULATIVE_PRICE_DROP_EXCEEDS_MAX",
                  "DENY",
                  entityId,
                  `Cumulative price drop of ${roundedCumulativeDrop}% from 24h baseline ${baselinePriceCents} cents exceeds hard limit of ${effectivePolicy.maxPriceDropPct}%`,
                  field,
                  baselinePriceCents,
                  afterRaw,
                ),
              );
            } else if (compareCumulativeDrop > effectivePolicy.approvalPriceDropPct) {
              violations.push(
                makeViolation(
                  "CUMULATIVE_PRICE_DROP_REQUIRES_APPROVAL",
                  "NEEDS_APPROVAL",
                  entityId,
                  `Cumulative price drop of ${roundedCumulativeDrop}% from 24h baseline ${baselinePriceCents} cents exceeds approval threshold of ${effectivePolicy.approvalPriceDropPct}%`,
                  field,
                  baselinePriceCents,
                  afterRaw,
                ),
              );
            }
          }
        } else if (deltaPct > 0) {
          const compareIncrease = cleanPctForCompare(deltaPct);
          const roundedIncrease = roundPct(deltaPct);
          if (compareIncrease > effectivePolicy.maxPriceIncreasePct) {
            violations.push(
              makeViolation(
                "PRICE_INCREASE_EXCEEDS_MAX",
                "DENY",
                entityId,
                `Price increase of ${roundedIncrease}% exceeds hard limit of ${effectivePolicy.maxPriceIncreasePct}%`,
                field,
                beforeRaw,
                afterRaw,
              ),
            );
          }
        }
      }
      continue;
    }

    // 5. Discount rules (fail closed on missing, NaN, negative, or malformed discountPct).
    // Turning OFF (deactivating) an existing >maxDiscountPct discount must always be allowed.
    const isDiscountDeactivation =
      change.entityType === "discount" && change.meta?.action === "deactivate";
    const discountInfo = extractDiscountPct(change);
    if (discountInfo.present && !isDiscountDeactivation) {
      const discountVal = discountInfo.value;
      if (!isFiniteNumber(discountVal) || discountVal < 0) {
        violations.push(
          makeViolation(
            "MALFORMED_NUMERIC_FIELD",
            "DENY",
            entityId,
            `Missing, negative, or non-numeric discount percentage on '${change.label || entityId || "discount"}'`,
            field || "discountPct",
            change.before,
            discountVal,
          ),
        );
      } else {
        const compareDiscount = cleanPctForCompare(discountVal);
        const roundedDiscount = roundPct(discountVal);
        if (roundedDiscount > maxDiscountPctObserved) {
          maxDiscountPctObserved = roundedDiscount;
        }
        if (compareDiscount > effectivePolicy.maxDiscountPct) {
          violations.push(
            makeViolation(
              "DISCOUNT_EXCEEDS_MAX",
              "DENY",
              entityId,
              `Discount of ${roundedDiscount}% exceeds hard limit of ${effectivePolicy.maxDiscountPct}%`,
              field || "discountPct",
              change.before,
              discountVal,
            ),
          );
        }
      }
      continue;
    }

    // 6. Fail closed on other numeric-named fields with missing, non-numeric, or negative values
    if (isNumericLookingField(field)) {
      const allowNull = NULLABLE_NUMERIC_FIELDS.has(field) && change.after === null;
      if (!allowNull && (!isFiniteNumber(change.after) || change.after < 0)) {
        violations.push(
          makeViolation(
            "MALFORMED_NUMERIC_FIELD",
            "DENY",
            entityId,
            `Malformed or negative numeric value for field '${field}'`,
            field,
            change.before,
            change.after,
          ),
        );
      }
    }
  }

  const hasDeny = violations.some((v) => v.severity === "DENY");
  if (!hasDeny && effectivePolicy.requireHumanApprovalAllWrites) {
    violations.push(
      makeViolation(
        "APPROVAL_REQUIRED_ALL_WRITES",
        "NEEDS_APPROVAL",
        null,
        "Store policy requires human approval for all write operations",
        null,
        null,
        null,
      ),
    );
  }

  const hasApproval = violations.some((v) => v.severity === "NEEDS_APPROVAL");
  const decision = hasDeny ? "DENY" : hasApproval ? "NEEDS_APPROVAL" : "ALLOW";

  return {
    decision,
    violations,
    summary: {
      entityCount: uniqueEntityCount,
      maxPriceDropPctObserved,
      maxDiscountPctObserved,
      protectedHits,
    },
  };
}
