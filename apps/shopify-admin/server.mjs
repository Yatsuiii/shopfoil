import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_POLICY,
  createMemoryStore,
  createShopFoilEngine,
  generateSigningKeyPair,
  verifyReceipt
} from "../../packages/core/index.mjs";
import {
  REQUIRED_SCOPES,
  SHOPIFY_API_VERSION,
  createGraphQLClient,
  createMockShopifyGraphQL,
  createShopifyOperationsAdapter
} from "../../packages/shopify-graphql/index.mjs";
import {
  PLANS,
  buildCspHeader,
  buildPostAuthRedirectUrl,
  deriveShopDomainFromHostParam,
  isValidShopDomain,
  verifyAppBridgeSessionToken,
  verifyShopifyOAuthHmac,
  verifyShopifyWebhookHmac
} from "./auth.mjs";
import {
  renderPrivacyPolicyHtml,
  renderSupportPageHtml,
  renderTermsOfServiceHtml
} from "./public-pages.mjs";

const __dirname =
  typeof import.meta.url === "string"
    ? path.dirname(fileURLToPath(import.meta.url))
    : ".";
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_BODY_BYTES = 1024 * 1024;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_OAUTH_STATES = 5000;
const MAX_PROCESSED_WEBHOOK_IDS = 5000;
const WEBHOOK_DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PREVIEW_INPUT_ITEMS = 250;
const BILLING_CACHE_TTL_MS = 300_000;
const TOKEN_REFRESH_WINDOW_MS = 5 * 60 * 1000;
const ADMIN_SESSION_REQUIRED_ERROR =
  "Admin session required: MCP API tokens cannot access billing, manage tokens, modify guardrails, or reject approvals";
const SUBSCRIPTION_REQUIRED_ERROR =
  "Active Shopify App Pricing subscription required for live writes and rollbacks. Read-only dry-run previews remain free.";
const APP_UI_PATHS = new Set(["/", "/index.html", "/snapshots", "/policy", "/connect"]);
const SESSION_RETRY_HEADERS = Object.freeze({
  "X-Shopify-Retry-Invalid-Session-Request": "1"
});
const PUBLIC_PAGE_HEADERS = Object.freeze({
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "public, max-age=300",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none';"
});
const VALID_FAULT_MODES = new Set([null, "silent_price_drift", "partial_user_error", "throttle_once"]);
const ACTIVE_SUBSCRIPTIONS_QUERY = `
  query ShopFoilActiveSubscriptions {
    currentAppInstallation {
      activeSubscriptions {
        id
        name
        status
        test
        currentPeriodEnd
        trialDays
        lineItems {
          plan {
            pricingDetails {
              __typename
              ... on AppRecurringPricing {
                price {
                  amount
                  currencyCode
                }
              }
            }
          }
        }
      }
    }
  }
`;

export function isPaidActiveSubscription(sub, nowMs = Date.now()) {
  if (!sub || sub.status !== "ACTIVE") {
    return false;
  }
  if (
    sub.currentPeriodEnd !== null &&
    sub.currentPeriodEnd !== undefined &&
    String(sub.currentPeriodEnd).trim() !== ""
  ) {
    const periodEndMs = Date.parse(sub.currentPeriodEnd);
    if (!Number.isFinite(periodEndMs) || periodEndMs <= nowMs) {
      return false;
    }
  }
  if (Array.isArray(sub.lineItems) && sub.lineItems.length > 0) {
    let hasZeroRecurring = false;
    const hasPaidRecurring = sub.lineItems.some((item) => {
      const pricing = item?.plan?.pricingDetails;
      if (!pricing) {
        return false;
      }
      if (pricing.__typename && pricing.__typename !== "AppRecurringPricing") {
        return false;
      }
      const rawAmount = pricing?.price?.amount;
      if (rawAmount === null || rawAmount === undefined || String(rawAmount).trim() === "") {
        return false;
      }
      const amount = Number(rawAmount);
      if (!Number.isFinite(amount)) {
        return false;
      }
      if (amount > 0) {
        return true;
      }
      if (amount === 0) {
        hasZeroRecurring = true;
      }
      return false;
    });
    if (hasPaidRecurring) {
      return true;
    }
    if (hasZeroRecurring) {
      const name = String(sub.name || "");
      return sub.test === true && !/\bfree\b/i.test(name) && /\bpro\b/i.test(name);
    }
    return false;
  }
  return true;
}

function timingSafeEqualStrings(expected, provided) {
  if (typeof expected !== "string" || typeof provided !== "string") {
    return false;
  }
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function normalizeSpkiPem(pem) {
  if (typeof pem !== "string" || pem.trim().length === 0) {
    return null;
  }
  try {
    return crypto
      .createPublicKey(pem.trim())
      .export({ type: "spki", format: "pem" })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function decodeRouteParam(rawValue, paramName = "id") {
  try {
    return decodeURIComponent(rawValue);
  } catch {
    const err = new Error(`Invalid URL-encoded path parameter: ${paramName}`);
    err.statusCode = 400;
    throw err;
  }
}

function escapeHtmlAttr(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(body);
}

function parseCookies(cookieHeader) {
  const result = {};
  if (typeof cookieHeader !== "string" || cookieHeader.length === 0) {
    return result;
  }
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) {
      continue;
    }
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

async function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let exceeded = false;

    req.on("data", (chunk) => {
      if (exceeded) {
        return;
      }
      total += chunk.length;
      if (total > maxBytes) {
        exceeded = true;
        const err = new Error("Request body too large");
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (!exceeded) {
        resolve(Buffer.concat(chunks));
      }
    });

    req.on("error", (err) => {
      if (!exceeded) {
        reject(err);
      }
    });
  });
}

function parseJsonBuffer(rawBuf) {
  if (!rawBuf || rawBuf.length === 0) {
    return {};
  }
  const text = rawBuf.toString("utf8").trim();
  if (text.length === 0) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const err = new Error("Invalid JSON request body");
    err.statusCode = 400;
    throw err;
  }
  if (!isPlainObject(parsed)) {
    const err = new Error("Request body must be a JSON object");
    err.statusCode = 400;
    throw err;
  }
  return parsed;
}

function toArray(collection) {
  if (!collection) {
    return [];
  }
  if (Array.isArray(collection)) {
    return collection;
  }
  if (collection instanceof Map) {
    return Array.from(collection.values());
  }
  if (typeof collection === "object") {
    return Object.values(collection);
  }
  return [];
}

function parsePriceCents(variant) {
  if (typeof variant?.priceCents === "number" && Number.isFinite(variant.priceCents)) {
    return Math.round(variant.priceCents);
  }
  if (variant?.price !== undefined && variant?.price !== null) {
    const num = Number(variant.price);
    if (Number.isFinite(num)) {
      return Math.round(num * 100);
    }
  }
  return 0;
}

function normalizeTags(tags) {
  if (Array.isArray(tags)) {
    return tags.map((t) => String(t).trim()).filter(Boolean);
  }
  if (typeof tags === "string") {
    return tags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return [];
}

function normalizeCollectionHandles(product) {
  const handles = [];
  if (Array.isArray(product?.collectionHandles)) {
    handles.push(...product.collectionHandles);
  }
  if (Array.isArray(product?.collections)) {
    for (const c of product.collections) {
      if (typeof c === "string") {
        handles.push(c);
      } else if (c && typeof c.handle === "string") {
        handles.push(c.handle);
      }
    }
  }
  return handles.map((h) => String(h).trim()).filter(Boolean);
}

export function extractCatalogVariants(storeState) {
  const variants = [];
  if (!storeState || typeof storeState !== "object") {
    return variants;
  }

  const products = toArray(storeState.products);
  const productById = new Map();
  for (const product of products) {
    if (product && product.id) {
      productById.set(product.id, product);
    }
    const productTags = normalizeTags(product?.tags);
    const productCollections = normalizeCollectionHandles(product);
    const nestedVariants = toArray(product?.variants?.nodes ?? product?.variants);
    for (const variant of nestedVariants) {
      if (!variant || !variant.id) {
        continue;
      }
      variants.push({
        variantId: variant.id,
        productId: product?.id ?? variant.productId ?? null,
        productTitle: product?.title ?? variant.productTitle ?? "Product",
        variantTitle: variant.title ?? "Default Title",
        sku: variant.sku ?? variant.id,
        priceCents: parsePriceCents(variant),
        tags: normalizeTags(variant.tags?.length ? variant.tags : productTags),
        collectionHandles: productCollections
      });
    }
  }

  if (variants.length === 0 && storeState.variants) {
    for (const variant of toArray(storeState.variants)) {
      if (!variant || !variant.id) {
        continue;
      }
      const parent = variant.productId ? productById.get(variant.productId) : null;
      variants.push({
        variantId: variant.id,
        productId: variant.productId ?? parent?.id ?? null,
        productTitle: parent?.title ?? variant.productTitle ?? "Product",
        variantTitle: variant.title ?? "Default Title",
        sku: variant.sku ?? variant.id,
        priceCents: parsePriceCents(variant),
        tags: normalizeTags(variant.tags?.length ? variant.tags : parent?.tags),
        collectionHandles: normalizeCollectionHandles(parent)
      });
    }
  }

  return variants;
}

function isProtectedVariant(variant, policy = DEFAULT_POLICY) {
  const protectedTags = new Set((policy.protectedTags || []).map((t) => t.toLowerCase()));
  const protectedCollections = new Set((policy.protectedCollectionHandles || []).map((h) => h.toLowerCase()));
  const hasTag = (variant.tags || []).some((t) => protectedTags.has(t.toLowerCase()));
  const hasCol = (variant.collectionHandles || []).some((h) => protectedCollections.has(h.toLowerCase()));
  return hasTag || hasCol;
}

async function previewPriceUpdateCompat(engine, { shopDomain, actor, updates }) {
  return engine.previewPlan({
    shopDomain,
    actor,
    operation: "price_update",
    inputs: updates
  });
}

function makePriceUpdateItem(variant, newPriceCents) {
  return {
    variantId: variant.variantId,
    priceCents: newPriceCents
  };
}

const VALID_PREVIEW_OPERATIONS = new Set([
  "price_update",
  "catalog_patch",
  "discount_plan",
  "content_patch"
]);

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function assertObjectItems(items, fieldLabel) {
  for (let i = 0; i < items.length; i += 1) {
    if (!isPlainObject(items[i])) {
      throw badRequest(`Field '${fieldLabel}[${i}]' must be a JSON object`);
    }
  }
  return items;
}

function assertMaxItems(items, fieldLabel) {
  if (items.length > MAX_PREVIEW_INPUT_ITEMS) {
    throw badRequest(`Field '${fieldLabel}' exceeds maximum of ${MAX_PREVIEW_INPUT_ITEMS} items`);
  }
  return items;
}

function assertNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw badRequest(`Field '${label}' must be a non-empty string`);
  }
  return value.trim();
}

function assertOptionalString(value, label) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw badRequest(`Field '${label}' must be a string`);
  }
  return value;
}

