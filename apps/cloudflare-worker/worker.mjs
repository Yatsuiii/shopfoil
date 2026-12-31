import crypto from "node:crypto";

import { generateSigningKeyPair } from "../../packages/core/index.mjs";
import {
  REQUIRED_SCOPES,
  SHOPIFY_API_VERSION,
  createMockShopifyGraphQL,
} from "../../packages/shopify-graphql/index.mjs";
import {
  PLANS,
  buildCspHeader,
  buildPostAuthRedirectUrl,
  isValidShopDomain,
  verifyAppBridgeSessionToken,
  verifyShopifyOAuthHmac,
  verifyShopifyWebhookHmac,
} from "../shopify-admin/auth.mjs";
import {
  renderPrivacyPolicyHtml,
  renderSupportPageHtml,
  renderTermsOfServiceHtml,
} from "../shopify-admin/public-pages.mjs";
import { createAppServer, seedDemoWorkbench } from "../shopify-admin/server.mjs";
import { createD1Store } from "./d1-store.mjs";
import { bridgeRequestToHandler, readWebRequestBody } from "./http-shim.mjs";
import { APP_JS, INDEX_HTML, STYLES_CSS } from "./static-assets.mjs";

const MAX_BODY_BYTES = 1024 * 1024;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_DEMO_SHOP = "demo-store.myshopify.com";
const APP_UI_PATHS = new Set(["/", "/index.html", "/snapshots", "/policy", "/connect"]);
const SESSION_RETRY_HEADERS = Object.freeze({
  "X-Shopify-Retry-Invalid-Session-Request": "1",
});
const PUBLIC_PAGE_HEADERS = Object.freeze({
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "public, max-age=300",
});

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

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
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

function renderIndexHtml(shopParam, { shopifyApiKey, demoMode, demoShop }) {
  const appBridgeSnippet = shopifyApiKey
    ? `<meta name="shopify-api-key" content="${escapeHtmlAttr(shopifyApiKey)}" />\n  <script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>\n  <script src="https://cdn.shopify.com/shopifycloud/polaris.js"></script>`
    : "";

  const bootData = {
    demoMode,
    shopDomain: isValidShopDomain(shopParam) ? shopParam.toLowerCase() : demoShop,
    apiKeyPresent: Boolean(shopifyApiKey),
    apiVersion: SHOPIFY_API_VERSION,
    scopes: REQUIRED_SCOPES,
    plans: PLANS,
  };
  const bootScript = `<script>window.__SHOPFOIL_BOOT__ = ${safeJsonForScript(bootData)};</script>`;

  return INDEX_HTML.replace("<!--SHOPFOIL_APP_BRIDGE-->", appBridgeSnippet).replace(
    "<!--SHOPFOIL_BOOT-->",
    bootScript,
  );
}

function resolveRuntimeConfig(env, requestUrl) {
  const shopifyApiKey = String(env?.SHOPIFY_API_KEY || "").trim();
  const shopifyApiSecret = String(env?.SHOPIFY_API_SECRET || "").trim();
  const shopifyAppHandle = String(env?.SHOPIFY_APP_HANDLE || "shopfoil").trim() || "shopfoil";
  const demoShop = String(env?.SHOPFOIL_DEMO_SHOP || DEFAULT_DEMO_SHOP).trim().toLowerCase();
  const appUrl = String(env?.SHOPIFY_APP_URL || env?.APP_URL || requestUrl.origin).replace(/\/+$/, "");

  let demoMode;
  if (env?.SHOPFOIL_DEMO_MODE === "true") {
    demoMode = true;
  } else if (env?.SHOPFOIL_DEMO_MODE === "false") {
    demoMode = false;
  } else {
    demoMode = !(shopifyApiKey && shopifyApiSecret);
  }

  return {
    shopifyApiKey,
    shopifyApiSecret,
    shopifyAppHandle,
    demoShop,
    appUrl,
    demoMode,
  };
}

