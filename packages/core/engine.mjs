import { randomBytes } from "node:crypto";
import { canonicalStringify, sha256Hex } from "./canonical.mjs";
import { buildDiff } from "./diff.mjs";
import { DEFAULT_POLICY, evaluatePolicy, normalizePolicy } from "./policy.mjs";
import { generateSigningKeyPair, signReceipt, verifyReceipt as verifyReceiptSignature } from "./receipt.mjs";
import { createMemoryStore } from "./store.mjs";

function normalizeDomain(shopDomain) {
  if (typeof shopDomain !== "string" || !shopDomain.trim()) {
    throw new TypeError("shopDomain must be a non-empty string");
  }
  return shopDomain.trim().toLowerCase();
}

function decisionToPlanStatus(decision) {
  if (decision === "ALLOW") return "PLANNED";
  if (decision === "NEEDS_APPROVAL") return "PENDING_APPROVAL";
  return "DENIED";
}

function resolveWriteCount(applyResult, fallbackCount) {
  if (typeof applyResult?.graphqlWritesExecuted === "number") {
    return applyResult.graphqlWritesExecuted;
  }
  if (Array.isArray(applyResult?.mutationLog)) {
    return applyResult.mutationLog.length;
  }
  if (typeof applyResult?.appliedCount === "number") {
    return applyResult.appliedCount;
  }
  return fallbackCount;
}

function normalizeTagList(tags) {
  if (Array.isArray(tags)) {
    return [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))].sort();
  }
  if (typeof tags === "string") {
    return [...new Set(tags.split(",").map((t) => t.trim()).filter(Boolean))].sort();
  }
  return [];
}

function tagSetsEqual(a, b) {
  const left = normalizeTagList(a);
  const right = normalizeTagList(b);
  if (left.length !== right.length) {
    return false;
  }
  return left.every((val, idx) => val === right[idx]);
}

function normalizePath(rawPath) {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) {
    return "";
  }
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function parseMetafieldChangeParts(change) {
  const namespace =
    change.meta?.namespace ??
    change.namespace ??
    (typeof change.field === "string" && change.field.startsWith("metafield:")
      ? change.field.slice("metafield:".length).split(".")[0]
      : null);
  const key =
    change.meta?.key ??
    change.key ??
    (typeof change.field === "string" && change.field.startsWith("metafield:")
      ? change.field.slice("metafield:".length).split(".").slice(1).join(".")
      : null);
  return { namespace, key };
}

function findMatchingSnapshotEntity(snapshotEntities, change) {
  if (!Array.isArray(snapshotEntities) || !change) {
    return null;
  }
  if (change.entityType === "metafield") {
    const { namespace, key } = parseMetafieldChangeParts(change);
    return (
      snapshotEntities.find(
        (e) =>
          e.entityType === "metafield" &&
          e.parentId === change.parentId &&
          e.namespace === namespace &&
          e.key === key,
      ) ??
      snapshotEntities.find((e) => e.entityType === "metafield" && e.entityId === change.entityId) ??
      null
    );
  }
  if (change.entityType === "discount") {
    const codeLower = change.meta?.code ? String(change.meta.code).trim().toLowerCase() : null;
    return (
      snapshotEntities.find(
        (e) =>
          e.entityType === "discount" &&
          (e.entityId === change.entityId ||
            (codeLower && e.code && String(e.code).trim().toLowerCase() === codeLower)),
      ) ?? null
    );
  }
  if (change.entityType === "redirect") {
    const normPath = change.meta?.path ? normalizePath(change.meta.path) : null;
    return (
      snapshotEntities.find(
        (e) =>
          e.entityType === "redirect" &&
          (e.entityId === change.entityId ||
            (normPath && e.path && normalizePath(e.path) === normPath)),
      ) ?? null
    );
  }
  return (
    snapshotEntities.find(
      (e) => e.entityType === change.entityType && e.entityId === change.entityId,
    ) ?? null
  );
}

