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
const APP_UI_PATHS = new Set(["/", "/index.html", "/snapshots", "/policy", "/connect"]);
const SESSION_RETRY_HEADERS = Object.freeze({
  "X-Shopify-Retry-Invalid-Session-Request": "1"
});
const PUBLIC_PAGE_HEADERS = Object.freeze({
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "public, max-age=300"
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
      }
    }
  }
`;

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
      result[key] = decodeURIComponent(val);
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
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error("Invalid JSON request body");
    err.statusCode = 400;
    throw err;
  }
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

function normalizePreviewInputs(operation, rawInputs) {
  if (Array.isArray(rawInputs)) {
    return rawInputs;
  }
  if (!rawInputs || typeof rawInputs !== "object") {
    return [];
  }

  if (Array.isArray(rawInputs.updates)) {
    return rawInputs.updates.map((item) => ({
      ...item,
      variantId: item.variantId ?? item.variant_id ?? item.id,
      priceCents: item.priceCents ?? item.price_cents ?? item.newPriceCents ?? item.new_price_cents
    }));
  }

  if (Array.isArray(rawInputs.patches)) {
    return rawInputs.patches.map((item) => ({
      ...item,
      productId: item.productId ?? item.product_id ?? item.entityId ?? item.entity_id
    }));
  }

  if (Array.isArray(rawInputs.discounts)) {
    return rawInputs.discounts;
  }
  if (operation === "discount_plan" && (rawInputs.code || rawInputs.discountId || rawInputs.discount_id)) {
    return [
      {
        ...rawInputs,
        discountId: rawInputs.discountId ?? rawInputs.discount_id
      }
    ];
  }

  if (Array.isArray(rawInputs.pages) || Array.isArray(rawInputs.redirects)) {
    const items = [];
    for (const p of rawInputs.pages || []) {
      items.push({
        entityType: "page",
        id: p.id ?? p.pageId ?? p.page_id,
        ...(p.title !== undefined ? { title: p.title } : {}),
        ...(p.body !== undefined || p.bodyHtml !== undefined || p.body_html !== undefined
          ? { body: p.body ?? p.bodyHtml ?? p.body_html }
          : {})
      });
    }
    for (const r of rawInputs.redirects || []) {
      items.push({
        entityType: "redirect",
        ...(r.id ?? r.redirectId ? { id: r.id ?? r.redirectId } : {}),
        path: r.path,
        target: r.target,
        ...(r.delete !== undefined ? { delete: r.delete } : {})
      });
    }
    return items;
  }

  return [];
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
  const id = record.id ?? record.tokenId ?? record.tokenHash ?? record.prefix;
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
  const msg = String(err?.message || "").toLowerCase();
  if (msg.includes("not found")) {
    return 404;
  }
  if (msg.includes("invalid") || msg.includes("required") || msg.includes("missing")) {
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
  if (!engine) {
    signingKeys = signingKeys || generateSigningKeyPair();
    const adapterFactory = (shopDomain) => {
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
    engine = createShopFoilEngine({ store, adapterFactory, signingKeys });
  }

  const oauthStates = new Map();
  const pendingTokenExchanges = new Map();
  let currentFaultMode = null;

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
        tokenData = await tokenExchangeImpl({
          shopDomain: normalizedShop,
          endpoint,
          subjectToken: rawSessionJwt,
          body
        });
      } else {
        const tokenRes = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json"
          },
          body: JSON.stringify(body)
        });
        if (!tokenRes.ok) {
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

  function renderIndexHtml(shopParam) {
    const templatePath = path.join(PUBLIC_DIR, "index.html");
    let html = fs.readFileSync(templatePath, "utf8");

    const appBridgeSnippet = shopifyApiKey
      ? `<meta name="shopify-api-key" content="${escapeHtmlAttr(shopifyApiKey)}" />\n  <script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>`
      : "";

    const bootData = {
      demoMode,
      shopDomain: isValidShopDomain(shopParam) ? shopParam.toLowerCase() : demoShop,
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

    const payload = parseJsonBuffer(rawBody);
    const shopDomain =
      typeof payload?.shop_domain === "string" && payload.shop_domain.trim().length > 0
        ? payload.shop_domain.trim().toLowerCase()
        : typeof payload?.myshopify_domain === "string" && payload.myshopify_domain.trim().length > 0
          ? payload.myshopify_domain.trim().toLowerCase()
          : typeof req.headers["x-shopify-shop-domain"] === "string" &&
              req.headers["x-shopify-shop-domain"].trim().length > 0
            ? req.headers["x-shopify-shop-domain"].trim().toLowerCase()
            : null;

    if (topic === "app/uninstalled" && shopDomain) {
      if (typeof store.clearShopAccessToken === "function") {
        await Promise.resolve(store.clearShopAccessToken(shopDomain));
      } else if (typeof store.upsertShop === "function") {
        await Promise.resolve(
          store.upsertShop({
            shopDomain,
            accessToken: null,
            uninstalledAt: new Date().toISOString()
          })
        );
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
    if (!shopifyApiKey) {
      sendJson(res, 503, {
        ok: false,
        error: "SHOPIFY_API_KEY is not configured; OAuth install requires Shopify app credentials"
      });
      return;
    }

    pruneOAuthStates();
    const state = crypto.randomBytes(16).toString("hex");
    oauthStates.set(state, { shop, createdAt: Date.now() });

    const redirectUri = `${appUrl}/auth/callback`;
    const authUrl = new URL(`https://${shop}/admin/oauth/authorize`);
    authUrl.searchParams.set("client_id", shopifyApiKey);
    authUrl.searchParams.set("scope", REQUIRED_SCOPES.join(","));
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", state);

    res.writeHead(302, {
      Location: authUrl.toString(),
      "Set-Cookie": `shopfoil_oauth_state=${encodeURIComponent(state)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`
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
    const cookieMatches = !cookies.shopfoil_oauth_state || cookies.shopfoil_oauth_state === state;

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
      tokenData = await oauthTokenExchangeImpl({ shop, code, apiKey: shopifyApiKey, apiSecret: shopifyApiSecret });
    } else {
      const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          client_id: shopifyApiKey,
          client_secret: shopifyApiSecret,
          code
        })
      });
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

    await Promise.resolve(
      store.upsertShop({
        shopDomain: shop,
        accessToken: tokenData.access_token,
        scope: tokenData.scope || REQUIRED_SCOPES.join(","),
        installedAt: new Date().toISOString()
      })
    );

    const redirectTarget = buildPostAuthRedirectUrl({
      shop,
      host: url.searchParams.get("host") || "",
      shopifyApiKey,
      demoMode
    });

    res.writeHead(302, {
      Location: redirectTarget,
      "Set-Cookie": "shopfoil_oauth_state=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"
    });
    res.end();
  }

  async function buildOverview(shopDomain) {
    const policy = await engine.getPolicy(shopDomain);
    const plansRaw = (await Promise.resolve(store.listPlans(shopDomain))) || [];
    const snapshotsRaw = (await Promise.resolve(store.listSnapshots(shopDomain))) || [];
    const receiptsRaw = (await Promise.resolve(store.listReceipts(shopDomain))) || [];
    const tokensRaw = (await Promise.resolve(store.listApiTokens(shopDomain))) || [];

    const plans = sortNewestFirst(plansRaw);
    const snapshots = sortNewestFirst(snapshotsRaw);
    const receipts = sortNewestFirst(receiptsRaw);
    const tokens = sortNewestFirst(tokensRaw).map(sanitizeTokenRecord).filter(Boolean);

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
      const cspHeader = buildCspHeader(shopParam);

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
        const html = renderIndexHtml(shopParam);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": cspHeader,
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

      // App lifecycle & mandatory GDPR compliance webhooks
      if (method === "POST" && pathname === "/webhooks/app/uninstalled") {
        await handleWebhook(req, res, "app/uninstalled");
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

        if (auth.authType === "session_token") {
          const existingShop = await Promise.resolve(store.getShop(shopDomain));
          if (!existingShop || !existingShop.accessToken) {
            await exchangeSessionToken(shopDomain, auth.sessionToken);
          }
        }

        if (method === "GET" && pathname === "/api/overview") {
          const overview = await buildOverview(shopDomain);
          sendJson(res, 200, overview);
          return;
        }

        if (method === "GET" && pathname === "/api/billing") {
          if (demoMode) {
            sendJson(res, 200, {
              ok: true,
              mode: "demo",
              managedPricing: true,
              active: true,
              activeSubscriptions: [{ name: "Pro (Demo)", status: "ACTIVE", test: true }],
              pricingUrl: null,
              plans: PLANS
            });
            return;
          }

          const shopRecord = await Promise.resolve(store.getShop(shopDomain));
          if (!shopRecord || !shopRecord.accessToken) {
            sendJson(res, 403, {
              ok: false,
              error: `Shop ${shopDomain} is not installed or missing access token`
            });
            return;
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
          const storeHandle = shopDomain.replace(/\.myshopify\.com$/i, "");
          const pricingUrl = `https://admin.shopify.com/store/${encodeURIComponent(storeHandle)}/charges/${encodeURIComponent(shopifyAppHandle)}/pricing_plans`;

          sendJson(res, 200, {
            ok: true,
            mode: "live",
            managedPricing: true,
            active: activeSubscriptions.some((s) => s?.status === "ACTIVE"),
            activeSubscriptions,
            pricingUrl,
            plans: PLANS
          });
          return;
        }

        if (method === "GET" && pathname === "/api/policy") {
          const policy = await engine.getPolicy(shopDomain);
          sendJson(res, 200, { ok: true, shopDomain, policy });
          return;
        }

        if (method === "PUT" && pathname === "/api/policy") {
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
          const result = await engine.previewPlan({
            shopDomain,
            actor: body.actor || auth.actor,
            operation,
            inputs: normalizedInputs
          });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        const planCommitMatch = pathname.match(/^\/api\/plans\/([^/]+)\/commit$/);
        if (method === "POST" && planCommitMatch) {
          const planId = decodeURIComponent(planCommitMatch[1]);
          const raw = await readRawBody(req);
          const body = parseJsonBuffer(raw);

          // API tokens must never bypass human approval by spoofing approvedBy
          const approvedBy = auth.authType === "api_token" ? undefined : body.approvedBy;

          const result = await engine.commitPlan({
            shopDomain,
            planId,
            actor: body.actor || auth.actor,
            approvedBy
          });
          if (result && result.committed === false) {
            const status = result.status === "DENIED" ? 403 : 409;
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
          const planId = decodeURIComponent(planApproveMatch[1]);
          const raw = await readRawBody(req);
          const body = parseJsonBuffer(raw);
          const approvedBy = body.approvedBy || auth.actor;
          const result = await engine.commitPlan({
            shopDomain,
            planId,
            actor: auth.actor,
            approvedBy
          });
          if (result && result.committed === false) {
            const status = result.status === "DENIED" ? 403 : 409;
            sendJson(res, status, { ok: false, ...result });
            return;
          }
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        const planRejectMatch = pathname.match(/^\/api\/plans\/([^/]+)\/reject$/);
        if (method === "POST" && planRejectMatch) {
          const planId = decodeURIComponent(planRejectMatch[1]);
          const raw = await readRawBody(req);
          const body = parseJsonBuffer(raw);
          const result = await engine.rejectPlan({
            shopDomain,
            planId,
            rejectedBy: body.rejectedBy || auth.actor,
            reason: body.reason || "Rejected in Shopify Admin"
          });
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
          const snapshotId = decodeURIComponent(snapshotRollbackMatch[1]);
          const raw = await readRawBody(req);
          const body = parseJsonBuffer(raw);
          const result = await engine.rollbackSnapshot({
            shopDomain,
            snapshotId,
            actor: body.actor || auth.actor
          });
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
            const stored = await Promise.resolve(store.getReceipt(body.receiptId));
            if (!stored) {
              sendJson(res, 404, { ok: false, error: `Receipt not found: ${body.receiptId}` });
              return;
            }
            receiptObj = stored.receipt || stored;
          }
          if (!receiptObj || typeof receiptObj !== "object") {
            sendJson(res, 400, { ok: false, error: "Provide 'receipt' object or 'receiptId'" });
            return;
          }

          const verification =
            typeof body.publicKeyPem === "string" && body.publicKeyPem.trim().length > 0
              ? verifyReceipt(receiptObj, body.publicKeyPem)
              : await engine.verifyReceipt(receiptObj);

          sendJson(res, 200, { ok: true, ...verification });
          return;
        }

        if (method === "GET" && pathname === "/api/tokens") {
          const tokensRaw = (await Promise.resolve(store.listApiTokens(shopDomain))) || [];
          const tokens = sortNewestFirst(tokensRaw).map(sanitizeTokenRecord).filter(Boolean);
          sendJson(res, 200, { ok: true, shopDomain, tokens });
          return;
        }

        if (method === "POST" && pathname === "/api/tokens") {
          const raw = await readRawBody(req);
          const body = parseJsonBuffer(raw);
          const label =
            typeof body.label === "string" && body.label.trim().length > 0
              ? body.label.trim().slice(0, 80)
              : "Claude Code / Cursor";
          const created = await Promise.resolve(store.createApiToken(shopDomain, label));
          sendJson(res, 201, {
            ok: true,
            shopDomain,
            id: created.id ?? created.tokenId ?? created.tokenHash ?? created.prefix,
            ...created
          });
          return;
        }

        const tokenDeleteMatch = pathname.match(/^\/api\/tokens\/([^/]+)$/);
        if (method === "DELETE" && tokenDeleteMatch) {
          const tokenId = decodeURIComponent(tokenDeleteMatch[1]);
          const revoked = await Promise.resolve(store.revokeApiToken(shopDomain, tokenId));
          if (revoked === false || revoked?.revoked === false) {
            sendJson(res, 404, { ok: false, error: `Token not found: ${tokenId}` });
            return;
          }
          sendJson(res, 200, { ok: true, revoked: true, tokenId });
          return;
        }

        if (method === "GET" && pathname === "/api/demo/catalog") {
          if (!mockShopify) {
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
          if (!mockShopify) {
            sendJson(res, 404, { ok: false, error: "Drift simulation is only available in demo mode" });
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
      sendJson(res, statusCode, {
        ok: false,
        error: err?.message || "Internal server error"
      });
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