function extractBearerToken(request) {
  const authHeader = request.headers.get("authorization");
  if (typeof authHeader === "string" && /^Bearer\s+/i.test(authHeader.trim())) {
    const token = authHeader.trim().replace(/^Bearer\s+/i, "").trim();
    if (token) {
      return token;
    }
  }
  const fallbackHeader = request.headers.get("x-shopfoil-session-token");
  if (typeof fallbackHeader === "string" && fallbackHeader.trim().length > 0) {
    return fallbackHeader.trim();
  }
  return null;
}

function extractWebhookShopDomain(request, rawBodyBuffer) {
  if (rawBodyBuffer && rawBodyBuffer.length > 0) {
    try {
      const parsed = JSON.parse(rawBodyBuffer.toString("utf8"));
      if (typeof parsed?.shop_domain === "string" && parsed.shop_domain.trim()) {
        return parsed.shop_domain.trim().toLowerCase();
      }
      if (typeof parsed?.myshopify_domain === "string" && parsed.myshopify_domain.trim()) {
        return parsed.myshopify_domain.trim().toLowerCase();
      }
    } catch {
      // Fall through to header inspection; server.mjs will report JSON/HMAC errors.
    }
  }
  const headerShop = request.headers.get("x-shopify-shop-domain");
  if (typeof headerShop === "string" && headerShop.trim()) {
    return headerShop.trim().toLowerCase();
  }
  return null;
}

function isAdapterOperationRoute(method, pathname) {
  if (method !== "POST") {
    return false;
  }
  return (
    pathname === "/api/plans/preview" ||
    /^\/api\/plans\/[^/]+\/(?:commit|approve)$/.test(pathname) ||
    /^\/api\/snapshots\/[^/]+\/rollback$/.test(pathname)
  );
}

const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

function computeTokenTimestamps(tokenData, nowMs = Date.now()) {
  const expiresIn = Number(tokenData?.expires_in);
  const refreshExpiresIn = Number(tokenData?.refresh_token_expires_in);
  return {
    expiresAt:
      Number.isFinite(expiresIn) && expiresIn > 0
        ? new Date(nowMs + expiresIn * 1000).toISOString()
        : null,
    refreshToken:
      typeof tokenData?.refresh_token === "string" && tokenData.refresh_token.trim()
        ? tokenData.refresh_token.trim()
        : null,
    refreshTokenExpiresAt:
      Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0
        ? new Date(nowMs + refreshExpiresIn * 1000).toISOString()
        : null,
  };
}

function isShopTokenUsable(shopRecord, nowMs = Date.now()) {
  if (!shopRecord?.accessToken) {
    return false;
  }
  if (!shopRecord.expiresAt) {
    return true;
  }
  const expMs = Date.parse(shopRecord.expiresAt);
  if (Number.isNaN(expMs)) {
    return true;
  }
  return expMs - nowMs > TOKEN_REFRESH_BUFFER_MS;
}

async function exchangeManagedInstallToken({
  shopDomain,
  sessionToken,
  apiKey,
  apiSecret,
  fetchImpl = globalThis.fetch,
}) {
  const response = await fetchImpl(`https://${shopDomain}/admin/oauth/access_token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      client_id: apiKey,
      client_secret: apiSecret,
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: sessionToken,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
      requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
      expiring: 1,
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    const err = new Error(
      `Shopify Managed Install token exchange failed with status ${response.status}: ${errText.slice(0, 200)}`,
    );
    if (response.status === 400 || response.status === 401) {
      err.statusCode = 401;
      err.retrySession = true;
    } else {
      err.statusCode = 502;
    }
    throw err;
  }

  const tokenData = await response.json();
  if (!tokenData?.access_token) {
    const err = new Error("Shopify Managed Install token exchange did not return an access_token");
    err.statusCode = 502;
    throw err;
  }
  return tokenData;
}

async function refreshShopifyOfflineToken({
  shopDomain,
  refreshToken,
  apiKey,
  apiSecret,
  fetchImpl = globalThis.fetch,
}) {
  const response = await fetchImpl(`https://${shopDomain}/admin/oauth/access_token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      client_id: apiKey,
      client_secret: apiSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    const err = new Error(
      `Shopify offline token refresh failed with status ${response.status}: ${errText.slice(0, 200)}`,
    );
    err.statusCode = 502;
    throw err;
  }

  const tokenData = await response.json();
  if (!tokenData?.access_token) {
    const err = new Error("Shopify offline token refresh did not return an access_token");
    err.statusCode = 502;
    throw err;
  }
  return tokenData;
}

