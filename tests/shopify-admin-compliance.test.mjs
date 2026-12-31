import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  createMemoryStore,
  createShopFoilEngine,
  generateSigningKeyPair,
  verifyReceipt
} from "../packages/core/index.mjs";
import {
  REQUIRED_SCOPES,
  SHOPIFY_API_VERSION,
  createGraphQLClient,
  createMockShopifyGraphQL,
  createShopifyOperationsAdapter
} from "../packages/shopify-graphql/index.mjs";
import {
  createMcpHandler,
  createRemoteBackend
} from "../packages/mcp-server/index.mjs";
import { createAppServer } from "../apps/shopify-admin/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const TEST_API_KEY = "shp_test_client_key_9f2a1c";
const TEST_API_SECRET = "shpss_test_secret_8e4b2d901a";
const TEST_SHOP = "acme-test.myshopify.com";

function signWebhookHmac(rawBody, secret = TEST_API_SECRET) {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("base64");
}

function makeAppBridgeJwt(overrides = {}, headerOverrides = {}, secret = TEST_API_SECRET) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT", ...headerOverrides };
  const payload = {
    iss: `https://${TEST_SHOP}/admin`,
    dest: `https://${TEST_SHOP}`,
    aud: TEST_API_KEY,
    sub: "merchant-user-7",
    exp: now + 300,
    nbf: now - 10,
    iat: now - 10,
    jti: crypto.randomUUID(),
    ...overrides
  };
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const s = crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${s}`;
}

function getVariantPrice(mockShopify, variantId) {
  const state = mockShopify.getStoreState();
  const found = (state.variants || []).find((v) => v.id === variantId);
  return found ? found.price : null;
}

describe("Shopify Admin App Compliance, Auth, Webhooks, and Remote MCP E2E", () => {
  let store;
  let mockShopify;
  let signingKeys;
  let engine;
  let appServer;
  let baseUrl;

  before(async () => {
    store = createMemoryStore();
    mockShopify = createMockShopifyGraphQL();
    signingKeys = generateSigningKeyPair();

    store.upsertShop({
      shopDomain: TEST_SHOP,
      accessToken: "shpat_test_offline_token",
      scope: REQUIRED_SCOPES.join(",")
    });

    const adapterFactory = (shopDomain) => {
      const client = createGraphQLClient({
        shopDomain,
        accessToken: "shpat_test_offline_token",
        fetchImpl: mockShopify.fetchImpl
      });
      return createShopifyOperationsAdapter(client);
    };

    engine = createShopFoilEngine({
      store,
      adapterFactory,
      signingKeys
    });

    appServer = createAppServer({
      engine,
      store,
      mockShopify,
      signingKeys,
      bypassBillingForTests: true,
      config: {
        demoMode: false,
        shopifyApiKey: TEST_API_KEY,
        shopifyApiSecret: TEST_API_SECRET
      }
    });

    const started = await appServer.start(0);
    baseUrl = started.url;
  });

  after(async () => {
    if (appServer) {
      await appServer.close();
    }
  });

  test("1. GET /health returns 2026-10 GraphQL config with zero PCD scopes and zero write_themes", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();

    assert.equal(body.ok, true);
    assert.equal(body.apiVersion, "2026-10");
    assert.equal(body.apiVersion, SHOPIFY_API_VERSION);
    assert.deepEqual(body.scopes, REQUIRED_SCOPES);

    const forbiddenScopes = [
      "read_customers",
      "write_customers",
      "read_orders",
      "write_orders",
      "read_all_orders",
      "read_draft_orders",
      "write_draft_orders",
      "read_checkouts",
      "read_fulfillments",
      "write_themes",
      "read_themes"
    ];
    for (const forbidden of forbiddenScopes) {
      assert.equal(
        body.scopes.includes(forbidden),
        false,
        `Health scopes must not include forbidden scope: ${forbidden}`
      );
    }
  });

  test("2. GET /?shop=acme-test.myshopify.com serves Daylight Ledger UI with strict frame-ancestors CSP", async () => {
    const res = await fetch(`${baseUrl}/?shop=${encodeURIComponent(TEST_SHOP)}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /text\/html/i);
    assert.equal(
      res.headers.get("content-security-policy"),
      `frame-ancestors https://${TEST_SHOP} https://admin.shopify.com;`
    );

    const html = await res.text();
    assert.match(html, /ShopFoil/);
    assert.match(html, /Approvals &amp; Dry-Run Diffs/);
    assert.match(html, /Snapshots &amp; 1-Click Rollback/);
    assert.match(html, /Store Guardrails/);
    assert.match(html, /Connect Claude Code \/ Cursor/);
    assert.match(html, /cdn\.shopify\.com\/shopifycloud\/app-bridge\.js/);
    assert.match(html, /cdn\.shopify\.com\/shopifycloud\/polaris\.js/);
    assert.match(html, /<s-app-nav>/);
    assert.equal(html.includes("<ui-nav-menu"), false, "Deprecated <ui-nav-menu> must not be present");

    // Negative control: invalid/injection shop parameter falls back to strict frame-ancestors 'none'
    const badShopRes = await fetch(`${baseUrl}/?shop=${encodeURIComponent("evil.com; script-src *")}`);
    assert.equal(badShopRes.status, 200);
    assert.equal(
      badShopRes.headers.get("content-security-policy"),
      "frame-ancestors 'none';"
    );
  });

  test("3. Mandatory Shopify GDPR compliance webhooks enforce HMAC-SHA256 and shop/redact purges store data", async () => {
    const redactShop = "redact-target.myshopify.com";
    store.upsertShop({
      shopDomain: redactShop,
      accessToken: "shpat_redact_me",
      scope: REQUIRED_SCOPES.join(",")
    });
    const mintedForRedact = store.createApiToken(redactShop, "pre-redact-token");

    // Verify token works before redaction
    const beforeRedactRes = await fetch(`${baseUrl}/api/overview`, {
      headers: { Authorization: `Bearer ${mintedForRedact.token}` }
    });
    assert.equal(beforeRedactRes.status, 200);

    const webhookRoutes = [
      {
        path: "/webhooks/customers/data_request",
        payload: { shop_domain: TEST_SHOP, customer: { id: 123 } }
      },
      {
        path: "/webhooks/customers/redact",
        payload: { shop_domain: TEST_SHOP, customer: { id: 123 } }
      },
      {
        path: "/webhooks/shop/redact",
        payload: { shop_domain: redactShop, shop_id: 999 }
      }
    ];

    for (const wh of webhookRoutes) {
      const rawBody = Buffer.from(JSON.stringify(wh.payload), "utf8");

    // Missing HMAC -> 401 (must NOT include session-retry header)
    const missingRes = await fetch(`${baseUrl}${wh.path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: rawBody
    });
    assert.equal(missingRes.status, 401, `${wh.path} must reject missing HMAC with 401`);
    assert.equal(
      missingRes.headers.get("x-shopify-retry-invalid-session-request"),
      null,
      `${wh.path} webhook 401 must not set X-Shopify-Retry-Invalid-Session-Request`
    );

      // Invalid/tampered HMAC -> 401
      const badHmac = signWebhookHmac(rawBody, "wrong-secret");
      const invalidRes = await fetch(`${baseUrl}${wh.path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Hmac-Sha256": badHmac
        },
        body: rawBody
      });
      assert.equal(invalidRes.status, 401, `${wh.path} must reject invalid HMAC with 401`);

      // Valid HMAC over raw body -> 200
      const goodHmac = signWebhookHmac(rawBody, TEST_API_SECRET);
      const validRes = await fetch(`${baseUrl}${wh.path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Hmac-Sha256": goodHmac
        },
        body: rawBody
      });
      assert.equal(validRes.status, 200, `${wh.path} must accept valid HMAC with 200`);
      const body = await validRes.json();
      assert.equal(body.ok, true);
      assert.equal(body.acknowledged, true);
      assert.equal(body.pcdStored, false);
    }

    // Verify /webhooks/shop/redact revoked tokens and cleared stored shop credentials
    const afterRedactRes = await fetch(`${baseUrl}/api/overview`, {
      headers: { Authorization: `Bearer ${mintedForRedact.token}` }
    });
    assert.equal(
      afterRedactRes.status,
      401,
      "API token belonging to a redacted shop must be rejected with 401 after shop/redact"
    );

    const shopAfter = store.getShop(redactShop);
    assert.equal(
      shopAfter === null || shopAfter.accessToken === null,
      true,
      "Stored access token for redacted shop must be removed"
    );
  });

  test("4. Non-demo auth enforcement: JWT negative controls and API token cannot self-approve", async () => {
    // Unauthenticated -> 401 with X-Shopify-Retry-Invalid-Session-Request: 1
    const unauthRes = await fetch(`${baseUrl}/api/overview`);
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.headers.get("x-shopify-retry-invalid-session-request"), "1");

    // Expired JWT -> 401 with X-Shopify-Retry-Invalid-Session-Request: 1
    const expiredJwt = makeAppBridgeJwt({ exp: Math.floor(Date.now() / 1000) - 30 });
    const expiredRes = await fetch(`${baseUrl}/api/overview`, {
      headers: { Authorization: `Bearer ${expiredJwt}` }
    });
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.headers.get("x-shopify-retry-invalid-session-request"), "1");

    // Wrong aud JWT -> 401
    const wrongAudJwt = makeAppBridgeJwt({ aud: "different_client_id" });
    const wrongAudRes = await fetch(`${baseUrl}/api/overview`, {
      headers: { Authorization: `Bearer ${wrongAudJwt}` }
    });
    assert.equal(wrongAudRes.status, 401);

    // alg: none JWT -> 401
    const algNoneJwt = makeAppBridgeJwt({}, { alg: "none" });
    const algNoneRes = await fetch(`${baseUrl}/api/overview`, {
      headers: { Authorization: `Bearer ${algNoneJwt}` }
    });
    assert.equal(algNoneRes.status, 401);

    // Valid App Bridge HS256 JWT -> 200
    const adminJwt = makeAppBridgeJwt();
    const okRes = await fetch(`${baseUrl}/api/overview`, {
      headers: { Authorization: `Bearer ${adminJwt}` }
    });
    assert.equal(okRes.status, 200);
    const overview = await okRes.json();
    assert.equal(overview.shopDomain, TEST_SHOP);

    // Mint ShopFoil Bearer API token via App Bridge JWT
    const mintRes = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminJwt}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ label: "ci-agent-token" })
    });
    assert.equal(mintRes.status, 201);
    const minted = await mintRes.json();
    assert.ok(minted.token && minted.token.startsWith("sf_"));

    // API token works for preview + commit on an ALLOW (+5%) plan
    const allowPreviewRes = await fetch(`${baseUrl}/api/plans/preview`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${minted.token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        operation: "price_update",
        inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 10290 }]
      })
    });
    assert.equal(allowPreviewRes.status, 200);
    const allowPreview = await allowPreviewRes.json();
    assert.equal(allowPreview.decision, "ALLOW");
    assert.equal(allowPreview.status, "PLANNED");

    const allowCommitRes = await fetch(
      `${baseUrl}/api/plans/${encodeURIComponent(allowPreview.planId)}/commit`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${minted.token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({})
      }
    );
    assert.equal(allowCommitRes.status, 200);
    const allowCommit = await allowCommitRes.json();
    assert.equal(allowCommit.committed, true);
    assert.equal(allowCommit.verified, true);
    assert.equal(getVariantPrice(mockShopify, "gid://shopify/ProductVariant/10011"), "102.90");

    // API token previews a -15% NEEDS_APPROVAL plan
    const approvalPreviewRes = await fetch(`${baseUrl}/api/plans/preview`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${minted.token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        operation: "price_update",
        inputs: [{ variantId: "gid://shopify/ProductVariant/10012", priceCents: 8330 }]
      })
    });
    assert.equal(approvalPreviewRes.status, 200);
    const approvalPreview = await approvalPreviewRes.json();
    assert.equal(approvalPreview.decision, "NEEDS_APPROVAL");
    assert.equal(approvalPreview.status, "PENDING_APPROVAL");

    const writesBeforeBlocked = mockShopify.getWriteCount();

    // API token attempting to spoof approvedBy on /commit MUST be refused (0 writes)
    const spoofCommitRes = await fetch(
      `${baseUrl}/api/plans/${encodeURIComponent(approvalPreview.planId)}/commit`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${minted.token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ approvedBy: "spoofed-human" })
      }
    );
    assert.equal(spoofCommitRes.status, 409);
    const spoofCommit = await spoofCommitRes.json();
    assert.equal(spoofCommit.committed, false);
    assert.equal(spoofCommit.status, "PENDING_APPROVAL");
    assert.equal(spoofCommit.graphqlWritesExecuted, 0);
    assert.equal(mockShopify.getWriteCount(), writesBeforeBlocked);

    // API token attempting /approve MUST be blocked with 403 (0 writes)
    const selfApproveRes = await fetch(
      `${baseUrl}/api/plans/${encodeURIComponent(approvalPreview.planId)}/approve`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${minted.token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ approvedBy: "self-approved-agent" })
      }
    );
    assert.equal(selfApproveRes.status, 403);
    assert.equal(mockShopify.getWriteCount(), writesBeforeBlocked);
    assert.equal(getVariantPrice(mockShopify, "gid://shopify/ProductVariant/10012"), "98.00");
  });

  test("5. Remote MCP Backend -> Real HTTP Server E2E: preview, blocked commit, human approve, verify receipt, rollback", async () => {
    const adminJwt = makeAppBridgeJwt();
    const mintRes = await fetch(`${baseUrl}/api/tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminJwt}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ label: "remote-mcp-e2e" })
    });
    assert.equal(mintRes.status, 201);
    const { token: mcpToken } = await mintRes.json();

    const backend = createRemoteBackend({
      baseUrl,
      token: mcpToken,
      shopDomain: TEST_SHOP
    });
    const handler = createMcpHandler({ backend });

    const initResp = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "compliance-test", version: "1.0.0" }
      }
    });
    assert.ok(initResp.result);

    const variantId = "gid://shopify/ProductVariant/10041"; // Ceramic Pour-Over Dripper $36.00 (3600c)
    assert.equal(getVariantPrice(mockShopify, variantId), "36.00");
    const writesStart = mockShopify.getWriteCount();

    // Agent previews -15% drop ($36.00 -> $30.60, 3060 cents)
    const previewResp = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "shopfoil_preview_price_update",
        arguments: {
          updates: [{ variant_id: variantId, price_cents: 3060 }],
          reason: "Seasonal 15% dripper discount"
        }
      }
    });
    assert.equal(previewResp.error, undefined, `Preview RPC returned error: ${JSON.stringify(previewResp.error)}`);
    assert.equal(previewResp.result.isError, false, `Preview tool returned error: ${JSON.stringify(previewResp.result)}`);
    const previewData = previewResp.result.structuredContent;
    assert.equal(previewData.decision, "NEEDS_APPROVAL");
    assert.equal(previewData.status, "PENDING_APPROVAL");
    assert.ok(previewData.plan_id);
    assert.equal(mockShopify.getWriteCount(), writesStart, "Preview must execute 0 GraphQL writes");

    // Agent attempts shopfoil_commit_plan -> MUST be blocked with 0 GraphQL writes
    const blockedCommitResp = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "shopfoil_commit_plan",
        arguments: { plan_id: previewData.plan_id }
      }
    });
    assert.equal(blockedCommitResp.result.isError, false);
    const blockedCommit = blockedCommitResp.result.structuredContent;
    assert.equal(blockedCommit.committed, false);
    assert.equal(blockedCommit.status, "PENDING_APPROVAL");
    assert.equal(blockedCommit.graphql_writes_executed, 0);
    assert.equal(mockShopify.getWriteCount(), writesStart);
    assert.equal(getVariantPrice(mockShopify, variantId), "36.00");

    // Human approves in Shopify Admin via App Bridge JWT
    const approveRes = await fetch(
      `${baseUrl}/api/plans/${encodeURIComponent(previewData.plan_id)}/approve`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({})
      }
    );
    assert.equal(approveRes.status, 200);
    const approved = await approveRes.json();
    assert.equal(approved.committed, true);
    assert.equal(approved.verified, true);
    assert.ok(approved.snapshotId);
    assert.ok(approved.receipt);

    // Confirm mock store updated and Ed25519 receipt verifies both offline and via API
    assert.equal(getVariantPrice(mockShopify, variantId), "30.60");
    const offlineCheck = verifyReceipt(approved.receipt, signingKeys.publicKeyPem);
    assert.equal(offlineCheck.valid, true);
    assert.equal(offlineCheck.payloadHashMatches, true);
    assert.equal(offlineCheck.signatureValid, true);

    const apiVerifyRes = await fetch(`${baseUrl}/api/receipts/verify`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminJwt}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ receipt: approved.receipt })
    });
    assert.equal(apiVerifyRes.status, 200);
    const apiVerify = await apiVerifyRes.json();
    assert.equal(apiVerify.valid, true);

    // Agent calls shopfoil_rollback_snapshot over Remote MCP -> restores exact pre-write price
    const rollbackResp = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "shopfoil_rollback_snapshot",
        arguments: { snapshot_id: approved.snapshotId }
      }
    });
    assert.equal(rollbackResp.result.isError, false);
    const rollbackData = rollbackResp.result.structuredContent;
    assert.equal(rollbackData.rolledBack, true);
    assert.equal(rollbackData.verified, true);
    assert.equal(getVariantPrice(mockShopify, variantId), "36.00");
  });

  test("6. Repo-wide hygiene gate: zero em dashes, zero AI attribution, zero Windows paths, zero deprecated REST endpoints", () => {
    const allowedExts = new Set([".mjs", ".js", ".html", ".css", ".json", ".md", ".yml"]);
    const files = [];

    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === ".git") {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && allowedExts.has(path.extname(entry.name).toLowerCase())) {
          files.push(full);
        }
      }
    }

    walk(REPO_ROOT);
    assert.ok(files.length > 0, "Expected to scan repository files");

    const emDash = String.fromCharCode(0x2014);
    const aiAttributionRe = new RegExp(
      "Co-Authored-By\\s*:|Generated\\s+by\\s+(Claude|ChatGPT|Gemini|Antigravity|OpenAI|Anthropic|AI\\b)",
      "i"
    );
    const winPathRe = new RegExp("[A-Za-z]:(?:\\\\\\\\|/)Users(?:\\\\\\\\|/)");
    const deprecatedRestRe = new RegExp("/admin/api/[^/\"'\\s]+/(?:products|variants)\\.json", "i");

    const emDashHits = [];
    const attributionHits = [];
    const winPathHits = [];
    const restHits = [];

    for (const filePath of files) {
      const rel = path.relative(REPO_ROOT, filePath).replaceAll("\\", "/");
      const content = fs.readFileSync(filePath, "utf8");

      if (content.includes(emDash)) {
        emDashHits.push(rel);
      }
      if (aiAttributionRe.test(content)) {
        attributionHits.push(rel);
      }
      if (winPathRe.test(content)) {
        winPathHits.push(rel);
      }
      if (deprecatedRestRe.test(content) && !rel.startsWith("tests/")) {
        restHits.push(rel);
      }
    }

    assert.deepEqual(emDashHits, [], `Found em dash in files: ${emDashHits.join(", ")}`);
    assert.deepEqual(attributionHits, [], `Found AI attribution in files: ${attributionHits.join(", ")}`);
    assert.deepEqual(winPathHits, [], `Found hardcoded Windows user path in files: ${winPathHits.join(", ")}`);
    assert.deepEqual(restHits, [], `Found deprecated Shopify REST endpoint in files: ${restHits.join(", ")}`);
  });

  test("7. Managed Installation Token Exchange auto-provisions offline token and GET /api/billing returns live Managed Pricing status", async () => {
    const freshShop = "northwind-goods.myshopify.com";
    const managedStore = createMemoryStore();
    assert.equal(managedStore.getShop(freshShop), null);

    const tokenExchangeCalls = [];
    const tokenExchangeImpl = async (reqArgs) => {
      tokenExchangeCalls.push(reqArgs);
      return {
        access_token: "shpat_exchanged_offline_9981",
        scope: REQUIRED_SCOPES.join(",")
      };
    };

    const billingGraphqlCalls = [];
    const graphqlFetchImpl = async (url, init = {}) => {
      const parsedBody = JSON.parse(String(init.body || "{}"));
      billingGraphqlCalls.push({
        url: String(url),
        headers: init.headers || {},
        body: parsedBody
      });
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        async json() {
          return {
            data: {
              currentAppInstallation: {
                activeSubscriptions: [
                  {
                    id: "gid://shopify/AppSubscription/4201",
                    name: "Pro",
                    status: "ACTIVE",
                    test: false,
                    currentPeriodEnd: "2027-01-30T00:00:00Z",
                    trialDays: 7
                  }
                ]
              }
            }
          };
        },
        async text() {
          return "";
        }
      };
    };

    const managedServer = createAppServer({
      store: managedStore,
      tokenExchangeImpl,
      graphqlFetchImpl,
      config: {
        demoMode: false,
        shopifyApiKey: TEST_API_KEY,
        shopifyApiSecret: TEST_API_SECRET
      }
    });

    const demoServer = createAppServer({
      config: {
        demoMode: true
      }
    });

    try {
      const startedManaged = await managedServer.start(0);
      const startedDemo = await demoServer.start(0);
      assert.equal(managedServer.state.shopifyAppHandle, "shopfoil");

      const freshJwt = makeAppBridgeJwt({
        iss: `https://${freshShop}/admin`,
        dest: `https://${freshShop}`
      });

      // (a) Brand-new shop with ONLY a valid App Bridge HS256 JWT (no prior /auth/callback)
      // GET /api/overview is local-only and must NOT trigger lazy token exchange.
      const overviewRes = await fetch(`${startedManaged.url}/api/overview`, {
        headers: { Authorization: `Bearer ${freshJwt}` }
      });
      assert.equal(overviewRes.status, 200);
      const overview = await overviewRes.json();
      assert.equal(overview.ok, true);
      assert.equal(overview.mode, "live");
      assert.equal(overview.shopDomain, freshShop);
      assert.equal(tokenExchangeCalls.length, 0, "Local GET /api/overview must not trigger token exchange");

      // (b) Live GET /api/billing triggers Managed Install Token Exchange, persists offline token, and queries GraphQL 2026-10
      const billingRes = await fetch(`${startedManaged.url}/api/billing`, {
        headers: { Authorization: `Bearer ${freshJwt}` }
      });
      assert.equal(billingRes.status, 200);
      const billing = await billingRes.json();

      assert.equal(tokenExchangeCalls.length, 1);
      assert.equal(
        tokenExchangeCalls[0].endpoint,
        `https://${freshShop}/admin/oauth/access_token`
      );
      assert.deepEqual(tokenExchangeCalls[0].body, {
        client_id: TEST_API_KEY,
        client_secret: TEST_API_SECRET,
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: freshJwt,
        subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
        requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
        expiring: 1
      });

      const persistedShop = managedStore.getShop(freshShop);
      assert.ok(persistedShop, "Shop record must be persisted after managed token exchange");
      assert.equal(persistedShop.shopDomain, freshShop);
      assert.equal(persistedShop.accessToken, "shpat_exchanged_offline_9981");
      assert.equal(persistedShop.scope, REQUIRED_SCOPES.join(","));
      assert.ok(typeof persistedShop.installedAt === "string" && persistedShop.installedAt.length > 0);

      // Subsequent GET /api/billing reuses persisted offline token without re-exchanging
      const billingRes2 = await fetch(`${startedManaged.url}/api/billing`, {
        headers: { Authorization: `Bearer ${freshJwt}` }
      });
      assert.equal(billingRes2.status, 200);
      assert.equal(tokenExchangeCalls.length, 1, "Subsequent requests must reuse persisted offline token");
      assert.equal(billing.ok, true);
      assert.equal(billing.mode, "live");
      assert.equal(billing.managedPricing, true);
      assert.equal(billing.active, true);
      assert.equal(billing.activeSubscriptions.length, 1);
      assert.equal(billing.activeSubscriptions[0].name, "Pro");
      assert.equal(billing.activeSubscriptions[0].status, "ACTIVE");
      assert.equal(
        billing.pricingUrl,
        "https://admin.shopify.com/store/northwind-goods/charges/shopfoil/pricing_plans"
      );
      assert.equal(billing.plans.free.priceUsdMonthly, 0);
      assert.equal(billing.plans.pro.priceUsdMonthly, 29);
      assert.equal(billing.plans.pro.billingChannel, "Shopify App Pricing");

      assert.equal(billingGraphqlCalls.length, 1);
      assert.equal(
        billingGraphqlCalls[0].url,
        `https://${freshShop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`
      );
      assert.equal(
        billingGraphqlCalls[0].headers["X-Shopify-Access-Token"],
        "shpat_exchanged_offline_9981"
      );
      assert.match(billingGraphqlCalls[0].body.query, /ShopFoilActiveSubscriptions/);
      assert.match(billingGraphqlCalls[0].body.query, /currentAppInstallation/);
      assert.match(billingGraphqlCalls[0].body.query, /activeSubscriptions/);

      // Demo mode GET /api/billing returns deterministic demo subscription status
      const demoBillingRes = await fetch(`${startedDemo.url}/api/billing`);
      assert.equal(demoBillingRes.status, 200);
      const demoBilling = await demoBillingRes.json();
      assert.equal(demoBilling.ok, true);
      assert.equal(demoBilling.mode, "demo");
      assert.equal(demoBilling.managedPricing, true);
      assert.equal(demoBilling.active, true);
      assert.deepEqual(demoBilling.activeSubscriptions, [
        { name: "Pro (Demo)", status: "ACTIVE", test: true }
      ]);
      assert.equal(demoBilling.pricingUrl, null);
      assert.equal(demoBilling.plans.free.priceUsdMonthly, 0);
      assert.equal(demoBilling.plans.pro.priceUsdMonthly, 29);
    } finally {
      await managedServer.close();
      await demoServer.close();
    }
  });

  test("8. Public legal/support routes, App Bridge path routes, and POST /webhooks/app/uninstalled accessToken clear", async () => {
    // Public compliance & support HTML pages (unauthenticated, 200, text/html, cacheable)
    const publicChecks = [
      { path: "/privacy", mustContain: [/Privacy Policy/, /support@agentreceipts\.tech/, /350 Sansome St/, /shop\/redact/] },
      { path: "/support", mustContain: [/Support &amp; Setup Guide|Support & Setup Guide/, /support@agentreceipts\.tech/, /\/privacy/, /\/terms/] },
      { path: "/terms", mustContain: [/Terms of Service/, /Shopify App Pricing/, /MIT License/] }
    ];
    for (const check of publicChecks) {
      const res = await fetch(`${baseUrl}${check.path}`);
      assert.equal(res.status, 200, `${check.path} must return 200`);
      assert.match(res.headers.get("content-type") || "", /text\/html;\s*charset=utf-8/i);
      assert.equal(res.headers.get("cache-control"), "public, max-age=300");
      const html = await res.text();
      for (const pattern of check.mustContain) {
        assert.match(html, pattern, `${check.path} missing expected content: ${pattern}`);
      }
    }

    // App Bridge <s-app-nav> path routes serve embedded index.html with frame-ancestors CSP
    for (const uiPath of ["/snapshots", "/policy", "/connect"]) {
      const res = await fetch(`${baseUrl}${uiPath}?shop=${encodeURIComponent(TEST_SHOP)}`);
      assert.equal(res.status, 200, `${uiPath} must serve embedded UI`);
      assert.match(res.headers.get("content-type") || "", /text\/html/i);
      assert.equal(
        res.headers.get("content-security-policy"),
        `frame-ancestors https://${TEST_SHOP} https://admin.shopify.com;`
      );
      const html = await res.text();
      assert.match(html, /<s-app-nav>/);
      assert.match(html, /href="\/snapshots"/);
      assert.match(html, /href="\/policy"/);
      assert.match(html, /href="\/connect"/);
      assert.match(html, /cdn\.shopify\.com\/shopifycloud\/app-bridge\.js/);
      assert.match(html, /cdn\.shopify\.com\/shopifycloud\/polaris\.js/);
    }

    // POST /webhooks/app/uninstalled enforces HMAC (401 without retry header) and clears accessToken immediately
    const uninstallShop = "reinstall-store.myshopify.com";
    store.upsertShop({
      shopDomain: uninstallShop,
      accessToken: "shpat_to_be_cleared_on_uninstall",
      scope: REQUIRED_SCOPES.join(",")
    });
    assert.equal(store.getShop(uninstallShop).accessToken, "shpat_to_be_cleared_on_uninstall");

    const uninstallBody = Buffer.from(
      JSON.stringify({ id: 4242, myshopify_domain: uninstallShop }),
      "utf8"
    );

    const badRes = await fetch(`${baseUrl}/webhooks/app/uninstalled`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Hmac-Sha256": signWebhookHmac(uninstallBody, "wrong-secret")
      },
      body: uninstallBody
    });
    assert.equal(badRes.status, 401);
    assert.equal(badRes.headers.get("x-shopify-retry-invalid-session-request"), null);
    assert.equal(store.getShop(uninstallShop).accessToken, "shpat_to_be_cleared_on_uninstall");

    const goodRes = await fetch(`${baseUrl}/webhooks/app/uninstalled`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Shop-Domain": uninstallShop,
        "X-Shopify-Hmac-Sha256": signWebhookHmac(uninstallBody, TEST_API_SECRET)
      },
      body: uninstallBody
    });
    assert.equal(goodRes.status, 200);
    const body = await goodRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.topic, "app/uninstalled");
    assert.equal(body.shopDomain, uninstallShop);

    const shopAfterUninstall = store.getShop(uninstallShop);
    assert.ok(shopAfterUninstall, "Shop record should retain metadata until shop/redact");
    assert.equal(shopAfterUninstall.accessToken, null, "accessToken must be cleared immediately on app/uninstalled");
    assert.ok(shopAfterUninstall.uninstalledAt, "uninstalledAt timestamp should be recorded");
  });
});
