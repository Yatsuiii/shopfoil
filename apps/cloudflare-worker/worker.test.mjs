import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createShopFoilEngine, generateSigningKeyPair, verifyReceipt } from "../../packages/core/index.mjs";
import {
  REQUIRED_SCOPES,
  SHOPIFY_API_VERSION,
  createGraphQLClient,
  createMockShopifyGraphQL,
  createShopifyOperationsAdapter,
} from "../../packages/shopify-graphql/index.mjs";
import { createD1Store } from "./d1-store.mjs";
import worker, { createWorkerHandler } from "./worker.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
const WORKER_ORIGIN = "https://shopfoil.agentreceipts.tech";
const TEST_API_KEY = "shp_worker_client_key_12345";
const TEST_API_SECRET = "shpss_worker_secret_abcdef0123456789";
const TEST_ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/**
 * Create a realistic Cloudflare D1 binding backed by in-memory SQLite (node:sqlite)
 * initialized with apps/cloudflare-worker/schema.sql.
 */
function createMockD1Binding() {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA_SQL);
  let queryCount = 0;
  const sqlLog = [];

  function makePrepared(sql, params = []) {
    return {
      sql,
      params,
      bind(...nextParams) {
        return makePrepared(sql, nextParams);
      },
      async first(colName) {
        queryCount += 1;
        sqlLog.push(sql);
        const stmt = db.prepare(sql);
        const row = stmt.get(...params);
        if (!row) {
          return null;
        }
        return colName ? (row[colName] ?? null) : row;
      },
      async all() {
        queryCount += 1;
        sqlLog.push(sql);
        const stmt = db.prepare(sql);
        const rows = stmt.all(...params);
        return { results: rows, success: true, meta: { rows_read: rows.length } };
      },
      async run() {
        queryCount += 1;
        sqlLog.push(sql);
        const stmt = db.prepare(sql);
        const info = stmt.run(...params);
        return {
          results: [],
          success: true,
          meta: { changes: info.changes ?? 0, last_row_id: info.lastInsertRowid ?? 0 },
        };
      },
    };
  }

  return {
    prepare(sql) {
      return makePrepared(sql, []);
    },
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const results = [];
        for (const stmt of statements) {
          if (/^\s*SELECT\b/i.test(stmt.sql)) {
            results.push(await stmt.all());
          } else {
            results.push(await stmt.run());
          }
        }
        db.exec("COMMIT");
        return results;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(sql) {
      queryCount += 1;
      sqlLog.push(sql);
      db.exec(sql);
      return { count: 1, duration: 0 };
    },
    getQueryCount() {
      return queryCount;
    },
    resetQueryCount() {
      queryCount = 0;
    },
    getSqlLog() {
      return [...sqlLog];
    },
    resetSqlLog() {
      sqlLog.length = 0;
    },
    rawGet(sql, ...params) {
      return db.prepare(sql).get(...params);
    },
    rawRun(sql, ...params) {
      return db.prepare(sql).run(...params);
    },
    close() {
      db.close();
    },
  };
}

function signWebhookHmac(rawBody, secret = TEST_API_SECRET) {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("base64");
}

function signOAuthQuery(params, secret = TEST_API_SECRET) {
  const entries = Object.entries(params).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const msg = entries.map(([k, v]) => `${k}=${v}`).join("&");
  return crypto.createHmac("sha256", secret).update(msg, "utf8").digest("hex");
}