async function handleOAuthInstallRoute(request, url, config, d1Store) {
  const shop = (url.searchParams.get("shop") || "").trim().toLowerCase();
  if (!isValidShopDomain(shop)) {
    return jsonResponse(400, { ok: false, error: "Invalid or missing shop query parameter" });
  }
  if (!config.shopifyApiKey) {
    return jsonResponse(503, {
      ok: false,
      error: "SHOPIFY_API_KEY is not configured; OAuth install requires Shopify app credentials",
    });
  }

  const state = crypto.randomBytes(16).toString("hex");
  await d1Store.putOAuthState(state, { shop, createdAt: Date.now() }, OAUTH_STATE_TTL_MS);

  const redirectUri = `${config.appUrl}/auth/callback`;
  const authUrl = new URL(`https://${shop}/admin/oauth/authorize`);
  authUrl.searchParams.set("client_id", config.shopifyApiKey);
  authUrl.searchParams.set("scope", REQUIRED_SCOPES.join(","));
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);

  const secureAttr = url.protocol === "https:" ? "; Secure" : "";
  return new Response(null, {
    status: 302,
    headers: {
      Location: authUrl.toString(),
      "Set-Cookie": `shopfoil_oauth_state=${encodeURIComponent(state)}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=600`,
      "Cache-Control": "no-store",
    },
  });
}

