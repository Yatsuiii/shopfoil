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

function timestampsEqual(a, b) {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  const ta = Date.parse(String(a));
  const tb = Date.parse(String(b));
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return Math.floor(ta / 1000) === Math.floor(tb / 1000);
  }
  return String(a) === String(b);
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
  const entities = Array.isArray(snapshotEntities) ? snapshotEntities : [];

  for (const change of changes) {
    const entity = findMatchingSnapshotEntity(entities, change);
    if (!entity) {
      if (
        change.before !== null &&
        change.before !== undefined ||
        change.entityType === "variant" ||
        change.entityType === "product" ||
        change.entityType === "page"
      ) {
        mismatches.push({
          entityId: change.entityId,
          field: change.field,
          expected: change.before ?? null,
          actual: null,
        });
      }
      continue;
    }

    if (change.entityType === "variant") {
      if (entity.existed === false || !entity.before) {
        mismatches.push({
          entityId: change.entityId,
          field: change.field,
          expected: change.before,
          actual: null,
        });
        continue;
      }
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
      if (entity.existed === false || !entity.before) {
        mismatches.push({
          entityId: change.entityId,
          field: change.field,
          expected: change.before,
          actual: null,
        });
        continue;
      }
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
      if (entity.parentExisted === false) {
        mismatches.push({
          entityId: change.entityId,
          field: "parentId",
          expected: change.parentId ?? null,
          actual: null,
        });
        continue;
      }
      const liveVal = entity.existed ? (entity.before?.value ?? null) : null;
      if (liveVal !== change.before) {
        mismatches.push({
          entityId: change.entityId,
          field: change.field,
          expected: change.before,
          actual: liveVal,
        });
      }
      if (
        entity.existed &&
        change.meta?.beforeType !== undefined &&
        change.meta.beforeType !== null &&
        entity.before?.type !== change.meta.beforeType
      ) {
        mismatches.push({
          entityId: change.entityId,
          field: `${change.field}:type`,
          expected: change.meta.beforeType,
          actual: entity.before?.type ?? null,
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
          change.meta?.beforeCode !== undefined &&
          entity.existed &&
          entity.before?.code !== change.meta.beforeCode
        ) {
          mismatches.push({
            entityId: change.entityId,
            field: "code",
            expected: change.meta.beforeCode,
            actual: entity.before?.code ?? null,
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
        if (
          change.meta?.beforeStartsAt !== undefined &&
          entity.existed &&
          !timestampsEqual(entity.before?.startsAt ?? null, change.meta.beforeStartsAt)
        ) {
          mismatches.push({
            entityId: change.entityId,
            field: "startsAt",
            expected: change.meta.beforeStartsAt,
            actual: entity.before?.startsAt ?? null,
          });
        }
        if (
          change.meta?.beforeEndsAt !== undefined &&
          entity.existed &&
          !timestampsEqual(entity.before?.endsAt ?? null, change.meta.beforeEndsAt)
        ) {
          mismatches.push({
            entityId: change.entityId,
            field: "endsAt",
            expected: change.meta.beforeEndsAt,
            actual: entity.before?.endsAt ?? null,
          });
        }
      }
    } else if (change.entityType === "page") {
      if (entity.existed === false || !entity.before) {
        mismatches.push({
          entityId: change.entityId,
          field: change.field,
          expected: change.before,
          actual: null,
        });
        continue;
      }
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
        if (
          change.meta?.beforePath !== undefined &&
          entity.existed &&
          normalizePath(entity.before?.path) !== normalizePath(change.meta.beforePath)
        ) {
          mismatches.push({
            entityId: change.entityId,
            field: "path",
            expected: normalizePath(change.meta.beforePath),
            actual: entity.before?.path ? normalizePath(entity.before.path) : null,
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

function collectResolvedIdMaps(applyResult = null, readbackRecords = null) {
  const discountIdByCode = new Map();
  const discountCreateFailedCodes = new Set();
  const redirectIdByPath = new Map();
  const redirectCreateFailedPaths = new Set();
  const metafieldIdByKey = new Map();

  const mutationLog = Array.isArray(applyResult?.mutationLog) ? applyResult.mutationLog : [];
  for (const entry of mutationLog) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    if (entry.mutation === "discountCodeBasicCreate" && entry.code) {
      const codeKey = String(entry.code).trim().toLowerCase();
      if (entry.createdId) {
        discountIdByCode.set(codeKey, entry.createdId);
      } else if (entry.userErrorCount > 0) {
        discountCreateFailedCodes.add(codeKey);
      }
    }
    if (entry.mutation === "urlRedirectCreate" && entry.path) {
      const pathKey = normalizePath(entry.path);
      if (entry.createdId) {
        redirectIdByPath.set(pathKey, entry.createdId);
      } else if (entry.userErrorCount > 0) {
        redirectCreateFailedPaths.add(pathKey);
      }
    }
  }

  const records = Array.isArray(readbackRecords) ? readbackRecords : [];
  for (const rec of records) {
    if (!rec || typeof rec !== "object") {
      continue;
    }
    if (
      rec.entityType === "discount" &&
      rec.code &&
      rec.entityId &&
      !String(rec.entityId).startsWith("discount:new:")
    ) {
      discountIdByCode.set(String(rec.code).trim().toLowerCase(), rec.entityId);
    }
    if (
      rec.entityType === "redirect" &&
      rec.path &&
      rec.entityId &&
      !String(rec.entityId).startsWith("redirect:new:")
    ) {
      redirectIdByPath.set(normalizePath(rec.path), rec.entityId);
    }
    if (
      rec.entityType === "metafield" &&
      rec.resolvedEntityId &&
      rec.parentId &&
      rec.namespace &&
      rec.key
    ) {
      metafieldIdByKey.set(`${rec.parentId}:${rec.namespace}.${rec.key}`, rec.resolvedEntityId);
    }
  }

  return {
    discountIdByCode,
    discountCreateFailedCodes,
    redirectIdByPath,
    redirectCreateFailedPaths,
    metafieldIdByKey,
  };
}

function resolveSnapshotEntityIds(entities, applyResult = null, readbackRecords = null) {
  if (!Array.isArray(entities) || entities.length === 0) {
    return [];
  }
  const { discountIdByCode, redirectIdByPath, metafieldIdByKey } = collectResolvedIdMaps(
    applyResult,
    readbackRecords,
  );

  return entities.map((entity) => {
    if (
      entity.entityType === "discount" &&
      String(entity.entityId).startsWith("discount:new:") &&
      entity.code
    ) {
      const resolved = discountIdByCode.get(String(entity.code).trim().toLowerCase());
      if (resolved) {
        return { ...entity, entityId: resolved };
      }
    }
    if (
      entity.entityType === "redirect" &&
      String(entity.entityId).startsWith("redirect:new:") &&
      entity.path
    ) {
      const resolved = redirectIdByPath.get(normalizePath(entity.path));
      if (resolved) {
        return { ...entity, entityId: resolved };
      }
    }
    if (
      entity.entityType === "metafield" &&
      String(entity.entityId).startsWith("metafield:") &&
      entity.parentId &&
      entity.namespace &&
      entity.key
    ) {
      const resolved = metafieldIdByKey.get(`${entity.parentId}:${entity.namespace}.${entity.key}`);
      if (resolved) {
        return { ...entity, entityId: resolved };
      }
    }
    return entity;
  });
}

function findMatchingReadbackRecord(readbackRecords, change, resolvedId) {
  if (!Array.isArray(readbackRecords) || readbackRecords.length === 0) {
    return null;
  }
  if (change.entityType === "discount") {
    const codeLower = change.meta?.code ? String(change.meta.code).trim().toLowerCase() : null;
    return (
      readbackRecords.find(
        (r) =>
          r.entityType === "discount" &&
          r.field === change.field &&
          (r.entityId === resolvedId ||
            r.entityId === change.entityId ||
            (codeLower && r.code && String(r.code).trim().toLowerCase() === codeLower)),
      ) ?? null
    );
  }
  if (change.entityType === "redirect") {
    const normPath = change.meta?.path ? normalizePath(change.meta.path) : null;
    return (
      readbackRecords.find(
        (r) =>
          r.entityType === "redirect" &&
          (r.entityId === resolvedId ||
            r.entityId === change.entityId ||
            (normPath && r.path && normalizePath(r.path) === normPath)),
      ) ?? null
    );
  }
  if (change.entityType === "metafield") {
    const { namespace, key } = parseMetafieldChangeParts(change);
    return (
      readbackRecords.find(
        (r) =>
          r.entityType === "metafield" &&
          r.field === change.field &&
          (r.entityId === change.entityId ||
            (r.parentId === change.parentId && r.namespace === namespace && r.key === key)),
      ) ?? null
    );
  }
  return (
    readbackRecords.find(
      (r) =>
        r.entityType === change.entityType &&
        r.field === change.field &&
        (r.entityId === resolvedId || r.entityId === change.entityId),
    ) ?? null
  );
}

function buildCommittedAfter(
  changes,
  verificationMismatches = [],
  applyResult = null,
  readbackRecords = null,
) {
  const {
    discountIdByCode,
    discountCreateFailedCodes,
    redirectIdByPath,
    redirectCreateFailedPaths,
    metafieldIdByKey,
  } = collectResolvedIdMaps(applyResult, readbackRecords);

  const mismatchesByEntity = new Map();
  for (const m of verificationMismatches) {
    if (m && m.entityId && m.field) {
      if (!mismatchesByEntity.has(m.entityId)) {
        mismatchesByEntity.set(m.entityId, new Map());
      }
      mismatchesByEntity.get(m.entityId).set(m.field, m.actual);
    }
  }

  return changes.map((change) => {
    const next = {
      ...change,
      ...(change.meta ? { meta: { ...change.meta } } : {}),
    };

    // Resolve real GID for newly created entities.
    let resolvedId = change.entityId;
    if (change.entityType === "discount" && change.meta?.code) {
      const codeKey = String(change.meta.code).trim().toLowerCase();
      if (discountIdByCode.has(codeKey)) {
        resolvedId = discountIdByCode.get(codeKey);
      }
    } else if (change.entityType === "redirect" && change.meta?.path) {
      const pathKey = normalizePath(change.meta.path);
      if (redirectIdByPath.has(pathKey)) {
        resolvedId = redirectIdByPath.get(pathKey);
      }
    } else if (change.entityType === "metafield") {
      const { namespace, key } = parseMetafieldChangeParts(change);
      const mfKey = `${change.parentId}:${namespace}.${key}`;
      if (metafieldIdByKey.has(mfKey)) {
        resolvedId = metafieldIdByKey.get(mfKey);
      }
    }

    const rec = findMatchingReadbackRecord(readbackRecords, change, resolvedId);
    if (
      rec?.entityId &&
      !String(rec.entityId).startsWith("discount:new:") &&
      !String(rec.entityId).startsWith("redirect:new:")
    ) {
      resolvedId = rec.entityId;
    }
    next.entityId = resolvedId;

    const entityMismatches = new Map();
    if (mismatchesByEntity.has(change.entityId)) {
      for (const [f, v] of mismatchesByEntity.get(change.entityId).entries()) {
        entityMismatches.set(f, v);
      }
    }
    if (resolvedId !== change.entityId && mismatchesByEntity.has(resolvedId)) {
      for (const [f, v] of mismatchesByEntity.get(resolvedId).entries()) {
        entityMismatches.set(f, v);
      }
    }

    // Apply read-back actual values first, then overlay any explicit mismatch values.
    if (rec && Object.prototype.hasOwnProperty.call(rec, "actual")) {
      if (change.entityType === "redirect" && change.after === "DELETE") {
        next.after = rec.actual === "DELETED" ? "DELETE" : rec.actual;
      } else {
        next.after = rec.actual;
      }
    }
    if (entityMismatches.has(change.field)) {
      next.after = entityMismatches.get(change.field);
    }

    if (change.entityType === "discount") {
      const origAction = change.meta?.action ?? (change.before === null ? "create" : "update");
      const codeKey = change.meta?.code ? String(change.meta.code).trim().toLowerCase() : null;
      const meta = { ...(next.meta ?? {}) };
      if (rec) {
        if (rec.title !== undefined && rec.title !== null) meta.title = rec.title;
        if (rec.status !== undefined && rec.status !== null) meta.status = rec.status;
        if (rec.startsAt !== undefined) meta.startsAt = rec.startsAt;
        if (rec.endsAt !== undefined) meta.endsAt = rec.endsAt;
      }
      if (entityMismatches.has("title")) meta.title = entityMismatches.get("title");
      if (entityMismatches.has("status")) meta.status = entityMismatches.get("status");
      if (entityMismatches.has("startsAt")) meta.startsAt = entityMismatches.get("startsAt");
      if (entityMismatches.has("endsAt")) meta.endsAt = entityMismatches.get("endsAt");

      const createFailed =
        origAction === "create" &&
        (next.after === null ||
          (rec && rec.actual === null && rec.status === null) ||
          (codeKey &&
            discountCreateFailedCodes.has(codeKey) &&
            !discountIdByCode.has(codeKey) &&
            (!rec || rec.actual === null)));

      if (createFailed) {
        next.existed = false;
        next.action = "create_failed";
        next.after = null;
        meta.action = "create_failed";
        meta.existed = false;
        delete meta.status;
      } else {
        next.existed = next.after !== null || (rec?.status !== null && rec?.status !== undefined);
        meta.existed = next.existed;
      }
      next.meta = meta;
    } else if (change.entityType === "redirect") {
      const origAction =
        change.meta?.action ??
        (change.after === "DELETE"
          ? "delete"
          : change.before === null
            ? "create"
            : "update");
      const pathKey = change.meta?.path ? normalizePath(change.meta.path) : null;
      const meta = { ...(next.meta ?? {}) };
      if (rec?.path) {
        meta.path = rec.path;
      }
      if (entityMismatches.has("path") && entityMismatches.get("path") !== null) {
        meta.path = entityMismatches.get("path");
      }

      const createFailed =
        origAction === "create" &&
        (next.after === null ||
          (pathKey &&
            redirectCreateFailedPaths.has(pathKey) &&
            !redirectIdByPath.has(pathKey) &&
            (!rec || rec.actual === null)));

      if (createFailed) {
        next.existed = false;
        next.action = "create_failed";
        next.after = null;
        meta.action = "create_failed";
        meta.existed = false;
      } else if (origAction === "delete") {
        const deleted = next.after === "DELETE" || next.after === "DELETED";
        next.existed = !deleted;
        if (deleted) {
          next.after = "DELETE";
        }
        meta.existed = next.existed;
      } else {
        next.existed = next.after !== null;
        meta.existed = next.existed;
      }
      next.meta = meta;
    } else if (change.entityType === "metafield") {
      const meta = { ...(next.meta ?? {}) };
      if (rec?.type !== undefined && rec.type !== null) {
        meta.type = rec.type;
      }
      const typeField = `${change.field}:type`;
      if (entityMismatches.has(typeField)) {
        meta.type = entityMismatches.get(typeField);
      }
      if (change.before === null && next.after === null) {
        next.existed = false;
        next.action = "create_failed";
        meta.action = "create_failed";
        meta.existed = false;
      } else {
        next.existed = next.after !== null;
        meta.existed = next.existed;
      }
      next.meta = meta;
    }

    return next;
  });
}

function findSnapshotEntityForMismatch(snapshot, mismatch) {
  const entities = Array.isArray(snapshot?.entities) ? snapshot.entities : [];
  const direct = entities.find((e) => e.entityId === mismatch.entityId);
  if (direct) {
    return direct;
  }

  const committedList = Array.isArray(snapshot?.committedAfter) ? snapshot.committedAfter : [];
  const changesList = Array.isArray(snapshot?.changes) ? snapshot.changes : [];
  const refChange =
    committedList.find((c) => c.entityId === mismatch.entityId) ??
    changesList.find((c) => c.entityId === mismatch.entityId) ??
    null;

  if (refChange?.entityType === "discount" || mismatch.code) {
    const code = refChange?.meta?.code ?? mismatch.code ?? null;
    if (code) {
      const codeLower = String(code).trim().toLowerCase();
      const byCode = entities.find(
        (e) =>
          e.entityType === "discount" &&
          ((e.code && String(e.code).trim().toLowerCase() === codeLower) ||
            (e.before?.code && String(e.before.code).trim().toLowerCase() === codeLower)),
      );
      if (byCode) {
        return byCode;
      }
    }
  }

  if (refChange?.entityType === "redirect" || mismatch.path) {
    const pathVal = refChange?.meta?.path ?? mismatch.path ?? null;
    if (pathVal) {
      const normPath = normalizePath(pathVal);
      const byPath = entities.find(
        (e) =>
          e.entityType === "redirect" &&
          ((e.path && normalizePath(e.path) === normPath) ||
            (e.before?.path && normalizePath(e.before.path) === normPath)),
      );
      if (byPath) {
        return byPath;
      }
    }
  }

  if (typeof mismatch.field === "string" && mismatch.field.startsWith("metafield:")) {
    const rawField = mismatch.field.endsWith(":type")
      ? mismatch.field.slice(0, -":type".length)
      : mismatch.field;
    const parts = rawField.slice("metafield:".length).split(".");
    const namespace = parts[0];
    const key = parts.slice(1).join(".");
    const byMf = entities.find(
      (e) =>
        e.entityType === "metafield" &&
        e.namespace === namespace &&
        e.key === key &&
        (!refChange?.parentId || e.parentId === refChange.parentId),
    );
    if (byMf) {
      return byMf;
    }
  }

  // Fallback for single-entity discount/redirect snapshots when GID was not yet persisted on entity.
  if (
    typeof mismatch.entityId === "string" &&
    mismatch.entityId.includes("DiscountCodeNode")
  ) {
    const newDiscounts = entities.filter(
      (e) => e.entityType === "discount" && String(e.entityId).startsWith("discount:new:"),
    );
    if (newDiscounts.length === 1) {
      return newDiscounts[0];
    }
  }
  if (
    typeof mismatch.entityId === "string" &&
    mismatch.entityId.includes("UrlRedirect")
  ) {
    const newRedirects = entities.filter(
      (e) => e.entityType === "redirect" && String(e.entityId).startsWith("redirect:new:"),
    );
    if (newRedirects.length === 1) {
      return newRedirects[0];
    }
  }

  return null;
}

function valueMatchesSnapshotBefore(snapshot, mismatch) {
  const entity = findSnapshotEntityForMismatch(snapshot, mismatch);
  if (!entity) {
    return false;
  }
  if (entity.entityType === "variant") {
    if (mismatch.field === "priceCents") {
      return mismatch.actual === entity.before?.priceCents;
    }
    if (mismatch.field === "price") {
      return mismatch.actual === entity.before?.price;
    }
    return mismatch.actual === entity.before?.[mismatch.field];
  }
  if (entity.entityType === "product") {
    if (mismatch.field === "tags") {
      return tagSetsEqual(mismatch.actual, entity.before?.tags);
    }
    return mismatch.actual === entity.before?.[mismatch.field];
  }
  if (entity.entityType === "metafield") {
    if (typeof mismatch.field === "string" && mismatch.field.endsWith(":type")) {
      const expectedBeforeType = entity.existed ? (entity.before?.type ?? null) : null;
      return mismatch.actual === expectedBeforeType;
    }
    const expectedBefore = entity.existed ? (entity.before?.value ?? null) : null;
    return mismatch.actual === expectedBefore;
  }
  if (entity.entityType === "page") {
    return mismatch.actual === entity.before?.[mismatch.field];
  }
  if (entity.entityType === "discount") {
    if (!entity.existed) {
      return (
        mismatch.actual === "EXPIRED" ||
        mismatch.actual === "DELETED" ||
        mismatch.actual === null
      );
    }
    if (mismatch.field === "startsAt" || mismatch.field === "endsAt") {
      return timestampsEqual(mismatch.actual, entity.before?.[mismatch.field] ?? null);
    }
    return mismatch.actual === entity.before?.[mismatch.field];
  }
  if (entity.entityType === "redirect") {
    if (!entity.existed) {
      return mismatch.actual === null;
    }
    if (mismatch.field === "path") {
      return normalizePath(mismatch.actual) === normalizePath(entity.before?.path);
    }
    if (mismatch.field === "status") {
      return mismatch.actual === entity.before?.target;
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

  function stripCommittingMeta(planObj) {
    if (!planObj || typeof planObj !== "object") {
      return planObj;
    }
    const copy = { ...planObj };
    delete copy.preCommitStatus;
    delete copy.committingStartedAt;
    return copy;
  }

  async function buildRollingPriceBaselines(domain) {
    if (typeof activeStore.listSnapshots !== "function") {
      return {};
    }
    const snapshots = await Promise.resolve(activeStore.listSnapshots(domain));
    if (!Array.isArray(snapshots) || snapshots.length === 0) {
      return {};
    }
    const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
    const earliestByVariant = new Map();
    for (const snap of snapshots) {
      if (!snap || snap.status === "ROLLED_BACK" || snap.status === "COMMITTING") {
        continue;
      }
      const rawTs = snap.capturedAt || snap.createdAt;
      const tsMs =
        typeof rawTs === "string" || typeof rawTs === "number"
          ? Date.parse(String(rawTs))
          : Number.NaN;
      if (!Number.isFinite(tsMs) || tsMs < cutoffMs) {
        continue;
      }
      const entities = Array.isArray(snap.entities) ? snap.entities : [];
      for (const entity of entities) {
        if (!entity || entity.entityType !== "variant" || !entity.entityId) {
          continue;
        }
        const priceCents = entity.before?.priceCents;
        if (typeof priceCents !== "number" || !Number.isFinite(priceCents)) {
          continue;
        }
        const existing = earliestByVariant.get(entity.entityId);
        if (
          !existing ||
          tsMs < existing.tsMs ||
          (tsMs === existing.tsMs && priceCents > existing.baselinePriceCents)
        ) {
          earliestByVariant.set(entity.entityId, {
            baselinePriceCents: priceCents,
            since: typeof rawTs === "string" ? rawTs : new Date(tsMs).toISOString(),
            tsMs,
          });
        }
      }
    }
    const baselines = {};
    for (const [entityId, entry] of earliestByVariant.entries()) {
      baselines[entityId] = {
        baselinePriceCents: entry.baselinePriceCents,
        since: entry.since,
      };
    }
    return baselines;
  }

  async function previewPlan({
    shopDomain,
    actor = "agent",
    operation,
    inputs,
    skipPersistIfEmpty = false,
  }) {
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
    const rollingBaselines =
      diff.operation === "price_update" && changes.length > 0
        ? await buildRollingPriceBaselines(domain)
        : undefined;
    const policyResult = evaluatePolicy(
      policy,
      diff,
      rollingBaselines ? { rollingBaselines } : undefined,
    );
    const status = decisionToPlanStatus(policyResult.decision);
    const actorName = typeof actor === "string" && actor.trim() ? actor.trim() : "agent";
    const now = new Date().toISOString();

    if (skipPersistIfEmpty && changes.length === 0) {
      return {
        planId: null,
        shopDomain: domain,
        actor: actorName,
        operation: diff.operation,
        status,
        decision: policyResult.decision,
        policyResult,
        diff,
        policyHash,
        createdAt: now,
      };
    }

    const planId = `pln_${randomBytes(8).toString("hex")}`;

    const planRecord = {
      planId,
      shopDomain: domain,
      actor: actorName,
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
      const effectiveLatestStatus =
        storeLockClaimed &&
        latestPlan.status === "COMMITTING" &&
        (latestPlan.preCommitStatus === "PLANNED" ||
          latestPlan.preCommitStatus === "PENDING_APPROVAL")
          ? latestPlan.preCommitStatus
          : latestPlan.status;
      if (
        effectiveLatestStatus === "COMMITTED" ||
        effectiveLatestStatus === "COMMITTED_WITH_DRIFT"
      ) {
        return {
          committed: false,
          alreadyCommitted: true,
          planId: latestPlan.planId,
          status: effectiveLatestStatus,
          snapshotId: latestPlan.snapshotId,
          receiptId: latestPlan.receiptId,
          reason: "Plan is already committed or in progress",
          graphqlWritesExecuted: 0,
        };
      }
      if (effectiveLatestStatus === "DENIED" || latestPlan.decision === "DENY") {
        if (storeLockClaimed && latestPlan.status === "COMMITTING") {
          await Promise.resolve(
            activeStore.savePlan({
              ...stripCommittingMeta(latestPlan),
              status: effectiveLatestStatus,
              updatedAt: new Date().toISOString(),
            }),
          );
        }
        return {
          committed: false,
          planId: latestPlan.planId,
          status: "DENIED",
          decision: "DENY",
          reason: "Plan was denied by store guardrail policy; zero GraphQL writes executed",
          violations: latestPlan.policyResult?.violations ?? [],
          graphqlWritesExecuted: 0,
        };
      }
      if (effectiveLatestStatus === "REJECTED") {
        return {
          committed: false,
          planId: latestPlan.planId,
          status: "REJECTED",
          reason: "Plan was rejected and cannot be committed",
          graphqlWritesExecuted: 0,
        };
      }
      if (effectiveLatestStatus === "PENDING_APPROVAL" && !approver) {
        if (storeLockClaimed && latestPlan.status === "COMMITTING") {
          await Promise.resolve(
            activeStore.savePlan({
              ...stripCommittingMeta(latestPlan),
              status: effectiveLatestStatus,
              updatedAt: new Date().toISOString(),
            }),
          );
        }
        return {
          committed: false,
          planId: latestPlan.planId,
          status: "PENDING_APPROVAL",
          decision: "NEEDS_APPROVAL",
          reason: "Human approval required in Shopify Admin",
          violations: latestPlan.policyResult?.violations ?? [],
          graphqlWritesExecuted: 0,
        };
      }
      if (effectiveLatestStatus !== "PLANNED" && effectiveLatestStatus !== "PENDING_APPROVAL") {
        return {
          committed: false,
          planId: latestPlan.planId,
          status: effectiveLatestStatus,
          reason: `Plan status '${effectiveLatestStatus}' is not eligible for commit`,
          graphqlWritesExecuted: 0,
        };
      }

      const preCommitStatus = effectiveLatestStatus;
      let snapshotPersisted = false;
      const adapter = adapterFactory(domain);
      const actorName = typeof actor === "string" && actor.trim() ? actor.trim() : "agent";

      let isEnvelope;
      let rawSnapshot;
      let snapshotOperation;
      let snapshotCreatedAt;
      let livePolicy;
      let livePolicyHash;
      let recheck;
      let enrichedEntities;
      let snapshotId;
      let snapshotHash;
      let snapshotRecord;

      try {
        // 1. Fetch live Shopify pre-write snapshot BEFORE any GraphQL mutation.
        rawSnapshot = await adapter.snapshotEntities(latestPlan.diff.changes);
        isEnvelope =
          rawSnapshot !== null &&
          typeof rawSnapshot === "object" &&
          !Array.isArray(rawSnapshot) &&
          Array.isArray(rawSnapshot.entities);
        const rawEntities = isEnvelope
          ? rawSnapshot.entities
          : Array.isArray(rawSnapshot)
            ? rawSnapshot
            : [];
        snapshotOperation =
          isEnvelope && typeof rawSnapshot.operation === "string" && rawSnapshot.operation.trim()
            ? rawSnapshot.operation.trim()
            : latestPlan.operation;
        snapshotCreatedAt =
          isEnvelope && typeof rawSnapshot.capturedAt === "string" && rawSnapshot.capturedAt.trim()
            ? rawSnapshot.capturedAt.trim()
            : new Date().toISOString();

        // 2. Pre-commit CAS check: verify live Shopify state still matches previewed before values.
        const casMismatches = checkPreCommitCas(latestPlan.diff.changes, rawEntities);
        if (casMismatches.length > 0) {
          await Promise.resolve(
            activeStore.savePlan({
              ...stripCommittingMeta(latestPlan),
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

        // 3. Live policy re-check against current store policy, rolling 24h baselines, and live tags/collections.
        const storedLivePolicy = await Promise.resolve(activeStore.getPolicy(domain));
        livePolicy = storedLivePolicy
          ? normalizePolicy(storedLivePolicy)
          : normalizePolicy(DEFAULT_POLICY);
        livePolicyHash = sha256Hex(canonicalStringify(livePolicy));
        const freshDiff = enrichDiffWithLiveTagsAndCollections(latestPlan.diff, rawEntities);
        const rollingBaselines =
          latestPlan.operation === "price_update"
            ? await buildRollingPriceBaselines(domain)
            : undefined;
        recheck = evaluatePolicy(
          livePolicy,
          freshDiff,
          rollingBaselines ? { rollingBaselines } : undefined,
        );

        if (recheck.decision === "DENY") {
          await Promise.resolve(
            activeStore.savePlan({
              ...stripCommittingMeta(latestPlan),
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
              ...stripCommittingMeta(latestPlan),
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

        // 4. Attach mutatedFields/expectedAfter and prepare pre-write snapshot record.
        const enriched = enrichSnapshotWithMutatedMetadata(rawEntities, latestPlan.diff.changes);
        enrichedEntities = enriched.enrichedEntities;
        snapshotId = `snp_${randomBytes(8).toString("hex")}`;
        snapshotHash = sha256Hex(canonicalStringify(enrichedEntities));

        snapshotRecord = {
          snapshotId,
          planId: latestPlan.planId,
          shopDomain: domain,
          operation: snapshotOperation,
          ...(isEnvelope && rawSnapshot.version !== undefined ? { version: rawSnapshot.version } : {}),
          capturedAt: snapshotCreatedAt,
          status: "COMMITTING",
          snapshotHash,
          entities: enrichedEntities,
          changes: latestPlan.diff.changes,
          mutatedFields: enriched.mutatedFields,
          expectedAfter: enriched.expectedAfter,
          committedAfter: null,
          actor: actorName,
          approvedBy: approver,
          createdAt: snapshotCreatedAt,
          rolledBackAt: null,
          rolledBackBy: null,
          rollbackReceiptId: null,
          rollbackVerified: null,
        };
      } catch (err) {
        if (storeLockClaimed && !snapshotPersisted) {
          const reverted = stripCommittingMeta(latestPlan);
          reverted.status = preCommitStatus;
          reverted.updatedAt = new Date().toISOString();
          try {
            await Promise.resolve(activeStore.savePlan(reverted));
          } catch {
            // Preserve original error if reverting pre-commit plan status fails.
          }
        }
        throw err;
      }

      // Persist pre-write snapshot BEFORE mutation; once started, never revert COMMITTING back to preCommitStatus.
      snapshotPersisted = true;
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
        const partialReadbackRecords = Array.isArray(partialVerification?.readbackRecords)
          ? partialVerification.readbackRecords
          : null;
        let partialSnapshotHash = snapshotHash;
        if (partialVerification !== null) {
          const partialFinalEntities = resolveSnapshotEntityIds(
            enrichedEntities,
            null,
            partialReadbackRecords,
          );
          partialSnapshotHash = sha256Hex(canonicalStringify(partialFinalEntities));
          const partialCommittedAfter = buildCommittedAfter(
            latestPlan.diff.changes,
            partialMismatches,
            null,
            partialReadbackRecords,
          );
          await Promise.resolve(
            activeStore.saveSnapshot({
              ...snapshotRecord,
              status: "PARTIAL_FAILURE",
              entities: partialFinalEntities,
              snapshotHash: partialSnapshotHash,
              committedAfter: partialCommittedAfter,
            }),
          );
        } else {
          await Promise.resolve(
            activeStore.saveSnapshot({
              ...snapshotRecord,
              status: "PARTIAL_FAILURE",
              committedAfter: null,
            }),
          );
        }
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
          snapshotHash: partialSnapshotHash,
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
            ...stripCommittingMeta(latestPlan),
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
      let verification = null;
      let readBackError = null;
      try {
        verification = await verifyFn(latestPlan.operation, latestPlan.diff.changes);
      } catch (err) {
        readBackError = err?.message ?? String(err);
        verification = null;
      }

      const mismatches = Array.isArray(verification?.mismatches) ? verification.mismatches : [];
      const readbackRecords = Array.isArray(verification?.readbackRecords)
        ? verification.readbackRecords
        : null;
      const verified =
        readBackError === null &&
        Boolean(verification?.verified) &&
        mismatches.length === 0 &&
        userErrors.length === 0;
      const readbackHash =
        verification?.readbackHash ??
        sha256Hex(
          canonicalStringify(
            readBackError
              ? { verified: false, readBackError, mismatches }
              : { verified, mismatches },
          ),
        );

      // Persist resolved real GIDs and post-commit read-back state, recomputing snapshotHash over final entities.
      const finalEntities = resolveSnapshotEntityIds(
        enrichedEntities,
        applyResult,
        readbackRecords,
      );
      const finalSnapshotHash = sha256Hex(canonicalStringify(finalEntities));
      const committedAfter = buildCommittedAfter(
        latestPlan.diff.changes,
        mismatches,
        applyResult,
        readbackRecords,
      );
      await Promise.resolve(
        activeStore.saveSnapshot({
          ...snapshotRecord,
          status: "ACTIVE",
          entities: finalEntities,
          snapshotHash: finalSnapshotHash,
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
        snapshotHash: finalSnapshotHash,
        diffHash: latestPlan.diff.diffHash,
        readbackHash,
        verified,
        ...(readBackError ? { readBackError } : {}),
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
          ...(readBackError ? { readBackError } : {}),
          mismatches,
          userErrors,
          actor: actorName,
          approvedBy: approver,
          timestamp,
          createdAt: timestamp,
          receipt,
        }),
      );

      // 8. Mark plan committed (or committed with drift if read-back caught a mismatch or failed).
      const finalStatus = verified ? "COMMITTED" : "COMMITTED_WITH_DRIFT";
      await Promise.resolve(
        activeStore.savePlan({
          ...stripCommittingMeta(latestPlan),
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
        ...(readBackError ? { readBackError } : {}),
        mismatches,
        userErrors,
        appliedCount: applyResult?.appliedCount ?? 0,
        graphqlWritesExecuted,
        policyHash: livePolicyHash,
        snapshotHash: finalSnapshotHash,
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

  async function rejectPlan({
    shopDomain,
    planId,
    rejectedBy = "merchant",
    reason = "Rejected by merchant",
  }) {
    const domain = normalizeDomain(shopDomain);
    const plan = await Promise.resolve(activeStore.getPlan(planId, domain));

    if (!plan || plan.shopDomain !== domain) {
      return {
        rejected: false,
        planId,
        status: "NOT_FOUND",
        reason: "Plan not found for shop",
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

    if (plan.status === "COMMITTED" || plan.status === "COMMITTED_WITH_DRIFT") {
      return {
        rejected: false,
        planId: plan.planId,
        status: plan.status,
        reason: "Cannot reject a plan that has already been committed",
      };
    }

    if (plan.status !== "PLANNED" && plan.status !== "PENDING_APPROVAL") {
      return {
        rejected: false,
        planId: plan.planId,
        status: plan.status,
        reason: `Cannot reject a plan with status '${plan.status}'`,
      };
    }

    if (inFlightPlans.has(plan.planId)) {
      return {
        rejected: false,
        planId: plan.planId,
        status: "IN_PROGRESS",
        reason: "Plan commit is currently in progress",
      };
    }

    let storeLockClaimed = false;
    inFlightPlans.add(plan.planId);
    try {
      if (typeof activeStore.claimPlanForCommit === "function") {
        const claimRes = await activeStore.claimPlanForCommit(domain, plan.planId, {
          mode: "reject",
        });
        if (!claimRes || claimRes.claimed !== true) {
          return {
            rejected: false,
            planId: plan.planId,
            status: claimRes?.status || "IN_PROGRESS",
            reason: claimRes?.reason || "Plan is already committed or in progress",
          };
        }
        storeLockClaimed = true;
      }

      const latestPlan = await Promise.resolve(activeStore.getPlan(plan.planId, domain));
      if (!latestPlan || latestPlan.shopDomain !== domain) {
        return {
          rejected: false,
          planId: plan.planId,
          status: "NOT_FOUND",
          reason: "Plan not found for shop",
        };
      }

      if (latestPlan.status === "REJECTED") {
        return {
          rejected: false,
          alreadyRejected: true,
          planId: latestPlan.planId,
          status: "REJECTED",
          reason: "Plan is already rejected",
        };
      }

      if (latestPlan.status === "COMMITTED" || latestPlan.status === "COMMITTED_WITH_DRIFT") {
        return {
          rejected: false,
          planId: latestPlan.planId,
          status: latestPlan.status,
          reason: "Cannot reject a plan that has already been committed",
        };
      }

      if (latestPlan.status !== "PLANNED" && latestPlan.status !== "PENDING_APPROVAL") {
        return {
          rejected: false,
          planId: latestPlan.planId,
          status: latestPlan.status,
          reason: `Cannot reject a plan with status '${latestPlan.status}'`,
        };
      }

      const updatedAt = new Date().toISOString();
      const actorName =
        typeof rejectedBy === "string" && rejectedBy.trim() ? rejectedBy.trim() : "merchant";
      const safeReason =
        typeof reason === "string" && reason.trim() ? reason.trim() : "Rejected by merchant";

      await Promise.resolve(
        activeStore.savePlan({
          ...stripCommittingMeta(latestPlan),
          status: "REJECTED",
          rejectedBy: actorName,
          rejectionReason: safeReason,
          updatedAt,
        }),
      );

      return {
        rejected: true,
        planId: latestPlan.planId,
        status: "REJECTED",
        rejectedBy: actorName,
        reason: safeReason,
        updatedAt,
      };
    } finally {
      if (storeLockClaimed && typeof activeStore.releasePlanLock === "function") {
        try {
          await activeStore.releasePlanLock(domain, plan.planId);
        } catch {
          // Ignore lock release failure after reject finishes.
        }
      }
      inFlightPlans.delete(plan.planId);
    }
  }

  async function rollbackSnapshot({
    shopDomain,
    snapshotId,
    actor = "merchant",
    approvedBy = null,
    force = false,
  }) {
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

    if (
      snapshot.status === "COMMITTING" ||
      (snapshot.planId && inFlightPlans.has(snapshot.planId))
    ) {
      return {
        rolledBack: false,
        snapshotId: snapshot.snapshotId,
        status: "COMMIT_IN_PROGRESS",
        conflict: true,
        reason:
          "Commit is currently in progress for this snapshot; wait until commit completes before rolling back",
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

      if (
        latestSnapshot.status === "COMMITTING" ||
        (latestSnapshot.planId && inFlightPlans.has(latestSnapshot.planId))
      ) {
        return {
          rolledBack: false,
          snapshotId: latestSnapshot.snapshotId,
          status: "COMMIT_IN_PROGRESS",
          conflict: true,
          reason:
            "Commit is currently in progress for this snapshot; wait until commit completes before rolling back",
          graphqlWritesExecuted: 0,
        };
      }

      const adapter = adapterFactory(domain);
      const actorName = typeof actor === "string" && actor.trim() ? actor.trim() : "merchant";
      const approver =
        typeof approvedBy === "string" && approvedBy.trim() ? approvedBy.trim() : null;

      // 1. Pre-rollback CAS check: fail closed on unverified post-commit state and detect external edits unless force=true.
      if (!force && !latestSnapshot.committedAfter) {
        return {
          rolledBack: false,
          status: "ROLLBACK_CONFLICT",
          conflict: true,
          snapshotId: latestSnapshot.snapshotId,
          mismatches: [],
          reason:
            "Post-commit state could not be verified; inspect live Shopify catalog in Shopify Admin before forcing rollback",
          graphqlWritesExecuted: 0,
        };
      }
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
            ? latestSnapshot.committedAfter.map((c) => {
                if (!c.meta) {
                  return { ...c, before: c.after };
                }
                const cleanMeta = { ...c.meta };
                delete cleanMeta.beforeCode;
                delete cleanMeta.beforeTitle;
                delete cleanMeta.beforeStatus;
                delete cleanMeta.beforeStartsAt;
                delete cleanMeta.beforeEndsAt;
                delete cleanMeta.beforePath;
                delete cleanMeta.beforeType;
                return { ...c, before: c.after, meta: cleanMeta };
              })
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

      // 2 & 3. Apply inverse GraphQL writes and independently verify restored state with crash safety.
      let restoreResult = null;
      let restoreUserErrors = [];
      let verification = null;
      let rollbackError = null;
      try {
        restoreResult = await adapter.restoreSnapshot(latestSnapshot);
        restoreUserErrors = Array.isArray(restoreResult?.userErrors)
          ? restoreResult.userErrors
          : [];
        verification = await adapter.verifyRestoredState(latestSnapshot);
      } catch (err) {
        rollbackError = err?.message ?? String(err);
        if (restoreResult === null && Array.isArray(err?.userErrors)) {
          restoreUserErrors = err.userErrors;
        }
        try {
          if (typeof adapter.verifyRestoredState === "function") {
            verification = await adapter.verifyRestoredState(latestSnapshot);
          }
        } catch {
          verification = null;
        }
      }

      if (rollbackError !== null) {
        const failMismatches = Array.isArray(verification?.mismatches)
          ? verification.mismatches
          : [];
        const failReadbackHash =
          verification?.readbackHash ??
          sha256Hex(
            canonicalStringify({
              verified: false,
              error: rollbackError,
              mismatches: failMismatches,
            }),
          );
        const timestamp = new Date().toISOString();
        const receiptId = `rcp_${randomBytes(8).toString("hex")}`;
        const linkedPlan = latestSnapshot.planId
          ? await Promise.resolve(activeStore.getPlan(latestSnapshot.planId, domain))
          : null;
        const failReceiptPayload = {
          receiptId,
          kind: "ROLLBACK",
          planId: latestSnapshot.planId ?? null,
          snapshotId: latestSnapshot.snapshotId,
          shopDomain: domain,
          operation: `rollback:${latestSnapshot.operation}`,
          policyHash: linkedPlan?.policyHash ?? null,
          snapshotHash: latestSnapshot.snapshotHash,
          diffHash: linkedPlan?.diff?.diffHash ?? null,
          readbackHash: failReadbackHash,
          verified: false,
          error: rollbackError,
          mismatches: failMismatches,
          userErrors: restoreUserErrors,
          actor: actorName,
          approvedBy: approver,
          timestamp,
        };
        const failReceipt = signReceipt(failReceiptPayload, activeKeys);
        await Promise.resolve(
          activeStore.saveReceipt({
            receiptId,
            kind: "ROLLBACK",
            shopDomain: domain,
            planId: latestSnapshot.planId ?? null,
            snapshotId: latestSnapshot.snapshotId,
            operation: `rollback:${latestSnapshot.operation}`,
            verified: false,
            error: rollbackError,
            mismatches: failMismatches,
            userErrors: restoreUserErrors,
            actor: actorName,
            approvedBy: approver,
            timestamp,
            createdAt: timestamp,
            receipt: failReceipt,
          }),
        );
        await Promise.resolve(
          activeStore.saveSnapshot({
            ...latestSnapshot,
            status: "ROLLBACK_FAILED",
            lastRollbackAttemptAt: timestamp,
            rollbackReceiptId: receiptId,
            rollbackVerified: false,
          }),
        );

        return {
          rolledBack: false,
          status: "ROLLBACK_FAILED",
          snapshotId: latestSnapshot.snapshotId,
          planId: latestSnapshot.planId ?? null,
          receiptId,
          error: rollbackError,
          verified: false,
          mismatches: failMismatches,
          userErrors: restoreUserErrors,
          restoredCount: restoreResult?.restoredCount ?? 0,
          readbackHash: failReadbackHash,
          receipt: failReceipt,
        };
      }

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
        approvedBy: approver,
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
          approvedBy: approver,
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