function checkPreCommitCas(changes, snapshotEntities) {
  const mismatches = [];
  if (!Array.isArray(changes) || changes.length === 0) {
    return mismatches;
  }
  if (!Array.isArray(snapshotEntities) || snapshotEntities.length === 0) {
    return mismatches;
  }

  for (const change of changes) {
    const entity = findMatchingSnapshotEntity(snapshotEntities, change);
    if (!entity) {
      if (change.before !== null && change.before !== undefined) {
        mismatches.push({
          entityId: change.entityId,
          field: change.field,
          expected: change.before,
          actual: null,
        });
      }
      continue;
    }

    if (change.entityType === "variant") {
      const liveVal =
        change.field === "priceCents"
          ? entity.before?.priceCents
          : change.field === "price"
            ? entity.before?.price
            : entity.before?.[change.field];
      if (liveVal !== change.before) {
        mismatches.push({
          entityId: change.entityId,
          field: change.field,
          expected: change.before,
          actual: liveVal ?? null,
        });
      }
    } else if (change.entityType === "product") {
      const liveVal = entity.before?.[change.field];
      const equal =
        change.field === "tags"
          ? tagSetsEqual(liveVal, change.before)
          : liveVal === change.before;
      if (!equal) {
        mismatches.push({
          entityId: change.entityId,
          field: change.field,
          expected: change.before,
          actual: liveVal ?? null,
        });
      }
    } else if (change.entityType === "metafield") {
      const liveVal = entity.existed ? (entity.before?.value ?? null) : null;
      if (liveVal !== change.before) {
        mismatches.push({
          entityId: change.entityId,
          field: change.field,
          expected: change.before,
          actual: liveVal,
        });
      }
    } else if (change.entityType === "discount") {
      const action = change.meta?.action ?? (change.before === null ? "create" : "update");
      if (action === "create") {
        if (entity.existed) {
          mismatches.push({
            entityId: change.entityId,
            field: change.field,
            expected: null,
            actual: entity.before?.percentage ?? entity.before?.status ?? "EXISTS",
          });
        }
      } else if (change.field === "status") {
        const liveStatus = entity.existed ? (entity.before?.status ?? null) : null;
        if (liveStatus !== change.before) {
          mismatches.push({
            entityId: change.entityId,
            field: "status",
            expected: change.before,
            actual: liveStatus,
          });
        }
      } else {
        const livePct = entity.existed ? (entity.before?.percentage ?? null) : null;
        if (livePct !== change.before) {
          mismatches.push({
            entityId: change.entityId,
            field: change.field,
            expected: change.before,
            actual: livePct,
          });
        }
        if (
          change.meta?.beforeTitle !== undefined &&
          entity.existed &&
          entity.before?.title !== change.meta.beforeTitle
        ) {
          mismatches.push({
            entityId: change.entityId,
            field: "title",
            expected: change.meta.beforeTitle,
            actual: entity.before?.title ?? null,
          });
        }
        if (
          change.meta?.beforeStatus !== undefined &&
          entity.existed &&
          entity.before?.status !== change.meta.beforeStatus
        ) {
          mismatches.push({
            entityId: change.entityId,
            field: "status",
            expected: change.meta.beforeStatus,
            actual: entity.before?.status ?? null,
          });
        }
      }
    } else if (change.entityType === "page") {
      const liveVal = entity.before?.[change.field];
      if (liveVal !== change.before) {
        mismatches.push({
          entityId: change.entityId,
          field: change.field,
          expected: change.before,
          actual: liveVal ?? null,
        });
      }
    } else if (change.entityType === "redirect") {
      const action =
        change.meta?.action ??
        (change.after === "DELETE"
          ? "delete"
          : change.before === null
            ? "create"
            : "update");
      if (action === "create") {
        if (entity.existed) {
          mismatches.push({
            entityId: change.entityId,
            field: change.field,
            expected: null,
            actual: entity.before?.target ?? "EXISTS",
          });
        }
      } else {
        const liveTarget = entity.existed ? (entity.before?.target ?? null) : null;
        if (liveTarget !== change.before) {
          mismatches.push({
            entityId: change.entityId,
            field: change.field,
            expected: change.before,
            actual: liveTarget,
          });
        }
      }
    } else if (entity.before && Object.prototype.hasOwnProperty.call(entity.before, change.field)) {
      const liveVal = entity.before[change.field];
      if (liveVal !== change.before) {
        mismatches.push({
          entityId: change.entityId,
          field: change.field,
          expected: change.before,
          actual: liveVal ?? null,
        });
      }
    }
  }

  return mismatches;
}

function enrichDiffWithLiveTagsAndCollections(diff, snapshotEntities) {
  const changes = Array.isArray(diff?.changes) ? diff.changes : [];
  const enrichedChanges = changes.map((change) => {
    const entity = findMatchingSnapshotEntity(snapshotEntities, change);
    if (!entity) {
      return change;
    }
    return {
      ...change,
      tags: Array.isArray(entity.tags) ? [...entity.tags] : change.tags,
      collectionHandles: Array.isArray(entity.collectionHandles)
        ? [...entity.collectionHandles]
        : change.collectionHandles,
    };
  });
  return {
    ...diff,
    changes: enrichedChanges,
  };
}

function enrichSnapshotWithMutatedMetadata(snapshotEntities, changes) {
  const mutatedFieldsByEntity = {};
  const expectedAfterList = [];

  for (const change of changes) {
    const key = `${change.entityType}:${change.entityId}`;
    if (!mutatedFieldsByEntity[key]) {
      mutatedFieldsByEntity[key] = [];
    }
    if (change.field && !mutatedFieldsByEntity[key].includes(change.field)) {
      mutatedFieldsByEntity[key].push(change.field);
    }
    expectedAfterList.push({
      entityType: change.entityType,
      entityId: change.entityId,
      field: change.field,
      after: change.after,
    });
  }

  const enrichedEntities = snapshotEntities.map((entity) => {
    const matchingChanges = changes.filter((ch) => {
      if (entity.entityType !== ch.entityType) {
        return false;
      }
      if (entity.entityType === "metafield") {
        const { namespace, key } = parseMetafieldChangeParts(ch);
        return (
          entity.parentId === ch.parentId &&
          entity.namespace === namespace &&
          entity.key === key
        );
      }
      if (entity.entityType === "discount") {
        const codeLower = ch.meta?.code ? String(ch.meta.code).trim().toLowerCase() : null;
        return (
          entity.entityId === ch.entityId ||
          (codeLower && entity.code && String(entity.code).trim().toLowerCase() === codeLower)
        );
      }
      if (entity.entityType === "redirect") {
        const normPath = ch.meta?.path ? normalizePath(ch.meta.path) : null;
        return (
          entity.entityId === ch.entityId ||
          (normPath && entity.path && normalizePath(entity.path) === normPath)
        );
      }
      return entity.entityId === ch.entityId;
    });

    const existingFields = Array.isArray(entity.mutatedFields) ? [...entity.mutatedFields] : [];
    const expectedAfter = {};
    for (const ch of matchingChanges) {
      if (ch.field && !existingFields.includes(ch.field)) {
        existingFields.push(ch.field);
      }
      expectedAfter[ch.field] = ch.after;
    }

    return {
      ...entity,
      mutatedFields: existingFields,
      expectedAfter,
    };
  });

  return {
    enrichedEntities,
    mutatedFields: mutatedFieldsByEntity,
    expectedAfter: expectedAfterList,
  };
}