async function handleOAuthCallbackRoute(request, url, config, d1Store, overrides) {
  const shop = (url.searchParams.get("shop") || "").trim().toLowerCase();
  const state = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code") || "";

  if (!isValidShopDomain(shop)) {
    return jsonResponse(400, { ok: false, error: "Invalid or missing shop parameter" });
  }

  const savedState = await d1Store.consumeOAuthState(state);
  const cookies = parseCookies(request.headers.get("cookie") || "");
  const cookieMatches = Boolean(cookies.shopfoil_oauth_state) && cookies.shopfoil_oauth_state === state;

  if (!savedState || savedState.shop !== shop || !cookieMatches) {
    return jsonResponse(403, { ok: false, error: "Invalid or expired OAuth state nonce" });
  }

  if (!verifyShopifyOAuthHmac(url.searchParams, config.shopifyApiSecret)) {
    return jsonResponse(401, { ok: false, error: "Invalid Shopify OAuth HMAC signature" });
  }

  if (!code) {
    return jsonResponse(400, { ok: false, error: "Missing OAuth authorization code" });
  }

  let tokenData;
  if (typeof overrides.oauthTokenExchangeImpl === "function") {
    tokenData = await overrides.oauthTokenExchangeImpl({
      shop,
      code,
      apiKey: config.shopifyApiKey,
      apiSecret: config.shopifyApiSecret,
    });
  } else {
    const fetchImpl = overrides.fetchImpl || globalThis.fetch;
    const tokenRes = await fetchImpl(`https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_id: config.shopifyApiKey,
        client_secret: config.shopifyApiSecret,
        code,
        expiring: 1,
      }),
    });
    if (!tokenRes.ok) {
      return jsonResponse(502, {
        ok: false,
        error: `Shopify token exchange failed with status ${tokenRes.status}`,
      });
    }
    tokenData = await tokenRes.json();
  }

  if (!tokenData?.access_token) {
    return jsonResponse(502, {
      ok: false,
      error: "Shopify token exchange did not return an access_token",
    });
  }

  const tokenMeta = computeTokenTimestamps(tokenData);
  await d1Store.upsertShop({
    shopDomain: shop,
    accessToken: tokenData.access_token,
    expiresAt: tokenMeta.expiresAt,
    refreshToken: tokenMeta.refreshToken,
    refreshTokenExpiresAt: tokenMeta.refreshTokenExpiresAt,
    scope: tokenData.scope || REQUIRED_SCOPES.join(","),
    installedAt: new Date().toISOString(),
    installMethod: "oauth_callback",
  });

  const redirectTarget = buildPostAuthRedirectUrl({
    shop,
    host: url.searchParams.get("host") || "",
    shopifyApiKey: config.shopifyApiKey,
    demoMode: config.demoMode,
  });

  const secureAttr = url.protocol === "https:" ? "; Secure" : "";
  return new Response(null, {
    status: 302,
    headers: {
      Location: redirectTarget,
      "Set-Cookie": `shopfoil_oauth_state=; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=0`,
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Create a Cloudflare Workers fetch handler for ShopFoil.
 *
 * @param {{ oauthTokenExchangeImpl?: Function, managedTokenExchangeImpl?: Function, fetchImpl?: Function }} [overrides]
 */
export function createWorkerHandler(overrides = {}) {
  return {
    async fetch(request, env, ctx) {
      void ctx;
      try {
        const url = new URL(request.url);
        const method = (request.method || "GET").toUpperCase();
        const pathname = url.pathname;
        const shopParam = url.searchParams.get("shop") || "";
        const config = resolveRuntimeConfig(env, url);
        const cspHeader = buildCspHeader(shopParam, url.searchParams.get("host") || "");

        // 0. Public compliance & support HTML pages (unauthenticated, no D1 required)
        if (method === "GET" && pathname === "/privacy") {
          return new Response(renderPrivacyPolicyHtml(), {
            status: 200,
            headers: PUBLIC_PAGE_HEADERS,
          });
        }

        if (method === "GET" && pathname === "/support") {
          return new Response(renderSupportPageHtml(), {
            status: 200,
            headers: PUBLIC_PAGE_HEADERS,
          });
        }

        if (method === "GET" && pathname === "/terms") {
          return new Response(renderTermsOfServiceHtml(), {
            status: 200,
            headers: PUBLIC_PAGE_HEADERS,
          });
        }

        // 1. Embedded Polaris v13 UI static assets (no fs.readFileSync at edge)
        if (method === "GET" && APP_UI_PATHS.has(pathname)) {
          const html = renderIndexHtml(shopParam, config);
          return new Response(html, {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Content-Security-Policy": cspHeader,
              "Cache-Control": "no-store",
            },
          });
        }

        if (method === "GET" && pathname === "/styles.css") {
          return new Response(STYLES_CSS, {
            status: 200,
            headers: {
              "Content-Type": "text/css; charset=utf-8",
              "Content-Security-Policy": cspHeader,
              "Cache-Control": "no-cache",
            },
          });
        }

        if (method === "GET" && pathname === "/app.js") {
          return new Response(APP_JS, {
            status: 200,
            headers: {
              "Content-Type": "application/javascript; charset=utf-8",
              "Content-Security-Policy": cspHeader,
              "Cache-Control": "no-cache",
            },
          });
        }

        // 2. Fast health check (no D1 query required)
        if (method === "GET" && pathname === "/health") {
          return jsonResponse(200, {
            ok: true,
            mode: config.demoMode ? "demo" : "live",
            runtime: "cloudflare-workers",
            apiVersion: SHOPIFY_API_VERSION,
            scopes: REQUIRED_SCOPES,
            pcdScopes: [],
            writeThemesScope: false,
            d1Bound: Boolean(env?.SHOPFOIL_DB),
          });
        }

        // 3. Require D1 binding for stateful routes
        if (!env?.SHOPFOIL_DB) {
          return jsonResponse(500, {
            ok: false,
            error: "D1 binding SHOPFOIL_DB is not configured",
          });
        }

        const d1Store = createD1Store(env.SHOPFOIL_DB, {
          encryptionKey: String(env?.SHOPFOIL_ENCRYPTION_KEY || "").trim(),
        });

        // 4. Durable D1 OAuth install + callback routes
        if (method === "GET" && pathname === "/auth/install") {
          return handleOAuthInstallRoute(request, url, config, d1Store);
        }

        if (method === "GET" && pathname === "/auth/callback") {
          return handleOAuthCallbackRoute(request, url, config, d1Store, overrides);
        }

        // 5. Read raw request body once (enforcing bounded memory limit)
        let rawBodyBuffer;
        try {
          rawBodyBuffer = await readWebRequestBody(request, MAX_BODY_BYTES);
        } catch (err) {
          const status = typeof err?.statusCode === "number" ? err.statusCode : 400;
          return jsonResponse(status, { ok: false, error: err?.message || "Invalid request body" });
        }

        // 5b. Pre-auth Shopify webhook HMAC verification BEFORE any D1 query or hydration
        if (pathname.startsWith("/webhooks/")) {
          const hmacHeader = request.headers.get("x-shopify-hmac-sha256") || "";
          if (!verifyShopifyWebhookHmac(rawBodyBuffer, hmacHeader, config.shopifyApiSecret)) {
            return jsonResponse(401, {
              ok: false,
              error: "Invalid or missing X-Shopify-Hmac-Sha256 signature",
            });
          }
        }

        // 6. Resolve active shopDomain for request-scoped D1 cache hydration
        let targetShopDomain = null;
        let resolvedAuthType = null;
        let sessionJwtToken = null;
        let jwtFailureReason = null;

        const bearerToken = extractBearerToken(request);
        if (pathname.startsWith("/webhooks/")) {
          targetShopDomain = extractWebhookShopDomain(request, rawBodyBuffer);
        } else if (bearerToken) {
          const resolvedToken = await d1Store.resolveApiToken(bearerToken);
          if (resolvedToken?.shopDomain) {
            targetShopDomain = resolvedToken.shopDomain;
            resolvedAuthType = "api_token";
          } else if (config.shopifyApiKey && config.shopifyApiSecret) {
            const jwt = verifyAppBridgeSessionToken(bearerToken, {
              apiKey: config.shopifyApiKey,
              apiSecret: config.shopifyApiSecret,
            });
            if (jwt.valid && jwt.shopDomain) {
              targetShopDomain = jwt.shopDomain;
              resolvedAuthType = "session_token";
              sessionJwtToken = bearerToken;
            } else {
              jwtFailureReason = jwt.reason || "invalid_jwt";
            }
          }
        } else if (config.demoMode) {
          targetShopDomain = config.demoShop;
        }

        if (!config.demoMode && pathname.startsWith("/api/") && !resolvedAuthType) {
          console.warn(
            "[shopfoil-auth-401]",
            JSON.stringify({
              path: pathname,
              hasBearer: Boolean(bearerToken),
              bearerParts: bearerToken ? bearerToken.split(".").length : 0,
              jwtReason: jwtFailureReason,
            }),
          );
        }

        // 7. Hydrate request-scoped synchronous store mirror + durable signing keys
        const [signingKeys, session] = await Promise.all([
          d1Store.getOrCreateSigningKeys(generateSigningKeyPair),
          d1Store.hydrateShopCache(targetShopDomain),
        ]);

        // 8. Live Shopify Expiring Offline Token Refresh + Managed Install Token Exchange (RFC 8693)
        if (
          !config.demoMode &&
          resolvedAuthType &&
          targetShopDomain &&
          config.shopifyApiKey &&
          config.shopifyApiSecret
        ) {
          const existingShop = session.store.getShop(targetShopDomain);
          const tokenUsable = isShopTokenUsable(existingShop);
          const isExplicitExchange = method === "POST" && pathname === "/auth/token-exchange";

          if (!tokenUsable && existingShop?.refreshToken && !isExplicitExchange && pathname.startsWith("/api/")) {
            try {
              const refreshed = await refreshShopifyOfflineToken({
                shopDomain: targetShopDomain,
                refreshToken: existingShop.refreshToken,
                apiKey: config.shopifyApiKey,
                apiSecret: config.shopifyApiSecret,
                fetchImpl: overrides.fetchImpl || globalThis.fetch,
              });
              const meta = computeTokenTimestamps(refreshed);
              session.store.upsertShop({
                ...existingShop,
                shopDomain: targetShopDomain,
                accessToken: refreshed.access_token,
                expiresAt: meta.expiresAt,
                refreshToken: meta.refreshToken || existingShop.refreshToken,
                refreshTokenExpiresAt: meta.refreshTokenExpiresAt || existingShop.refreshTokenExpiresAt,
                scope: refreshed.scope || existingShop.scope || REQUIRED_SCOPES.join(","),
              });
            } catch (refreshErr) {
              if (resolvedAuthType !== "session_token") {
                throw refreshErr;
              }
              // Fall through to session-token re-exchange below
            }
          }

          const currentShop = session.store.getShop(targetShopDomain);
          const currentUsable = isShopTokenUsable(currentShop);
          if (resolvedAuthType === "session_token" && sessionJwtToken) {
            const needsExchange =
              !currentUsable &&
              (isExplicitExchange || pathname.startsWith("/api/") || isAdapterOperationRoute(method, pathname));

            if (needsExchange) {
              const tokenData =
                typeof overrides.managedTokenExchangeImpl === "function"
                  ? await overrides.managedTokenExchangeImpl({
                      shopDomain: targetShopDomain,
                      sessionToken: sessionJwtToken,
                      apiKey: config.shopifyApiKey,
                      apiSecret: config.shopifyApiSecret,
                    })
                  : await exchangeManagedInstallToken({
                      shopDomain: targetShopDomain,
                      sessionToken: sessionJwtToken,
                      apiKey: config.shopifyApiKey,
                      apiSecret: config.shopifyApiSecret,
                      fetchImpl: overrides.fetchImpl || globalThis.fetch,
                    });

              const meta = computeTokenTimestamps(tokenData);
              session.store.upsertShop({
                shopDomain: targetShopDomain,
                accessToken: tokenData.access_token,
                expiresAt: meta.expiresAt,
                refreshToken: meta.refreshToken,
                refreshTokenExpiresAt: meta.refreshTokenExpiresAt,
                scope: tokenData.scope || REQUIRED_SCOPES.join(","),
                installedAt: currentShop?.installedAt || new Date().toISOString(),
                installMethod: "managed_token_exchange",
              });

              if (isExplicitExchange) {
                await session.flush();
                return jsonResponse(200, {
                  ok: true,
                  shopDomain: targetShopDomain,
                  scope: tokenData.scope || REQUIRED_SCOPES.join(","),
                  installed: true,
                  installMethod: "managed_token_exchange",
                });
              }
            } else if (isExplicitExchange) {
              return jsonResponse(200, {
                ok: true,
                shopDomain: targetShopDomain,
                scope: currentShop.scope || REQUIRED_SCOPES.join(","),
                installed: true,
                alreadyInstalled: true,
              });
            }
          } else if (isExplicitExchange) {
            return jsonResponse(
              401,
              {
                ok: false,
                error: "Valid Shopify App Bridge session token is required for token exchange",
              },
              SESSION_RETRY_HEADERS,
            );
          }
        } else if (method === "POST" && pathname === "/auth/token-exchange") {
          return jsonResponse(
            401,
            {
              ok: false,
              error: "Valid Shopify App Bridge session token is required for token exchange",
            },
            SESSION_RETRY_HEADERS,
          );
        }

        // 9. Hydrate persistent Demo Sandbox catalog state from D1 kv_meta
        let mockShopify = null;
        let demoSeededMeta = null;
        let catalogBeforeJson = null;
        let faultModeBefore = null;
        let didSeedDemo = false;

        if (config.demoMode) {
          const demoKeyDomain = targetShopDomain || config.demoShop;
          const [seededMeta, savedCatalog, savedFaultMeta] = await Promise.all([
            d1Store.getMeta(`demo_seeded:${demoKeyDomain}`),
            d1Store.getMeta(`demo_catalog:${demoKeyDomain}`),
            d1Store.getMeta(`demo_fault_mode:${demoKeyDomain}`),
          ]);
          demoSeededMeta = seededMeta;
          faultModeBefore = savedFaultMeta?.faultMode ?? null;
          mockShopify = createMockShopifyGraphQL({
            seedStore: savedCatalog ?? undefined,
            faultMode: faultModeBefore,
          });
          catalogBeforeJson = JSON.stringify(mockShopify.getStoreState());
        }

        // 10. Instantiate request-scoped server.mjs app (unchanged route & policy logic)
        const app = createAppServer({
          store: session.store,
          signingKeys,
          mockShopify,
          tokenExchangeImpl: overrides.tokenExchangeImpl || overrides.managedTokenExchangeImpl,
          graphqlFetchImpl: overrides.graphqlFetchImpl,
          config: {
            demoMode: config.demoMode,
            demoShop: config.demoShop,
            shopifyApiKey: config.shopifyApiKey,
            shopifyApiSecret: config.shopifyApiSecret,
            shopifyAppHandle: config.shopifyAppHandle,
            appUrl: config.appUrl,
            oauthTokenExchangeImpl: overrides.oauthTokenExchangeImpl,
          },
        });

        // Seed demo workbench once per demo shop on first API call
        if (
          config.demoMode &&
          pathname.startsWith("/api/") &&
          targetShopDomain === config.demoShop &&
          !demoSeededMeta &&
          session.store.listPlans(config.demoShop).length === 0
        ) {
          const seeded = await seedDemoWorkbench({
            engine: app.state.engine,
            mockShopify,
            shopDomain: config.demoShop,
          });
          didSeedDemo = Boolean(seeded?.seeded);
        }

        // Sync persisted faultMode into server.mjs internal state if active
        if (config.demoMode && faultModeBefore) {
          const primeReq = new Request(`${url.origin}/api/demo/simulate-drift`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ faultMode: faultModeBefore }),
          });
          await bridgeRequestToHandler(primeReq, app.handleRequest);
        }

        // 11. Dispatch the actual HTTP request through server.mjs unchanged
        const response = await bridgeRequestToHandler(request, app.handleRequest, {
          rawBodyBuffer,
          maxBodyBytes: MAX_BODY_BYTES,
        });

        // 12. Flush all dirty writes to D1 BEFORE returning the Response
        const shopWasDeleted = targetShopDomain ? session.wasShopDeleted(targetShopDomain) : false;
        await session.flush();

        if (config.demoMode && mockShopify && !shopWasDeleted) {
          const demoKeyDomain = targetShopDomain || config.demoShop;
          const catalogAfter = mockShopify.getStoreState();
          const catalogAfterJson = JSON.stringify(catalogAfter);
          const faultModeAfter =
            typeof app.state.getFaultMode === "function" ? app.state.getFaultMode() : null;

          const metaWrites = [];
          if (didSeedDemo) {
            metaWrites.push(
              d1Store.setMeta(`demo_seeded:${demoKeyDomain}`, {
                seededAt: new Date().toISOString(),
              }),
            );
          }
          if (didSeedDemo || catalogAfterJson !== catalogBeforeJson) {
            metaWrites.push(d1Store.setMeta(`demo_catalog:${demoKeyDomain}`, catalogAfter));
          }
          if (didSeedDemo || faultModeAfter !== faultModeBefore) {
            metaWrites.push(
              d1Store.setMeta(`demo_fault_mode:${demoKeyDomain}`, {
                faultMode: faultModeAfter,
              }),
            );
          }
          if (metaWrites.length > 0) {
            await Promise.all(metaWrites);
          }
        }

        return response;
      } catch (err) {
        const status =
          typeof err?.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 600
            ? err.statusCode
            : 500;
        const extraHeaders = err?.retrySession ? SESSION_RETRY_HEADERS : {};
        return jsonResponse(
          status,
          {
            ok: false,
            error: err?.message || "Internal worker error",
          },
          extraHeaders,
        );
      }
    },
  };
}

export default createWorkerHandler();
