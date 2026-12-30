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

    const policy = getPolicy(domain);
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

    activeStore.savePlan(planRecord);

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
    const plan = activeStore.getPlan(planId);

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

    // Re-evaluate stored policy/diff before touching the GraphQL adapter.
    const recheck = evaluatePolicy(plan.policy ?? getPolicy(domain), plan.diff);
    if (recheck.decision === "DENY") {
      return {
        committed: false,
        planId: plan.planId,
        status: "DENIED",
        decision: "DENY",
        reason: "Plan failed policy re-evaluation before commit; zero GraphQL writes executed",
        violations: recheck.violations,
        graphqlWritesExecuted: 0,
      };
    }

    if (inFlightPlans.has(plan.planId)) {
      return {
        committed: false,
        planId: plan.planId,
        status: "IN_PROGRESS",
        reason: "Plan commit is already in progress",
        graphqlWritesExecuted: 0,
      };
    }

    inFlightPlans.add(plan.planId);
    try {
      const adapter = adapterFactory(domain);
      const actorName = typeof actor === "string" && actor.trim() ? actor.trim() : "agent";

      // 1. Capture and persist immutable pre-write snapshot BEFORE any GraphQL mutation.
      const rawSnapshot = await adapter.snapshotEntities(plan.diff.changes);
      const isEnvelope =
        rawSnapshot !== null &&
        typeof rawSnapshot === "object" &&
        !Array.isArray(rawSnapshot) &&
        Array.isArray(rawSnapshot.entities);
      const snapshotEntities = isEnvelope
        ? rawSnapshot.entities
        : Array.isArray(rawSnapshot)
          ? rawSnapshot
          : [];
      const snapshotOperation =
        isEnvelope && typeof rawSnapshot.operation === "string" && rawSnapshot.operation.trim()
          ? rawSnapshot.operation.trim()
          : plan.operation;
      const snapshotId = `snp_${randomBytes(8).toString("hex")}`;
      const snapshotCreatedAt =
        isEnvelope && typeof rawSnapshot.capturedAt === "string" && rawSnapshot.capturedAt.trim()
          ? rawSnapshot.capturedAt.trim()
          : new Date().toISOString();
      const snapshotHash =
        isEnvelope && typeof rawSnapshot.snapshotHash === "string" && rawSnapshot.snapshotHash.trim()
          ? rawSnapshot.snapshotHash.trim()
          : sha256Hex(canonicalStringify(snapshotEntities));

      activeStore.saveSnapshot({
        snapshotId,
        planId: plan.planId,
        shopDomain: domain,
        operation: snapshotOperation,
        ...(isEnvelope && rawSnapshot.version !== undefined ? { version: rawSnapshot.version } : {}),
        capturedAt: snapshotCreatedAt,
        status: "ACTIVE",
        snapshotHash,
        entities: snapshotEntities,
        changes: plan.diff.changes,
        actor: actorName,
        approvedBy: approver,
        createdAt: snapshotCreatedAt,
        rolledBackAt: null,
        rolledBackBy: null,
        rollbackReceiptId: null,
        rollbackVerified: null,
      });

      // 2. Execute GraphQL mutations via adapter.
      const applyResult = await adapter.applyChanges(plan.operation, plan.diff.changes);
      const userErrors = Array.isArray(applyResult?.userErrors) ? applyResult.userErrors : [];
      const graphqlWritesExecuted = resolveWriteCount(applyResult, plan.diff.changes.length);

      // 3. Independently re-read affected entities via GraphQL to verify applied state.
      const verifyFn =
        typeof adapter.verifyAppliedState === "function"
          ? adapter.verifyAppliedState.bind(adapter)
          : adapter.readBackAndVerify.bind(adapter);
      const verification = await verifyFn(plan.operation, plan.diff.changes);
      const mismatches = Array.isArray(verification?.mismatches) ? verification.mismatches : [];
      const verified =
        Boolean(verification?.verified) && mismatches.length === 0 && userErrors.length === 0;
      const readbackHash =
        verification?.readbackHash ?? sha256Hex(canonicalStringify({ verified, mismatches }));

      // 4. Sign Ed25519 execution receipt binding all hashes and read-back proof.
      const timestamp = new Date().toISOString();
      const receiptId = `rcp_${randomBytes(8).toString("hex")}`;
      const receiptPayload = {
        receiptId,
        kind: "COMMIT",
        planId: plan.planId,
        snapshotId,
        shopDomain: domain,
        operation: plan.operation,
        policyHash: plan.policyHash,
        snapshotHash,
        diffHash: plan.diff.diffHash,
        readbackHash,
        verified,
        mismatches,
        actor: actorName,
        approvedBy: approver,
        timestamp,
      };
      const receipt = signReceipt(receiptPayload, activeKeys);

      activeStore.saveReceipt({
        receiptId,
        kind: "COMMIT",
        shopDomain: domain,
        planId: plan.planId,
        snapshotId,
        operation: plan.operation,
        verified,
        mismatches,
        userErrors,
        actor: actorName,
        approvedBy: approver,
        timestamp,
        createdAt: timestamp,
        receipt,
      });

      // 5. Mark plan committed (or committed with drift if read-back caught a mismatch).
      const finalStatus = verified ? "COMMITTED" : "COMMITTED_WITH_DRIFT";
      activeStore.savePlan({
        ...plan,
        status: finalStatus,
        approvedBy: approver,
        snapshotId,
        receiptId,
        committedAt: timestamp,
        updatedAt: timestamp,
      });

      return {
        committed: true,
        planId: plan.planId,
        snapshotId,
        receiptId,
        status: finalStatus,
        verified,
        mismatches,
        userErrors,
        appliedCount: applyResult?.appliedCount ?? 0,
        graphqlWritesExecuted,
        policyHash: plan.policyHash,
        snapshotHash,
        diffHash: plan.diff.diffHash,
        readbackHash,
        receipt,
      };
    } finally {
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

  async function rollbackSnapshot({ shopDomain, snapshotId, actor = "merchant" }) {
    const domain = normalizeDomain(shopDomain);
    const snapshot = activeStore.getSnapshot(snapshotId);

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

    inFlightSnapshots.add(snapshot.snapshotId);
    try {
      const adapter = adapterFactory(domain);
      const actorName = typeof actor === "string" && actor.trim() ? actor.trim() : "merchant";

      // 1. Apply inverse GraphQL writes restoring pre-write snapshot state.
      const restoreResult = await adapter.restoreSnapshot(snapshot);
      const userErrors = Array.isArray(restoreResult?.userErrors) ? restoreResult.userErrors : [];

      // 2. Independently re-read entities to verify restored pre-write state.
      const verification = await adapter.verifyRestoredState(snapshot);
      const mismatches = Array.isArray(verification?.mismatches) ? verification.mismatches : [];
      const verified =
        Boolean(verification?.verified) && mismatches.length === 0 && userErrors.length === 0;
      const readbackHash =
        verification?.readbackHash ?? sha256Hex(canonicalStringify({ verified, mismatches }));

      // 3. Sign Ed25519 rollback receipt.
      const timestamp = new Date().toISOString();
      const receiptId = `rcp_${randomBytes(8).toString("hex")}`;
      const linkedPlan = snapshot.planId ? activeStore.getPlan(snapshot.planId) : null;
      const receiptPayload = {
        receiptId,
        kind: "ROLLBACK",
        planId: snapshot.planId ?? null,
        snapshotId: snapshot.snapshotId,
        shopDomain: domain,
        operation: `rollback:${snapshot.operation}`,
        policyHash: linkedPlan?.policyHash ?? null,
        snapshotHash: snapshot.snapshotHash,
        diffHash: linkedPlan?.diff?.diffHash ?? null,
        readbackHash,
        verified,
        mismatches,
        actor: actorName,
        approvedBy: actorName,
        timestamp,
      };
      const receipt = signReceipt(receiptPayload, activeKeys);

      activeStore.saveReceipt({
        receiptId,
        kind: "ROLLBACK",
        shopDomain: domain,
        planId: snapshot.planId ?? null,
        snapshotId: snapshot.snapshotId,
        operation: `rollback:${snapshot.operation}`,
        verified,
        mismatches,
        userErrors,
        actor: actorName,
        approvedBy: actorName,
        timestamp,
        createdAt: timestamp,
        receipt,
      });

      // 4. Mark snapshot ROLLED_BACK so double-rollback is permanently refused.
      activeStore.saveSnapshot({
        ...snapshot,
        status: "ROLLED_BACK",
        rolledBackAt: timestamp,
        rolledBackBy: actorName,
        rollbackReceiptId: receiptId,
        rollbackVerified: verified,
      });

      return {
        rolledBack: true,
        snapshotId: snapshot.snapshotId,
        planId: snapshot.planId ?? null,
        status: "ROLLED_BACK",
        verified,
        mismatches,
        userErrors,
        restoredCount: restoreResult?.restoredCount ?? 0,
        readbackHash,
        receiptId,
        receipt,
      };
    } finally {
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

  function getPlan(planId) {
    return activeStore.getPlan(planId);
  }

  function getSnapshot(snapshotId) {
    return activeStore.getSnapshot(snapshotId);
  }

  function getReceipt(receiptId) {
    return activeStore.getReceipt(receiptId);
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