function whitelistPriceUpdateItem(item, label) {
  const variantId = assertNonEmptyString(
    item.variantId ?? item.variant_id ?? item.id,
    `${label}.variantId`
  );
  const rawPriceCents =
    item.priceCents !== undefined
      ? item.priceCents
      : item.price_cents !== undefined
        ? item.price_cents
        : item.newPriceCents !== undefined
          ? item.newPriceCents
          : item.new_price_cents;
  if (rawPriceCents !== undefined && (typeof rawPriceCents !== "number" || !Number.isFinite(rawPriceCents))) {
    throw badRequest(`Field '${label}.priceCents' must be a finite number`);
  }
  const hasCompareAt = Object.prototype.hasOwnProperty.call(item, "compareAtPriceCents");
  const hasCompareAtSnake = Object.prototype.hasOwnProperty.call(item, "compare_at_price_cents");
  const rawCompareAt = hasCompareAt
    ? item.compareAtPriceCents
    : hasCompareAtSnake
      ? item.compare_at_price_cents
      : undefined;
  if (
    rawCompareAt !== undefined &&
    rawCompareAt !== null &&
    (typeof rawCompareAt !== "number" || !Number.isFinite(rawCompareAt))
  ) {
    throw badRequest(`Field '${label}.compareAtPriceCents' must be a finite number or null`);
  }
  return {
    variantId,
    ...(rawPriceCents !== undefined ? { priceCents: rawPriceCents } : {}),
    ...(rawCompareAt !== undefined ? { compareAtPriceCents: rawCompareAt } : {})
  };
}