function buildCommittedAfter(changes, verificationMismatches = []) {
  const mismatchMap = new Map();
  for (const m of verificationMismatches) {
    if (m && m.entityId && m.field) {
      mismatchMap.set(`${m.entityId}::${m.field}`, m.actual);
    }
  }
  return changes.map((change) => {
    const key = `${change.entityId}::${change.field}`;
    if (mismatchMap.has(key)) {
      return {
        ...change,
        after: mismatchMap.get(key),
      };
    }
    return { ...change };
  });
}

function valueMatchesSnapshotBefore(snapshot, mismatch) {
  const entities = Array.isArray(snapshot?.entities) ? snapshot.entities : [];
  const entity = entities.find((e) => e.entityId === mismatch.entityId);
  if (!entity) {
    return false;
  }
  if (entity.entityType === "variant" && mismatch.field === "priceCents") {
    return mismatch.actual === entity.before?.priceCents;
  }
  if (entity.entityType === "product") {
    if (mismatch.field === "tags") {
      return tagSetsEqual(mismatch.actual, entity.before?.tags);
    }
    return mismatch.actual === entity.before?.[mismatch.field];
  }
  if (entity.entityType === "metafield") {
    const expectedBefore = entity.existed ? (entity.before?.value ?? null) : null;
    return mismatch.actual === expectedBefore;
  }
  if (entity.entityType === "page") {
    return mismatch.actual === entity.before?.[mismatch.field];
  }
  if (entity.entityType === "discount") {
    if (!entity.existed) {
      return mismatch.actual === "EXPIRED" || mismatch.actual === "DELETED" || mismatch.actual === null;
    }
    return mismatch.actual === entity.before?.[mismatch.field];
  }
  if (entity.entityType === "redirect") {
    if (!entity.existed) {
      return mismatch.actual === null;
    }
    return mismatch.actual === entity.before?.[mismatch.field];
  }
  return false;
}

/**
 * Create the core ShopFoil execution engine coordinating dry-run diff previews,
 * guardrail policy evaluation, pre-write snapshots, independent post-write
 * read-back verification, 1-click rollbacks, and Ed25519 signed receipts.
 *
 * @param {{ store?: ReturnType<typeof createMemoryStore>, adapterFactory: (shopDomain: string) => any, signingKeys?: { publicKeyPem: string, privateKeyPem: string, keyId: string } }} config
 */
