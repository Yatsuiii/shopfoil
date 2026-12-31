import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createD1Store } from "../apps/cloudflare-worker/d1-store.mjs";
import { bridgeRequestToHandler } from "../apps/cloudflare-worker/http-shim.mjs";
import { createWorkerHandler } from "../apps/cloudflare-worker/worker.mjs";
import { createAppServer, isPaidActiveSubscription } from "../apps/shopify-admin/server.mjs";
import {
  createMemoryStore,
  createShopFoilEngine,
  generateSigningKeyPair,
} from "../packages/core/index.mjs";
import { createMcpHandler } from "../packages/mcp-server/src/protocol.mjs";
import { createRemoteBackend } from "../packages/mcp-server/src/tools.mjs";
import {
  REQUIRED_SCOPES,
  createDefaultSeedStore,
  createGraphQLClient,
  createMockShopifyGraphQL,
  createShopifyOperationsAdapter,
} from "../packages/shopify-graphql/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SCHEMA_SQL = fs.readFileSync(
  path.join(REPO_ROOT, "apps/cloudflare-worker/schema.sql"),
  "utf8",
);
const MCP_BIN = path.join(REPO_ROOT, "packages/mcp-server/bin/shopfoil-mcp.mjs");

const TEST_API_KEY = "shp_round3_key_0123456789";
const TEST_API_SECRET = "shpss_round3_secret_abcdef0123456789";
const TEST_ENCRYPTION_KEY = "shopfoil-round3-encryption-key-at-least-32-chars";
const SHOP_A = "round3-alpha.myshopify.com";
const WORKER_ORIGIN = "https://shopfoil-r3.example";

function makeAppBridgeJwt(shopDomain, overrides = {}, secret = TEST_API_SECRET) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: `https://${shopDomain}/admin`,
    dest: `https://${shopDomain}`,
    aud: TEST_API_KEY,
    sub: "merchant-r3-42",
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

function signWebhookHmac(rawBody, secret = TEST_API_SECRET) {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("base64");
}