function makeAppBridgeJwt(shopDomain, overrides = {}, secret = TEST_API_SECRET) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: `https://${shopDomain}/admin`,
    dest: `https://${shopDomain}`,
    aud: TEST_API_KEY,
    sub: "merchant-42",
    exp: now + 300,
    nbf: now - 10,
    iat: now - 10,
    ...overrides,
  };
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const s = crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${s}`;
}

describe("Cloudflare Workers + D1 Deployment Layer", () => {
  test("1. createD1Store CRUD, durable signing keys, single-use OAuth state, and shop purge", async () => {
    const d1 = createMockD1Binding();
    try {
      const store = createD1Store(d1);
      const shopA = "alpha-shop.myshopify.com";
      const shopB = "beta-shop.myshopify.com";

      await store.upsertShop({ shopDomain: shopA, accessToken: "shpat_alpha", scope: "write_products" });
      await store.upsertShop({ shopDomain: shopB, accessToken: "shpat_beta", scope: "write_products" });
      assert.equal((await store.getShop(shopA)).accessToken, "shpat_alpha");

      await store.setPolicy(shopA, { maxPriceDropPct: 15, minPriceCents: 250 });
      assert.equal((await store.getPolicy(shopA)).maxPriceDropPct, 15);

      await store.savePlan({ planId: "pln_1", shopDomain: shopA, status: "PLANNED", createdAt: "2026-12-30T01:00:00Z" });
      await store.saveSnapshot({ snapshotId: "snp_1", shopDomain: shopA, status: "ACTIVE", createdAt: "2026-12-30T01:01:00Z" });
      await store.saveReceipt({ receiptId: "rcp_1", shopDomain: shopA, verified: true, createdAt: "2026-12-30T01:02:00Z" });

      assert.equal((await store.getPlan("pln_1")).status, "PLANNED");
      assert.equal((await store.listPlans(shopA)).length, 1);
      assert.equal((await store.listSnapshots(shopA)).length, 1);
      assert.equal((await store.listReceipts(shopA)).length, 1);

      const tok = await store.createApiToken(shopA, "claude-code");
      assert.ok(tok.token.startsWith("sf_tok_"));
      const resolved = await store.resolveApiToken(tok.token);
      assert.equal(resolved.shopDomain, shopA);
      assert.equal((await store.listApiTokens(shopA)).length, 1);

      const revoked = await store.revokeApiToken(shopA, tok.tokenId);
      assert.equal(revoked.revoked, true);
      assert.equal(await store.resolveApiToken(tok.token), null);

      const keys1 = await store.getOrCreateSigningKeys(generateSigningKeyPair);
      const keys2 = await store.getOrCreateSigningKeys(generateSigningKeyPair);
      assert.equal(keys1.keyId, keys2.keyId);
      assert.equal(keys1.publicKeyPem, keys2.publicKeyPem);

      await store.putOAuthState("nonce_123", { shop: shopA });
      const consumed1 = await store.consumeOAuthState("nonce_123");
      assert.equal(consumed1.shop, shopA);
      assert.equal(await store.consumeOAuthState("nonce_123"), null, "OAuth state must be single-use");

      await store.putOAuthState("nonce_expired", { shop: shopA, createdAt: Date.now() - 20_000 }, 1000);
      assert.equal(await store.consumeOAuthState("nonce_expired"), null, "Expired OAuth state must return null");

      await store.deleteShopData(shopA);
      assert.equal(await store.getShop(shopA), null);
      assert.equal(await store.getPolicy(shopA), null);
      assert.equal((await store.listPlans(shopA)).length, 0);
      assert.equal((await store.listSnapshots(shopA)).length, 0);
      assert.equal((await store.listReceipts(shopA)).length, 0);
      assert.equal((await store.listApiTokens(shopA)).length, 0);
      assert.equal((await store.getShop(shopB)).accessToken, "shpat_beta", "Purge must not affect other shops");
    } finally {
      d1.close();
    }
  });

  test("2. Worker /health, static Polaris UI assets, CSP header, and Demo Sandbox persistence in D1", async () => {
    const d1 = createMockD1Binding();
    const env = { SHOPFOIL_DB: d1, SHOPFOIL_DEMO_MODE: "true" };

    try {
      // GET /health
      const healthRes = await worker.fetch(new Request(`${WORKER_ORIGIN}/health`), env);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.mode, "demo");
      assert.equal(health.runtime, "cloudflare-workers");
      assert.equal(health.apiVersion, SHOPIFY_API_VERSION);
      assert.deepEqual(health.scopes, REQUIRED_SCOPES);
      assert.deepEqual(health.pcdScopes, []);
      assert.equal(health.writeThemesScope, false);
      assert.equal(health.d1Bound, true);

      // GET / with valid shop CSP and embedded Polaris v13 UI
      const indexRes = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/?shop=acme-demo.myshopify.com`),
        env,
      );
      assert.equal(indexRes.status, 200);
      assert.match(indexRes.headers.get("content-type") || "", /text\/html/i);
      assert.equal(
        indexRes.headers.get("content-security-policy"),
        "frame-ancestors https://acme-demo.myshopify.com https://admin.shopify.com;",
      );
      const html = await indexRes.text();
      assert.match(html, /ShopFoil/);
      assert.match(html, /window\.__SHOPFOIL_BOOT__/);

      // GET /styles.css and /app.js from static-assets.mjs
      const cssRes = await worker.fetch(new Request(`${WORKER_ORIGIN}/styles.css`), env);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get("content-type") || "", /text\/css/i);
      assert.ok((await cssRes.text()).length > 1000);

      const jsRes = await worker.fetch(new Request(`${WORKER_ORIGIN}/app.js`), env);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get("content-type") || "", /application\/javascript/i);
      assert.ok((await jsRes.text()).length > 1000);

      // First GET /api/overview seeds Demo Sandbox into D1
      const overview1Res = await worker.fetch(new Request(`${WORKER_ORIGIN}/api/overview`), env);
      assert.equal(overview1Res.status, 200);
      const overview1 = await overview1Res.json();
      assert.equal(overview1.ok, true);
      assert.equal(overview1.mode, "demo");
      assert.equal(overview1.counts.totalPlans, 3);
      assert.equal(overview1.counts.committedPlans, 1);
      assert.equal(overview1.counts.pendingApprovals, 1);
      assert.equal(overview1.counts.deniedPlans, 1);
      assert.ok(overview1.publicKeyPem);

      // Second GET /api/overview reads durable D1 state without re-seeding
      const overview2Res = await worker.fetch(new Request(`${WORKER_ORIGIN}/api/overview`), env);
      assert.equal(overview2Res.status, 200);
      const overview2 = await overview2Res.json();
      assert.equal(overview2.counts.totalPlans, 3);
      assert.equal(overview2.publicKeyPem, overview1.publicKeyPem);

      // POST /api/plans/preview (+5% allowed update on Ceramic Pour-Over Dripper $36.00 -> $37.80)
      const previewRes = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/api/plans/preview`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "price_update",
            inputs: [{ variantId: "gid://shopify/ProductVariant/10041", priceCents: 3780 }],
          }),
        }),
        env,
      );
      assert.equal(previewRes.status, 200);
      const preview = await previewRes.json();
      assert.equal(preview.ok, true);
      assert.equal(preview.decision, "ALLOW");
      assert.equal(preview.status, "PLANNED");
      assert.ok(preview.planId);

      // Separate request: commit the plan persisted in D1
      const commitRes = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/api/plans/${encodeURIComponent(preview.planId)}/commit`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }),
        env,
      );
      assert.equal(commitRes.status, 200);
      const committed = await commitRes.json();
      assert.equal(committed.ok, true);
      assert.equal(committed.committed, true);
      assert.equal(committed.verified, true);
      assert.ok(committed.snapshotId);
      assert.ok(committed.receipt);

      // Offline Ed25519 verification against durable D1 public key
      const offlineVerify = verifyReceipt(committed.receipt, overview1.publicKeyPem);
      assert.equal(offlineVerify.valid, true);

      // Verify persisted catalog price updated to $37.80 on a fresh request
      const catalogRes = await worker.fetch(new Request(`${WORKER_ORIGIN}/api/demo/catalog`), env);
      const catalog = await catalogRes.json();
      const updatedVariant = catalog.variants.find(
        (v) => v.variantId === "gid://shopify/ProductVariant/10041",
      );
      assert.equal(updatedVariant.priceCents, 3780);

      // Separate request: 1-click rollback restores $36.00 in D1 catalog
      const rollbackRes = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/api/snapshots/${encodeURIComponent(committed.snapshotId)}/rollback`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        }),
        env,
      );
      assert.equal(rollbackRes.status, 200);
      const rolledBack = await rollbackRes.json();
      assert.equal(rolledBack.ok, true);
      assert.equal(rolledBack.rolledBack, true);
      assert.equal(rolledBack.verified, true);

      const catalogAfterRollback = await (
        await worker.fetch(new Request(`${WORKER_ORIGIN}/api/demo/catalog`), env)
      ).json();
      const restoredVariant = catalogAfterRollback.variants.find(
        (v) => v.variantId === "gid://shopify/ProductVariant/10041",
      );
      assert.equal(restoredVariant.priceCents, 3600);

      // Drift toggle persists in D1 across requests
      const driftOnRes = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/api/demo/simulate-drift`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        }),
        env,
      );
      assert.equal(driftOnRes.status, 200);
      const overviewWithDrift = await (
        await worker.fetch(new Request(`${WORKER_ORIGIN}/api/overview`), env)
      ).json();
      assert.equal(overviewWithDrift.demoFaultMode, "silent_price_drift");
    } finally {
      d1.close();
    }
  });

  test("3. Live Shopify mode: OAuth D1 state, Managed Install token exchange, API auth, and /webhooks/shop/redact purge", async () => {
    const d1 = createMockD1Binding();
    const env = {
      SHOPFOIL_DB: d1,
      SHOPIFY_API_KEY: TEST_API_KEY,
      SHOPIFY_API_SECRET: TEST_API_SECRET,
      SHOPIFY_APP_URL: WORKER_ORIGIN,
      SHOPFOIL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    };

    const liveWorker = createWorkerHandler({
      async oauthTokenExchangeImpl({ shop, code }) {
        return {
          access_token: `shpat_oauth_${shop}_${code}`,
          scope: REQUIRED_SCOPES.join(","),
        };
      },
      async managedTokenExchangeImpl({ shopDomain }) {
        return {
          access_token: `shpat_managed_${shopDomain}`,
          scope: REQUIRED_SCOPES.join(","),
        };
      },
      async graphqlFetchImpl() {
        return new Response(
          JSON.stringify({
            data: {
              currentAppInstallation: {
                activeSubscriptions: [
                  {
                    id: "gid://shopify/AppSubscription/401",
                    name: "Pro",
                    status: "ACTIVE",
                    test: false,
                    currentPeriodEnd: "2027-01-30T00:00:00Z",
                    trialDays: 7,
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    try {
      // Unauthenticated /api/overview MUST return 401 with X-Shopify-Retry-Invalid-Session-Request: 1
      const unauthRes = await liveWorker.fetch(new Request(`${WORKER_ORIGIN}/api/overview`), env);
      assert.equal(unauthRes.status, 401);
      assert.equal(unauthRes.headers.get("x-shopify-retry-invalid-session-request"), "1");

      // Unauthenticated /auth/token-exchange MUST return 401 with X-Shopify-Retry-Invalid-Session-Request: 1
      const unauthExchangeRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/auth/token-exchange`, { method: "POST" }),
        env,
      );
      assert.equal(unauthExchangeRes.status, 401);
      assert.equal(unauthExchangeRes.headers.get("x-shopify-retry-invalid-session-request"), "1");

      // Durable OAuth install + callback flow
      const oauthShop = "oauth-store.myshopify.com";
      const installRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/auth/install?shop=${encodeURIComponent(oauthShop)}`),
        env,
      );
      assert.equal(installRes.status, 302);
      const authRedirect = new URL(installRes.headers.get("location"));
      const stateNonce = authRedirect.searchParams.get("state");
      assert.ok(stateNonce);
      const setCookie = installRes.headers.get("set-cookie") || "";
      assert.match(setCookie, /shopfoil_oauth_state=/);

      const cbParams = {
        code: "auth_code_999",
        shop: oauthShop,
        state: stateNonce,
        timestamp: String(Math.floor(Date.now() / 1000)),
      };
      const hmac = signOAuthQuery(cbParams, TEST_API_SECRET);
      const cbQuery = new URLSearchParams({ ...cbParams, hmac });
      const cbRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/auth/callback?${cbQuery.toString()}`, {
          headers: { Cookie: `shopfoil_oauth_state=${encodeURIComponent(stateNonce)}` },
        }),
        env,
      );
      assert.equal(cbRes.status, 302);
      assert.equal(
        cbRes.headers.get("location"),
        `https://admin.shopify.com/store/oauth-store/apps/${TEST_API_KEY}`,
      );

      // Replay of same OAuth callback MUST fail with 403 (state nonce consumed in D1)
      const replayRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/auth/callback?${cbQuery.toString()}`, {
          headers: { Cookie: `shopfoil_oauth_state=${encodeURIComponent(stateNonce)}` },
        }),
        env,
      );
      assert.equal(replayRes.status, 403);

      const d1Store = createD1Store(d1, { encryptionKey: TEST_ENCRYPTION_KEY });
      const savedOAuthShop = await d1Store.getShop(oauthShop);
      assert.equal(savedOAuthShop.accessToken, `shpat_oauth_${oauthShop}_auth_code_999`);

      // Managed Install Token Exchange via App Bridge session token
      const managedShop = "managed-store.myshopify.com";
      const adminJwt = makeAppBridgeJwt(managedShop);
      const exchangeRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/auth/token-exchange`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminJwt}` },
        }),
        env,
      );
      assert.equal(exchangeRes.status, 200);
      const exchangeBody = await exchangeRes.json();
      assert.equal(exchangeBody.ok, true);
      assert.equal(exchangeBody.installMethod, "managed_token_exchange");
      assert.equal((await d1Store.getShop(managedShop)).accessToken, `shpat_managed_${managedShop}`);

      const billingRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/api/billing`, {
          headers: { Authorization: `Bearer ${adminJwt}` },
        }),
        env,
      );
      assert.equal(billingRes.status, 200);
      const billing = await billingRes.json();
      assert.equal(billing.ok, true);
      assert.equal(billing.mode, "live");
      assert.equal(billing.managedPricing, true);
      assert.equal(billing.active, true);
      assert.equal(billing.activeSubscriptions[0].name, "Pro");

      // Mint a ShopFoil API token for managedShop and confirm it accesses /api/overview
      const mintRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/api/tokens`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ label: "mcp-prod" }),
        }),
        env,
      );
      assert.equal(mintRes.status, 201);
      const minted = await mintRes.json();
      assert.ok(minted.token.startsWith("sf_tok_"));

      const tokenOverviewBefore = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/api/overview`, {
          headers: { Authorization: `Bearer ${minted.token}` },
        }),
        env,
      );
      assert.equal(tokenOverviewBefore.status, 200);

      // POST /webhooks/shop/redact: reject bad HMAC (401), accept valid HMAC (200) and purge D1
      const redactRawBody = Buffer.from(
        JSON.stringify({ shop_domain: managedShop, shop_id: 777 }),
        "utf8",
      );

      const badHmacRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/webhooks/shop/redact`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Hmac-Sha256": signWebhookHmac(redactRawBody, "wrong-secret"),
          },
          body: redactRawBody,
        }),
        env,
      );
      assert.equal(badHmacRes.status, 401);

      const validRedactRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/webhooks/shop/redact`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Hmac-Sha256": signWebhookHmac(redactRawBody, TEST_API_SECRET),
          },
          body: redactRawBody,
        }),
        env,
      );
      assert.equal(validRedactRes.status, 200);
      const redactBody = await validRedactRes.json();
      assert.equal(redactBody.ok, true);
      assert.equal(redactBody.topic, "shop/redact");
      assert.equal(redactBody.acknowledged, true);
      assert.equal(redactBody.pcdStored, false);

      // Verify shop credentials and API tokens were purged from D1
      assert.equal(await d1Store.getShop(managedShop), null);
      assert.equal((await d1Store.listApiTokens(managedShop)).length, 0);

      const tokenOverviewAfter = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/api/overview`, {
          headers: { Authorization: `Bearer ${minted.token}` },
        }),
        env,
      );
      assert.equal(tokenOverviewAfter.status, 401);
      assert.equal(tokenOverviewAfter.headers.get("x-shopify-retry-invalid-session-request"), "1");
    } finally {
      d1.close();
    }
  });

  test("4. Worker public pages (/privacy, /support, /terms), UI path routes, OAuth host redirect, and app/uninstalled reinstall flow", async () => {
    const d1 = createMockD1Binding();
    let managedExchangeCount = 0;
    const liveWorker = createWorkerHandler({
      async oauthTokenExchangeImpl({ shop, code }) {
        return {
          access_token: `shpat_oauth_${shop}_${code}`,
          scope: REQUIRED_SCOPES.join(","),
        };
      },
      async managedTokenExchangeImpl({ shopDomain }) {
        managedExchangeCount += 1;
        return {
          access_token: `shpat_managed_${shopDomain}_v${managedExchangeCount}`,
          scope: REQUIRED_SCOPES.join(","),
        };
      },
    });

    const env = {
      SHOPFOIL_DB: d1,
      SHOPIFY_API_KEY: TEST_API_KEY,
      SHOPIFY_API_SECRET: TEST_API_SECRET,
      SHOPIFY_APP_URL: WORKER_ORIGIN,
      SHOPFOIL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    };

    try {
      // Public legal/support pages work unauthenticated even without D1 binding
      for (const [pagePath, expectedRe] of [
        ["/privacy", /350 Sansome St/],
        ["/support", /support@agentreceipts\.tech/],
        ["/terms", /Shopify App Pricing/],
      ]) {
        const res = await liveWorker.fetch(new Request(`${WORKER_ORIGIN}${pagePath}`), {});
        assert.equal(res.status, 200, `${pagePath} must return 200`);
        assert.match(res.headers.get("content-type") || "", /text\/html;\s*charset=utf-8/i);
        assert.equal(res.headers.get("cache-control"), "public, max-age=300");
        assert.match(await res.text(), expectedRe);
      }

      // App Bridge UI path routes serve embedded index.html with injected api key & CSP
      const shop = "nav-paths.myshopify.com";
      for (const uiPath of ["/snapshots", "/policy", "/connect"]) {
        const res = await liveWorker.fetch(
          new Request(`${WORKER_ORIGIN}${uiPath}?shop=${encodeURIComponent(shop)}`),
          env,
        );
        assert.equal(res.status, 200, `${uiPath} must return 200`);
        assert.equal(
          res.headers.get("content-security-policy"),
          `frame-ancestors https://${shop} https://admin.shopify.com;`,
        );
        const html = await res.text();
        assert.match(html, new RegExp(`content="${TEST_API_KEY}"`));
        assert.match(html, /href="\/snapshots"/);
      }

      // OAuth callback preserves decoded Shopify Admin host param
      const installRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/auth/install?shop=${encodeURIComponent(shop)}`),
        env,
      );
      const stateNonce = new URL(installRes.headers.get("location")).searchParams.get("state");
      const encodedHost = Buffer.from("admin.shopify.com/store/nav-paths", "utf8").toString("base64");
      const cbParams = {
        code: "host_code_1",
        host: encodedHost,
        shop,
        state: stateNonce,
        timestamp: String(Math.floor(Date.now() / 1000)),
      };
      const hmac = signOAuthQuery(cbParams, TEST_API_SECRET);
      const cbQuery = new URLSearchParams({ ...cbParams, hmac });
      const cbRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/auth/callback?${cbQuery.toString()}`, {
          headers: { Cookie: `shopfoil_oauth_state=${encodeURIComponent(stateNonce)}` },
        }),
        env,
      );
      assert.equal(cbRes.status, 302);
      assert.equal(
        cbRes.headers.get("location"),
        `https://admin.shopify.com/store/nav-paths/apps/${TEST_API_KEY}`,
      );

      // Uninstall clears accessToken in D1; reinstall immediately triggers fresh Managed Token Exchange
      const uninstallRaw = Buffer.from(JSON.stringify({ myshopify_domain: shop }), "utf8");
      const badUninstallRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/webhooks/app/uninstalled`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Hmac-Sha256": signWebhookHmac(uninstallRaw, "bad-secret"),
          },
          body: uninstallRaw,
        }),
        env,
      );
      assert.equal(badUninstallRes.status, 401);
      assert.equal(badUninstallRes.headers.get("x-shopify-retry-invalid-session-request"), null);

      const okUninstallRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/webhooks/app/uninstalled`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Shop-Domain": shop,
            "X-Shopify-Hmac-Sha256": signWebhookHmac(uninstallRaw, TEST_API_SECRET),
          },
          body: uninstallRaw,
        }),
        env,
      );
      assert.equal(okUninstallRes.status, 200);

      const d1Store = createD1Store(d1, { encryptionKey: TEST_ENCRYPTION_KEY });
      assert.equal((await d1Store.getShop(shop)).accessToken, null);

      // Reinstall via App Bridge JWT immediately runs managed token exchange and saves v1 token
      const reinstallJwt = makeAppBridgeJwt(shop);
      const overviewAfterReinstall = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/api/overview`, {
          headers: { Authorization: `Bearer ${reinstallJwt}` },
        }),
        env,
      );
      assert.equal(overviewAfterReinstall.status, 200);
      assert.equal(managedExchangeCount, 1);
      assert.equal((await d1Store.getShop(shop)).accessToken, `shpat_managed_${shop}_v1`);
    } finally {
      d1.close();
    }
  });

  test("5. D1 encryption at rest, atomic execution locks, pre-auth webhook HMAC (0 D1 queries), and uninstall token revocation", async () => {
    const d1 = createMockD1Binding();
    const encryptionKey = "shopfoil-test-master-encryption-key-32bytes-min";
    const shop = "secure-merchant.myshopify.com";
    const legacyShop = "legacy-plaintext.myshopify.com";

    try {
      // (a) Encryption at rest: shops accessToken/refreshToken and signing_keys privateKeyPem stored as enc:v1:
      const encStore = createD1Store(d1, { encryptionKey });
      await encStore.upsertShop({
        shopDomain: shop,
        accessToken: "shpua_secret_access_9911",
        refreshToken: "shpat_secret_refresh_8822",
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        billingCache: { active: true, activeSubscriptions: [], checkedAt: Date.now() },
        scope: REQUIRED_SCOPES.join(","),
      });

      const rawShopRow = d1.rawGet("SELECT data_json FROM shops WHERE shop_domain = ?", shop);
      assert.ok(rawShopRow && typeof rawShopRow.data_json === "string");
      assert.match(rawShopRow.data_json, /enc:v1:/);
      assert.equal(rawShopRow.data_json.includes("shpua_"), false, "Raw D1 shops row must not contain plaintext shpua_");
      assert.equal(rawShopRow.data_json.includes("shpat_"), false, "Raw D1 shops row must not contain plaintext shpat_");

      const decryptedShop = await encStore.getShop(shop);
      assert.equal(decryptedShop.accessToken, "shpua_secret_access_9911");
      assert.equal(decryptedShop.refreshToken, "shpat_secret_refresh_8822");

      const signingKeys = await encStore.getOrCreateSigningKeys(generateSigningKeyPair);
      assert.match(signingKeys.privateKeyPem, /BEGIN PRIVATE KEY/);

      const rawKeysRow = d1.rawGet("SELECT value_json FROM kv_meta WHERE key = 'signing_keys'");
      assert.ok(rawKeysRow && typeof rawKeysRow.value_json === "string");
      assert.match(rawKeysRow.value_json, /enc:v1:/);
      assert.equal(
        rawKeysRow.value_json.includes("BEGIN PRIVATE KEY"),
        false,
        "Raw D1 kv_meta signing_keys row must not contain plaintext BEGIN PRIVATE KEY",
      );

      // Reload signing keys through encStore and confirm round-trip decryption matches
      const reloadedKeys = await encStore.getOrCreateSigningKeys(generateSigningKeyPair);
      assert.equal(reloadedKeys.keyId, signingKeys.keyId);
      assert.equal(reloadedKeys.privateKeyPem, signingKeys.privateKeyPem);

      // Legacy plaintext shop row inserted before encryption key enabled still decrypts cleanly
      const legacyPayload = JSON.stringify({
        shopDomain: legacyShop,
        accessToken: "shpat_legacy_plaintext_token",
        refreshToken: null,
        scope: REQUIRED_SCOPES.join(","),
      });
      d1.rawRun(
        "INSERT INTO shops (shop_domain, data_json, updated_at) VALUES (?, ?, ?)",
        legacyShop,
        legacyPayload,
        new Date().toISOString(),
      );
      const readLegacy = await encStore.getShop(legacyShop);
      assert.equal(readLegacy.accessToken, "shpat_legacy_plaintext_token");

      // (b) Atomic D1 execution locks: claimPlanForCommit and claimSnapshotForRollback
      await encStore.savePlan({
        planId: "pln_lock_race_1",
        shopDomain: shop,
        status: "PLANNED",
        createdAt: new Date().toISOString(),
      });
      await encStore.saveSnapshot({
        snapshotId: "snp_lock_race_1",
        shopDomain: shop,
        status: "ACTIVE",
        createdAt: new Date().toISOString(),
      });

      const session1 = await encStore.hydrateShopCache(shop);
      const session2 = await encStore.hydrateShopCache(shop);

      const [planClaim1, planClaim2] = await Promise.all([
        session1.store.claimPlanForCommit(shop, "pln_lock_race_1"),
        session2.store.claimPlanForCommit(shop, "pln_lock_race_1"),
      ]);
      const planClaimedCount = [planClaim1, planClaim2].filter((c) => c.claimed === true).length;
      const planRejectedCount = [planClaim1, planClaim2].filter((c) => c.claimed === false).length;
      assert.equal(planClaimedCount, 1, "Exactly one concurrent caller may claim plan commit lock");
      assert.equal(planRejectedCount, 1, "Second concurrent caller must receive claimed: false");

      // Commit mode persists durable COMMITTING status so re-claim is refused even after lock release/expiry
      const winnerSession = planClaim1.claimed ? session1 : session2;
      await winnerSession.store.releasePlanLock(shop, "pln_lock_race_1");
      const planClaimAfterRelease = await session2.store.claimPlanForCommit(shop, "pln_lock_race_1");
      assert.equal(planClaimAfterRelease.claimed, false);
      assert.equal(planClaimAfterRelease.status, "COMMITTING");

      // Reject mode lock does NOT persist COMMITTING, so release allows subsequent claim
      await encStore.savePlan({
        planId: "pln_lock_race_reject_1",
        shopDomain: shop,
        status: "PLANNED",
        createdAt: new Date().toISOString(),
      });
      const rejectClaim = await session1.store.claimPlanForCommit(shop, "pln_lock_race_reject_1", {
        mode: "reject",
      });
      assert.equal(rejectClaim.claimed, true);
      await session1.store.releasePlanLock(shop, "pln_lock_race_reject_1");
      const reclaimAfterRejectRelease = await session2.store.claimPlanForCommit(
        shop,
        "pln_lock_race_reject_1",
      );
      assert.equal(reclaimAfterRejectRelease.claimed, true);
      await session2.store.releasePlanLock(shop, "pln_lock_race_reject_1");

      const [snapClaim1, snapClaim2] = await Promise.all([
        session1.store.claimSnapshotForRollback(shop, "snp_lock_race_1"),
        session2.store.claimSnapshotForRollback(shop, "snp_lock_race_1"),
      ]);
      const snapClaimedCount = [snapClaim1, snapClaim2].filter((c) => c.claimed === true).length;
      const snapRejectedCount = [snapClaim1, snapClaim2].filter((c) => c.claimed === false).length;
      assert.equal(snapClaimedCount, 1, "Exactly one concurrent caller may claim snapshot rollback lock");
      assert.equal(snapRejectedCount, 1, "Second concurrent caller must receive claimed: false");

      const snapWinner = snapClaim1.claimed ? session1 : session2;
      await snapWinner.store.releaseSnapshotLock(shop, "snp_lock_race_1");

      // End-to-end concurrent commitPlan across two separate hydrated D1 sessions executes exactly 1 GraphQL write
      const raceMock = createMockShopifyGraphQL();
      const delayedFetch = async (url, init) => {
        await new Promise((r) => setTimeout(r, 10));
        return raceMock.fetchImpl(url, init);
      };
      const makeEngineForSession = (hydratedSession) =>
        createShopFoilEngine({
          store: hydratedSession.store,
          signingKeys,
          adapterFactory(domain) {
            const client = createGraphQLClient({
              shopDomain: domain,
              accessToken: "shpat_race_token",
              fetchImpl: delayedFetch,
            });
            return createShopifyOperationsAdapter(client);
          },
        });

      const prepSession = await encStore.hydrateShopCache(shop);
      const prepEngine = makeEngineForSession(prepSession);
      const racePlan = await prepEngine.previewPlan({
        shopDomain: shop,
        actor: "agent-race",
        operation: "price_update",
        inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 10100 }],
      });
      await prepSession.flush();

      const raceSessionA = await encStore.hydrateShopCache(shop);
      const raceSessionB = await encStore.hydrateShopCache(shop);
      const [raceResA, raceResB] = await Promise.all([
        makeEngineForSession(raceSessionA).commitPlan({
          shopDomain: shop,
          planId: racePlan.planId,
          actor: "worker-a",
        }),
        makeEngineForSession(raceSessionB).commitPlan({
          shopDomain: shop,
          planId: racePlan.planId,
          actor: "worker-b",
        }),
      ]);
      await Promise.all([raceSessionA.flush(), raceSessionB.flush()]);

      const committedResults = [raceResA, raceResB].filter((r) => r.committed === true);
      const rejectedResults = [raceResA, raceResB].filter((r) => r.committed === false);
      assert.equal(committedResults.length, 1, "Only one concurrent worker may commit a plan");
      assert.equal(rejectedResults.length, 1, "Second concurrent worker must be rejected");
      assert.equal(rejectedResults[0].graphqlWritesExecuted, 0);
      assert.equal(raceMock.getWriteCount(), 1, "Exactly 1 GraphQL write must execute across concurrent workers");

      // (c) Pre-auth webhook HMAC rejection executes ZERO D1 queries
      const liveWorker = createWorkerHandler({
        async managedTokenExchangeImpl({ shopDomain }) {
          return {
            access_token: `shpua_reinstalled_${shopDomain}`,
            refresh_token: `shpat_refresh_reinstalled_${shopDomain}`,
            expires_in: 3600,
            scope: REQUIRED_SCOPES.join(","),
          };
        },
      });
      const env = {
        SHOPFOIL_DB: d1,
        SHOPIFY_API_KEY: TEST_API_KEY,
        SHOPIFY_API_SECRET: TEST_API_SECRET,
        SHOPIFY_APP_URL: WORKER_ORIGIN,
        SHOPFOIL_ENCRYPTION_KEY: encryptionKey,
      };

      const badRedactBody = Buffer.from(JSON.stringify({ shop_domain: shop, shop_id: 12345 }), "utf8");
      d1.resetQueryCount();
      const badHmacRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/webhooks/shop/redact`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Hmac-Sha256": signWebhookHmac(badRedactBody, "wrong-secret"),
          },
          body: badRedactBody,
        }),
        env,
      );
      assert.equal(badHmacRes.status, 401);
      assert.equal(
        d1.getQueryCount(),
        0,
        "Invalid webhook HMAC must return 401 BEFORE executing any D1 query",
      );

      // (d) app/uninstalled clears tokens, expiresAt, billingCache, sets uninstalledAt, revokes api_tokens; reinstall clears uninstalledAt
      const mintedToken = await encStore.createApiToken(shop, "agent-before-uninstall");
      const beforeUninstallOverview = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/api/overview`, {
          headers: { Authorization: `Bearer ${mintedToken.token}` },
        }),
        env,
      );
      assert.equal(beforeUninstallOverview.status, 200);

      const uninstallBody = Buffer.from(JSON.stringify({ myshopify_domain: shop }), "utf8");
      const uninstallRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/webhooks/app/uninstalled`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Shop-Domain": shop,
            "X-Shopify-Hmac-Sha256": signWebhookHmac(uninstallBody, TEST_API_SECRET),
          },
          body: uninstallBody,
        }),
        env,
      );
      assert.equal(uninstallRes.status, 200);

      const shopAfterUninstall = await encStore.getShop(shop);
      assert.equal(shopAfterUninstall.accessToken, null);
      assert.equal(shopAfterUninstall.refreshToken, null);
      assert.equal(shopAfterUninstall.expiresAt, null);
      assert.equal(shopAfterUninstall.billingCache, null);
      assert.ok(shopAfterUninstall.uninstalledAt, "uninstalledAt must be set on app/uninstalled");

      // Previously valid API token MUST now return 401
      const tokenAfterUninstall = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/api/overview`, {
          headers: { Authorization: `Bearer ${mintedToken.token}` },
        }),
        env,
      );
      assert.equal(tokenAfterUninstall.status, 401);

      // Reinstall via App Bridge JWT saves fresh encrypted tokens and clears uninstalledAt to null
      const reinstallJwt = makeAppBridgeJwt(shop);
      const reinstallRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/api/overview`, {
          headers: { Authorization: `Bearer ${reinstallJwt}` },
        }),
        env,
      );
      assert.equal(reinstallRes.status, 200);

      const shopAfterReinstall = await encStore.getShop(shop);
      assert.equal(shopAfterReinstall.accessToken, `shpua_reinstalled_${shop}`);
      assert.equal(shopAfterReinstall.refreshToken, `shpat_refresh_reinstalled_${shop}`);
      assert.equal(shopAfterReinstall.uninstalledAt, null, "Reinstall must clear uninstalledAt to null");

      // Confirm freshly saved reinstalled tokens are encrypted in raw SQLite row
      const rawReinstalledRow = d1.rawGet("SELECT data_json FROM shops WHERE shop_domain = ?", shop);
      assert.match(rawReinstalledRow.data_json, /enc:v1:/);
      assert.equal(rawReinstalledRow.data_json.includes("shpua_reinstalled_"), false);
      assert.equal(rawReinstalledRow.data_json.includes("shpat_refresh_reinstalled_"), false);
    } finally {
      d1.close();
    }
  });

  test("6. Round 2 D1 & Worker hardening: flush-before-unlock order, safe billing patches, strict claimPlanForCommit, corrupt-ciphertext webhooks, key upgrade, fail-closed 500, atomic OAuth consume", async () => {
    const d1 = createMockD1Binding();
    const encStore = createD1Store(d1, { encryptionKey: TEST_ENCRYPTION_KEY });

    try {
      // (a) releasePlanLock executes D1 plans/snapshots/receipts flush() BEFORE DELETE FROM execution_locks
      const lockShop = "lock-order.myshopify.com";
      await encStore.savePlan({
        planId: "pln_order_1",
        shopDomain: lockShop,
        status: "PLANNED",
        createdAt: new Date().toISOString(),
      });
      const orderSession = await encStore.hydrateShopCache(lockShop);
      const claimedOrder = await orderSession.store.claimPlanForCommit(lockShop, "pln_order_1");
      assert.equal(claimedOrder.claimed, true);

      orderSession.store.savePlan({
        planId: "pln_order_1",
        shopDomain: lockShop,
        status: "COMMITTED",
        createdAt: new Date().toISOString(),
      });
      orderSession.store.saveSnapshot({
        snapshotId: "snp_order_1",
        shopDomain: lockShop,
        status: "ACTIVE",
        createdAt: new Date().toISOString(),
      });
      orderSession.store.saveReceipt({
        receiptId: "rcp_order_1",
        shopDomain: lockShop,
        verified: true,
        createdAt: new Date().toISOString(),
      });

      d1.resetSqlLog();
      await orderSession.store.releasePlanLock(lockShop, "pln_order_1");
      const sqlOrder = d1.getSqlLog();

      const planIdx = sqlOrder.findIndex((s) => /INSERT INTO plans\b/i.test(s));
      const snapIdx = sqlOrder.findIndex((s) => /INSERT INTO snapshots\b/i.test(s));
      const recIdx = sqlOrder.findIndex((s) => /INSERT INTO receipts\b/i.test(s));
      const delLockIdx = sqlOrder.findIndex((s) => /DELETE FROM execution_locks\b/i.test(s));

      assert.ok(planIdx >= 0, "plans flush statement must run during releasePlanLock");
      assert.ok(snapIdx >= 0, "snapshots flush statement must run during releasePlanLock");
      assert.ok(recIdx >= 0, "receipts flush statement must run during releasePlanLock");
      assert.ok(delLockIdx >= 0, "DELETE FROM execution_locks must run during releasePlanLock");
      assert.ok(
        planIdx < delLockIdx && snapIdx < delLockIdx && recIdx < delLockIdx,
        `plans/snapshots/receipts flush must execute strictly BEFORE lock deletion (got indices plan=${planIdx}, snap=${snapIdx}, rec=${recIdx}, delLock=${delLockIdx})`,
      );

      // (b) updateShopBillingCache refuses to resurrect GDPR-redacted or uninstalled shops AND preserves concurrently rotated tokens
      const redactShop = "billing-redact.myshopify.com";
      await encStore.upsertShop({
        shopDomain: redactShop,
        accessToken: "shpua_redact_tok",
        refreshToken: "shpat_redact_ref",
      });
      const redactSession = await encStore.hydrateShopCache(redactShop);
      await encStore.deleteShopData(redactShop);
      redactSession.store.updateShopBillingCache(redactShop, { active: true, checkedAt: Date.now() });
      await redactSession.flush();
      assert.equal(await encStore.getShop(redactShop), null, "Flushing billing patch must not resurrect redacted shop");
      assert.equal(
        await encStore.updateShopBillingCache(redactShop, { active: true, checkedAt: Date.now() }),
        null,
      );
      assert.equal(await encStore.getShop(redactShop), null, "Direct updateShopBillingCache must not resurrect redacted shop");

      const uninstShop = "billing-uninst.myshopify.com";
      await encStore.upsertShop({
        shopDomain: uninstShop,
        accessToken: "shpua_uninst_tok",
        refreshToken: "shpat_uninst_ref",
      });
      const uninstSession = await encStore.hydrateShopCache(uninstShop);
      await encStore.clearShopAccessToken(uninstShop);
      uninstSession.store.updateShopBillingCache(uninstShop, { active: true, checkedAt: Date.now() });
      await uninstSession.flush();
      const afterUninstFlush = await encStore.getShop(uninstShop);
      assert.equal(afterUninstFlush.billingCache, null, "Flushing billing patch must not overwrite uninstalled shop");
      assert.ok(afterUninstFlush.uninstalledAt, "uninstalledAt must remain set");
      assert.equal(
        await encStore.updateShopBillingCache(uninstShop, { active: true, checkedAt: Date.now() }),
        null,
      );
      assert.equal((await encStore.getShop(uninstShop)).billingCache, null);

      const rotateShop = "billing-rotate.myshopify.com";
      await encStore.upsertShop({
        shopDomain: rotateShop,
        accessToken: "shpua_old_token",
        refreshToken: "shpat_old_refresh",
      });
      const staleSession = await encStore.hydrateShopCache(rotateShop);
      await encStore.upsertShop({
        shopDomain: rotateShop,
        accessToken: "shpua_rotated_fresh",
        refreshToken: "shpat_rotated_refresh_fresh",
      });
      staleSession.store.updateShopBillingCache(rotateShop, {
        active: true,
        activeSubscriptions: [{ name: "Pro", status: "ACTIVE" }],
        checkedAt: Date.now(),
      });
      await staleSession.flush();
      const afterRotatePatch = await encStore.getShop(rotateShop);
      assert.equal(afterRotatePatch.billingCache.active, true);
      assert.equal(
        afterRotatePatch.accessToken,
        "shpua_rotated_fresh",
        "Billing cache patch must preserve concurrently rotated accessToken",
      );
      assert.equal(
        afterRotatePatch.refreshToken,
        "shpat_rotated_refresh_fresh",
        "Billing cache patch must preserve concurrently rotated refreshToken",
      );

      // (c) claimPlanForCommit rejects PARTIAL_FAILURE, STALE_PLAN_CONFLICT, and deleted (null) plans AND reloads fresh D1 policies
      const claimShop = "claim-check.myshopify.com";
      await encStore.setPolicy(claimShop, { maxPriceDropPct: 20 });
      for (const pid of ["pln_partial", "pln_stale", "pln_deleted", "pln_policy_fresh"]) {
        await encStore.savePlan({
          planId: pid,
          shopDomain: claimShop,
          status: "PLANNED",
          createdAt: new Date().toISOString(),
        });
      }
      const claimSession = await encStore.hydrateShopCache(claimShop);
      assert.equal(claimSession.store.getPolicy(claimShop).maxPriceDropPct, 20);

      // Concurrent state changes directly in D1 after hydration
      await encStore.savePlan({
        planId: "pln_partial",
        shopDomain: claimShop,
        status: "PARTIAL_FAILURE",
        createdAt: new Date().toISOString(),
      });
      await encStore.savePlan({
        planId: "pln_stale",
        shopDomain: claimShop,
        status: "STALE_PLAN_CONFLICT",
        createdAt: new Date().toISOString(),
      });
      d1.rawRun("DELETE FROM plans WHERE plan_id = ?", "pln_deleted");
      await encStore.setPolicy(claimShop, { maxPriceDropPct: 7 });

      const partialRes = await claimSession.store.claimPlanForCommit(claimShop, "pln_partial");
      assert.equal(partialRes.claimed, false);
      assert.equal(partialRes.status, "PARTIAL_FAILURE");

      const staleRes = await claimSession.store.claimPlanForCommit(claimShop, "pln_stale");
      assert.equal(staleRes.claimed, false);
      assert.equal(staleRes.status, "STALE_PLAN_CONFLICT");

      const deletedRes = await claimSession.store.claimPlanForCommit(claimShop, "pln_deleted");
      assert.equal(deletedRes.claimed, false);
      assert.equal(deletedRes.status, "NOT_FOUND");

      const validClaim = await claimSession.store.claimPlanForCommit(claimShop, "pln_policy_fresh");
      assert.equal(validClaim.claimed, true);
      assert.equal(
        claimSession.store.getPolicy(claimShop).maxPriceDropPct,
        7,
        "claimPlanForCommit must reload fresh D1 policy into session cache",
      );
      await claimSession.store.releasePlanLock(claimShop, "pln_policy_fresh");

      // (d) POST /webhooks/shop/redact and POST /webhooks/app/uninstalled return 200 even with corrupted enc:v1: ciphertext
      const corruptUninstShop = "corrupt-uninst.myshopify.com";
      const corruptRedactShop = "corrupt-redact.myshopify.com";
      for (const domain of [corruptUninstShop, corruptRedactShop]) {
        d1.rawRun(
          "INSERT INTO shops (shop_domain, data_json, updated_at) VALUES (?, ?, ?)",
          domain,
          JSON.stringify({
            shopDomain: domain,
            accessToken: "enc:v1:corrupted_iv.bad_tag.bad_ciphertext",
            refreshToken: "enc:v1:broken.tag.payload",
            scope: REQUIRED_SCOPES.join(","),
          }),
          new Date().toISOString(),
        );
      }

      const liveWorker = createWorkerHandler();
      const liveEnv = {
        SHOPFOIL_DB: d1,
        SHOPIFY_API_KEY: TEST_API_KEY,
        SHOPIFY_API_SECRET: TEST_API_SECRET,
        SHOPIFY_APP_URL: WORKER_ORIGIN,
        SHOPFOIL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
      };

      const corruptUninstBody = Buffer.from(JSON.stringify({ myshopify_domain: corruptUninstShop }), "utf8");
      const corruptUninstRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/webhooks/app/uninstalled`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Shop-Domain": corruptUninstShop,
            "X-Shopify-Hmac-Sha256": signWebhookHmac(corruptUninstBody, TEST_API_SECRET),
          },
          body: corruptUninstBody,
        }),
        liveEnv,
      );
      assert.equal(corruptUninstRes.status, 200);
      const clearedCorruptShop = await encStore.getShop(corruptUninstShop);
      assert.equal(clearedCorruptShop.accessToken, null);
      assert.ok(clearedCorruptShop.uninstalledAt);

      const corruptRedactBody = Buffer.from(
        JSON.stringify({ shop_domain: corruptRedactShop, shop_id: 909 }),
        "utf8",
      );
      const corruptRedactRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/webhooks/shop/redact`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Shop-Domain": corruptRedactShop,
            "X-Shopify-Hmac-Sha256": signWebhookHmac(corruptRedactBody, TEST_API_SECRET),
          },
          body: corruptRedactBody,
        }),
        liveEnv,
      );
      assert.equal(corruptRedactRes.status, 200);
      assert.equal(await encStore.getShop(corruptRedactShop), null);

      // (e) getOrCreateSigningKeys auto-encrypts legacy plaintext privateKeyPem to enc:v1: in D1
      const upgradeDb = createMockD1Binding();
      try {
        const legacyKeys = generateSigningKeyPair();
        upgradeDb.rawRun(
          "INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)",
          "signing_keys",
          JSON.stringify(legacyKeys),
          new Date().toISOString(),
        );
        const upgradeStore = createD1Store(upgradeDb, { encryptionKey: TEST_ENCRYPTION_KEY });
        const loaded1 = await upgradeStore.getOrCreateSigningKeys(generateSigningKeyPair);
        assert.equal(loaded1.keyId, legacyKeys.keyId);
        assert.equal(loaded1.privateKeyPem, legacyKeys.privateKeyPem);

        const rawUpgraded = upgradeDb.rawGet("SELECT value_json FROM kv_meta WHERE key = 'signing_keys'");
        assert.match(rawUpgraded.value_json, /enc:v1:/);
        assert.equal(
          rawUpgraded.value_json.includes("BEGIN PRIVATE KEY"),
          false,
          "Legacy plaintext privateKeyPem must be auto-encrypted to enc:v1: in D1",
        );

        const loaded2 = await upgradeStore.getOrCreateSigningKeys(generateSigningKeyPair);
        assert.equal(loaded2.keyId, legacyKeys.keyId);
        assert.equal(loaded2.privateKeyPem, legacyKeys.privateKeyPem);
      } finally {
        upgradeDb.close();
      }

      // (f) Live-mode Worker fails closed (500) without SHOPFOIL_ENCRYPTION_KEY and hides raw internal errors on 500
      const noKeyEnv = {
        SHOPFOIL_DB: d1,
        SHOPIFY_API_KEY: TEST_API_KEY,
        SHOPIFY_API_SECRET: TEST_API_SECRET,
        SHOPIFY_APP_URL: WORKER_ORIGIN,
      };
      const noKeyRes = await liveWorker.fetch(new Request(`${WORKER_ORIGIN}/api/overview`), noKeyEnv);
      assert.equal(noKeyRes.status, 500);
      const noKeyBody = await noKeyRes.json();
      assert.equal(noKeyBody.ok, false);
      assert.match(noKeyBody.error, /SHOPFOIL_ENCRYPTION_KEY/);

      const brokenDb = {
        prepare() {
          throw new Error("SENSITIVE_INTERNAL_D1_DETAIL_DO_NOT_LEAK");
        },
      };
      const leakyRes = await liveWorker.fetch(
        new Request(`${WORKER_ORIGIN}/api/overview`, {
          headers: { Authorization: `Bearer ${makeAppBridgeJwt("leak-test.myshopify.com")}` },
        }),
        { ...liveEnv, SHOPFOIL_DB: brokenDb },
      );
      assert.equal(leakyRes.status, 500);
      const leakyText = await leakyRes.text();
      const leakyJson = JSON.parse(leakyText);
      assert.equal(leakyJson.ok, false);
      assert.equal(leakyJson.error, "Internal server error");
      assert.equal(leakyText.includes("SENSITIVE_INTERNAL_D1_DETAIL_DO_NOT_LEAK"), false);

      // (g) consumeOAuthState is atomic single-use
      await encStore.putOAuthState("atomic_nonce_42", { shop: "atomic-shop.myshopify.com" });
      const [c1, c2] = await Promise.all([
        encStore.consumeOAuthState("atomic_nonce_42"),
        encStore.consumeOAuthState("atomic_nonce_42"),
      ]);
      const nonNullConsumed = [c1, c2].filter(Boolean);
      assert.equal(nonNullConsumed.length, 1, "Exactly one caller may consume a single-use OAuth state nonce");
      assert.equal(nonNullConsumed[0].shop, "atomic-shop.myshopify.com");
      assert.equal(await encStore.consumeOAuthState("atomic_nonce_42"), null);

      // (h) Public compliance pages (/privacy, /support, /terms) enforce nosniff and strict CSP
      for (const pubPath of ["/privacy", "/support", "/terms"]) {
        const pubRes = await liveWorker.fetch(new Request(`${WORKER_ORIGIN}${pubPath}`), liveEnv);
        assert.equal(pubRes.status, 200);
        assert.equal(pubRes.headers.get("x-content-type-options"), "nosniff");
        const pubCsp = pubRes.headers.get("content-security-policy") || "";
        assert.match(pubCsp, /frame-ancestors 'none'/);
        assert.match(pubCsp, /default-src 'none'/);
      }
    } finally {
      d1.close();
    }
  });
});