export function createShopFoilEngine({ store, adapterFactory, signingKeys } = {}) {
  if (typeof adapterFactory !== "function") {
    throw new TypeError("createShopFoilEngine requires an adapterFactory(shopDomain) function");
  }

  const activeStore = store ?? createMemoryStore();
  const activeKeys = signingKeys ?? generateSigningKeyPair();
  const inFlightPlans = new Set();
  const inFlightSnapshots = new Set();

  function getPolicy(shopDomain) {
    const domain = normalizeDomain(shopDomain);
    return activeStore.getPolicy(domain) ?? normalizePolicy(DEFAULT_POLICY);
  }

  function updatePolicy(shopDomain, patch) {
    const domain = normalizeDomain(shopDomain);
    const current = getPolicy(domain);
    const merged = normalizePolicy({ ...current, ...(patch ?? {}) });
    return activeStore.setPolicy(domain, merged);
  }

  async function previewPlan({ shopDomain, actor = "agent", operation, inputs }) {
    const domain = normalizeDomain(shopDomain);
    if (typeof operation !== "string" || !operation.trim()) {
      throw new TypeError("previewPlan requires a non-empty operation string");
    }

    const adapter = adapterFactory(domain);
    const changes = await adapter.readTargets(operation.trim(), inputs);
    const diff = buildDiff({
      operation: operation.trim(),
      shopDomain: domain,
      changes,
    });

    const storedPolicy = await Promise.resolve(activeStore.getPolicy(domain));
    const policy = storedPolicy ? normalizePolicy(storedPolicy) : normalizePolicy(DEFAULT_POLICY);
    const policyHash = sha256Hex(canonicalStringify(policy));
    const policyResult = evaluatePolicy(policy, diff);
    const status = decisionToPlanStatus(policyResult.decision);
    const planId = `pln_${randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();

    const planRecord = {
      planId,
      shopDomain: domain,
      actor: typeof actor === "string" && actor.trim() ? actor.trim() : "agent",
      operation: diff.operation,
      inputs: inputs ?? null,
      status,
      decision: policyResult.decision,
      policy,
      policyHash,
      policyResult,
      diff,
      createdAt: now,
      updatedAt: now,
      approvedBy: null,
      rejectedBy: null,
      rejectionReason: null,
      snapshotId: null,
      receiptId: null,
      committedAt: null,
    };

    await Promise.resolve(activeStore.savePlan(planRecord));

    return {
      planId,
      shopDomain: domain,
      actor: planRecord.actor,
      operation: diff.operation,
      status,
      decision: policyResult.decision,
      policyResult,
      diff,
      policyHash,
      createdAt: now,
    };
  }

  async function commitPlan({ shopDomain, planId, actor = "agent", approvedBy = null }) {
    const domain = normalizeDomain(shopDomain);
    const plan = await Promise.resolve(activeStore.getPlan(planId, domain));

    if (!plan || plan.shopDomain !== domain) {
      return {
        committed: false,
        planId,
        status: "NOT_FOUND",
        reason: "Plan not found for shop",
        graphqlWritesExecuted: 0,
      };
    }

    if (plan.status === "DENIED" || plan.decision === "DENY") {
      return {
        committed: false,
        planId: plan.planId,
        status: "DENIED",
        decision: "DENY",
        reason: "Plan was denied by store guardrail policy; zero GraphQL writes executed",
        violations: plan.policyResult?.violations ?? [],
        graphqlWritesExecuted: 0,
      };
    }

    const approver = typeof approvedBy === "string" && approvedBy.trim() ? approvedBy.trim() : null;
    if (plan.status === "PENDING_APPROVAL" && !approver) {
      return {
        committed: false,
        planId: plan.planId,
        status: "PENDING_APPROVAL",
        decision: "NEEDS_APPROVAL",
        reason: "Human approval required in Shopify Admin",
        violations: plan.policyResult?.violations ?? [],
        graphqlWritesExecuted: 0,
      };
    }

    if (plan.status === "COMMITTED" || plan.status === "COMMITTED_WITH_DRIFT") {
      return {
        committed: false,
        alreadyCommitted: true,
        planId: plan.planId,
        status: plan.status,
        snapshotId: plan.snapshotId,
        receiptId: plan.receiptId,
        reason: "Plan was already committed; refusing duplicate write execution",
        graphqlWritesExecuted: 0,
      };
    }

    if (plan.status === "REJECTED") {
      return {
        committed: false,
        planId: plan.planId,
        status: "REJECTED",
        reason: "Plan was rejected and cannot be committed",
        graphqlWritesExecuted: 0,
      };
    }

    if (plan.status !== "PLANNED" && plan.status !== "PENDING_APPROVAL") {
      return {
        committed: false,
        planId: plan.planId,
        status: plan.status,
        reason: `Plan status '${plan.status}' is not eligible for commit`,
        graphqlWritesExecuted: 0,
      };
    }

    if (inFlightPlans.has(plan.planId)) {
      return {
        committed: false,
        alreadyCommitted: true,
        planId: plan.planId,
        status: "IN_PROGRESS",
        reason: "Plan is already committed or in progress",
        graphqlWritesExecuted: 0,
      };
    }

    let storeLockClaimed = false;
    inFlightPlans.add(plan.planId);
    try {
      if (typeof activeStore.claimPlanForCommit === "function") {
        const claimRes = await activeStore.claimPlanForCommit(domain, plan.planId);
        if (!claimRes || claimRes.claimed !== true) {
          const existing = await Promise.resolve(activeStore.getPlan(plan.planId, domain));
          return {
            committed: false,
            alreadyCommitted: true,
            planId: plan.planId,
            status: claimRes?.status || existing?.status || "COMMITTED",
            snapshotId: existing?.snapshotId ?? null,
            receiptId: existing?.receiptId ?? null,
            reason: "Plan is already committed or in progress",
            graphqlWritesExecuted: 0,
          };
        }
        storeLockClaimed = true;
      }

      const latestPlan = (await Promise.resolve(activeStore.getPlan(plan.planId, domain))) ?? plan;
      if (latestPlan.status === "COMMITTED" || latestPlan.status === "COMMITTED_WITH_DRIFT") {
        return {
          committed: false,
          alreadyCommitted: true,
          planId: latestPlan.planId,
          status: latestPlan.status,
          snapshotId: latestPlan.snapshotId,
          receiptId: latestPlan.receiptId,
          reason: "Plan is already committed or in progress",
          graphqlWritesExecuted: 0,
        };
      }

      const adapter = adapterFactory(domain);
      const actorName = typeof actor === "string" && actor.trim() ? actor.trim() : "agent";

      // 1. Fetch live Shopify pre-write snapshot BEFORE any GraphQL mutation.
      const rawSnapshot = await adapter.snapshotEntities(latestPlan.diff.changes);
      const isEnvelope =
        rawSnapshot !== null &&
        typeof rawSnapshot === "object" &&
        !Array.isArray(rawSnapshot) &&
        Array.isArray(rawSnapshot.entities);
      const rawEntities = isEnvelope
        ? rawSnapshot.entities
        : Array.isArray(rawSnapshot)
          ? rawSnapshot
          : [];
      const snapshotOperation =
        isEnvelope && typeof rawSnapshot.operation === "string" && rawSnapshot.operation.trim()
          ? rawSnapshot.operation.trim()
          : latestPlan.operation;
      const snapshotCreatedAt =
        isEnvelope && typeof rawSnapshot.capturedAt === "string" && rawSnapshot.capturedAt.trim()
          ? rawSnapshot.capturedAt.trim()
          : new Date().toISOString();

      // 2. Pre-commit CAS check: verify live Shopify state still matches previewed before values.
      const casMismatches = checkPreCommitCas(latestPlan.diff.changes, rawEntities);
      if (casMismatches.length > 0) {
        await Promise.resolve(
          activeStore.savePlan({
            ...latestPlan,
            status: "STALE_PLAN_CONFLICT",
            updatedAt: new Date().toISOString(),
          }),
        );
        return {
          committed: false,
          status: "STALE_PLAN_CONFLICT",
          conflict: true,
          planId: latestPlan.planId,
          mismatches: casMismatches,
          reason: "Live Shopify state changed since preview; create a fresh preview before committing",
          graphqlWritesExecuted: 0,
        };
      }

      // 3. Live policy re-check against current store policy and live tags/collections.
      const storedLivePolicy = await Promise.resolve(activeStore.getPolicy(domain));
      const livePolicy = storedLivePolicy
        ? normalizePolicy(storedLivePolicy)
        : normalizePolicy(DEFAULT_POLICY);
      const livePolicyHash = sha256Hex(canonicalStringify(livePolicy));
      const freshDiff = enrichDiffWithLiveTagsAndCollections(latestPlan.diff, rawEntities);
      const recheck = evaluatePolicy(livePolicy, freshDiff);

      if (recheck.decision === "DENY") {
        await Promise.resolve(
          activeStore.savePlan({
            ...latestPlan,
            status: "DENIED",
            decision: "DENY",
            policy: livePolicy,
            policyHash: livePolicyHash,
            policyResult: recheck,
            updatedAt: new Date().toISOString(),
          }),
        );
        return {
          committed: false,
          planId: latestPlan.planId,
          status: "DENIED",
          decision: "DENY",
          policy: recheck,
          violations: recheck.violations,
          reason: "Plan denied by live store guardrail policy; zero GraphQL writes executed",
          graphqlWritesExecuted: 0,
        };
      }

      if (recheck.decision === "NEEDS_APPROVAL" && !approver) {
        await Promise.resolve(
          activeStore.savePlan({
            ...latestPlan,
            status: "PENDING_APPROVAL",
            decision: "NEEDS_APPROVAL",
            policy: livePolicy,
            policyHash: livePolicyHash,
            policyResult: recheck,
            updatedAt: new Date().toISOString(),
          }),
        );
        return {
          committed: false,
          planId: latestPlan.planId,
          status: "PENDING_APPROVAL",
          decision: "NEEDS_APPROVAL",
          policy: recheck,
          violations: recheck.violations,
          reason: "Human approval required in Shopify Admin",
          graphqlWritesExecuted: 0,
        };
      }

      // 4. Attach mutatedFields/expectedAfter and durably persist pre-write snapshot BEFORE mutation.
      const { enrichedEntities, mutatedFields, expectedAfter } =
        enrichSnapshotWithMutatedMetadata(rawEntities, latestPlan.diff.changes);
      const snapshotId = `snp_${randomBytes(8).toString("hex")}`;
      const snapshotHash =
        isEnvelope && typeof rawSnapshot.snapshotHash === "string" && rawSnapshot.snapshotHash.trim()
          ? rawSnapshot.snapshotHash.trim()
          : sha256Hex(canonicalStringify(enrichedEntities));

      const snapshotRecord = {
        snapshotId,
        planId: latestPlan.planId,
        shopDomain: domain,
        operation: snapshotOperation,
        ...(isEnvelope && rawSnapshot.version !== undefined ? { version: rawSnapshot.version } : {}),
        capturedAt: snapshotCreatedAt,
        status: "ACTIVE",
        snapshotHash,
        entities: enrichedEntities,
        changes: latestPlan.diff.changes,
        mutatedFields,
        expectedAfter,
        committedAfter: null,
        actor: actorName,
        approvedBy: approver,
        createdAt: snapshotCreatedAt,
        rolledBackAt: null,
        rolledBackBy: null,
        rollbackReceiptId: null,
        rollbackVerified: null,
      };

      await Promise.resolve(activeStore.saveSnapshot(snapshotRecord));
      if (typeof activeStore.persistSnapshotImmediately === "function") {
        await activeStore.persistSnapshotImmediately(snapshotRecord);
      }

      // 5. Execute GraphQL mutations via adapter with mid-batch failure recovery.
      let applyResult;
      try {
        applyResult = await adapter.applyChanges(latestPlan.operation, latestPlan.diff.changes);
      } catch (err) {
        const errorMessage = err?.message ?? String(err);
        const partialUserErrors = Array.isArray(err?.userErrors) ? err.userErrors : [];
        let partialVerification = null;
        try {
          const verifyFn =
            typeof adapter.verifyAppliedState === "function"
              ? adapter.verifyAppliedState.bind(adapter)
              : typeof adapter.readBackAndVerify === "function"
                ? adapter.readBackAndVerify.bind(adapter)
                : null;
          if (verifyFn) {
            partialVerification = await verifyFn(latestPlan.operation, latestPlan.diff.changes);
          }
        } catch {
          partialVerification = null;
        }

        const partialMismatches = Array.isArray(partialVerification?.mismatches)
          ? partialVerification.mismatches
          : [];
        const partialReadbackHash =
          partialVerification?.readbackHash ??
          sha256Hex(canonicalStringify({ partialFailure: true, error: errorMessage }));
        const timestamp = new Date().toISOString();
        const receiptId = `rcp_${randomBytes(8).toString("hex")}`;
        const partialReceiptPayload = {
          receiptId,
          kind: "COMMIT",
          planId: latestPlan.planId,
          snapshotId: snapshotRecord.snapshotId,
          shopDomain: domain,
          operation: latestPlan.operation,
          policyHash: livePolicyHash,
          snapshotHash,
          diffHash: latestPlan.diff.diffHash,
          readbackHash: partialReadbackHash,
          verified: false,
          partialFailure: true,
          error: errorMessage,
          mismatches: partialMismatches,
          userErrors: partialUserErrors,
          actor: actorName,
          approvedBy: approver,
          timestamp,
        };
        const partialReceipt = signReceipt(partialReceiptPayload, activeKeys);
        const receiptRecord = {
          receiptId,
          kind: "COMMIT",
          shopDomain: domain,
          planId: latestPlan.planId,
          snapshotId: snapshotRecord.snapshotId,
          operation: latestPlan.operation,
          verified: false,
          partialFailure: true,
          error: errorMessage,
          mismatches: partialMismatches,
          userErrors: partialUserErrors,
          actor: actorName,
          approvedBy: approver,
          timestamp,
          createdAt: timestamp,
          receipt: partialReceipt,
        };
        await Promise.resolve(activeStore.saveReceipt(receiptRecord));
        await Promise.resolve(
          activeStore.savePlan({
            ...latestPlan,
            status: "PARTIAL_FAILURE",
            policy: livePolicy,
            policyHash: livePolicyHash,
            policyResult: recheck,
            approvedBy: approver,
            snapshotId: snapshotRecord.snapshotId,
            receiptId: receiptRecord.receiptId,
            updatedAt: timestamp,
          }),
        );

        return {
          committed: false,
          partialFailure: true,
          status: "PARTIAL_FAILURE",
          planId: latestPlan.planId,
          snapshotId: snapshotRecord.snapshotId,
          receiptId: receiptRecord.receiptId,
          error: errorMessage,
          verified: false,
          mismatches: partialMismatches,
          userErrors: partialUserErrors,
          receipt: receiptRecord.receipt,
        };
      }

      const userErrors = Array.isArray(applyResult?.userErrors) ? applyResult.userErrors : [];
      const graphqlWritesExecuted = resolveWriteCount(applyResult, latestPlan.diff.changes.length);

      // 6. Independently re-read affected entities via GraphQL to verify applied state.
      const verifyFn =
        typeof adapter.verifyAppliedState === "function"
          ? adapter.verifyAppliedState.bind(adapter)
          : adapter.readBackAndVerify.bind(adapter);
      const verification = await verifyFn(latestPlan.operation, latestPlan.diff.changes);
      const mismatches = Array.isArray(verification?.mismatches) ? verification.mismatches : [];
      const verified =
        Boolean(verification?.verified) && mismatches.length === 0 && userErrors.length === 0;
      const readbackHash =
        verification?.readbackHash ?? sha256Hex(canonicalStringify({ verified, mismatches }));

      // Record post-commit state on snapshot so rollback CAS can detect subsequent external edits.
      const committedAfter = buildCommittedAfter(latestPlan.diff.changes, mismatches);
      await Promise.resolve(
        activeStore.saveSnapshot({
          ...snapshotRecord,
          committedAfter,
        }),
      );

      // 7. Sign Ed25519 execution receipt binding all hashes, userErrors, and read-back proof.
      const timestamp = new Date().toISOString();
      const receiptId = `rcp_${randomBytes(8).toString("hex")}`;
      const receiptPayload = {
        receiptId,
        kind: "COMMIT",
        planId: latestPlan.planId,
        snapshotId,
        shopDomain: domain,
        operation: latestPlan.operation,
        policyHash: livePolicyHash,
        snapshotHash,
        diffHash: latestPlan.diff.diffHash,
        readbackHash,
        verified,
        mismatches,
        userErrors,
        actor: actorName,
        approvedBy: approver,
        timestamp,
      };
      const receipt = signReceipt(receiptPayload, activeKeys);

      await Promise.resolve(
        activeStore.saveReceipt({
          receiptId,
          kind: "COMMIT",
          shopDomain: domain,
          planId: latestPlan.planId,
          snapshotId,
          operation: latestPlan.operation,
          verified,
          mismatches,
          userErrors,
          actor: actorName,
          approvedBy: approver,
          timestamp,
          createdAt: timestamp,
          receipt,
        }),
      );

      // 8. Mark plan committed (or committed with drift if read-back caught a mismatch).
      const finalStatus = verified ? "COMMITTED" : "COMMITTED_WITH_DRIFT";
      await Promise.resolve(
        activeStore.savePlan({
          ...latestPlan,
          status: finalStatus,
          policy: livePolicy,
          policyHash: livePolicyHash,
          policyResult: recheck,
          approvedBy: approver,
          snapshotId,
          receiptId,
          committedAt: timestamp,
          updatedAt: timestamp,
        }),
      );

      return {
        committed: true,
        planId: latestPlan.planId,
        snapshotId,
        receiptId,
        status: finalStatus,
        verified,
        mismatches,
        userErrors,
        appliedCount: applyResult?.appliedCount ?? 0,
        graphqlWritesExecuted,
        policyHash: livePolicyHash,
        snapshotHash,
        diffHash: latestPlan.diff.diffHash,
        readbackHash,
        receipt,
      };
    } finally {
      if (storeLockClaimed && typeof activeStore.releasePlanLock === "function") {
        try {
          await activeStore.releasePlanLock(domain, plan.planId);
        } catch {
          // Ignore lock release failure after commit finishes.
        }
      }
      inFlightPlans.delete(plan.planId);
    }
  }

  function rejectPlan({ shopDomain, planId, rejectedBy = "merchant", reason = "Rejected by merchant" }) {
    const domain = normalizeDomain(shopDomain);
    const plan = activeStore.getPlan(planId);

    if (!plan || plan.shopDomain !== domain) {
      return {
        rejected: false,
        planId,
        status: "NOT_FOUND",
        reason: "Plan not found for shop",
      };
    }

    if (plan.status === "COMMITTED" || plan.status === "COMMITTED_WITH_DRIFT") {
      return {
        rejected: false,
        planId: plan.planId,
        status: plan.status,
        reason: "Cannot reject a plan that has already been committed",
      };
    }

    if (plan.status === "REJECTED") {
      return {
        rejected: false,
        alreadyRejected: true,
        planId: plan.planId,
        status: "REJECTED",
        reason: "Plan is already rejected",
      };
    }

    const updatedAt = new Date().toISOString();
    const actorName =
      typeof rejectedBy === "string" && rejectedBy.trim() ? rejectedBy.trim() : "merchant";
    const safeReason =
      typeof reason === "string" && reason.trim() ? reason.trim() : "Rejected by merchant";

    activeStore.savePlan({
      ...plan,
      status: "REJECTED",
      rejectedBy: actorName,
      rejectionReason: safeReason,
      updatedAt,
    });

    return {
      rejected: true,
      planId: plan.planId,
      status: "REJECTED",
      rejectedBy: actorName,
      reason: safeReason,
      updatedAt,
    };
  }

  async function rollbackSnapshot({ shopDomain, snapshotId, actor = "merchant", force = false }) {
    const domain = normalizeDomain(shopDomain);
    const snapshot = await Promise.resolve(activeStore.getSnapshot(snapshotId, domain));

    if (!snapshot || snapshot.shopDomain !== domain) {
      return {
        rolledBack: false,
        snapshotId,
        status: "NOT_FOUND",
        reason: "Snapshot not found for shop",
        graphqlWritesExecuted: 0,
      };
    }

    if (snapshot.status === "ROLLED_BACK") {
      return {
        rolledBack: false,
        alreadyRolledBack: true,
        snapshotId: snapshot.snapshotId,
        status: "ROLLED_BACK",
        rollbackReceiptId: snapshot.rollbackReceiptId,
        reason: "Snapshot has already been rolled back; refusing double-rollback",
        graphqlWritesExecuted: 0,
      };
    }

    if (inFlightSnapshots.has(snapshot.snapshotId)) {
      return {
        rolledBack: false,
        snapshotId: snapshot.snapshotId,
        status: "IN_PROGRESS",
        reason: "Snapshot rollback is already in progress",
        graphqlWritesExecuted: 0,
      };
    }

    let storeLockClaimed = false;
    inFlightSnapshots.add(snapshot.snapshotId);
    try {
      if (typeof activeStore.claimSnapshotForRollback === "function") {
        const claimRes = await activeStore.claimSnapshotForRollback(domain, snapshot.snapshotId);
        if (!claimRes || claimRes.claimed !== true) {
          const existing = await Promise.resolve(
            activeStore.getSnapshot(snapshot.snapshotId, domain),
          );
          return {
            rolledBack: false,
            alreadyRolledBack: existing?.status === "ROLLED_BACK",
            snapshotId: snapshot.snapshotId,
            status: claimRes?.status || existing?.status || "ROLLED_BACK",
            rollbackReceiptId: existing?.rollbackReceiptId ?? null,
            reason: "Snapshot rollback is already completed or in progress",
            graphqlWritesExecuted: 0,
          };
        }
        storeLockClaimed = true;
      }

      const latestSnapshot =
        (await Promise.resolve(activeStore.getSnapshot(snapshot.snapshotId, domain))) ?? snapshot;
      if (latestSnapshot.status === "ROLLED_BACK") {
        return {
          rolledBack: false,
          alreadyRolledBack: true,
          snapshotId: latestSnapshot.snapshotId,
          status: "ROLLED_BACK",
          rollbackReceiptId: latestSnapshot.rollbackReceiptId,
          reason: "Snapshot has already been rolled back; refusing double-rollback",
          graphqlWritesExecuted: 0,
        };
      }

      const adapter = adapterFactory(domain);
      const actorName = typeof actor === "string" && actor.trim() ? actor.trim() : "merchant";

      // 1. Pre-rollback CAS check: detect external edits made after commit unless force=true.
      if (!force && latestSnapshot.committedAfter) {
        let casMismatches = [];
        if (
          Array.isArray(latestSnapshot.committedAfter) &&
          latestSnapshot.committedAfter.length > 0 &&
          typeof adapter.verifyAppliedState === "function"
        ) {
          const casCheck = await adapter.verifyAppliedState(
            latestSnapshot.operation,
            latestSnapshot.committedAfter,
          );
          const rawMismatches = Array.isArray(casCheck?.mismatches) ? casCheck.mismatches : [];
          casMismatches =
            latestSnapshot.status === "ROLLBACK_FAILED"
              ? rawMismatches.filter((m) => !valueMatchesSnapshotBefore(latestSnapshot, m))
              : rawMismatches;
        } else if (
          typeof adapter.snapshotEntities === "function" &&
          Array.isArray(latestSnapshot.changes) &&
          latestSnapshot.changes.length > 0
        ) {
          const liveSnap = await adapter.snapshotEntities(latestSnapshot.changes);
          const liveEntities = Array.isArray(liveSnap?.entities)
            ? liveSnap.entities
            : Array.isArray(liveSnap)
              ? liveSnap
              : [];
          const expectedChanges = Array.isArray(latestSnapshot.committedAfter)
            ? latestSnapshot.committedAfter.map((c) => ({ ...c, before: c.after }))
            : [];
          const rawMismatches = checkPreCommitCas(expectedChanges, liveEntities);
          casMismatches =
            latestSnapshot.status === "ROLLBACK_FAILED"
              ? rawMismatches.filter((m) => !valueMatchesSnapshotBefore(latestSnapshot, m))
              : rawMismatches;
        }

        if (casMismatches.length > 0) {
          return {
            rolledBack: false,
            status: "ROLLBACK_CONFLICT",
            conflict: true,
            snapshotId: latestSnapshot.snapshotId,
            mismatches: casMismatches,
            reason: "Live Shopify state changed since commit; inspect before forcing rollback",
            graphqlWritesExecuted: 0,
          };
        }
      }

      // 2. Apply inverse GraphQL writes restoring pre-write snapshot state.
      const restoreResult = await adapter.restoreSnapshot(latestSnapshot);
      const restoreUserErrors = Array.isArray(restoreResult?.userErrors)
        ? restoreResult.userErrors
        : [];

      // 3. Independently re-read entities to verify restored pre-write state.
      const verification = await adapter.verifyRestoredState(latestSnapshot);
      const mismatches = Array.isArray(verification?.mismatches) ? verification.mismatches : [];
      const verified =
        Boolean(verification?.verified) &&
        mismatches.length === 0 &&
        restoreUserErrors.length === 0;
      const readbackHash =
        verification?.readbackHash ?? sha256Hex(canonicalStringify({ verified, mismatches }));
      const succeeded = restoreUserErrors.length === 0 && verified;
      const finalStatus = succeeded ? "ROLLED_BACK" : "ROLLBACK_FAILED";

      // 4. Sign Ed25519 rollback receipt binding userErrors and read-back proof.
      const timestamp = new Date().toISOString();
      const receiptId = `rcp_${randomBytes(8).toString("hex")}`;
      const linkedPlan = latestSnapshot.planId
        ? await Promise.resolve(activeStore.getPlan(latestSnapshot.planId, domain))
        : null;
      const receiptPayload = {
        receiptId,
        kind: "ROLLBACK",
        planId: latestSnapshot.planId ?? null,
        snapshotId: latestSnapshot.snapshotId,
        shopDomain: domain,
        operation: `rollback:${latestSnapshot.operation}`,
        policyHash: linkedPlan?.policyHash ?? null,
        snapshotHash: latestSnapshot.snapshotHash,
        diffHash: linkedPlan?.diff?.diffHash ?? null,
        readbackHash,
        verified,
        mismatches,
        userErrors: restoreUserErrors,
        actor: actorName,
        approvedBy: actorName,
        timestamp,
      };
      const receipt = signReceipt(receiptPayload, activeKeys);

      await Promise.resolve(
        activeStore.saveReceipt({
          receiptId,
          kind: "ROLLBACK",
          shopDomain: domain,
          planId: latestSnapshot.planId ?? null,
          snapshotId: latestSnapshot.snapshotId,
          operation: `rollback:${latestSnapshot.operation}`,
          verified,
          mismatches,
          userErrors: restoreUserErrors,
          actor: actorName,
          approvedBy: actorName,
          timestamp,
          createdAt: timestamp,
          receipt,
        }),
      );

      // 5. Mark snapshot ROLLED_BACK only when verified with zero userErrors; otherwise ROLLBACK_FAILED for retry.
      await Promise.resolve(
        activeStore.saveSnapshot({
          ...latestSnapshot,
          status: finalStatus,
          rolledBackAt: succeeded ? timestamp : (latestSnapshot.rolledBackAt ?? null),
          rolledBackBy: succeeded ? actorName : (latestSnapshot.rolledBackBy ?? null),
          lastRollbackAttemptAt: timestamp,
          rollbackReceiptId: receiptId,
          rollbackVerified: verified,
        }),
      );

      return {
        rolledBack: succeeded,
        snapshotId: latestSnapshot.snapshotId,
        planId: latestSnapshot.planId ?? null,
        status: finalStatus,
        verified,
        mismatches,
        userErrors: restoreUserErrors,
        restoredCount: restoreResult?.restoredCount ?? 0,
        readbackHash,
        receiptId,
        receipt,
      };
    } finally {
      if (storeLockClaimed && typeof activeStore.releaseSnapshotLock === "function") {
        try {
          await activeStore.releaseSnapshotLock(domain, snapshot.snapshotId);
        } catch {
          // Ignore lock release failure after rollback finishes.
        }
      }
      inFlightSnapshots.delete(snapshot.snapshotId);
    }
  }

  function verifyReceipt(receipt, publicKeyPem = activeKeys.publicKeyPem) {
    return verifyReceiptSignature(receipt, publicKeyPem);
  }

  function getPublicKeyPem() {
    return activeKeys.publicKeyPem;
  }

  function listPlans(shopDomain) {
    return activeStore.listPlans(shopDomain);
  }

  function listSnapshots(shopDomain) {
    return activeStore.listSnapshots(shopDomain);
  }

  function listReceipts(shopDomain) {
    return activeStore.listReceipts(shopDomain);
  }

  function getPlan(planId, shopDomain) {
    return activeStore.getPlan(planId, shopDomain);
  }

  function getSnapshot(snapshotId, shopDomain) {
    return activeStore.getSnapshot(snapshotId, shopDomain);
  }

  function getReceipt(receiptId, shopDomain) {
    return activeStore.getReceipt(receiptId, shopDomain);
  }

  return {
    store: activeStore,
    getPolicy,
    updatePolicy,
    previewPlan,
    commitPlan,
    rejectPlan,
    rollbackSnapshot,
    verifyReceipt,
    getPublicKeyPem,
    listPlans,
    listSnapshots,
    listReceipts,
    getPlan,
    getSnapshot,
    getReceipt,
  };
}