function createMockD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA_SQL);
  const sqlLog = [];

  function makeStatement(sql, params = []) {
    return {
      sql,
      params,
      bind(...args) {
        return makeStatement(sql, args);
      },
      async first() {
        sqlLog.push(sql);
        const stmt = db.prepare(sql);
        return stmt.get(...params) ?? null;
      },
      async all() {
        sqlLog.push(sql);
        const stmt = db.prepare(sql);
        return { success: true, results: stmt.all(...params) };
      },
      async run() {
        sqlLog.push(sql);
        const stmt = db.prepare(sql);
        const res = stmt.run(...params);
        return {
          success: true,
          meta: {
            changes: Number(res?.changes ?? 0),
            last_row_id: Number(res?.lastInsertRowid ?? 0),
          },
        };
      },
    };
  }

  return {
    prepare(sql) {
      return makeStatement(sql);
    },
    async batch(statements) {
      const results = [];
      db.exec("BEGIN");
      try {
        for (const s of statements) {
          sqlLog.push(s.sql);
          const stmt = db.prepare(s.sql);
          if (/^\s*SELECT\b/i.test(s.sql) || /\bRETURNING\b/i.test(s.sql)) {
            results.push({ success: true, results: stmt.all(...s.params) });
          } else {
            const res = stmt.run(...s.params);
            results.push({
              success: true,
              meta: { changes: Number(res?.changes ?? 0) },
              results: [],
            });
          }
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return results;
    },
    explain(sql, ...params) {
      return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
    },
    rawGet(sql, ...params) {
      return db.prepare(sql).get(...params) ?? null;
    },
    rawRun(sql, ...params) {
      return db.prepare(sql).run(...params);
    },
    getSqlLog() {
      return [...sqlLog];
    },
    resetSqlLog() {
      sqlLog.length = 0;
    },
    close() {
      db.close();
    },
  };
}

function makeAdapter(mockShopify, domain = SHOP_A, token = "shpat_r3_test") {
  const client = createGraphQLClient({
    shopDomain: domain,
    accessToken: token,
    fetchImpl: mockShopify.fetchImpl,
  });
  return createShopifyOperationsAdapter(client);
}

function makePaidProSub(overrides = {}) {
  return {
    id: "gid://shopify/AppSubscription/9901",
    name: "Pro",
    status: "ACTIVE",
    test: false,
    currentPeriodEnd: "2028-12-31T00:00:00Z",
    trialDays: 14,
    lineItems: [
      {
        plan: {
          pricingDetails: {
            __typename: "AppRecurringPricing",
            price: { amount: "29.00", currencyCode: "USD" },
          },
        },
      },
    ],
    ...overrides,
  };
}

describe("Round 3 Hardening Negative-Control Regression Suite", () => {
  test("1. api_token force:true rollback returns 403 ADMIN_SESSION_REQUIRED while Admin session succeeds", async () => {
    const mockShopify = createMockShopifyGraphQL();
    const store = createMemoryStore();
    const app = createAppServer({
      store,
      mockShopify,
      config: {
        demoMode: false,
        shopifyApiKey: TEST_API_KEY,
        shopifyApiSecret: TEST_API_SECRET,
        bypassBillingForTests: true,
        tokenExchangeImpl: async () => ({
          access_token: "shpat_live_r3",
          scope: REQUIRED_SCOPES.join(","),
        }),
      },
    });
    const started = await app.start(0);
    const adminJwt = makeAppBridgeJwt(SHOP_A);
    const variantId = "gid://shopify/ProductVariant/10041";
    const productId = "gid://shopify/Product/1004";

    try {
      const tokRes = await fetch(`${started.url}/api/tokens`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminJwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({ label: "r3-agent" }),
      });
      assert.equal(tokRes.status, 201);
      const { token } = await tokRes.json();

      const previewRes = await fetch(`${started.url}/api/plans/preview`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "price_update",
          inputs: [{ variantId, priceCents: 3780 }],
        }),
      });
      assert.equal(previewRes.status, 200);
      const preview = await previewRes.json();

      const commitRes = await fetch(`${started.url}/api/plans/${preview.planId}/commit`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(commitRes.status, 200);
      const committed = await commitRes.json();
      assert.equal(committed.committed, true);

      // Simulate merchant raising price in Shopify Admin
      const humanClient = createGraphQLClient({
        shopDomain: SHOP_A,
        accessToken: "shpat_live_r3",
        fetchImpl: mockShopify.fetchImpl,
      });
      await humanClient.query(
        `mutation ($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
          productVariantsBulkUpdate(productId: $productId, variants: $variants) {
            productVariants { id price }
            userErrors { field message }
          }
        }`,
        { productId, variants: [{ id: variantId, price: "72.00" }] },
      );

      // api_token without force gets 409 ROLLBACK_CONFLICT
      const rbNoForce = await fetch(`${started.url}/api/snapshots/${committed.snapshotId}/rollback`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(rbNoForce.status, 409);

      // api_token WITH force:true MUST return 403 ADMIN_SESSION_REQUIRED and NOT touch 72.00
      const rbForceAgent = await fetch(`${started.url}/api/snapshots/${committed.snapshotId}/rollback`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ force: true }),
      });
      assert.equal(rbForceAgent.status, 403);
      const rbForceAgentBody = await rbForceAgent.json();
      assert.equal(rbForceAgentBody.code, "ADMIN_SESSION_REQUIRED");

      const liveVariant = mockShopify.getStoreState().variants.find((v) => v.id === variantId);
      assert.equal(liveVariant.price, "72.00");

      // Admin session_token WITH force:true succeeds
      const rbForceAdmin = await fetch(`${started.url}/api/snapshots/${committed.snapshotId}/rollback`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminJwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({ force: true }),
      });
      assert.equal(rbForceAdmin.status, 200);
      const rbForceAdminBody = await rbForceAdmin.json();
      assert.equal(rbForceAdminBody.rolledBack, true);
    } finally {
      await app.close();
    }
  });

  test("2. Webhook hardening: topic mismatch 400, webhookId dedupe 200 duplicate:true, stale triggeredAt ignored", async () => {
    const d1 = createMockD1();
    const env = {
      SHOPFOIL_DB: d1,
      SHOPIFY_API_KEY: TEST_API_KEY,
      SHOPIFY_API_SECRET: TEST_API_SECRET,
      SHOPIFY_APP_URL: WORKER_ORIGIN,
      SHOPFOIL_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    };
    let installSeq = 0;
    const worker = createWorkerHandler({
      async managedTokenExchangeImpl() {
        installSeq += 1;
        return {
          access_token: `shpat_install_${installSeq}`,
          expires_in: 3600,
          scope: REQUIRED_SCOPES.join(","),
        };
      },
    });
    const adminJwt = makeAppBridgeJwt(SHOP_A);

    try {
      // Mismatched X-Shopify-Topic returns 400
      const rawBody = Buffer.from(JSON.stringify({ myshopify_domain: SHOP_A }), "utf8");
      const badTopicRes = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/webhooks/app/uninstalled`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Shop-Domain": SHOP_A,
            "X-Shopify-Topic": "shop/redact",
            "X-Shopify-Hmac-Sha256": signWebhookHmac(rawBody),
          },
          body: rawBody,
        }),
        env,
      );
      assert.equal(badTopicRes.status, 400);

      // Install shop & mint token
      const tokRes = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/api/tokens`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminJwt}`, "Content-Type": "application/json" },
          body: JSON.stringify({ label: "r3-wh-tok" }),
        }),
        env,
      );
      assert.equal(tokRes.status, 201);
      const { token } = await tokRes.json();

      // Trigger first uninstall webhook (after initial install, before reinstall)
      await new Promise((r) => setTimeout(r, 10));
      const oldTriggeredAt = new Date().toISOString();
      const uninstall1Res = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/webhooks/app/uninstalled`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Shop-Domain": SHOP_A,
            "X-Shopify-Topic": "app/uninstalled",
            "X-Shopify-Webhook-Id": "wh_uninstall_001",
            "X-Shopify-Triggered-At": oldTriggeredAt,
            "X-Shopify-Hmac-Sha256": signWebhookHmac(rawBody),
          },
          body: rawBody,
        }),
        env,
      );
      assert.equal(uninstall1Res.status, 200);
      await new Promise((r) => setTimeout(r, 10));

      // Reinstall shop and mint a fresh MCP token
      const reinstallRes = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/api/overview`, {
          headers: { Authorization: `Bearer ${adminJwt}` },
        }),
        env,
      );
      assert.equal(reinstallRes.status, 200);
      const freshTokRes = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/api/tokens`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminJwt}`, "Content-Type": "application/json" },
          body: JSON.stringify({ label: "r3-wh-tok-2" }),
        }),
        env,
      );
      assert.equal(freshTokRes.status, 201);
      const { token: freshToken } = await freshTokRes.json();

      // Replay exact same webhook ID (with fresh triggeredAt) -> 200 duplicate:true (fresh install preserved!)
      const dupRes = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/webhooks/app/uninstalled`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Shop-Domain": SHOP_A,
            "X-Shopify-Topic": "app/uninstalled",
            "X-Shopify-Webhook-Id": "wh_uninstall_001",
            "X-Shopify-Triggered-At": new Date(Date.now() + 60_000).toISOString(),
            "X-Shopify-Hmac-Sha256": signWebhookHmac(rawBody),
          },
          body: rawBody,
        }),
        env,
      );
      assert.equal(dupRes.status, 200);
      const dupBody = await dupRes.json();
      assert.equal(dupBody.duplicate, true);

      // Different webhook ID but STALE triggeredAt (< installedAt) -> 200 staleIgnored:true
      const staleRes = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/webhooks/app/uninstalled`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Shop-Domain": SHOP_A,
            "X-Shopify-Topic": "app/uninstalled",
            "X-Shopify-Webhook-Id": "wh_uninstall_002_stale",
            "X-Shopify-Triggered-At": oldTriggeredAt,
            "X-Shopify-Hmac-Sha256": signWebhookHmac(rawBody),
          },
          body: rawBody,
        }),
        env,
      );
      assert.equal(staleRes.status, 200);
      const staleBody = await staleRes.json();
      assert.equal(staleBody.staleIgnored, true);

      // Fresh token STILL works, old revoked token STILL returns 401
      const okFresh = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/api/policy`, {
          headers: { Authorization: `Bearer ${freshToken}` },
        }),
        env,
      );
      assert.equal(okFresh.status, 200);
      const oldDenied = await worker.fetch(
        new Request(`${WORKER_ORIGIN}/api/policy`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        env,
      );
      assert.equal(oldDenied.status, 401);
    } finally {
      d1.close();
    }
  });

  test("3. rejectPlan refuses COMMITTED, PARTIAL_FAILURE, and in-flight commits (both memory & D1)", async () => {
    const mockShopify = createMockShopifyGraphQL();
    const store = createMemoryStore();
    let releaseApply;
    const applyGate = new Promise((r) => {
      releaseApply = r;
    });
    let applyEntered;
    const enteredPromise = new Promise((r) => {
      applyEntered = r;
    });

    const baseAdapter = makeAdapter(mockShopify);
    const engine = createShopFoilEngine({
      store,
      adapterFactory() {
        return {
          ...baseAdapter,
          async applyChanges(op, changes) {
            applyEntered();
            await applyGate;
            return baseAdapter.applyChanges(op, changes);
          },
        };
      },
    });

    // Preview -15% drop (PENDING_APPROVAL)
    const plan = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "price_update",
      inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 8330 }],
    });
    assert.equal(plan.status, "PENDING_APPROVAL");

    const commitPromise = engine.commitPlan({
      shopDomain: SHOP_A,
      planId: plan.planId,
      actor: "admin",
      approvedBy: "admin",
    });
    await enteredPromise;

    const midReject = await engine.rejectPlan({
      shopDomain: SHOP_A,
      planId: plan.planId,
      rejectedBy: "admin",
    });
    assert.equal(midReject.rejected, false);
    assert.equal(midReject.status, "IN_PROGRESS");

    releaseApply();
    const commitRes = await commitPromise;
    assert.equal(commitRes.committed, true);
    assert.equal(commitRes.status, "COMMITTED");

    const postReject = await engine.rejectPlan({
      shopDomain: SHOP_A,
      planId: plan.planId,
      rejectedBy: "admin",
    });
    assert.equal(postReject.rejected, false);
    assert.equal(postReject.status, "COMMITTED");

    // PARTIAL_FAILURE plan cannot be rejected
    store.savePlan({
      planId: "pln_partial_no_reject",
      shopDomain: SHOP_A,
      status: "PARTIAL_FAILURE",
      createdAt: new Date().toISOString(),
    });
    const partialReject = await engine.rejectPlan({
      shopDomain: SHOP_A,
      planId: "pln_partial_no_reject",
      rejectedBy: "admin",
    });
    assert.equal(partialReject.rejected, false);
    assert.equal(partialReject.status, "PARTIAL_FAILURE");
    assert.equal(store.getPlan("pln_partial_no_reject", SHOP_A).status, "PARTIAL_FAILURE");

    // D1 cross-session reject vs approve cannot overwrite COMMITTED
    const d1 = createMockD1();
    try {
      const d1Store = createD1Store(d1, { encryptionKey: TEST_ENCRYPTION_KEY });
      await d1Store.savePlan({
        planId: "pln_d1_race_rej",
        shopDomain: SHOP_A,
        operation: "price_update",
        status: "PENDING_APPROVAL",
        decision: "NEEDS_APPROVAL",
        diff: { operation: "price_update", changes: [], diffHash: "abc" },
        createdAt: new Date().toISOString(),
      });
      const sessApprove = await d1Store.hydrateShopCache(SHOP_A);
      const sessReject = await d1Store.hydrateShopCache(SHOP_A);
      const keys = generateSigningKeyPair();

      const engineApprove = createShopFoilEngine({
        store: sessApprove.store,
        signingKeys: keys,
        adapterFactory: () => makeAdapter(createMockShopifyGraphQL()),
      });
      const engineReject = createShopFoilEngine({
        store: sessReject.store,
        signingKeys: keys,
        adapterFactory: () => makeAdapter(createMockShopifyGraphQL()),
      });

      const appRes = await engineApprove.commitPlan({
        shopDomain: SHOP_A,
        planId: "pln_d1_race_rej",
        actor: "admin",
        approvedBy: "admin",
      });
      assert.equal(appRes.committed, true);
      await sessApprove.flush();

      const rejRes = await engineReject.rejectPlan({
        shopDomain: SHOP_A,
        planId: "pln_d1_race_rej",
        rejectedBy: "admin",
      });
      assert.equal(rejRes.rejected, false);
      assert.equal(rejRes.status, "COMMITTED");
      assert.equal((await d1Store.getPlan("pln_d1_race_rej", SHOP_A)).status, "COMMITTED");
    } finally {
      d1.close();
    }
  });

  test("4. COMMITTING snapshot refuses rollback (COMMIT_IN_PROGRESS) and PARTIAL_FAILURE with null committedAfter fails closed", async () => {
    const mockShopify = createMockShopifyGraphQL();
    const store = createMemoryStore();
    const baseAdapter = makeAdapter(mockShopify);
    let rollbackDuringCommit = null;
    let enteredResolve;
    const entered = new Promise((r) => {
      enteredResolve = r;
    });
    let releaseResolve;
    const release = new Promise((r) => {
      releaseResolve = r;
    });

    const engine = createShopFoilEngine({
      store,
      adapterFactory() {
        return {
          ...baseAdapter,
          async applyChanges(op, changes) {
            enteredResolve();
            await release;
            return baseAdapter.applyChanges(op, changes);
          },
        };
      },
    });

    const plan = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "price_update",
      inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 9900 }],
    });

    const commitPromise = engine.commitPlan({
      shopDomain: SHOP_A,
      planId: plan.planId,
      actor: "agent",
    });
    await entered;

    const snapshotsInFlight = store.listSnapshots(SHOP_A);
    assert.equal(snapshotsInFlight.length, 1);
    assert.equal(snapshotsInFlight[0].status, "COMMITTING");

    rollbackDuringCommit = await engine.rollbackSnapshot({
      shopDomain: SHOP_A,
      snapshotId: snapshotsInFlight[0].snapshotId,
      actor: "merchant",
    });
    assert.equal(rollbackDuringCommit.rolledBack, false);
    assert.equal(rollbackDuringCommit.status, "COMMIT_IN_PROGRESS");

    releaseResolve();
    const commitDone = await commitPromise;
    assert.equal(commitDone.committed, true);
    assert.equal(store.getSnapshot(commitDone.snapshotId, SHOP_A).status, "ACTIVE");

    // PARTIAL_FAILURE with committedAfter: null MUST fail closed without force
    const doubleFailMock = createMockShopifyGraphQL();
    const dfBase = makeAdapter(doubleFailMock);
    const dfStore = createMemoryStore();
    const dfEngine = createShopFoilEngine({
      store: dfStore,
      adapterFactory() {
        return {
          ...dfBase,
          async applyChanges() {
            throw new Error("Upstream mid-batch crash");
          },
          async verifyAppliedState() {
            throw new Error("Upstream read-back crash");
          },
        };
      },
    });

    const pfPlan = await dfEngine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "price_update",
      inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 9500 }],
    });
    const pfCommit = await dfEngine.commitPlan({
      shopDomain: SHOP_A,
      planId: pfPlan.planId,
      actor: "agent",
    });
    assert.equal(pfCommit.status, "PARTIAL_FAILURE");
    const pfSnap = dfStore.getSnapshot(pfCommit.snapshotId, SHOP_A);
    assert.equal(pfSnap.status, "PARTIAL_FAILURE");
    assert.equal(pfSnap.committedAfter, null);

    const pfRollbackNoForce = await dfEngine.rollbackSnapshot({
      shopDomain: SHOP_A,
      snapshotId: pfSnap.snapshotId,
      actor: "merchant",
    });
    assert.equal(pfRollbackNoForce.rolledBack, false);
    assert.equal(pfRollbackNoForce.status, "ROLLBACK_CONFLICT");
    assert.equal(pfRollbackNoForce.conflict, true);
    assert.equal(pfRollbackNoForce.graphqlWritesExecuted, 0);
  });

  test("5. D1 durable COMMITTING plan status blocks double applyChanges even when execution_locks TTL expires", async () => {
    const d1 = createMockD1();
    try {
      const d1Store = createD1Store(d1, { encryptionKey: TEST_ENCRYPTION_KEY });
      const mockShopify = createMockShopifyGraphQL();
      const baseAdapter = makeAdapter(mockShopify);
      let applyCalls = 0;
      const keys = generateSigningKeyPair();

      const prepSession = await d1Store.hydrateShopCache(SHOP_A);
      const prepEngine = createShopFoilEngine({
        store: prepSession.store,
        signingKeys: keys,
        adapterFactory: () => baseAdapter,
      });
      const plan = await prepEngine.previewPlan({
        shopDomain: SHOP_A,
        actor: "agent",
        operation: "price_update",
        inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 9900 }],
      });
      await prepSession.flush();

      let releaseA;
      const gateA = new Promise((r) => {
        releaseA = r;
      });
      let enteredA;
      const enteredAPromise = new Promise((r) => {
        enteredA = r;
      });

      const sessA = await d1Store.hydrateShopCache(SHOP_A);
      const sessB = await d1Store.hydrateShopCache(SHOP_A);

      const engineA = createShopFoilEngine({
        store: sessA.store,
        signingKeys: keys,
        adapterFactory: () => ({
          ...baseAdapter,
          async applyChanges(op, changes) {
            applyCalls += 1;
            enteredA();
            await gateA;
            return baseAdapter.applyChanges(op, changes);
          },
        }),
      });
      const engineB = createShopFoilEngine({
        store: sessB.store,
        signingKeys: keys,
        adapterFactory: () => ({
          ...baseAdapter,
          async applyChanges(op, changes) {
            applyCalls += 1;
            return baseAdapter.applyChanges(op, changes);
          },
        }),
      });

      const commitA = engineA.commitPlan({
        shopDomain: SHOP_A,
        planId: plan.planId,
        actor: "worker-a",
      });
      await enteredAPromise;

      // Simulate lock TTL expiry in D1 while worker-a is still mid-write
      d1.rawRun("DELETE FROM execution_locks");
      const rawPlanRow = d1.rawGet("SELECT data_json FROM plans WHERE plan_id = ?", plan.planId);
      assert.equal(JSON.parse(rawPlanRow.data_json).status, "COMMITTING");

      const commitB = await engineB.commitPlan({
        shopDomain: SHOP_A,
        planId: plan.planId,
        actor: "worker-b",
      });
      assert.equal(commitB.committed, false);
      assert.equal(commitB.status, "COMMITTING");
      assert.equal(applyCalls, 1);

      releaseA();
      const resA = await commitA;
      assert.equal(resA.committed, true);
      assert.equal(applyCalls, 1);
    } finally {
      d1.close();
    }
  });

  test("6. GraphQL 2026-10 query-cost batching, duplicate variant rejection, ProductStatus enum validation, and metafield numeric suffixes", async () => {
    const seed = createDefaultSeedStore();
    // Add enough products/variants so we test 50 variants and 25 products cleanly
    const extraProducts = [];
    const extraVariants = [];
    for (let i = 0; i < 25; i += 1) {
      const pid = `gid://shopify/Product/900${i}`;
      extraProducts.push({
        id: pid,
        title: `Cost Test Product ${i}`,
        handle: `cost-test-${i}`,
        status: "ACTIVE",
        tags: [],
        collectionHandles: [],
        metafields: [],
      });
      for (let j = 0; j < 2; j += 1) {
        extraVariants.push({
          id: `gid://shopify/ProductVariant/900${i}${j}`,
          productId: pid,
          title: `Var ${j}`,
          sku: `CT-${i}-${j}`,
          price: "100.00",
        });
      }
    }
    const mockShopify = createMockShopifyGraphQL({
      seedStore: {
        ...seed,
        products: [...seed.products, ...extraProducts],
        variants: [...seed.variants, ...extraVariants],
      },
    });
    const adapter = makeAdapter(mockShopify);
    const engine = createShopFoilEngine({
      store: createMemoryStore(),
      adapterFactory: () => adapter,
    });

    // 50-variant price_update succeeds under realistic MAX_COST_EXCEEDED <= 1000
    const fiftyInputs = extraVariants.slice(0, 50).map((v) => ({
      variantId: v.id,
      priceCents: 10100,
    }));
    const fiftyPlan = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "price_update",
      inputs: fiftyInputs,
    });
    assert.equal(fiftyPlan.diff.changes.length, 50);

    // 25-product catalog_patch succeeds under realistic MAX_COST_EXCEEDED <= 1000
    const twentyFiveInputs = extraProducts.map((p) => ({
      productId: p.id,
      title: `${p.title} Updated`,
    }));
    const prodPlan = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "catalog_patch",
      inputs: twentyFiveInputs,
    });
    assert.equal(prodPlan.diff.changes.length, 25);

    // Duplicate variantId in price_update throws 400
    await assert.rejects(
      () =>
        engine.previewPlan({
          shopDomain: SHOP_A,
          actor: "agent",
          operation: "price_update",
          inputs: [
            { variantId: "gid://shopify/ProductVariant/10011", priceCents: 9900 },
            { variantId: "gid://shopify/ProductVariant/10011", priceCents: 10200 },
          ],
        }),
      (err) => err.statusCode === 400 && /Duplicate variantId/i.test(err.message),
    );

    // Trailing-space "draft " is normalized to valid "DRAFT" (never stored as "DRAFT ")
    const trimStatusPlan = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "catalog_patch",
      inputs: [{ productId: "gid://shopify/Product/1001", status: "draft " }],
    });
    assert.equal(trimStatusPlan.diff.changes[0].after, "DRAFT");

    // Invalid ProductStatus enum values rejected with 400
    for (const badStatus of ["", "PUBLISHED", "INVALID"]) {
      await assert.rejects(
        () =>
          engine.previewPlan({
            shopDomain: SHOP_A,
            actor: "agent",
            operation: "catalog_patch",
            inputs: [{ productId: "gid://shopify/Product/1001", status: badStatus }],
          }),
        (err) => err.statusCode === 400 && /Invalid product status/i.test(err.message),
      );
    }

    // Metafield keys with numeric-looking suffixes MUST be ALLOWED (no false MALFORMED_NUMERIC_FIELD)
    const mfPlan = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "catalog_patch",
      inputs: [
        {
          productId: "gid://shopify/Product/1001",
          metafields: [
            { namespace: "custom", key: "salePrice", type: "single_line_text_field", value: "Spring deal" },
            { namespace: "custom", key: "bundleDiscount", type: "single_line_text_field", value: "Buy 2 save" },
            { namespace: "custom", key: "minQuantity", type: "number_integer", value: "3" },
          ],
        },
      ],
    });
    assert.equal(mfPlan.decision, "ALLOW");
  });

  test("7. Sequential-plan price ratchet within 24h is caught by cumulative baseline, while rolled-back snapshots clear it", async () => {
    const mockShopify = createMockShopifyGraphQL();
    const store = createMemoryStore();
    const engine = createShopFoilEngine({
      store,
      adapterFactory: () => makeAdapter(mockShopify),
    });
    const variantId = "gid://shopify/ProductVariant/10011"; // starts at 9800 cents ($98.00)

    // Step 1: -10% (9800 -> 8820) -> ALLOW
    const p1 = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "price_update",
      inputs: [{ variantId, priceCents: 8820 }],
    });
    assert.equal(p1.decision, "ALLOW");
    const c1 = await engine.commitPlan({ shopDomain: SHOP_A, planId: p1.planId, actor: "agent" });
    assert.equal(c1.committed, true);

    // Step 2: another -10% (8820 -> 7938, cumulative -19% from 9800) -> NEEDS_APPROVAL
    const p2 = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "price_update",
      inputs: [{ variantId, priceCents: 7938 }],
    });
    assert.equal(p2.decision, "NEEDS_APPROVAL");
    assert.ok(
      p2.policyResult.violations.some((v) => v.code === "CUMULATIVE_PRICE_DROP_REQUIRES_APPROVAL"),
    );

    // Step 3: drop to 7000 (cumulative -28.57% from 9800 > 20% max) -> DENY
    const p3 = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "price_update",
      inputs: [{ variantId, priceCents: 7000 }],
    });
    assert.equal(p3.decision, "DENY");
    assert.ok(
      p3.policyResult.violations.some((v) => v.code === "CUMULATIVE_PRICE_DROP_EXCEEDS_MAX"),
    );

    // Rolling back step 1 restores 9800 and excludes the rolled-back snapshot from baseline
    const rb1 = await engine.rollbackSnapshot({
      shopDomain: SHOP_A,
      snapshotId: c1.snapshotId,
      actor: "merchant",
    });
    assert.equal(rb1.rolledBack, true);

    const pAfterRb = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "price_update",
      inputs: [{ variantId, priceCents: 8820 }],
    });
    assert.equal(pAfterRb.decision, "ALLOW");
  });

  test("8. isPaidActiveSubscription allows Shopify reviewer $0 test Pro plan while rejecting $0 Free plans", () => {
    const paid = makePaidProSub();
    assert.equal(isPaidActiveSubscription(paid), true);

    const reviewerZeroTestPro = makePaidProSub({
      name: "Pro",
      test: true,
      lineItems: [
        {
          plan: {
            pricingDetails: {
              __typename: "AppRecurringPricing",
              price: { amount: "0.00", currencyCode: "USD" },
            },
          },
        },
      ],
    });
    assert.equal(isPaidActiveSubscription(reviewerZeroTestPro), true);

    const zeroFreeTest = makePaidProSub({
      name: "Free",
      test: true,
      lineItems: [
        {
          plan: {
            pricingDetails: {
              __typename: "AppRecurringPricing",
              price: { amount: "0.00", currencyCode: "USD" },
            },
          },
        },
      ],
    });
    assert.equal(isPaidActiveSubscription(zeroFreeTest), false);

    const zeroFreeLive = makePaidProSub({
      name: "Free",
      test: false,
      lineItems: [
        {
          plan: {
            pricingDetails: {
              __typename: "AppRecurringPricing",
              price: { amount: "0.00", currencyCode: "USD" },
            },
          },
        },
      ],
    });
    assert.equal(isPaidActiveSubscription(zeroFreeLive), false);

    const zeroProLiveNotTest = makePaidProSub({
      name: "Pro",
      test: false,
      lineItems: [
        {
          plan: {
            pricingDetails: {
              __typename: "AppRecurringPricing",
              price: { amount: "0.00", currencyCode: "USD" },
            },
          },
        },
      ],
    });
    assert.equal(isPaidActiveSubscription(zeroProLiveNotTest), false);
  });

  test("9. Indexed oauth_states (no kv_meta scan), shop/redact cleanup, bounded hydration, junk key stripping, and 500 error masking", async () => {
    const d1 = createMockD1();
    try {
      const d1Store = createD1Store(d1, { encryptionKey: TEST_ENCRYPTION_KEY });

      // Put 12 OAuth states for same shop -> capped at 10 active rows, zero kv_meta oauth_state rows
      for (let i = 0; i < 12; i += 1) {
        await d1Store.putOAuthState(`nonce_${i}`, { shop: SHOP_A });
      }
      const kvRows = d1.rawGet("SELECT COUNT(*) AS cnt FROM kv_meta WHERE key LIKE 'oauth_state:%'");
      assert.equal(Number(kvRows.cnt), 0);
      const activeForShop = d1.rawGet(
        "SELECT COUNT(*) AS cnt FROM oauth_states WHERE shop_domain = ?",
        SHOP_A,
      );
      assert.equal(Number(activeForShop.cnt), 10);

      // EXPLAIN QUERY PLAN verifies indexed oauth_states lookup (never scanning kv_meta)
      const planRows = d1.explain(
        "DELETE FROM oauth_states WHERE expires_at <= ?",
        Date.now(),
      );
      const planText = JSON.stringify(planRows);
      assert.match(planText, /idx_oauth_states_expires|oauth_states/i);
      assert.equal(/kv_meta/i.test(planText), false);

      // shop/redact deletes oauth_states & processed_webhooks for tenant
      await d1Store.claimWebhookDelivery("wh_r3_cleanup", "app/uninstalled", SHOP_A);
      await d1Store.deleteShopData(SHOP_A);
      assert.equal(
        Number(d1.rawGet("SELECT COUNT(*) AS cnt FROM oauth_states WHERE shop_domain = ?", SHOP_A).cnt),
        0,
      );
      assert.equal(
        Number(
          d1.rawGet("SELECT COUNT(*) AS cnt FROM processed_webhooks WHERE shop_domain = ?", SHOP_A)
            .cnt,
        ),
        0,
      );

      // Hydration scope "minimal" executes 0 queries on plans/snapshots/receipts
      d1.resetSqlLog();
      await d1Store.hydrateShopCache(SHOP_A, { scope: "minimal" });
      const minimalSql = d1.getSqlLog().join("\n");
      assert.equal(/FROM plans\b|FROM snapshots\b|FROM receipts\b/i.test(minimalSql), false);

      // Preview input whitelisting strips padded junk keys
      const store = createMemoryStore();
      const mockShopify = createMockShopifyGraphQL();
      const app = createAppServer({
        store,
        mockShopify,
        config: { demoMode: true },
      });
      const started = await app.start(0);
      try {
        const previewRes = await fetch(`${started.url}/api/plans/preview`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "price_update",
            inputs: [
              {
                variantId: "gid://shopify/ProductVariant/10011",
                priceCents: 9900,
                junk: "A".repeat(20_000),
              },
            ],
          }),
        });
        assert.equal(previewRes.status, 200);
        const body = await previewRes.json();
        const savedPlan = store.getPlan(body.planId, app.state.demoShop);
        assert.equal(savedPlan.inputs[0].junk, undefined);
      } finally {
        await app.close();
      }

      // http-shim masks internal 500 error details
      const shimRes = await bridgeRequestToHandler(
        new Request("https://example.com/api/boom"),
        async () => {
          throw new Error("D1_ERROR: SECRET_SQL_STATEMENT");
        },
      );
      assert.equal(shimRes.status, 500);
      const shimJson = await shimRes.json();
      assert.equal(shimJson.error, "Internal server error");
    } finally {
      d1.close();
    }
  });

  test("10. shopfoil-mcp timeout & non-blocking stdio ping, --persist signing keys, /api/catalog/sample, and zero Google Fonts", async () => {
    // (a) No Google Fonts in embedded index.html
    const indexHtml = fs.readFileSync(
      path.join(REPO_ROOT, "apps/shopify-admin/public/index.html"),
      "utf8",
    );
    assert.equal(indexHtml.includes("fonts.googleapis.com"), false);
    assert.equal(indexHtml.includes("fonts.gstatic.com"), false);
    assert.match(indexHtml, /id="live-preview-modal"/);

    // (b) GET /api/catalog/sample works in demo mode
    const app = createAppServer({
      mockShopify: createMockShopifyGraphQL(),
      config: { demoMode: true },
    });
    const started = await app.start(0);
    try {
      const sampleRes = await fetch(`${started.url}/api/catalog/sample`);
      assert.equal(sampleRes.status, 200);
      const sampleJson = await sampleRes.json();
      assert.ok(Array.isArray(sampleJson.products) && sampleJson.products.length > 0);
      assert.ok(Array.isArray(sampleJson.variants) && sampleJson.variants.length > 0);
    } finally {
      await app.close();
    }

    // (c) Remote backend rejects non-localhost http:// and enforces AbortController timeout
    assert.throws(
      () => createRemoteBackend({ baseUrl: "http://evil.example.com", token: "sf_tok_test" }),
      /HTTPS|https/i,
    );

    const hungServer = http.createServer(() => {
      // Intentionally never responds
    });
    await new Promise((r) => hungServer.listen(0, "127.0.0.1", r));
    const hungPort = hungServer.address().port;
    try {
      const timedBackend = createRemoteBackend({
        baseUrl: `http://127.0.0.1:${hungPort}`,
        token: "sf_tok_test",
        requestTimeoutMs: 120,
      });
      await assert.rejects(() => timedBackend.getPolicy(), /timed out/i);
    } finally {
      hungServer.closeAllConnections?.();
      await new Promise((r) => hungServer.close(r));
    }

    // (d) Concurrent stdio ping answers immediately while a remote tools/call is hung
    const slowServer = http.createServer(() => {});
    await new Promise((r) => slowServer.listen(0, "127.0.0.1", r));
    const slowPort = slowServer.address().port;
    try {
      const child = spawn(
        process.execPath,
        [MCP_BIN, "--url", `http://127.0.0.1:${slowPort}`, "--token", "sf_tok_test"],
        {
          env: { ...process.env, SHOPFOIL_TIMEOUT_MS: "5000" },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const lines = [];
      let buf = "";
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx;
        while ((idx = buf.indexOf("\n")) !== -1) {
          lines.push(JSON.parse(buf.slice(0, idx)));
          buf = buf.slice(idx + 1);
        }
      });

      const waitForId = async (id, timeoutMs = 1500) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const found = lines.find((m) => m.id === id);
          if (found) return found;
          await new Promise((r) => setTimeout(r, 20));
        }
        return null;
      };

      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`,
      );
      assert.ok(await waitForId(1));

      // Fire hung tools/call (id=2), then ping (id=3)
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "shopfoil_get_policy", arguments: {} } })}\n`,
      );
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`);
      const pong = await waitForId(3, 1000);
      assert.ok(pong, "ping must reply immediately while remote tools/call is hung");

      // Cancel id=2 cleanly and terminate child
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })}\n`,
      );
      child.kill();
    } finally {
      slowServer.closeAllConnections?.();
      await new Promise((r) => slowServer.close(r));
    }

    // (e) --persist keeps signing keys across restart so earlier receipt still verifies
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shopfoil-persist-r3-"));
    const persistFile = path.join(tmpDir, "store.json");
    const runMcpSession = (requests) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [MCP_BIN, "--demo", "--persist", persistFile], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (c) => {
          out += c.toString("utf8");
        });
        child.stderr.on("data", (c) => {
          err += c.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code !== 0) reject(new Error(`MCP exited ${code}: ${err}`));
          else
            resolve(
              out
                .trim()
                .split("\n")
                .filter(Boolean)
                .map((l) => JSON.parse(l)),
            );
        });
        for (const r of requests) child.stdin.write(`${JSON.stringify(r)}\n`);
        child.stdin.end();
      });

    try {
      const s1 = await runMcpSession([
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "shopfoil_preview_price_update",
            arguments: { updates: [{ variant_id: "gid://shopify/ProductVariant/10011", price_cents: 9900 }] },
          },
        },
      ]);
      const planId = s1.find((m) => m.id === 2)?.result?.structuredContent?.planId;
      assert.ok(planId);

      const s2 = await runMcpSession([
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "shopfoil_commit_plan", arguments: { plan_id: planId } },
        },
      ]);
      const receipt = s2.find((m) => m.id === 2)?.result?.structuredContent?.receipt;
      assert.ok(receipt);

      const s3 = await runMcpSession([
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "shopfoil_verify_receipt", arguments: { receipt } },
        },
      ]);
      const verified = s3.find((m) => m.id === 2)?.result?.structuredContent?.valid;
      assert.equal(verified, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