function whitelistCatalogPatchItem(item, label) {
  const productId = assertNonEmptyString(
    item.productId ?? item.product_id ?? item.entityId ?? item.entity_id,
    `${label}.productId`
  );
  const title = assertOptionalString(item.title, `${label}.title`);
  const status = assertOptionalString(item.status, `${label}.status`);

  let tags;
  if (item.tags !== undefined) {
    if (!Array.isArray(item.tags) || item.tags.some((t) => typeof t !== "string")) {
      throw badRequest(`Field '${label}.tags' must be an array of strings`);
    }
    tags = [...item.tags];
  }

  let metafields;
  if (item.metafields !== undefined) {
    if (!Array.isArray(item.metafields)) {
      throw badRequest(`Field '${label}.metafields' must be an array of objects`);
    }
    metafields = item.metafields.map((mf, idx) => {
      if (!isPlainObject(mf)) {
        throw badRequest(`Field '${label}.metafields[${idx}]' must be a JSON object`);
      }
      const namespace = assertNonEmptyString(mf.namespace, `${label}.metafields[${idx}].namespace`);
      const key = assertNonEmptyString(mf.key, `${label}.metafields[${idx}].key`);
      const type = assertOptionalString(mf.type, `${label}.metafields[${idx}].type`);
      const isValidVal =
        typeof mf.value === "string" ||
        (typeof mf.value === "number" && Number.isFinite(mf.value)) ||
        typeof mf.value === "boolean";
      if (!isValidVal) {
        throw badRequest(
          `Field '${label}.metafields[${idx}].value' must be a string, finite number, or boolean`
        );
      }
      return {
        namespace,
        key,
        ...(type !== undefined ? { type } : {}),
        value: mf.value
      };
    });
  }

  return {
    productId,
    ...(title !== undefined ? { title } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(metafields !== undefined ? { metafields } : {})
  };
}

function whitelistDiscountPlanItem(item, label) {
  const rawDiscountId = item.discountId !== undefined ? item.discountId : item.discount_id;
  const discountId =
    rawDiscountId !== undefined ? assertNonEmptyString(rawDiscountId, `${label}.discountId`) : undefined;
  const code = item.code !== undefined ? assertNonEmptyString(item.code, `${label}.code`) : undefined;
  if (!discountId && !code) {
    throw badRequest(`Field '${label}' requires a non-empty 'discountId' or 'code'`);
  }
  const title = assertOptionalString(item.title, `${label}.title`);
  if (
    item.percentage !== undefined &&
    (typeof item.percentage !== "number" || !Number.isFinite(item.percentage))
  ) {
    throw badRequest(`Field '${label}.percentage' must be a finite number`);
  }
  const rawStartsAt = item.startsAt !== undefined ? item.startsAt : item.starts_at;
  const startsAt = assertOptionalString(rawStartsAt, `${label}.startsAt`);
  const hasEndsAt = Object.prototype.hasOwnProperty.call(item, "endsAt");
  const hasEndsAtSnake = Object.prototype.hasOwnProperty.call(item, "ends_at");
  const rawEndsAt = hasEndsAt ? item.endsAt : hasEndsAtSnake ? item.ends_at : undefined;
  if (rawEndsAt !== undefined && rawEndsAt !== null && typeof rawEndsAt !== "string") {
    throw badRequest(`Field '${label}.endsAt' must be a string or null`);
  }
  if (item.deactivate !== undefined && typeof item.deactivate !== "boolean") {
    throw badRequest(`Field '${label}.deactivate' must be a boolean`);
  }
  return {
    ...(discountId !== undefined ? { discountId } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(item.percentage !== undefined ? { percentage: item.percentage } : {}),
    ...(startsAt !== undefined ? { startsAt } : {}),
    ...(rawEndsAt !== undefined ? { endsAt: rawEndsAt } : {}),
    ...(item.deactivate !== undefined ? { deactivate: item.deactivate } : {})
  };
}

function whitelistPageItem(item, label) {
  const id = assertNonEmptyString(item.id ?? item.pageId ?? item.page_id, `${label}.id`);
  const title = assertOptionalString(item.title, `${label}.title`);
  const rawBody =
    item.body !== undefined
      ? item.body
      : item.bodyHtml !== undefined
        ? item.bodyHtml
        : item.body_html;
  const body = assertOptionalString(rawBody, `${label}.body`);
  return {
    entityType: "page",
    id,
    ...(title !== undefined ? { title } : {}),
    ...(body !== undefined ? { body } : {})
  };
}

function whitelistRedirectItem(item, label) {
  const rawId =
    item.id !== undefined
      ? item.id
      : item.redirectId !== undefined
        ? item.redirectId
        : item.redirect_id;
  const id = rawId !== undefined ? assertNonEmptyString(rawId, `${label}.id`) : undefined;
  const pathVal = assertNonEmptyString(item.path, `${label}.path`);
  const target = assertOptionalString(item.target, `${label}.target`);
  if (item.delete !== undefined && typeof item.delete !== "boolean") {
    throw badRequest(`Field '${label}.delete' must be a boolean`);
  }
  return {
    entityType: "redirect",
    ...(id !== undefined ? { id } : {}),
    path: pathVal,
    ...(target !== undefined ? { target } : {}),
    ...(item.delete !== undefined ? { delete: item.delete } : {})
  };
}

function whitelistPreviewItem(operation, item, label) {
  if (operation === "price_update") {
    return whitelistPriceUpdateItem(item, label);
  }
  if (operation === "catalog_patch") {
    return whitelistCatalogPatchItem(item, label);
  }
  if (operation === "discount_plan") {
    return whitelistDiscountPlanItem(item, label);
  }
  if (operation === "content_patch") {
    if (item.entityType === "page" || item.pageId !== undefined || item.page_id !== undefined) {
      return whitelistPageItem(item, label);
    }
    if (
      item.entityType === "redirect" ||
      item.redirectId !== undefined ||
      item.redirect_id !== undefined ||
      item.path !== undefined
    ) {
      return whitelistRedirectItem(item, label);
    }
    throw badRequest(`Field '${label}' must specify entityType 'page' or 'redirect'`);
  }
  throw badRequest(`Unsupported operation: ${operation}`);
}

function normalizePreviewInputs(operation, rawInputs) {
  if (!VALID_PREVIEW_OPERATIONS.has(operation)) {
    throw badRequest(`Unsupported operation: ${operation}`);
  }
  if (Array.isArray(rawInputs)) {
    const items = assertObjectItems(rawInputs, "inputs");
    if (items.length === 0) {
      throw badRequest("Field 'inputs' must contain at least one change item");
    }
    assertMaxItems(items, "inputs");
    return items.map((item, idx) => whitelistPreviewItem(operation, item, `inputs[${idx}]`));
  }
  if (!isPlainObject(rawInputs)) {
    throw badRequest("Field 'inputs' must be a non-empty array or JSON object");
  }

  if (rawInputs.updates !== undefined) {
    if (operation !== "price_update") {
      throw badRequest(`Field 'inputs.updates' is only valid for operation 'price_update'`);
    }
    if (!Array.isArray(rawInputs.updates)) {
      throw badRequest("Field 'inputs.updates' must be an array of objects");
    }
    assertObjectItems(rawInputs.updates, "inputs.updates");
    if (rawInputs.updates.length === 0) {
      throw badRequest("Field 'inputs.updates' must contain at least one item");
    }
    assertMaxItems(rawInputs.updates, "inputs.updates");
    return rawInputs.updates.map((item, idx) =>
      whitelistPriceUpdateItem(item, `inputs.updates[${idx}]`)
    );
  }

  if (rawInputs.patches !== undefined) {
    if (operation !== "catalog_patch") {
      throw badRequest(`Field 'inputs.patches' is only valid for operation 'catalog_patch'`);
    }
    if (!Array.isArray(rawInputs.patches)) {
      throw badRequest("Field 'inputs.patches' must be an array of objects");
    }
    assertObjectItems(rawInputs.patches, "inputs.patches");
    if (rawInputs.patches.length === 0) {
      throw badRequest("Field 'inputs.patches' must contain at least one item");
    }
    assertMaxItems(rawInputs.patches, "inputs.patches");
    return rawInputs.patches.map((item, idx) =>
      whitelistCatalogPatchItem(item, `inputs.patches[${idx}]`)
    );
  }

  if (rawInputs.discounts !== undefined) {
    if (operation !== "discount_plan") {
      throw badRequest(`Field 'inputs.discounts' is only valid for operation 'discount_plan'`);
    }
    if (!Array.isArray(rawInputs.discounts)) {
      throw badRequest("Field 'inputs.discounts' must be an array of objects");
    }
    assertObjectItems(rawInputs.discounts, "inputs.discounts");
    if (rawInputs.discounts.length === 0) {
      throw badRequest("Field 'inputs.discounts' must contain at least one item");
    }
    assertMaxItems(rawInputs.discounts, "inputs.discounts");
    return rawInputs.discounts.map((item, idx) =>
      whitelistDiscountPlanItem(item, `inputs.discounts[${idx}]`)
    );
  }
  if (
    operation === "discount_plan" &&
    (rawInputs.code !== undefined ||
      rawInputs.discountId !== undefined ||
      rawInputs.discount_id !== undefined)
  ) {
    return [whitelistDiscountPlanItem(rawInputs, "inputs")];
  }

  if (rawInputs.pages !== undefined || rawInputs.redirects !== undefined) {
    if (operation !== "content_patch") {
      throw badRequest(`Fields 'inputs.pages'/'inputs.redirects' are only valid for operation 'content_patch'`);
    }
    if (rawInputs.pages !== undefined && !Array.isArray(rawInputs.pages)) {
      throw badRequest("Field 'inputs.pages' must be an array of objects");
    }
    if (rawInputs.redirects !== undefined && !Array.isArray(rawInputs.redirects)) {
      throw badRequest("Field 'inputs.redirects' must be an array of objects");
    }
    const pages = rawInputs.pages ? assertObjectItems(rawInputs.pages, "inputs.pages") : [];
    const redirects = rawInputs.redirects
      ? assertObjectItems(rawInputs.redirects, "inputs.redirects")
      : [];
    const totalItems = pages.length + redirects.length;
    if (totalItems === 0) {
      throw badRequest("Field 'inputs' must contain at least one page or redirect item");
    }
    if (totalItems > MAX_PREVIEW_INPUT_ITEMS) {
      throw badRequest(`Field 'inputs' exceeds maximum of ${MAX_PREVIEW_INPUT_ITEMS} items`);
    }
    const items = [];
    for (let i = 0; i < pages.length; i += 1) {
      items.push(whitelistPageItem(pages[i], `inputs.pages[${i}]`));
    }
    for (let i = 0; i < redirects.length; i += 1) {
      items.push(whitelistRedirectItem(redirects[i], `inputs.redirects[${i}]`));
    }
    return items;
  }

  throw badRequest("Field 'inputs' must contain at least one change item");
}

export async function seedDemoWorkbench({ engine, mockShopify, shopDomain = "demo-store.myshopify.com" }) {
  if (!engine || !mockShopify) {
    return { seeded: false, plans: [] };
  }

  const policy = await engine.getPolicy(shopDomain);
  const allVariants = extractCatalogVariants(mockShopify.getStoreState());
  const safeVariants = allVariants.filter((v) => !isProtectedVariant(v, policy) && v.priceCents >= 500);

  if (safeVariants.length < 3) {
    return { seeded: false, plans: [] };
  }

  const pickSlice = (start, count) => {
    const picked = [];
    for (let i = 0; i < count; i += 1) {
      picked.push(safeVariants[(start + i) % safeVariants.length]);
    }
    return picked;
  };

  const seededPlans = [];

  // 1. Committed +5% update with Ed25519 verified receipt and active rollback snapshot
  const commitTargets = pickSlice(0, Math.min(2, safeVariants.length));
  const commitUpdates = commitTargets.map((v) =>
    makePriceUpdateItem(v, Math.round(v.priceCents * 1.05))
  );
  const allowPlan = await previewPriceUpdateCompat(engine, {
    shopDomain,
    actor: "claude-code:pricing-agent",
    updates: commitUpdates
  });
  const committed = await engine.commitPlan({
    shopDomain,
    planId: allowPlan.planId,
    actor: "claude-code:pricing-agent"
  });
  seededPlans.push({ kind: "COMMITTED", planId: allowPlan.planId, result: committed });

  // 2. Pending approval -15% drop
  const approvalTargets = pickSlice(2, Math.min(2, safeVariants.length));
  const approvalUpdates = approvalTargets.map((v) =>
    makePriceUpdateItem(v, Math.max(100, Math.round(v.priceCents * 0.85)))
  );
  const pendingPlan = await previewPriceUpdateCompat(engine, {
    shopDomain,
    actor: "cursor:promo-assistant",
    updates: approvalUpdates
  });
  seededPlans.push({ kind: "PENDING_APPROVAL", planId: pendingPlan.planId, result: pendingPlan });

  // 3. Denied -45% drop (blocked before mutation, 0 writes)
  const denyTargets = pickSlice(4, Math.min(2, safeVariants.length));
  const denyUpdates = denyTargets.map((v) =>
    makePriceUpdateItem(v, Math.max(100, Math.round(v.priceCents * 0.55)))
  );
  const deniedPlan = await previewPriceUpdateCompat(engine, {
    shopDomain,
    actor: "claude-code:clearance-bot",
    updates: denyUpdates
  });
  seededPlans.push({ kind: "DENIED", planId: deniedPlan.planId, result: deniedPlan });

  return { seeded: true, plans: seededPlans };
}

function sortNewestFirst(items) {
  return [...items].sort((a, b) => {
    const ta = Date.parse(a?.createdAt || a?.timestamp || a?.committedAt || 0) || 0;
    const tb = Date.parse(b?.createdAt || b?.timestamp || b?.committedAt || 0) || 0;
    return tb - ta;
  });
}

function sanitizeTokenRecord(record) {
  if (!record || typeof record !== "object") {
    return null;
  }
  const id = record.id ?? record.tokenId ?? record.prefix;
  return {
    id,
    prefix: record.prefix ?? String(id || "").slice(0, 12),
    label: record.label ?? "API Token",
    createdAt: record.createdAt ?? null,
    revokedAt: record.revokedAt ?? null,
    active: !record.revokedAt && !record.revoked
  };
}

function resolveErrorStatus(err) {
  if (typeof err?.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 600) {
    return err.statusCode;
  }
  if (err instanceof TypeError || err instanceof RangeError || err instanceof URIError) {
    return 400;
  }
  const msg = String(err?.message || "").toLowerCase();
  if (msg.includes("not found")) {
    return 404;
  }
  if (
    msg.includes("invalid") ||
    msg.includes("required") ||
    msg.includes("missing") ||
    msg.includes("unsupported") ||
    msg.includes("must be")
  ) {
    return 400;
  }
  return 500;
}

export function createAppServer(options = {}) {
  const rawConfig = options.config || {};
  const shopifyApiKey =
    rawConfig.shopifyApiKey !== undefined
      ? String(rawConfig.shopifyApiKey || "")
      : rawConfig.apiKey !== undefined
        ? String(rawConfig.apiKey || "")
        : String(process.env.SHOPIFY_API_KEY || "");
  const shopifyApiSecret =
    rawConfig.shopifyApiSecret !== undefined
      ? String(rawConfig.shopifyApiSecret || "")
      : rawConfig.apiSecret !== undefined
        ? String(rawConfig.apiSecret || "")
        : String(process.env.SHOPIFY_API_SECRET || "");
  const appUrl = String(
    rawConfig.appUrl || process.env.SHOPIFY_APP_URL || process.env.APP_URL || "http://localhost:3456"
  ).replace(/\/+$/, "");
  const rawAppHandle =
    options.shopifyAppHandle !== undefined
      ? options.shopifyAppHandle
      : rawConfig.shopifyAppHandle !== undefined
        ? rawConfig.shopifyAppHandle
        : process.env.SHOPIFY_APP_HANDLE;
  const shopifyAppHandle =
    typeof rawAppHandle === "string" && rawAppHandle.trim().length > 0
      ? rawAppHandle.trim()
      : "shopfoil";
  const demoShop = String(rawConfig.demoShop || "demo-store.myshopify.com").toLowerCase();
  const defaultPort = Number(rawConfig.port ?? process.env.PORT ?? 3456);
  const oauthTokenExchangeImpl = rawConfig.oauthTokenExchangeImpl || null;
  const tokenExchangeImpl =
    typeof options.tokenExchangeImpl === "function"
      ? options.tokenExchangeImpl
      : typeof rawConfig.tokenExchangeImpl === "function"
        ? rawConfig.tokenExchangeImpl
        : null;
  const tokenRefreshImpl =
    typeof options.tokenRefreshImpl === "function"
      ? options.tokenRefreshImpl
      : typeof rawConfig.tokenRefreshImpl === "function"
        ? rawConfig.tokenRefreshImpl
        : null;
  const bypassBillingForTests = Boolean(
    options.bypassBillingForTests ?? rawConfig.bypassBillingForTests
  );
  const graphqlFetchImpl =
    typeof options.graphqlFetchImpl === "function"
      ? options.graphqlFetchImpl
      : typeof rawConfig.graphqlFetchImpl === "function"
        ? rawConfig.graphqlFetchImpl
        : typeof options.fetchImpl === "function"
          ? options.fetchImpl
          : typeof rawConfig.fetchImpl === "function"
            ? rawConfig.fetchImpl
            : null;

  let mockShopify = options.mockShopify || null;
  const demoMode =
    typeof rawConfig.demoMode === "boolean"
      ? rawConfig.demoMode
      : Boolean(mockShopify) && shopifyApiSecret.length === 0;

  if (demoMode && !mockShopify) {
    mockShopify = createMockShopifyGraphQL();
  }

  let store = options.store || options.engine?.store || null;
  if (!store) {
    store = createMemoryStore();
  }

  let signingKeys = options.signingKeys || null;
  let engine = options.engine || null;
  const resolvedAdapterFactory =
    typeof options.adapterFactory === "function"
      ? options.adapterFactory
      : (shopDomain) => {
          if (mockShopify) {
            const client = createGraphQLClient({
              shopDomain,
              accessToken: "demo-offline-token",
              fetchImpl: mockShopify.fetchImpl
            });
            return createShopifyOperationsAdapter(client);
          }
          const shopRecord = store.getShop(shopDomain);
          if (!shopRecord || !shopRecord.accessToken) {
            const err = new Error(`Shop ${shopDomain} is not installed or missing access token`);
            err.statusCode = 403;
            throw err;
          }
          const client = createGraphQLClient({
            shopDomain,
            accessToken: shopRecord.accessToken,
            fetchImpl: graphqlFetchImpl || undefined
          });
          return createShopifyOperationsAdapter(client);
        };
  if (!engine) {
    signingKeys = signingKeys || generateSigningKeyPair();
    engine = createShopFoilEngine({ store, adapterFactory: resolvedAdapterFactory, signingKeys });
  }

  const oauthStates = new Map();
  const processedWebhookIds = new Map();
  const pendingTokenExchanges = new Map();
  const pendingTokenRefreshes = new Map();
  let currentFaultMode = null;

  function pruneProcessedWebhookIds(nowMs = Date.now()) {
    for (const [id, expiresAt] of processedWebhookIds.entries()) {
      if (expiresAt <= nowMs) {
        processedWebhookIds.delete(id);
      }
    }
  }

  function isHttpsRequest(req) {
    const forwardedProto = String(req?.headers?.["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim()
      .toLowerCase();
    if (forwardedProto === "https") {
      return true;
    }
    if (req?.socket?.encrypted) {
      return true;
    }
    return appUrl.toLowerCase().startsWith("https://");
  }

  function isTokenExpiringSoon(shopRecord, windowMs = TOKEN_REFRESH_WINDOW_MS) {
    if (
      shopRecord?.expiresAt === null ||
      shopRecord?.expiresAt === undefined ||
      String(shopRecord.expiresAt).trim() === ""
    ) {
      return false;
    }
    const expiresAtMs = Date.parse(shopRecord.expiresAt);
    if (!Number.isFinite(expiresAtMs)) {
      return true;
    }
    return expiresAtMs - Date.now() <= windowMs;
  }

  function isRefreshTokenExpired(shopRecord) {
    if (
      shopRecord?.refreshTokenExpiresAt === null ||
      shopRecord?.refreshTokenExpiresAt === undefined ||
      String(shopRecord.refreshTokenExpiresAt).trim() === ""
    ) {
      return false;
    }
    const refreshExpiresAtMs = Date.parse(shopRecord.refreshTokenExpiresAt);
    if (!Number.isFinite(refreshExpiresAtMs)) {
      return true;
    }
    return refreshExpiresAtMs <= Date.now();
  }

  async function refreshShopAccessToken(shopDomain, shopRecord) {
    const normalizedShop = String(shopDomain || "").trim().toLowerCase();
    if (!isValidShopDomain(normalizedShop)) {
      const err = new Error(`Invalid shopDomain for token refresh: ${shopDomain}`);
      err.statusCode = 400;
      throw err;
    }
    if (!shopRecord?.refreshToken) {
      return shopRecord;
    }
    if (!shopifyApiKey || !shopifyApiSecret) {
      const err = new Error("Shopify API credentials are required for token refresh");
      err.statusCode = 503;
      throw err;
    }

    const inFlight = pendingTokenRefreshes.get(normalizedShop);
    if (inFlight) {
      return inFlight;
    }

    const refreshPromise = (async () => {
      const endpoint = `https://${normalizedShop}/admin/oauth/access_token`;
      const body = {
        client_id: shopifyApiKey,
        client_secret: shopifyApiSecret,
        grant_type: "refresh_token",
        refresh_token: shopRecord.refreshToken
      };

      let tokenData;
      if (tokenRefreshImpl || tokenExchangeImpl) {
        try {
          tokenData = tokenRefreshImpl
            ? await tokenRefreshImpl({
                shopDomain: normalizedShop,
                endpoint,
                refreshToken: shopRecord.refreshToken,
                body
              })
            : await tokenExchangeImpl({
                shopDomain: normalizedShop,
                endpoint,
                refreshToken: shopRecord.refreshToken,
                body
              });
        } catch (err) {
          const upstreamStatus = Number(err?.statusCode ?? err?.status);
          if (upstreamStatus === 400 || upstreamStatus === 401) {
            const reauthErr = new Error(
              "Shopify offline token refresh was rejected; open ShopFoil in Shopify Admin to re-authorize"
            );
            reauthErr.statusCode = 401;
            reauthErr.code = "TOKEN_REAUTH_REQUIRED";
            throw reauthErr;
          }
          if (typeof err?.statusCode !== "number") {
            const netErr = new Error(
              `Shopify offline token refresh error: ${err?.message || "request failed"}`
            );
            netErr.statusCode = 502;
            throw netErr;
          }
          throw err;
        }
      } else {
        let tokenRes;
        try {
          tokenRes = await fetch(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json"
            },
            body: JSON.stringify(body)
          });
        } catch (fetchErr) {
          const err = new Error(
            `Shopify offline token refresh network error: ${fetchErr?.message || "fetch failed"}`
          );
          err.statusCode = 502;
          throw err;
        }
        if (!tokenRes.ok) {
          if (tokenRes.status === 400 || tokenRes.status === 401) {
            const err = new Error(
              `Shopify offline token refresh was rejected (${tokenRes.status}); open ShopFoil in Shopify Admin to re-authorize`
            );
            err.statusCode = 401;
            err.code = "TOKEN_REAUTH_REQUIRED";
            throw err;
          }
          const err = new Error(`Shopify offline token refresh failed with status ${tokenRes.status}`);
          err.statusCode = 502;
          throw err;
        }
        tokenData = await tokenRes.json();
      }

      const accessToken = tokenData?.access_token || tokenData?.accessToken;
      if (typeof accessToken !== "string" || accessToken.trim().length === 0) {
        const err = new Error("Shopify offline token refresh did not return an access_token");
        err.statusCode = 502;
        throw err;
      }

      const expiresIn = Number(tokenData?.expires_in);
      const refreshExpiresIn = Number(tokenData?.refresh_token_expires_in);
      const nextRefreshToken =
        typeof tokenData?.refresh_token === "string" && tokenData.refresh_token.trim()
          ? tokenData.refresh_token.trim()
          : shopRecord.refreshToken;

      return Promise.resolve(
        store.upsertShop({
          shopDomain: normalizedShop,
          accessToken: accessToken.trim(),
          expiresAt:
            Number.isFinite(expiresIn) && expiresIn > 0
              ? new Date(Date.now() + expiresIn * 1000).toISOString()
              : null,
          refreshToken: nextRefreshToken,
          refreshTokenExpiresAt:
            Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0
              ? new Date(Date.now() + refreshExpiresIn * 1000).toISOString()
              : shopRecord.refreshTokenExpiresAt ?? null,
          scope: tokenData.scope || shopRecord.scope || REQUIRED_SCOPES.join(",")
        })
      );
    })();

    pendingTokenRefreshes.set(normalizedShop, refreshPromise);
    try {
      return await refreshPromise;
    } finally {
      pendingTokenRefreshes.delete(normalizedShop);
    }
  }

  async function ensureFreshShopAccessToken(shopDomain, sessionToken = null) {
    if (demoMode) {
      return null;
    }
    let shopRecord = await Promise.resolve(store.getShop(shopDomain));
    if (!shopRecord || !shopRecord.accessToken) {
      if (sessionToken) {
        shopRecord = await exchangeSessionToken(shopDomain, sessionToken);
      }
      return shopRecord;
    }
    if (isTokenExpiringSoon(shopRecord)) {
      const refreshExpired = isRefreshTokenExpired(shopRecord);
      if (shopRecord.refreshToken && !refreshExpired) {
        try {
          shopRecord = await refreshShopAccessToken(shopDomain, shopRecord);
        } catch (refreshErr) {
          if (sessionToken) {
            shopRecord = await exchangeSessionToken(shopDomain, sessionToken);
          } else {
            throw refreshErr;
          }
        }
      } else if (sessionToken) {
        shopRecord = await exchangeSessionToken(shopDomain, sessionToken);
      } else if (shopRecord.refreshToken && refreshExpired) {
        const err = new Error(
          "Shopify offline refresh token has expired; open ShopFoil in Shopify Admin to re-authorize"
        );
        err.statusCode = 401;
        err.code = "TOKEN_REAUTH_REQUIRED";
        throw err;
      }
    }
    return shopRecord;
  }

  async function persistBillingCache(shopDomain, billingCache) {
    if (typeof store.updateShopBillingCache === "function") {
      await Promise.resolve(store.updateShopBillingCache(shopDomain, billingCache));
    } else if (typeof store.upsertShop === "function") {
      await Promise.resolve(
        store.upsertShop({
          shopDomain,
          billingCache
        })
      );
    }
  }

  async function resolveLiveBillingStatusInternal(
    shopDomain,
    { forceRefresh = false, sessionToken = null } = {}
  ) {
    if (demoMode) {
      return {
        fromCache: false,
        billing: {
          ok: true,
          mode: "demo",
          managedPricing: true,
          active: true,
          activeSubscriptions: [{ name: "Pro (Demo)", status: "ACTIVE", test: true }],
          pricingUrl: null,
          plans: PLANS
        }
      };
    }

    const shopRecord = await ensureFreshShopAccessToken(shopDomain, sessionToken);
    if (!shopRecord || !shopRecord.accessToken) {
      const err = new Error(`Shop ${shopDomain} is not installed or missing access token`);
      err.statusCode = 403;
      throw err;
    }

    const storeHandle = shopDomain.replace(/\.myshopify\.com$/i, "");
    const pricingUrl = `https://admin.shopify.com/store/${encodeURIComponent(storeHandle)}/charges/${encodeURIComponent(shopifyAppHandle)}/pricing_plans`;

    const nowMs = Date.now();
    const cached = shopRecord.billingCache;
    if (
      !forceRefresh &&
      cached &&
      typeof cached === "object" &&
      cached.active === true &&
      typeof cached.checkedAt === "number" &&
      nowMs - cached.checkedAt < BILLING_CACHE_TTL_MS
    ) {
      const cachedSubs = Array.isArray(cached.activeSubscriptions) ? cached.activeSubscriptions : [];
      const cachedStillPaidActive =
        cachedSubs.length === 0 ||
        cachedSubs.some((sub) => isPaidActiveSubscription(sub, nowMs));
      if (cachedStillPaidActive) {
        return {
          fromCache: true,
          billing: {
            ok: true,
            mode: "live",
            managedPricing: true,
            active: true,
            activeSubscriptions: cachedSubs,
            pricingUrl,
            plans: PLANS
          }
        };
      }
    }

    const billingClient = createGraphQLClient({
      shopDomain,
      accessToken: shopRecord.accessToken,
      fetchImpl: graphqlFetchImpl || (mockShopify ? mockShopify.fetchImpl : undefined)
    });

    let gqlResult;
    try {
      gqlResult = await billingClient.query(ACTIVE_SUBSCRIPTIONS_QUERY);
    } catch (err) {
      if (typeof err?.statusCode !== "number") {
        err.statusCode = 502;
      }
      throw err;
    }

    const activeSubscriptions = Array.isArray(
      gqlResult?.data?.currentAppInstallation?.activeSubscriptions
    )
      ? gqlResult.data.currentAppInstallation.activeSubscriptions
      : [];
    const checkedAt = Date.now();
    const active = activeSubscriptions.some((sub) => isPaidActiveSubscription(sub, checkedAt));

    await persistBillingCache(shopDomain, {
      active,
      activeSubscriptions,
      checkedAt
    });

    return {
      fromCache: false,
      billing: {
        ok: true,
        mode: "live",
        managedPricing: true,
        active,
        activeSubscriptions,
        pricingUrl,
        plans: PLANS
      }
    };
  }

  async function resolveLiveBillingStatus(
    shopDomain,
    { forceRefresh = false, sessionToken = null } = {}
  ) {
    const { billing } = await resolveLiveBillingStatusInternal(shopDomain, {
      forceRefresh,
      sessionToken
    });
    return billing;
  }

  async function requireActiveSubscription(shopDomain, res, sessionToken = null) {
    if (demoMode || bypassBillingForTests) {
      return true;
    }
    let { billing, fromCache } = await resolveLiveBillingStatusInternal(shopDomain, {
      forceRefresh: false,
      sessionToken
    });
    if (!billing.active && fromCache) {
      billing = await resolveLiveBillingStatus(shopDomain, {
        forceRefresh: true,
        sessionToken
      });
    }
    if (!billing.active) {
      sendJson(res, 402, {
        ok: false,
        code: "SUBSCRIPTION_REQUIRED",
        error: SUBSCRIPTION_REQUIRED_ERROR,
        pricingUrl: billing.pricingUrl
      });
      return false;
    }
    return true;
  }

  function resolveCommitStatusCode(result) {
    if (!result) {
      return 200;
    }
    if (result.status === "PARTIAL_FAILURE") {
      return 502;
    }
    if (result.committed === false) {
      if (result.status === "DENIED") {
        return 403;
      }
      if (result.status === "NOT_FOUND") {
        return 404;
      }
      if (
        result.status === "STALE_PLAN_CONFLICT" ||
        result.status === "COMMIT_IN_PROGRESS" ||
        result.alreadyCommitted ||
        result.status === "PENDING_APPROVAL"
      ) {
        return 409;
      }
      return 409;
    }
    return 200;
  }

  async function exchangeSessionToken(shopDomain, rawSessionJwt) {
    const normalizedShop = String(shopDomain || "").trim().toLowerCase();
    if (!isValidShopDomain(normalizedShop)) {
      const err = new Error(`Invalid shopDomain for managed token exchange: ${shopDomain}`);
      err.statusCode = 400;
      throw err;
    }
    if (!shopifyApiKey || !shopifyApiSecret) {
      const err = new Error("Shopify API credentials are required for managed token exchange");
      err.statusCode = 503;
      throw err;
    }

    const inFlight = pendingTokenExchanges.get(normalizedShop);
    if (inFlight) {
      return inFlight;
    }

    const exchangePromise = (async () => {
      const endpoint = `https://${normalizedShop}/admin/oauth/access_token`;
      const body = {
        client_id: shopifyApiKey,
        client_secret: shopifyApiSecret,
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: rawSessionJwt,
        subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
        requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
        expiring: 1
      };

      let tokenData;
      if (tokenExchangeImpl) {
        try {
          tokenData = await tokenExchangeImpl({
            shopDomain: normalizedShop,
            endpoint,
            subjectToken: rawSessionJwt,
            body
          });
        } catch (err) {
          const upstreamStatus = Number(err?.statusCode ?? err?.status);
          if (upstreamStatus === 400 || upstreamStatus === 401) {
            const retryErr = new Error(
              err?.message || `Shopify managed token exchange rejected session token (${upstreamStatus})`
            );
            retryErr.statusCode = 401;
            retryErr.retrySession = true;
            throw retryErr;
          }
          if (typeof err?.statusCode !== "number") {
            const netErr = new Error(
              `Shopify managed token exchange error: ${err?.message || "request failed"}`
            );
            netErr.statusCode = 502;
            throw netErr;
          }
          throw err;
        }
      } else {
        let tokenRes;
        try {
          tokenRes = await fetch(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json"
            },
            body: JSON.stringify(body)
          });
        } catch (fetchErr) {
          const err = new Error(
            `Shopify managed token exchange network error: ${fetchErr?.message || "fetch failed"}`
          );
          err.statusCode = 502;
          throw err;
        }
        if (!tokenRes.ok) {
          if (tokenRes.status === 400 || tokenRes.status === 401) {
            const err = new Error(
              `Shopify managed token exchange rejected session token (${tokenRes.status})`
            );
            err.statusCode = 401;
            err.retrySession = true;
            throw err;
          }
          const err = new Error(`Shopify managed token exchange failed with status ${tokenRes.status}`);
          err.statusCode = 502;
          throw err;
        }
        tokenData = await tokenRes.json();
      }

      const accessToken = tokenData?.access_token || tokenData?.accessToken;
      if (typeof accessToken !== "string" || accessToken.trim().length === 0) {
        const err = new Error("Shopify managed token exchange did not return an access_token");
        err.statusCode = 502;
        throw err;
      }

      const expiresIn = Number(tokenData?.expires_in);
      const refreshExpiresIn = Number(tokenData?.refresh_token_expires_in);
      return Promise.resolve(
        store.upsertShop({
          shopDomain: normalizedShop,
          accessToken: accessToken.trim(),
          expiresAt:
            Number.isFinite(expiresIn) && expiresIn > 0
              ? new Date(Date.now() + expiresIn * 1000).toISOString()
              : null,
          refreshToken:
            typeof tokenData?.refresh_token === "string" && tokenData.refresh_token.trim()
              ? tokenData.refresh_token.trim()
              : null,
          refreshTokenExpiresAt:
            Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0
              ? new Date(Date.now() + refreshExpiresIn * 1000).toISOString()
              : null,
          scope: tokenData.scope || REQUIRED_SCOPES.join(","),
          installedAt: new Date().toISOString()
        })
      );
    })();

    pendingTokenExchanges.set(normalizedShop, exchangePromise);
    try {
      return await exchangePromise;
    } finally {
      pendingTokenExchanges.delete(normalizedShop);
    }
  }

  function pruneOAuthStates() {
    const now = Date.now();
    for (const [stateKey, meta] of oauthStates.entries()) {
      if (now - meta.createdAt > OAUTH_STATE_TTL_MS) {
        oauthStates.delete(stateKey);
      }
    }
  }

  function renderIndexHtml(shopParam, hostParam = "") {
    const templatePath = path.join(PUBLIC_DIR, "index.html");
    let html = fs.readFileSync(templatePath, "utf8");

    const appBridgeSnippet = shopifyApiKey
      ? `<meta name="shopify-api-key" content="${escapeHtmlAttr(shopifyApiKey)}" />\n  <script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>\n  <script src="https://cdn.shopify.com/shopifycloud/polaris.js"></script>`
      : "";

    const resolvedShopDomain = isValidShopDomain(shopParam)
      ? shopParam.trim().toLowerCase()
      : deriveShopDomainFromHostParam(hostParam) || (demoMode ? demoShop : "");

    const bootData = {
      demoMode,
      shopDomain: resolvedShopDomain,
      apiKeyPresent: Boolean(shopifyApiKey),
      apiVersion: SHOPIFY_API_VERSION,
      scopes: REQUIRED_SCOPES,
      plans: PLANS
    };
    const bootScript = `<script>window.__SHOPFOIL_BOOT__ = ${safeJsonForScript(bootData)};</script>`;

    html = html
      .replace("<!--SHOPFOIL_APP_BRIDGE-->", appBridgeSnippet)
      .replace("<!--SHOPFOIL_BOOT-->", bootScript);

    return html;
  }

  async function authenticateApiRequest(req) {
    const rawFallbackSessionToken =
      typeof req.headers["x-shopfoil-session-token"] === "string"
        ? req.headers["x-shopfoil-session-token"].trim()
        : "";
    const authHeader =
      typeof req.headers.authorization === "string" && req.headers.authorization.trim().length > 0
        ? req.headers.authorization
        : rawFallbackSessionToken
          ? `Bearer ${rawFallbackSessionToken}`
          : "";
    if (typeof authHeader === "string" && authHeader.trim().length > 0) {
      if (!/^Bearer\s+/i.test(authHeader.trim())) {
        return { authenticated: false, statusCode: 401, error: "Authorization header must use Bearer scheme" };
      }
      const token = authHeader.trim().replace(/^Bearer\s+/i, "").trim();
      if (!token) {
        return { authenticated: false, statusCode: 401, error: "Empty Bearer token" };
      }

      if (typeof store.resolveApiToken === "function") {
        const resolved = await Promise.resolve(store.resolveApiToken(token));
        if (resolved && resolved.shopDomain) {
          return {
            authenticated: true,
            authType: "api_token",
            shopDomain: resolved.shopDomain,
            actor: `mcp-token:${resolved.label || "default"}`
          };
        }
      }

      if (shopifyApiKey && shopifyApiSecret) {
        const jwt = verifyAppBridgeSessionToken(token, {
          apiKey: shopifyApiKey,
          apiSecret: shopifyApiSecret
        });
        if (jwt.valid) {
          return {
            authenticated: true,
            authType: "session_token",
            shopDomain: jwt.shopDomain,
            actor: jwt.sub ? `shopify-admin:${jwt.sub}` : "shopify-admin",
            sessionToken: token
          };
        }
      }

      return { authenticated: false, statusCode: 401, error: "Invalid ShopFoil API token or Shopify session token" };
    }

    if (demoMode) {
      return {
        authenticated: true,
        authType: "demo",
        shopDomain: demoShop,
        actor: "demo-merchant"
      };
    }

    return {
      authenticated: false,
      statusCode: 401,
      error: "Authentication required: provide a ShopFoil Bearer token or Shopify App Bridge session token"
    };
  }

  async function handleWebhook(req, res, topic) {
    const rawBody = await readRawBody(req);
    const hmacHeader = req.headers["x-shopify-hmac-sha256"];
    const valid = verifyShopifyWebhookHmac(rawBody, hmacHeader, shopifyApiSecret);
    if (!valid) {
      sendJson(res, 401, {
        ok: false,
        error: "Invalid or missing X-Shopify-Hmac-Sha256 signature"
      });
      return;
    }

    const readHeader = (name) => {
      const raw = req.headers[name];
      const val = Array.isArray(raw) ? String(raw[0] || "") : typeof raw === "string" ? raw : "";
      return val.split(",")[0].trim();
    };

    const headerTopic = readHeader("x-shopify-topic");
    if (headerTopic && headerTopic.toLowerCase() !== topic.toLowerCase()) {
      sendJson(res, 400, {
        ok: false,
        error: "Webhook X-Shopify-Topic header does not match endpoint"
      });
      return;
    }

    const payload = parseJsonBuffer(rawBody);
    const firstHeaderShop = readHeader("x-shopify-shop-domain").toLowerCase();
    const candidateDomains = [
      typeof payload?.shop_domain === "string" ? payload.shop_domain.trim().toLowerCase() : "",
      typeof payload?.myshopify_domain === "string"
        ? payload.myshopify_domain.trim().toLowerCase()
        : "",
      firstHeaderShop
    ];
    const shopDomain = candidateDomains.find((d) => isValidShopDomain(d)) || null;

    const triggeredAt = readHeader("x-shopify-triggered-at");
    if ((topic === "app/uninstalled" || topic === "shop/redact") && shopDomain && triggeredAt) {
      const triggeredMs = Date.parse(triggeredAt);
      if (Number.isFinite(triggeredMs)) {
        const existingShop =
          typeof store.getShop === "function"
            ? await Promise.resolve(store.getShop(shopDomain))
            : null;
        const installedMs = existingShop?.installedAt
          ? Date.parse(existingShop.installedAt)
          : NaN;
        if (
          Number.isFinite(installedMs) &&
          existingShop?.accessToken !== null &&
          existingShop?.accessToken !== undefined &&
          triggeredMs < installedMs
        ) {
          sendJson(res, 200, {
            ok: true,
            topic,
            shopDomain,
            acknowledged: true,
            staleIgnored: true,
            pcdStored: false
          });
          return;
        }
      }
    }

    const webhookId = readHeader("x-shopify-webhook-id");
    if (webhookId) {
      if (typeof store.claimWebhookDelivery === "function") {
        const claim = await Promise.resolve(
          store.claimWebhookDelivery(webhookId, topic, shopDomain)
        );
        if (claim && claim.claimed === false) {
          sendJson(res, 200, {
            ok: true,
            topic,
            shopDomain,
            acknowledged: true,
            duplicate: true,
            pcdStored: false
          });
          return;
        }
      } else {
        const nowMs = Date.now();
        pruneProcessedWebhookIds(nowMs);
        const existingExpiry = processedWebhookIds.get(webhookId);
        if (existingExpiry !== undefined && existingExpiry > nowMs) {
          sendJson(res, 200, {
            ok: true,
            topic,
            shopDomain,
            acknowledged: true,
            duplicate: true,
            pcdStored: false
          });
          return;
        }
        while (processedWebhookIds.size >= MAX_PROCESSED_WEBHOOK_IDS) {
          const oldestKey = processedWebhookIds.keys().next().value;
          if (oldestKey === undefined) {
            break;
          }
          processedWebhookIds.delete(oldestKey);
        }
        processedWebhookIds.set(webhookId, nowMs + WEBHOOK_DEDUPE_TTL_MS);
      }
    }

    if (topic === "app/uninstalled" && shopDomain) {
      if (typeof store.clearShopAccessToken === "function") {
        await Promise.resolve(store.clearShopAccessToken(shopDomain));
        if (typeof store.getShop === "function" && typeof store.upsertShop === "function") {
          const remaining = await Promise.resolve(store.getShop(shopDomain));
          if (
            remaining &&
            (remaining.refreshToken !== null ||
              remaining.expiresAt !== null ||
              remaining.refreshTokenExpiresAt !== null ||
              remaining.billingCache !== null)
          ) {
            await Promise.resolve(
              store.upsertShop({
                shopDomain,
                accessToken: null,
                refreshToken: null,
                expiresAt: null,
                refreshTokenExpiresAt: null,
                billingCache: null,
                uninstalledAt: remaining.uninstalledAt || new Date().toISOString()
              })
            );
          }
        }
      } else if (typeof store.upsertShop === "function") {
        await Promise.resolve(
          store.upsertShop({
            shopDomain,
            accessToken: null,
            refreshToken: null,
            expiresAt: null,
            refreshTokenExpiresAt: null,
            billingCache: null,
            uninstalledAt: new Date().toISOString()
          })
        );
      }
      if (typeof store.listApiTokens === "function" && typeof store.revokeApiToken === "function") {
        const existingTokens = await Promise.resolve(store.listApiTokens(shopDomain));
        for (const t of existingTokens || []) {
          const id = t.id ?? t.tokenId ?? t.tokenHash;
          if (id && !t.revokedAt) {
            await Promise.resolve(store.revokeApiToken(shopDomain, id));
          }
        }
      }
    }

    if (topic === "app_subscriptions/update" && shopDomain) {
      if (typeof store.updateShopBillingCache === "function") {
        await Promise.resolve(store.updateShopBillingCache(shopDomain, null));
      } else if (typeof store.upsertShop === "function") {
        const existingShop =
          typeof store.getShop === "function"
            ? await Promise.resolve(store.getShop(shopDomain))
            : null;
        if (existingShop) {
          await Promise.resolve(
            store.upsertShop({
              shopDomain,
              billingCache: null
            })
          );
        }
      }
    }

    if (topic === "shop/redact" && shopDomain) {
      if (typeof store.deleteShopData === "function") {
        await Promise.resolve(store.deleteShopData(shopDomain));
      } else {
        if (typeof store.listApiTokens === "function" && typeof store.revokeApiToken === "function") {
          const existingTokens = await Promise.resolve(store.listApiTokens(shopDomain));
          for (const t of existingTokens || []) {
            const id = t.id ?? t.tokenId ?? t.tokenHash;
            if (id) {
              await Promise.resolve(store.revokeApiToken(shopDomain, id));
            }
          }
        }
        if (typeof store.upsertShop === "function") {
          await Promise.resolve(
            store.upsertShop({
              shopDomain,
              accessToken: null,
              refreshToken: null,
              expiresAt: null,
              refreshTokenExpiresAt: null,
              billingCache: null,
              redactedAt: new Date().toISOString()
            })
          );
        }
      }
    }

    sendJson(res, 200, {
      ok: true,
      topic,
      shopDomain,
      acknowledged: true,
      pcdStored: false
    });
  }

  async function handleOAuthInstall(req, res, url) {
    const shop = (url.searchParams.get("shop") || "").trim().toLowerCase();
    if (!isValidShopDomain(shop)) {
      sendJson(res, 400, { ok: false, error: "Invalid or missing shop query parameter" });
      return;
    }
    if (!shopifyApiKey || !shopifyApiSecret) {
      sendJson(res, 503, {
        ok: false,
        error: "SHOPIFY_API_KEY and SHOPIFY_API_SECRET must be configured for OAuth install"
      });
      return;
    }

    pruneOAuthStates();
    while (oauthStates.size >= MAX_OAUTH_STATES) {
      const oldestKey = oauthStates.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      oauthStates.delete(oldestKey);
    }
    const state = crypto.randomBytes(16).toString("hex");
    oauthStates.set(state, { shop, createdAt: Date.now() });

    const redirectUri = `${appUrl}/auth/callback`;
    const authUrl = new URL(`https://${shop}/admin/oauth/authorize`);
    authUrl.searchParams.set("client_id", shopifyApiKey);
    authUrl.searchParams.set("scope", REQUIRED_SCOPES.join(","));
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", state);

    const secureAttr = isHttpsRequest(req) ? "; Secure" : "";
    res.writeHead(302, {
      Location: authUrl.toString(),
      "Set-Cookie": `shopfoil_oauth_state=${encodeURIComponent(state)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secureAttr}`
    });
    res.end();
  }

  async function handleOAuthCallback(req, res, url) {
    const shop = (url.searchParams.get("shop") || "").trim().toLowerCase();
    const state = url.searchParams.get("state") || "";
    const code = url.searchParams.get("code") || "";

    if (!isValidShopDomain(shop)) {
      sendJson(res, 400, { ok: false, error: "Invalid or missing shop parameter" });
      return;
    }

    pruneOAuthStates();
    const savedState = oauthStates.get(state);
    const cookies = parseCookies(req.headers.cookie);
    const cookieMatches =
      typeof cookies.shopfoil_oauth_state === "string" &&
      cookies.shopfoil_oauth_state.length > 0 &&
      timingSafeEqualStrings(cookies.shopfoil_oauth_state, state);

    if (!savedState || savedState.shop !== shop || !cookieMatches) {
      sendJson(res, 403, { ok: false, error: "Invalid or expired OAuth state nonce" });
      return;
    }
    oauthStates.delete(state);

    if (!verifyShopifyOAuthHmac(url.searchParams, shopifyApiSecret)) {
      sendJson(res, 401, { ok: false, error: "Invalid Shopify OAuth HMAC signature" });
      return;
    }

    if (!code) {
      sendJson(res, 400, { ok: false, error: "Missing OAuth authorization code" });
      return;
    }

    let tokenData;
    if (typeof oauthTokenExchangeImpl === "function") {
      tokenData = await oauthTokenExchangeImpl({
        shop,
        code,
        apiKey: shopifyApiKey,
        apiSecret: shopifyApiSecret,
        expiring: 1
      });
    } else {
      let tokenRes;
      try {
        tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            client_id: shopifyApiKey,
            client_secret: shopifyApiSecret,
            code,
            expiring: 1
          })
        });
      } catch (fetchErr) {
        sendJson(res, 502, {
          ok: false,
          error: `Shopify token exchange network error: ${fetchErr?.message || "fetch failed"}`
        });
        return;
      }
      if (!tokenRes.ok) {
        sendJson(res, 502, { ok: false, error: `Shopify token exchange failed with status ${tokenRes.status}` });
        return;
      }
      tokenData = await tokenRes.json();
    }

    if (!tokenData?.access_token) {
      sendJson(res, 502, { ok: false, error: "Shopify token exchange did not return an access_token" });
      return;
    }

    const expiresIn = Number(tokenData?.expires_in);
    const refreshExpiresIn = Number(tokenData?.refresh_token_expires_in);
    await Promise.resolve(
      store.upsertShop({
        shopDomain: shop,
        accessToken: tokenData.access_token,
        expiresAt:
          Number.isFinite(expiresIn) && expiresIn > 0
            ? new Date(Date.now() + expiresIn * 1000).toISOString()
            : null,
        refreshToken:
          typeof tokenData?.refresh_token === "string" && tokenData.refresh_token.trim()
            ? tokenData.refresh_token.trim()
            : null,
        refreshTokenExpiresAt:
          Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0
            ? new Date(Date.now() + refreshExpiresIn * 1000).toISOString()
            : null,
        scope: tokenData.scope || REQUIRED_SCOPES.join(","),
        billingCache: null,
        installedAt: new Date().toISOString()
      })
    );

    const redirectTarget = buildPostAuthRedirectUrl({
      shop,
      host: url.searchParams.get("host") || "",
      shopifyApiKey,
      demoMode
    });

    const secureAttr = isHttpsRequest(req) ? "; Secure" : "";
    res.writeHead(302, {
      Location: redirectTarget,
      "Set-Cookie": `shopfoil_oauth_state=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`
    });
    res.end();
  }

  async function buildOverview(shopDomain, { includeTokens = true } = {}) {
    const policy = await engine.getPolicy(shopDomain);
    const plansRaw = (await Promise.resolve(store.listPlans(shopDomain))) || [];
    const snapshotsRaw = (await Promise.resolve(store.listSnapshots(shopDomain))) || [];
    const receiptsRaw = (await Promise.resolve(store.listReceipts(shopDomain))) || [];
    const tokensRaw = includeTokens
      ? (await Promise.resolve(store.listApiTokens(shopDomain))) || []
      : [];

    const plans = sortNewestFirst(plansRaw);
    const snapshots = sortNewestFirst(snapshotsRaw);
    const receipts = sortNewestFirst(receiptsRaw);
    const tokens = includeTokens
      ? sortNewestFirst(tokensRaw).map(sanitizeTokenRecord).filter(Boolean)
      : [];

    const pendingApprovals = plans.filter((p) => p.status === "PENDING_APPROVAL").length;
    const deniedPlans = plans.filter((p) => p.status === "DENIED").length;
    const committedPlans = plans.filter(
      (p) => p.status === "COMMITTED" || p.status === "COMMITTED_WITH_DRIFT"
    ).length;
    const verifiedReceipts = receipts.filter((r) => r.verified === true).length;
    const driftReceipts = receipts.filter((r) => r.verified === false).length;
    const rollbackReadySnapshots = snapshots.filter((s) => s.status !== "ROLLED_BACK").length;
    const activeTokens = tokens.filter((t) => t.active).length;

    return {
      ok: true,
      shopDomain,
      mode: demoMode ? "demo" : "live",
      apiVersion: SHOPIFY_API_VERSION,
      scopes: REQUIRED_SCOPES,
      demoFaultMode: currentFaultMode,
      publicKeyPem: signingKeys?.publicKeyPem ?? engine?.publicKeyPem ?? null,
      counts: {
        pendingApprovals,
        deniedPlans,
        committedPlans,
        totalPlans: plans.length,
        totalSnapshots: snapshots.length,
        rollbackReadySnapshots,
        totalReceipts: receipts.length,
        verifiedReceipts,
        driftReceipts,
        activeTokens
      },
      policy,
      plans,
      snapshots,
      receipts,
      tokens,
      pricingPlans: PLANS
    };
  }

  async function handleRequest(req, res) {
    try {
      const host = req.headers.host || `localhost:${defaultPort}`;
      const url = new URL(req.url || "/", `http://${host}`);
      const pathname = url.pathname;
      const method = (req.method || "GET").toUpperCase();
      const shopParam = url.searchParams.get("shop") || "";
      const hostParam = url.searchParams.get("host") || "";
      const cspHeader = buildCspHeader(shopParam, hostParam);

      // Public compliance & support HTML pages (unauthenticated, Shopify App Store listing URLs)
      if (method === "GET" && pathname === "/privacy") {
        res.writeHead(200, PUBLIC_PAGE_HEADERS);
        res.end(renderPrivacyPolicyHtml());
        return;
      }

      if (method === "GET" && pathname === "/support") {
        res.writeHead(200, PUBLIC_PAGE_HEADERS);
        res.end(renderSupportPageHtml());
        return;
      }

      if (method === "GET" && pathname === "/terms") {
        res.writeHead(200, PUBLIC_PAGE_HEADERS);
        res.end(renderTermsOfServiceHtml());
        return;
      }

      // Static frontend assets with Shopify frame-ancestors CSP
      if (method === "GET" && APP_UI_PATHS.has(pathname)) {
        const html = renderIndexHtml(shopParam, hostParam);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": cspHeader,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "strict-origin-when-cross-origin",
          "Cache-Control": "no-store"
        });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/styles.css") {
        const css = fs.readFileSync(path.join(PUBLIC_DIR, "styles.css"), "utf8");
        res.writeHead(200, {
          "Content-Type": "text/css; charset=utf-8",
          "Content-Security-Policy": cspHeader,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "strict-origin-when-cross-origin",
          "Cache-Control": "no-cache"
        });
        res.end(css);
        return;
      }

      if (method === "GET" && pathname === "/app.js") {
        const js = fs.readFileSync(path.join(PUBLIC_DIR, "app.js"), "utf8");
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Content-Security-Policy": cspHeader,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "strict-origin-when-cross-origin",
          "Cache-Control": "no-cache"
        });
        res.end(js);
        return;
      }

      // Health endpoint
      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          mode: demoMode ? "demo" : "live",
          apiVersion: SHOPIFY_API_VERSION,
          scopes: REQUIRED_SCOPES,
          pcdScopes: [],
          writeThemesScope: false
        });
        return;
      }

      // Shopify OAuth routes
      if (method === "GET" && pathname === "/auth/install") {
        await handleOAuthInstall(req, res, url);
        return;
      }

      if (method === "GET" && pathname === "/auth/callback") {
        await handleOAuthCallback(req, res, url);
        return;
      }

      // App lifecycle, billing & mandatory GDPR compliance webhooks
      if (method === "POST" && pathname === "/webhooks/app/uninstalled") {
        await handleWebhook(req, res, "app/uninstalled");
        return;
      }
      if (method === "POST" && pathname === "/webhooks/app_subscriptions/update") {
        await handleWebhook(req, res, "app_subscriptions/update");
        return;
      }
      if (method === "POST" && pathname === "/webhooks/customers/data_request") {
        await handleWebhook(req, res, "customers/data_request");
        return;
      }
      if (method === "POST" && pathname === "/webhooks/customers/redact") {
        await handleWebhook(req, res, "customers/redact");
        return;
      }
      if (method === "POST" && pathname === "/webhooks/shop/redact") {
        await handleWebhook(req, res, "shop/redact");
        return;
      }

      // Authenticated API routes
      if (pathname.startsWith("/api/")) {
        const auth = await authenticateApiRequest(req);
        if (!auth.authenticated) {
          const statusCode = auth.statusCode || 401;
          sendJson(
            res,
            statusCode,
            { ok: false, error: auth.error },
            statusCode === 401 ? SESSION_RETRY_HEADERS : {}
          );
          return;
        }
        const shopDomain = auth.shopDomain;
        const sessionToken = auth.authType === "session_token" ? auth.sessionToken : null;

        if (method === "GET" && pathname === "/api/overview") {
          const overview = await buildOverview(shopDomain, {
            includeTokens: auth.authType !== "api_token"
          });
          sendJson(res, 200, overview);
          return;
        }

        if (method === "GET" && pathname === "/api/catalog/sample") {
          if (demoMode && mockShopify) {
            const state = mockShopify.getStoreState();
            const rawProducts = toArray(state?.products).slice(0, 10);
            const productIds = new Set(rawProducts.map((p) => p?.id).filter(Boolean));
            const products = rawProducts.map((p) => ({
              id: p.id,
              title: p.title,
              handle: p.handle ?? null,
              status: p.status ?? null,
              tags: normalizeTags(p.tags),
              collectionHandles: normalizeCollectionHandles(p)
            }));
            const variants = extractCatalogVariants(state).filter(
              (v) => !v.productId || productIds.has(v.productId)
            );
            sendJson(res, 200, {
              ok: true,
              shopDomain,
              mode: "demo",
              products,
              variants
            });
            return;
          }

          const shopRecord = await ensureFreshShopAccessToken(shopDomain, sessionToken);
          let adapter = null;
          if (typeof options.adapterFactory === "function") {
            adapter = await Promise.resolve(options.adapterFactory(shopDomain));
          } else {
            if (!shopRecord || !shopRecord.accessToken) {
              sendJson(res, 403, {
                ok: false,
                error: `Shop ${shopDomain} is not installed or missing access token`
              });
              return;
            }
            const client = createGraphQLClient({
              shopDomain,
              accessToken: shopRecord.accessToken,
              fetchImpl: graphqlFetchImpl || (mockShopify ? mockShopify.fetchImpl : undefined)
            });
            adapter = createShopifyOperationsAdapter(client);
          }

          if (!adapter || typeof adapter.listSampleCatalog !== "function") {
            sendJson(res, 501, {
              ok: false,
              error: "Catalog sampling is not supported by the configured Shopify adapter"
            });
            return;
          }

          const sample = await adapter.listSampleCatalog(10);
          sendJson(res, 200, {
            ok: true,
            shopDomain,
            mode: "live",
            products: Array.isArray(sample?.products) ? sample.products : [],
            variants: Array.isArray(sample?.variants) ? sample.variants : []
          });
          return;
        }

        if (method === "GET" && pathname === "/api/billing") {
          if (auth.authType === "api_token") {
            sendJson(res, 403, { ok: false, error: ADMIN_SESSION_REQUIRED_ERROR });
            return;
          }
          const forceRefresh =
            url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
          const billing = await resolveLiveBillingStatus(shopDomain, { forceRefresh, sessionToken });
          sendJson(res, 200, billing);
          return;
        }

        if (method === "GET" && pathname === "/api/policy") {
          const policy = await engine.getPolicy(shopDomain);
          sendJson(res, 200, { ok: true, shopDomain, policy });
          return;
        }

        if (method === "PUT" && pathname === "/api/policy") {
          if (auth.authType === "api_token") {
            sendJson(res, 403, { ok: false, error: ADMIN_SESSION_REQUIRED_ERROR });
            return;
          }
          const raw = await readRawBody(req);
          const patch = parseJsonBuffer(raw);
          const policy = await engine.updatePolicy(shopDomain, patch);
          sendJson(res, 200, { ok: true, shopDomain, policy });
          return;
        }

        if (method === "GET" && pathname === "/api/plans") {
          const plans = sortNewestFirst((await Promise.resolve(store.listPlans(shopDomain))) || []);
          sendJson(res, 200, { ok: true, shopDomain, plans });
          return;
        }

        if (method === "POST" && pathname === "/api/plans/preview") {
          const raw = await readRawBody(req);
          const body = parseJsonBuffer(raw);
          if (typeof body.operation !== "string" || body.operation.trim().length === 0) {
            sendJson(res, 400, { ok: false, error: "Field 'operation' is required" });
            return;
          }
          const operation = body.operation.trim();
          const normalizedInputs = normalizePreviewInputs(operation, body.inputs);
          if (!Array.isArray(normalizedInputs) || normalizedInputs.length === 0) {
            sendJson(res, 400, {
              ok: false,
              error: "Field 'inputs' must contain at least one change item"
            });
            return;
          }
          if (!demoMode) {
            await ensureFreshShopAccessToken(shopDomain, sessionToken);
          }
          const actor =
            demoMode && typeof body.actor === "string" && body.actor.trim().length > 0
              ? body.actor.trim()
              : auth.actor;
          const result = await engine.previewPlan({
            shopDomain,
            actor,
            operation,
            inputs: normalizedInputs,
            skipPersistIfEmpty: true
          });
          if (!Array.isArray(result?.diff?.changes) || result.diff.changes.length === 0) {
            sendJson(res, 400, {
              ok: false,
              error: "Preview inputs produced zero changes"
            });
            return;
          }
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        const planCommitMatch = pathname.match(/^\/api\/plans\/([^/]+)\/commit$/);
        if (method === "POST" && planCommitMatch) {
          const planId = decodeRouteParam(planCommitMatch[1], "planId");
          const raw = await readRawBody(req);
          const body = parseJsonBuffer(raw);
          if (!demoMode) {
            await ensureFreshShopAccessToken(shopDomain, sessionToken);
          }
          if (!(await requireActiveSubscription(shopDomain, res, sessionToken))) {
            return;
          }

          const actor =
            demoMode && typeof body.actor === "string" && body.actor.trim().length > 0
              ? body.actor.trim()
              : auth.actor;
          // API tokens must never bypass human approval; non-API-token commits bind approvedBy strictly from auth.actor
          const approvedBy = auth.authType === "api_token" ? undefined : auth.actor;

          const result = await engine.commitPlan({
            shopDomain,
            planId,
            actor,
            approvedBy
          });
          const status = resolveCommitStatusCode(result);
          if (status !== 200) {
            sendJson(res, status, { ok: false, ...result });
            return;
          }
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        const planApproveMatch = pathname.match(/^\/api\/plans\/([^/]+)\/approve$/);
        if (method === "POST" && planApproveMatch) {
          if (auth.authType === "api_token") {
            sendJson(res, 403, {
              ok: false,
              error: "API tokens cannot self-approve plans; human approval in Shopify Admin is required"
            });
            return;
          }
          const planId = decodeRouteParam(planApproveMatch[1], "planId");
          const raw = await readRawBody(req);
          parseJsonBuffer(raw);
          if (!demoMode) {
            await ensureFreshShopAccessToken(shopDomain, sessionToken);
          }
          if (!(await requireActiveSubscription(shopDomain, res, sessionToken))) {
            return;
          }
          const result = await engine.commitPlan({
            shopDomain,
            planId,
            actor: auth.actor,
            approvedBy: auth.actor
          });
          const status = resolveCommitStatusCode(result);
          if (status !== 200) {
            sendJson(res, status, { ok: false, ...result });
            return;
          }
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        const planRejectMatch = pathname.match(/^\/api\/plans\/([^/]+)\/reject$/);
        if (method === "POST" && planRejectMatch) {
          if (auth.authType === "api_token") {
            sendJson(res, 403, { ok: false, error: ADMIN_SESSION_REQUIRED_ERROR });
            return;
          }
          const planId = decodeRouteParam(planRejectMatch[1], "planId");
          const raw = await readRawBody(req);
          const body = parseJsonBuffer(raw);
          const result = await engine.rejectPlan({
            shopDomain,
            planId,
            rejectedBy: auth.actor,
            reason:
              typeof body.reason === "string" && body.reason.trim().length > 0
                ? body.reason.trim()
                : "Rejected in Shopify Admin"
          });
          if (result && result.status === "NOT_FOUND") {
            sendJson(res, 404, { ok: false, ...result });
            return;
          }
          if (result && result.rejected === false) {
            sendJson(res, 409, { ok: false, ...result });
            return;
          }
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (method === "GET" && pathname === "/api/snapshots") {
          const snapshots = sortNewestFirst((await Promise.resolve(store.listSnapshots(shopDomain))) || []);
          sendJson(res, 200, { ok: true, shopDomain, snapshots });
          return;
        }

        const snapshotRollbackMatch = pathname.match(/^\/api\/snapshots\/([^/]+)\/rollback$/);
        if (method === "POST" && snapshotRollbackMatch) {
          const snapshotId = decodeRouteParam(snapshotRollbackMatch[1], "snapshotId");
          const raw = await readRawBody(req);
          const body = parseJsonBuffer(raw);
          if (auth.authType === "api_token" && Boolean(body.force)) {
            sendJson(res, 403, {
              ok: false,
              code: "ADMIN_SESSION_REQUIRED",
              error:
                "API tokens cannot force-overwrite post-commit catalog edits; inspect conflicts and force rollback in Shopify Admin"
            });
            return;
          }
          if (!demoMode) {
            await ensureFreshShopAccessToken(shopDomain, sessionToken);
          }
          if (!(await requireActiveSubscription(shopDomain, res, sessionToken))) {
            return;
          }
          const actor =
            demoMode && typeof body.actor === "string" && body.actor.trim().length > 0
              ? body.actor.trim()
              : auth.actor;
          const approvedBy = auth.authType === "session_token" ? auth.actor : null;
          const result = await engine.rollbackSnapshot({
            shopDomain,
            snapshotId,
            actor,
            approvedBy,
            force: Boolean(body.force)
          });
          if (result && result.status === "NOT_FOUND") {
            sendJson(res, 404, { ok: false, ...result });
            return;
          }
          if (result && result.status === "ROLLBACK_FAILED") {
            sendJson(res, 502, { ok: false, ...result });
            return;
          }
          if (
            result &&
            (result.status === "ROLLBACK_CONFLICT" ||
              result.status === "COMMIT_IN_PROGRESS" ||
              result.alreadyRolledBack ||
              result.rolledBack === false)
          ) {
            sendJson(res, 409, { ok: false, ...result });
            return;
          }
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (method === "GET" && pathname === "/api/receipts") {
          const receipts = sortNewestFirst((await Promise.resolve(store.listReceipts(shopDomain))) || []);
          sendJson(res, 200, { ok: true, shopDomain, receipts });
          return;
        }

        if (method === "POST" && pathname === "/api/receipts/verify") {
          const raw = await readRawBody(req);
          const body = parseJsonBuffer(raw);
          let receiptObj = body.receipt || null;
          if (!receiptObj && body.receiptId) {
            const stored = await Promise.resolve(store.getReceipt(body.receiptId, shopDomain));
            if (!stored || stored.shopDomain !== shopDomain) {
              sendJson(res, 404, { ok: false, error: `Receipt not found: ${body.receiptId}` });
              return;
            }
            receiptObj = stored.receipt || stored;
          }
          if (!isPlainObject(receiptObj)) {
            sendJson(res, 400, { ok: false, error: "Provide 'receipt' object or 'receiptId'" });
            return;
          }

          const receiptShopDomain = String(receiptObj?.payload?.shopDomain || "")
            .trim()
            .toLowerCase();
          if (receiptShopDomain !== shopDomain) {
            sendJson(res, 404, { ok: false, error: "Receipt not found for authenticated shop" });
            return;
          }

          const customPublicKey =
            typeof body.publicKeyPem === "string" && body.publicKeyPem.trim().length > 0
              ? body.publicKeyPem.trim()
              : null;

          const verification = customPublicKey
            ? verifyReceipt(receiptObj, customPublicKey)
            : await engine.verifyReceipt(receiptObj);

          const serverPublicKeyPem =
            signingKeys?.publicKeyPem ??
            (typeof engine?.getPublicKeyPem === "function" ? engine.getPublicKeyPem() : null) ??
            engine?.publicKeyPem ??
            "";

          let trustedServerKey = true;
          if (customPublicKey) {
            const normalizedProvided = normalizeSpkiPem(customPublicKey);
            const normalizedServer = normalizeSpkiPem(serverPublicKeyPem);
            trustedServerKey = Boolean(
              normalizedProvided && normalizedServer && normalizedProvided === normalizedServer
            );
          }

          if (!trustedServerKey) {
            sendJson(res, 200, {
              ok: true,
              ...verification,
              valid: false,
              trustedServerKey: false,
              signatureValidWithProvidedKey: Boolean(verification?.valid),
              reason: "Untrusted publicKeyPem: key does not match ShopFoil server signing key"
            });
            return;
          }

          sendJson(res, 200, { ok: true, ...verification, trustedServerKey: true });
          return;
        }

        if (method === "GET" && pathname === "/api/tokens") {
          if (auth.authType === "api_token") {
            sendJson(res, 403, { ok: false, error: ADMIN_SESSION_REQUIRED_ERROR });
            return;
          }
          const tokensRaw = (await Promise.resolve(store.listApiTokens(shopDomain))) || [];
          const tokens = sortNewestFirst(tokensRaw).map(sanitizeTokenRecord).filter(Boolean);
          sendJson(res, 200, { ok: true, shopDomain, tokens });
          return;
        }

        if (method === "POST" && pathname === "/api/tokens") {
          if (auth.authType === "api_token") {
            sendJson(res, 403, { ok: false, error: ADMIN_SESSION_REQUIRED_ERROR });
            return;
          }
          const raw = await readRawBody(req);
          const body = parseJsonBuffer(raw);
          const label =
            typeof body.label === "string" && body.label.trim().length > 0
              ? body.label.trim().slice(0, 80)
              : "Claude Code / Cursor";
          const created = await Promise.resolve(store.createApiToken(shopDomain, label));
          const tokenId = created.tokenId ?? created.id ?? created.prefix;
          sendJson(res, 201, {
            ok: true,
            id: tokenId,
            tokenId,
            token: created.token,
            prefix: created.prefix,
            label: created.label,
            createdAt: created.createdAt
          });
          return;
        }

        const tokenDeleteMatch = pathname.match(/^\/api\/tokens\/([^/]+)$/);
        if (method === "DELETE" && tokenDeleteMatch) {
          if (auth.authType === "api_token") {
            sendJson(res, 403, { ok: false, error: ADMIN_SESSION_REQUIRED_ERROR });
            return;
          }
          const tokenId = decodeRouteParam(tokenDeleteMatch[1], "tokenId");
          const revoked = await Promise.resolve(store.revokeApiToken(shopDomain, tokenId));
          if (revoked === false || revoked?.revoked === false) {
            sendJson(res, 404, { ok: false, error: `Token not found: ${tokenId}` });
            return;
          }
          sendJson(res, 200, { ok: true, revoked: true, tokenId });
          return;
        }

        if (method === "GET" && pathname === "/api/demo/catalog") {
          if (!demoMode || !mockShopify) {
            sendJson(res, 404, { ok: false, error: "Demo catalog is only available in demo mode" });
            return;
          }
          const catalog = mockShopify.getStoreState();
          const variants = extractCatalogVariants(catalog);
          sendJson(res, 200, {
            ok: true,
            shopDomain,
            faultMode: currentFaultMode,
            writeCount: typeof mockShopify.getWriteCount === "function" ? mockShopify.getWriteCount() : null,
            variants,
            catalog
          });
          return;
        }

        if (method === "POST" && pathname === "/api/demo/simulate-drift") {
          if (!demoMode || !mockShopify) {
            sendJson(res, 404, { ok: false, error: "Drift simulation is only available in demo mode" });
            return;
          }
          if (auth.authType === "api_token") {
            sendJson(res, 403, { ok: false, error: ADMIN_SESSION_REQUIRED_ERROR });
            return;
          }
          const raw = await readRawBody(req);
          const body = parseJsonBuffer(raw);

          let nextMode;
          if (Object.prototype.hasOwnProperty.call(body, "faultMode")) {
            nextMode = body.faultMode === "" ? null : body.faultMode;
          } else if (typeof body.enabled === "boolean") {
            nextMode = body.enabled ? "silent_price_drift" : null;
          } else {
            nextMode = currentFaultMode === "silent_price_drift" ? null : "silent_price_drift";
          }

          if (!VALID_FAULT_MODES.has(nextMode)) {
            sendJson(res, 400, {
              ok: false,
              error: `Unsupported faultMode. Valid values: null, "silent_price_drift", "partial_user_error", "throttle_once"`
            });
            return;
          }

          currentFaultMode = nextMode;
          if (typeof mockShopify.setFaultMode === "function") {
            mockShopify.setFaultMode(nextMode);
          }

          sendJson(res, 200, {
            ok: true,
            faultMode: currentFaultMode,
            driftEnabled: currentFaultMode === "silent_price_drift"
          });
          return;
        }

        sendJson(res, 404, { ok: false, error: `Unknown API route: ${method} ${pathname}` });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const statusCode = resolveErrorStatus(err);
      const extraHeaders = err?.retrySession ? SESSION_RETRY_HEADERS : {};
      if (statusCode === 500) {
        console.error("[shopfoil-server-500]", err);
      }
      const payload = {
        ok: false,
        error: statusCode === 500 ? "Internal server error" : err?.message || "Internal server error"
      };
      if (statusCode !== 500 && typeof err?.code === "string" && err.code.length > 0) {
        payload.code = err.code;
      }
      sendJson(res, statusCode, payload, extraHeaders);
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res);
  });

  function start(port = defaultPort, host = "127.0.0.1") {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address();
        const boundPort = typeof addr === "object" && addr ? addr.port : port;
        resolve({
          server,
          port: boundPort,
          host,
          url: `http://${host}:${boundPort}`
        });
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
  }

  function close() {
    return new Promise((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  return {
    server,
    handleRequest,
    start,
    close,
    state: {
      demoMode,
      demoShop,
      shopifyAppHandle,
      engine,
      store,
      mockShopify,
      getFaultMode: () => currentFaultMode
    }
  };
}

async function runCli() {
  const args = new Set(process.argv.slice(2));
  const isDemo = args.has("--demo");
  const port = Number(process.env.PORT || 3456);
  const host = process.env.HOST || "127.0.0.1";

  const mockShopify = isDemo ? createMockShopifyGraphQL() : null;
  const app = createAppServer({
    mockShopify,
    config: {
      demoMode: isDemo,
      port
    }
  });

  if (isDemo) {
    try {
      const seeded = await seedDemoWorkbench({
        engine: app.state.engine,
        mockShopify,
        shopDomain: app.state.demoShop
      });
      if (seeded.seeded) {
        console.log(
          `[shopfoil] Seeded demo store (${app.state.demoShop}) with ${seeded.plans.length} plans: 1 COMMITTED (+5% verified), 1 PENDING_APPROVAL (-15%), 1 DENIED (-45%).`
        );
      }
    } catch (err) {
      console.error("[shopfoil] Demo seed warning:", err?.message || err);
    }
  }

  const started = await app.start(port, host);
  console.log(`[shopfoil] Admin server listening at ${started.url} (mode=${isDemo ? "demo" : "live"}, api=${SHOPIFY_API_VERSION})`);

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const isDirectRun =
  typeof process.argv?.[1] === "string" &&
  typeof import.meta.url === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  runCli().catch((err) => {
    console.error("[shopfoil] Fatal startup error:", err);
    process.exit(1);
  });
}
