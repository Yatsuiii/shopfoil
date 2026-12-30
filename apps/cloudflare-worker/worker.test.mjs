import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { generateSigningKeyPair, verifyReceipt } from "../../packages/core/index.mjs";
import { REQUIRED_SCOPES, SHOPIFY_API_VERSION } from "../../packages/shopify-graphql/index.mjs";
import { createD1Store } from "./d1-store.mjs";
import worker, { createWorkerHandler } from "./worker.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
const WORKER_ORIGIN = "https://shopfoil.battyrises.workers.dev";
const TEST_API_KEY = "shp_worker_client_key_12345";
const TEST_API_SECRET = "shpss_worker_secret_abcdef0123456789";

/**
 * Create a realistic Cloudflare D1 binding backed by in-memory SQLite (node:sqlite)
 * initialized with apps/cloudflare-worker/schema.sql.
 */
function createMockD1Binding() {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA_SQL);

  function makePrepared(sql, params = []) {
    return {
      sql,
      params,
      bind(...nextParams) {
        return makePrepared(sql, nextParams);
      },
      async first(colName) {
        const stmt = db.prepare(sql);
        const row = stmt.get(...params);
        if (!row) {
          return null;
        }
        return colName ? (row[colName] ?? null) : row;
      },
      async all() {
        const stmt = db.prepare(sql);
        const rows = stmt.all(...params);
        return { results: rows, success: true, meta: { rows_read: rows.length } };
      },
      async run() {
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
      db.exec(sql);
      return { count: 1, duration: 0 };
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

      const d1Store = createD1Store(d1);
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
    };

    try {
      // Public legal/support pages work unauthenticated even without D1 binding
      for (const [pagePath, expectedRe] of [
        ["/privacy", /350 Sansome St/],
        ["/support", /support@agentreceipts\.tech/],
        ["/terms", /Shopify Managed Pricing/],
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

      const d1Store = createD1Store(d1);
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
});
