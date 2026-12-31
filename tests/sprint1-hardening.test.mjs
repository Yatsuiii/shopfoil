import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";

import {
  DEFAULT_POLICY,
  buildDiff,
  createMemoryStore,
  createShopFoilEngine,
  evaluatePolicy,
  generateSigningKeyPair,
  signReceipt,
  verifyReceipt,
} from "../packages/core/index.mjs";
import {
  REQUIRED_SCOPES,
  SHOPIFY_API_VERSION,
  createDefaultSeedStore,
  createGraphQLClient,
  createMockShopifyGraphQL,
  createShopifyOperationsAdapter,
} from "../packages/shopify-graphql/index.mjs";
import { createAppServer } from "../apps/shopify-admin/server.mjs";

const TEST_API_KEY = "shp_sprint1_key_abc123";
const TEST_API_SECRET = "shpss_sprint1_secret_9876543210";
const SHOP_A = "sprint1-alpha.myshopify.com";
const SHOP_B = "sprint1-beta.myshopify.com";

function signWebhookHmac(rawBody, secret = TEST_API_SECRET) {
  return crypto.createHmac("sha256", secret).update(rawBody).digest("base64");
}

function makeAppBridgeJwt(shopDomain, overrides = {}, secret = TEST_API_SECRET) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: `https://${shopDomain}/admin`,
    dest: `https://${shopDomain}`,
    aud: TEST_API_KEY,
    sub: "merchant-admin-1",
    exp: now + 300,
    nbf: now - 10,
    iat: now - 10,
    jti: crypto.randomUUID(),
    ...overrides,
  };
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const s = crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${s}`;
}

function makeBillingResponse(active) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    async json() {
      return {
        data: {
          currentAppInstallation: {
            activeSubscriptions: active
              ? [
                  {
                    id: "gid://shopify/AppSubscription/9001",
                    name: "Pro",
                    status: "ACTIVE",
                    test: false,
                    currentPeriodEnd: "2027-01-31T00:00:00Z",
                    trialDays: 14,
                  },
                ]
              : [],
          },
        },
      };
    },
    async text() {
      return "";
    },
  };
}

async function createLiveTestServer({
  mockShopify = createMockShopifyGraphQL(),
  store = createMemoryStore(),
  signingKeys = generateSigningKeyPair(),
  bypassBillingForTests = true,
  graphqlFetchImpl = null,
  adapterFactory = null,
  shops = [SHOP_A],
} = {}) {
  for (const domain of shops) {
    store.upsertShop({
      shopDomain: domain,
      accessToken: `shpat_live_${domain}`,
      scope: REQUIRED_SCOPES.join(","),
    });
  }

  const effectiveAdapterFactory =
    adapterFactory ??
    ((shopDomain) => {
      const client = createGraphQLClient({
        shopDomain,
        accessToken: `shpat_live_${shopDomain}`,
        fetchImpl: mockShopify.fetchImpl,
        baseBackoffMs: 5,
        maxBackoffMs: 50,
      });
      return createShopifyOperationsAdapter(client);
    });

  const engine = createShopFoilEngine({
    store,
    adapterFactory: effectiveAdapterFactory,
    signingKeys,
  });

  const appServer = createAppServer({
    engine,
    store,
    mockShopify,
    signingKeys,
    bypassBillingForTests,
    graphqlFetchImpl: graphqlFetchImpl || undefined,
    config: {
      demoMode: false,
      shopifyApiKey: TEST_API_KEY,
      shopifyApiSecret: TEST_API_SECRET,
    },
  });

  const started = await appServer.start(0);
  return {
    baseUrl: started.url,
    appServer,
    engine,
    store,
    mockShopify,
    signingKeys,
  };
}

describe("Sprint 1 Hardening: Security, Concurrency, Billing & Compliance Regression Suite", () => {
  test("1. AuthZ 403: api_token cannot mutate policy, manage tokens, approve, or reject; admin JWT succeeds", async () => {
    const ctx = await createLiveTestServer();
    try {
      const adminJwt = makeAppBridgeJwt(SHOP_A);

      // JWT missing iss or mismatched iss MUST fail with 401
      const noIssJwt = makeAppBridgeJwt(SHOP_A, { iss: undefined });
      const wrongIssJwt = makeAppBridgeJwt(SHOP_A, { iss: `https://${SHOP_B}/admin` });
      const noIssRes = await fetch(`${ctx.baseUrl}/api/overview`, {
        headers: { Authorization: `Bearer ${noIssJwt}` },
      });
      const wrongIssRes = await fetch(`${ctx.baseUrl}/api/overview`, {
        headers: { Authorization: `Bearer ${wrongIssJwt}` },
      });
      assert.equal(noIssRes.status, 401);
      assert.equal(wrongIssRes.status, 401);

      // Admin mints an API token
      const mintRes = await fetch(`${ctx.baseUrl}/api/tokens`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ label: "agent-readonly-admin-check" }),
      });
      assert.equal(mintRes.status, 201);
      const minted = await mintRes.json();
      assert.ok(minted.token.startsWith("sf_tok_"));
      const tokenId = minted.id;

      // Create two PENDING_APPROVAL plans (-15% drops) using API token
      const p1Res = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${minted.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "price_update",
          inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 8330 }],
        }),
      });
      assert.equal(p1Res.status, 200);
      const plan1 = await p1Res.json();
      assert.equal(plan1.status, "PENDING_APPROVAL");

      const p2Res = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${minted.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "price_update",
          inputs: [{ variantId: "gid://shopify/ProductVariant/10012", priceCents: 8330 }],
        }),
      });
      assert.equal(p2Res.status, 200);
      const plan2 = await p2Res.json();
      assert.equal(plan2.status, "PENDING_APPROVAL");

      const writesBefore = ctx.mockShopify.getWriteCount();
      const policyBefore = ctx.engine.getPolicy(SHOP_A);
      const tokensBefore = ctx.store.listApiTokens(SHOP_A);

      // (a) api_token -> PUT /api/policy -> 403, zero mutation
      const putPolicyRes = await fetch(`${ctx.baseUrl}/api/policy`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${minted.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ maxPriceDropPct: 99, allowArchivedDeletion: true }),
      });
      assert.equal(putPolicyRes.status, 403);
      assert.deepEqual(ctx.engine.getPolicy(SHOP_A), policyBefore);

      // (b) api_token -> POST /api/tokens -> 403, zero mutation
      const postTokenRes = await fetch(`${ctx.baseUrl}/api/tokens`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${minted.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ label: "rogue-token" }),
      });
      assert.equal(postTokenRes.status, 403);
      assert.equal(ctx.store.listApiTokens(SHOP_A).length, tokensBefore.length);

      // (c) api_token -> DELETE /api/tokens/:id -> 403, token remains active
      const delTokenRes = await fetch(
        `${ctx.baseUrl}/api/tokens/${encodeURIComponent(tokenId)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${minted.token}` },
        },
      );
      assert.equal(delTokenRes.status, 403);
      assert.ok(ctx.store.resolveApiToken(minted.token), "Token must remain active after 403");

      // (d) api_token -> POST /api/plans/:id/approve -> 403, zero writes
      const approveRes = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(plan1.planId)}/approve`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${minted.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ approvedBy: "spoofed-merchant" }),
        },
      );
      assert.equal(approveRes.status, 403);
      assert.equal(ctx.store.getPlan(plan1.planId).status, "PENDING_APPROVAL");
      assert.equal(ctx.mockShopify.getWriteCount(), writesBefore);

      // (e) api_token -> POST /api/plans/:id/reject -> 403, plan remains PENDING_APPROVAL
      const rejectRes = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(plan2.planId)}/reject`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${minted.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ reason: "rogue reject" }),
        },
      );
      assert.equal(rejectRes.status, 403);
      assert.equal(ctx.store.getPlan(plan2.planId).status, "PENDING_APPROVAL");

      // Now verify Admin session JWT succeeds on ALL 5 endpoints
      const adminPolicyRes = await fetch(`${ctx.baseUrl}/api/policy`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ maxPriceDropPct: 22 }),
      });
      assert.equal(adminPolicyRes.status, 200);
      assert.equal(ctx.engine.getPolicy(SHOP_A).maxPriceDropPct, 22);

      const adminApproveRes = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(plan1.planId)}/approve`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(adminApproveRes.status, 200);
      assert.equal((await adminApproveRes.json()).committed, true);

      const adminRejectRes = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(plan2.planId)}/reject`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ reason: "Holding price for now" }),
        },
      );
      assert.equal(adminRejectRes.status, 200);
      assert.equal(ctx.store.getPlan(plan2.planId).status, "REJECTED");

      const adminDeleteTokenRes = await fetch(
        `${ctx.baseUrl}/api/tokens/${encodeURIComponent(tokenId)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${adminJwt}` },
        },
      );
      assert.equal(adminDeleteTokenRes.status, 200);
      assert.equal(ctx.store.resolveApiToken(minted.token), null);
    } finally {
      await ctx.appServer.close();
    }
  });

  test("2. Live-mode billing enforcement (402) and app_subscriptions/update webhook cache invalidation", async () => {
    let subscriptionActive = false;
    let billingQueryCount = 0;

    const ctx = await createLiveTestServer({
      bypassBillingForTests: false,
      graphqlFetchImpl: async (url, init) => {
        const parsed = JSON.parse(String(init?.body || "{}"));
        if (String(parsed.query || "").includes("ShopFoilActiveSubscriptions")) {
          billingQueryCount += 1;
          return makeBillingResponse(subscriptionActive);
        }
        return ctx.mockShopify.fetchImpl(url, init);
      },
    });

    try {
      const adminJwt = makeAppBridgeJwt(SHOP_A);
      const writesStart = ctx.mockShopify.getWriteCount();

      // Seed an active snapshot so we can test 402 on rollback while subscription is inactive
      const preExistingSnapshot = ctx.store.saveSnapshot({
        snapshotId: "snp_billing_gate_1",
        planId: "pln_billing_gate_1",
        shopDomain: SHOP_A,
        operation: "price_update",
        status: "ACTIVE",
        snapshotHash: "hash_dummy",
        entities: [
          {
            entityType: "variant",
            entityId: "gid://shopify/ProductVariant/10011",
            parentId: "gid://shopify/Product/1001",
            mutatedFields: ["priceCents"],
            before: { priceCents: 9800, price: "98.00" },
          },
        ],
        createdAt: new Date().toISOString(),
      });

      // (a) Free dry-run previews MUST return 200 with 0 writes when active: false
      const allowPreviewRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "price_update",
          inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 10100 }],
        }),
      });
      assert.equal(allowPreviewRes.status, 200);
      const allowPreview = await allowPreviewRes.json();
      assert.equal(allowPreview.decision, "ALLOW");

      const approvalPreviewRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "price_update",
          inputs: [{ variantId: "gid://shopify/ProductVariant/10012", priceCents: 8330 }],
        }),
      });
      assert.equal(approvalPreviewRes.status, 200);
      const approvalPreview = await approvalPreviewRes.json();
      assert.equal(approvalPreview.decision, "NEEDS_APPROVAL");
      assert.equal(ctx.mockShopify.getWriteCount(), writesStart);

      // (b) commit, approve, and rollback MUST all return HTTP 402 SUBSCRIPTION_REQUIRED with pricingUrl and 0 writes
      const commit402Res = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(allowPreview.planId)}/commit`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(commit402Res.status, 402);
      const commit402 = await commit402Res.json();
      assert.equal(commit402.code, "SUBSCRIPTION_REQUIRED");
      assert.match(commit402.pricingUrl, /admin\.shopify\.com\/store\/sprint1-alpha\/charges\/shopfoil\/pricing_plans/);

      const approve402Res = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(approvalPreview.planId)}/approve`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(approve402Res.status, 402);
      const approve402 = await approve402Res.json();
      assert.equal(approve402.code, "SUBSCRIPTION_REQUIRED");
      assert.ok(approve402.pricingUrl);

      const rollback402Res = await fetch(
        `${ctx.baseUrl}/api/snapshots/${encodeURIComponent(preExistingSnapshot.snapshotId)}/rollback`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(rollback402Res.status, 402);
      const rollback402 = await rollback402Res.json();
      assert.equal(rollback402.code, "SUBSCRIPTION_REQUIRED");
      assert.ok(rollback402.pricingUrl);
      assert.equal(ctx.mockShopify.getWriteCount(), writesStart, "All 402 rejections must execute 0 GraphQL writes");

      // Negative billing results are NOT cached so newly upgraded merchants are never locked out
      assert.equal(billingQueryCount, 3);

      // (c) Merchant upgrades to Pro; invalid webhook HMAC is rejected (401) and does NOT clear cache
      subscriptionActive = true;
      const webhookRaw = Buffer.from(
        JSON.stringify({ app_subscription: { status: "ACTIVE" } }),
        "utf8",
      );
      const badWhRes = await fetch(`${ctx.baseUrl}/webhooks/app_subscriptions/update`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Shop-Domain": SHOP_A,
          "X-Shopify-Hmac-Sha256": signWebhookHmac(webhookRaw, "wrong-secret"),
        },
        body: webhookRaw,
      });
      assert.equal(badWhRes.status, 401);

      // Valid webhook HMAC invalidates billingCache immediately
      const goodWhRes = await fetch(`${ctx.baseUrl}/webhooks/app_subscriptions/update`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Shop-Domain": SHOP_A,
          "X-Shopify-Hmac-Sha256": signWebhookHmac(webhookRaw, TEST_API_SECRET),
        },
        body: webhookRaw,
      });
      assert.equal(goodWhRes.status, 200);
      assert.equal(ctx.store.getShop(SHOP_A).billingCache, null);

      // Subsequent GET /api/billing re-queries Shopify and reports active: true
      const billingRes = await fetch(`${ctx.baseUrl}/api/billing`, {
        headers: { Authorization: `Bearer ${adminJwt}` },
      });
      assert.equal(billingRes.status, 200);
      const billing = await billingRes.json();
      assert.equal(billing.active, true);
      assert.equal(billingQueryCount, 4);

      // Now commit succeeds with HTTP 200 and executes real GraphQL write
      const commit200Res = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(allowPreview.planId)}/commit`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(commit200Res.status, 200);
      const committed = await commit200Res.json();
      assert.equal(committed.committed, true);
      assert.equal(committed.verified, true);
      assert.equal(ctx.mockShopify.getWriteCount(), writesStart + 1);
    } finally {
      await ctx.appServer.close();
    }
  });

  test("3. Pre-Commit CAS (409 STALE_PLAN_CONFLICT) blocks stale plan with 0 writes and preserves live price", async () => {
    const ctx = await createLiveTestServer();
    try {
      const adminJwt = makeAppBridgeJwt(SHOP_A);
      const variantId = "gid://shopify/ProductVariant/10011";

      // Plan A previews $98.00 -> $102.00
      const planARes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "price_update",
          inputs: [{ variantId, priceCents: 10200 }],
        }),
      });
      const planA = await planARes.json();
      assert.equal(planA.decision, "ALLOW");

      // Plan B previews and commits $98.00 -> $99.50 before Plan A commits
      const planBRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "price_update",
          inputs: [{ variantId, priceCents: 9950 }],
        }),
      });
      const planB = await planBRes.json();
      const commitBRes = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(planB.planId)}/commit`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(commitBRes.status, 200);

      const writesBeforeStaleCommit = ctx.mockShopify.getWriteCount();

      // Committing stale Plan A MUST fail with 409 STALE_PLAN_CONFLICT and 0 writes
      const commitARes = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(planA.planId)}/commit`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(commitARes.status, 409);
      const commitA = await commitARes.json();
      assert.equal(commitA.committed, false);
      assert.equal(commitA.status, "STALE_PLAN_CONFLICT");
      assert.equal(commitA.conflict, true);
      assert.equal(commitA.graphqlWritesExecuted, 0);
      assert.equal(commitA.mismatches.length, 1);
      assert.equal(commitA.mismatches[0].expected, 9800);
      assert.equal(commitA.mismatches[0].actual, 9950);
      assert.equal(ctx.mockShopify.getWriteCount(), writesBeforeStaleCommit);

      const liveVariant = ctx.mockShopify
        .getStoreState()
        .variants.find((v) => v.id === variantId);
      assert.equal(liveVariant.price, "99.50", "Plan B live price must be preserved");
    } finally {
      await ctx.appServer.close();
    }
  });

  test("4. Live policy re-check at commit denies (403) or requires approval (409) when policy tightens after preview", async () => {
    const ctx = await createLiveTestServer();
    try {
      const adminJwt = makeAppBridgeJwt(SHOP_A);
      const mintRes = await fetch(`${ctx.baseUrl}/api/tokens`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ label: "policy-recheck-agent" }),
      });
      const { token: apiToken } = await mintRes.json();

      // Preview two -8% drops ($98.00 -> $90.16): both ALLOW under default (approval=10%, maxDrop=20%)
      const pDenyRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "price_update",
          inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 9016 }],
        }),
      });
      const pDeny = await pDenyRes.json();
      assert.equal(pDeny.decision, "ALLOW");

      const pApproveRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "price_update",
          inputs: [{ variantId: "gid://shopify/ProductVariant/10012", priceCents: 9016 }],
        }),
      });
      const pApprove = await pApproveRes.json();
      assert.equal(pApprove.decision, "ALLOW");

      const writesStart = ctx.mockShopify.getWriteCount();

      // Case A: tighten maxPriceDropPct to 5% -> commit returns 403 DENIED, 0 writes
      await fetch(`${ctx.baseUrl}/api/policy`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ maxPriceDropPct: 5 }),
      });

      const commitDeniedRes = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(pDeny.planId)}/commit`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(commitDeniedRes.status, 403);
      const commitDenied = await commitDeniedRes.json();
      assert.equal(commitDenied.committed, false);
      assert.equal(commitDenied.status, "DENIED");
      assert.equal(commitDenied.graphqlWritesExecuted, 0);
      assert.equal(ctx.mockShopify.getWriteCount(), writesStart);

      // Case B: set maxPriceDropPct back to 20% but tighten approvalPriceDropPct to 5% -> commit returns 409 PENDING_APPROVAL, 0 writes
      await fetch(`${ctx.baseUrl}/api/policy`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ maxPriceDropPct: 20, approvalPriceDropPct: 5 }),
      });

      const commitNeedsApprovalRes = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(pApprove.planId)}/commit`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(commitNeedsApprovalRes.status, 409);
      const commitNeedsApproval = await commitNeedsApprovalRes.json();
      assert.equal(commitNeedsApproval.committed, false);
      assert.equal(commitNeedsApproval.status, "PENDING_APPROVAL");
      assert.equal(commitNeedsApproval.graphqlWritesExecuted, 0);
      assert.equal(ctx.mockShopify.getWriteCount(), writesStart);
    } finally {
      await ctx.appServer.close();
    }
  });

  test("5. Pre-Rollback CAS (409 + force override), field-scoped rollback preserving unmutated title, and ROLLBACK_FAILED retry", async () => {
    const ctx = await createLiveTestServer();
    try {
      const adminJwt = makeAppBridgeJwt(SHOP_A);
      const externalClient = createGraphQLClient({
        shopDomain: SHOP_A,
        accessToken: "shpat_external_admin",
        fetchImpl: ctx.mockShopify.fetchImpl,
      });

      // --- (i) Mutated field (tags) drifted externally -> 409 ROLLBACK_CONFLICT, force: true overrides ---
      const pTagsDriftRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "catalog_patch",
          inputs: [
            {
              productId: "gid://shopify/Product/1004",
              tags: ["kitchen", "coffee", "promo-a"],
            },
          ],
        }),
      });
      const pTagsDrift = await pTagsDriftRes.json();
      const cTagsDrift = await (
        await fetch(`${ctx.baseUrl}/api/plans/${encodeURIComponent(pTagsDrift.planId)}/commit`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        })
      ).json();
      assert.equal(cTagsDrift.verified, true);

      // External edit modifies the same mutated field (tags)
      await externalClient.query(
        `mutation ExternalTagEdit($product: ProductUpdateInput!) {
          productUpdate(product: $product) { product { id tags } userErrors { message } }
        }`,
        {
          product: {
            id: "gid://shopify/Product/1004",
            tags: ["kitchen", "coffee", "external-merchant-tag"],
          },
        },
      );

      const writesBeforeConflict = ctx.mockShopify.getWriteCount();
      const conflictRes = await fetch(
        `${ctx.baseUrl}/api/snapshots/${encodeURIComponent(cTagsDrift.snapshotId)}/rollback`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(conflictRes.status, 409);
      const conflictBody = await conflictRes.json();
      assert.equal(conflictBody.rolledBack, false);
      assert.equal(conflictBody.status, "ROLLBACK_CONFLICT");
      assert.equal(conflictBody.conflict, true);
      assert.equal(ctx.mockShopify.getWriteCount(), writesBeforeConflict);

      // Force override restores original tags
      const forceRes = await fetch(
        `${ctx.baseUrl}/api/snapshots/${encodeURIComponent(cTagsDrift.snapshotId)}/rollback`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ force: true }),
        },
      );
      assert.equal(forceRes.status, 200);
      const forceBody = await forceRes.json();
      assert.equal(forceBody.rolledBack, true);
      assert.equal(forceBody.verified, true);
      const prod1004 = ctx.mockShopify
        .getStoreState()
        .products.find((p) => p.id === "gid://shopify/Product/1004");
      assert.deepEqual(prod1004.tags, ["kitchen", "coffee"]);

      // --- (ii) Unmutated field (title) changed externally -> field-scoped rollback restores tags WITHOUT clobbering title ---
      const pFieldScoped = await (
        await fetch(`${ctx.baseUrl}/api/plans/preview`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            operation: "catalog_patch",
            inputs: [
              {
                productId: "gid://shopify/Product/1005",
                tags: ["workshop", "canvas", "winter-featured"],
              },
            ],
          }),
        })
      ).json();
      const cFieldScoped = await (
        await fetch(`${ctx.baseUrl}/api/plans/${encodeURIComponent(pFieldScoped.planId)}/commit`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        })
      ).json();
      assert.equal(cFieldScoped.verified, true);

      // External edit modifies ONLY unmutated field 'title'
      await externalClient.query(
        `mutation ExternalTitleEdit($product: ProductUpdateInput!) {
          productUpdate(product: $product) { product { id title } userErrors { message } }
        }`,
        {
          product: {
            id: "gid://shopify/Product/1005",
            title: "Waxed Canvas Work Apron (Merchant Renamed)",
          },
        },
      );

      // Rollback WITHOUT force succeeds, restores tags, and preserves new title!
      const scopedRollbackRes = await fetch(
        `${ctx.baseUrl}/api/snapshots/${encodeURIComponent(cFieldScoped.snapshotId)}/rollback`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(scopedRollbackRes.status, 200);
      const scopedRollback = await scopedRollbackRes.json();
      assert.equal(scopedRollback.rolledBack, true);
      assert.equal(scopedRollback.verified, true);

      const prod1005 = ctx.mockShopify
        .getStoreState()
        .products.find((p) => p.id === "gid://shopify/Product/1005");
      assert.deepEqual(prod1005.tags, ["workshop", "canvas"]);
      assert.equal(
        prod1005.title,
        "Waxed Canvas Work Apron (Merchant Renamed)",
        "Field-scoped rollback must NOT clobber unmutated title",
      );

      // --- (iii) Simulated restore failure sets ROLLBACK_FAILED (NOT ROLLED_BACK) and allows retry ---
      const pRetry = await (
        await fetch(`${ctx.baseUrl}/api/plans/preview`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            operation: "catalog_patch",
            inputs: [
              {
                productId: "gid://shopify/Product/1006",
                title: "Anodized Desk Lamp MK2",
              },
            ],
          }),
        })
      ).json();
      const cRetry = await (
        await fetch(`${ctx.baseUrl}/api/plans/${encodeURIComponent(pRetry.planId)}/commit`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        })
      ).json();
      assert.equal(cRetry.verified, true);

      // Inject partial_user_error fault during restore
      ctx.mockShopify.setFaultMode("partial_user_error");
      const failedRollbackRes = await fetch(
        `${ctx.baseUrl}/api/snapshots/${encodeURIComponent(cRetry.snapshotId)}/rollback`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(failedRollbackRes.status, 502);
      const failedRollback = await failedRollbackRes.json();
      assert.equal(failedRollback.rolledBack, false);
      assert.equal(failedRollback.status, "ROLLBACK_FAILED");
      assert.equal(
        ctx.store.getSnapshot(cRetry.snapshotId).status,
        "ROLLBACK_FAILED",
        "Failed rollback must NOT mark snapshot ROLLED_BACK",
      );

      // Clear fault and retry rollback -> succeeds cleanly
      ctx.mockShopify.setFaultMode(null);
      const retrySuccessRes = await fetch(
        `${ctx.baseUrl}/api/snapshots/${encodeURIComponent(cRetry.snapshotId)}/rollback`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(retrySuccessRes.status, 200);
      const retrySuccess = await retrySuccessRes.json();
      assert.equal(retrySuccess.rolledBack, true);
      assert.equal(retrySuccess.verified, true);
      assert.equal(retrySuccess.status, "ROLLED_BACK");
      assert.equal(
        ctx.mockShopify.getStoreState().products.find((p) => p.id === "gid://shopify/Product/1006").title,
        "Anodized Desk Lamp",
      );
    } finally {
      await ctx.appServer.close();
    }
  });

  test("6. Mid-batch partial failure (502) persists pre-write snapshot before mutation and signs receipt with partialFailure: true", async () => {
    const mockShopify = createMockShopifyGraphQL();
    const baseStore = createMemoryStore();
    const timeline = [];
    let variantMutationCalls = 0;

    // Wrap store.saveSnapshot to prove snapshot is durably saved BEFORE any GraphQL write
    const wrappedStore = {
      ...baseStore,
      saveSnapshot(snap) {
        timeline.push({ event: "saveSnapshot", snapshotId: snap.snapshotId, writeCount: mockShopify.getWriteCount() });
        return baseStore.saveSnapshot(snap);
      },
    };

    const failingFetchImpl = async (url, init = {}) => {
      const parsed = typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (String(parsed.query || "").includes("productVariantsBulkUpdate")) {
        variantMutationCalls += 1;
        timeline.push({ event: "mutation", call: variantMutationCalls });
        if (variantMutationCalls === 2) {
          // 1st product wrote cleanly; 2nd product fails with simulated GraphQL outage
          return {
            ok: false,
            status: 500,
            headers: new Headers({ "content-type": "application/json" }),
            async text() {
              return "Simulated mid-batch Shopify upstream 500";
            },
            async json() {
              return { errors: "Simulated mid-batch Shopify upstream 500" };
            },
          };
        }
      }
      return mockShopify.fetchImpl(url, init);
    };

    const ctx = await createLiveTestServer({
      mockShopify,
      store: wrappedStore,
      adapterFactory(shopDomain) {
        const client = createGraphQLClient({
          shopDomain,
          accessToken: `shpat_live_${shopDomain}`,
          fetchImpl: failingFetchImpl,
          maxRetries: 0,
          baseBackoffMs: 5,
          maxBackoffMs: 10,
        });
        return createShopifyOperationsAdapter(client);
      },
    });

    try {
      const adminJwt = makeAppBridgeJwt(SHOP_A);

      // Plan touches 2 distinct products so applyChanges executes 2 sequential productVariantsBulkUpdate mutations
      const preview = await (
        await fetch(`${ctx.baseUrl}/api/plans/preview`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            operation: "price_update",
            inputs: [
              { variantId: "gid://shopify/ProductVariant/10011", priceCents: 10100 },
              { variantId: "gid://shopify/ProductVariant/10041", priceCents: 3750 },
            ],
          }),
        })
      ).json();
      assert.equal(preview.decision, "ALLOW");

      const commitRes = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(preview.planId)}/commit`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(commitRes.status, 502);
      const body = await commitRes.json();
      assert.equal(body.committed, false);
      assert.equal(body.partialFailure, true);
      assert.equal(body.status, "PARTIAL_FAILURE");
      assert.ok(body.snapshotId, "PARTIAL_FAILURE must return linked snapshotId");
      assert.ok(body.receiptId, "PARTIAL_FAILURE must return linked receiptId");
      assert.ok(body.receipt, "PARTIAL_FAILURE must return signed receipt");

      // Prove pre-write snapshot was persisted BEFORE the first mutation executed
      assert.equal(timeline[0].event, "saveSnapshot");
      assert.equal(timeline[0].writeCount, 0);
      assert.equal(timeline[1].event, "mutation");
      assert.equal(timeline[1].call, 1);
      assert.equal(timeline[2].event, "mutation");
      assert.equal(timeline[2].call, 2);

      // Verify signed receipt binds partialFailure: true and error inside the signed payload
      assert.equal(body.receipt.payload.partialFailure, true);
      assert.match(String(body.receipt.payload.error || ""), /500/);
      const sigCheck = verifyReceipt(body.receipt, ctx.signingKeys.publicKeyPem);
      assert.equal(sigCheck.valid, true);
      assert.equal(sigCheck.payloadHashMatches, true);
      assert.equal(sigCheck.signatureValid, true);
      assert.equal(sigCheck.keyIdMatches, true);

      // Verify 1st variant actually changed while 2nd did not, and snapshot holds both original prices
      const savedSnap = baseStore.getSnapshot(body.snapshotId);
      assert.ok(savedSnap);
      assert.equal(savedSnap.entities.length, 2);
      assert.equal(
        mockShopify.getStoreState().variants.find((v) => v.id === "gid://shopify/ProductVariant/10011").price,
        "101.00",
      );
      assert.equal(
        mockShopify.getStoreState().variants.find((v) => v.id === "gid://shopify/ProductVariant/10041").price,
        "36.00",
      );
    } finally {
      await ctx.appServer.close();
    }
  });

  test("7. Cross-tenant receiptId IDOR (404), keyId tamper rejection, and trustedServerKey indicator", async () => {
    const ctx = await createLiveTestServer({ shops: [SHOP_A, SHOP_B] });
    try {
      const jwtA = makeAppBridgeJwt(SHOP_A);
      const jwtB = makeAppBridgeJwt(SHOP_B);

      // Tenant A previews and commits a plan -> produces receiptIdA
      const previewA = await (
        await fetch(`${ctx.baseUrl}/api/plans/preview`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${jwtA}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            operation: "price_update",
            inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 10050 }],
          }),
        })
      ).json();
      const commitA = await (
        await fetch(`${ctx.baseUrl}/api/plans/${encodeURIComponent(previewA.planId)}/commit`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${jwtA}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        })
      ).json();
      assert.ok(commitA.receiptId);

      // Tenant B trying to verify Tenant A's receiptId MUST get 404 (no cross-tenant IDOR)
      const idorRes = await fetch(`${ctx.baseUrl}/api/receipts/verify`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwtB}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ receiptId: commitA.receiptId }),
      });
      assert.equal(idorRes.status, 404);

      // Tenant A verifying its own receiptId gets 200 with valid: true and trustedServerKey: true
      const ownVerifyRes = await fetch(`${ctx.baseUrl}/api/receipts/verify`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwtA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ receiptId: commitA.receiptId }),
      });
      assert.equal(ownVerifyRes.status, 200);
      const ownVerify = await ownVerifyRes.json();
      assert.equal(ownVerify.valid, true);
      assert.equal(ownVerify.trustedServerKey, true);

      // Caller supplying an untrusted custom publicKeyPem gets trustedServerKey: false
      const attackerKeys = generateSigningKeyPair();
      const selfSigned = signReceipt(
        {
          receiptId: "rcp_attacker_forged",
          kind: "COMMIT",
          shopDomain: SHOP_A,
          verified: true,
        },
        attackerKeys,
      );
      const untrustedRes = await fetch(`${ctx.baseUrl}/api/receipts/verify`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwtA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          receipt: selfSigned,
          publicKeyPem: attackerKeys.publicKeyPem,
        }),
      });
      assert.equal(untrustedRes.status, 200);
      const untrustedBody = await untrustedRes.json();
      assert.equal(untrustedBody.valid, false);
      assert.equal(untrustedBody.trustedServerKey, false);
      assert.equal(untrustedBody.signatureValidWithProvidedKey, true);

      // Tampering receipt.keyId MUST fail verifyReceipt
      const tamperedKeyId = structuredClone(commitA.receipt);
      tamperedKeyId.keyId = "sfk_0000000000000000";
      const keyIdCheck = verifyReceipt(tamperedKeyId, ctx.signingKeys.publicKeyPem);
      assert.equal(keyIdCheck.valid, false);
      assert.equal(keyIdCheck.keyIdMatches, false);
    } finally {
      await ctx.appServer.close();
    }
  });

  test("8. CSP & Navigation compliance: frame-ancestors 'none', host derivation, <s-app-nav> + polaris.js, zero <ui-nav-menu>", async () => {
    const ctx = await createLiveTestServer();
    try {
      // GET / with no shop and no host -> strict frame-ancestors 'none'; (NO wildcard!)
      const rootRes = await fetch(`${ctx.baseUrl}/`);
      assert.equal(rootRes.status, 200);
      const rootCsp = rootRes.headers.get("content-security-policy");
      assert.equal(rootCsp, "frame-ancestors 'none';");
      assert.equal(rootCsp.includes("*.myshopify.com"), false);

      // GET /?host=<base64("admin.shopify.com/store/acme-test")> derives acme-test.myshopify.com
      const hostParam = Buffer.from("admin.shopify.com/store/acme-test", "utf8").toString("base64");
      const hostRes = await fetch(`${ctx.baseUrl}/?host=${encodeURIComponent(hostParam)}`);
      assert.equal(hostRes.status, 200);
      assert.equal(
        hostRes.headers.get("content-security-policy"),
        "frame-ancestors https://acme-test.myshopify.com https://admin.shopify.com;",
      );

      // Embedded HTML contains <s-app-nav>, polaris.js, and ZERO <ui-nav-menu>
      const html = await hostRes.text();
      assert.match(html, /<s-app-nav>/);
      assert.match(html, /cdn\.shopify\.com\/shopifycloud\/polaris\.js/);
      assert.equal(html.includes("<ui-nav-menu"), false);
    } finally {
      await ctx.appServer.close();
    }
  });

  test("9. Operations & Policy edge cases: targeted discount fail-closed, 40% deactivation allowed, pagination, unique batch counting, exact 20.0% boundary", async () => {
    // Seed custom store with:
    // - Targeted discounts (non-allCustomers and non-allItems)
    // - Active 40% discount (exceeds 30% maxDiscountPct) for deactivation check
    // - Product with 30 collections (flagship-locked at index 29, on page 2!)
    // - Product with 55 metafields (target metafield at index 54, on page 2!)
    const seed = createDefaultSeedStore();
    seed.discounts.push(
      {
        id: "gid://shopify/DiscountCodeNode/2090",
        code: "VIPSEG15",
        title: "VIP Segment Only 15%",
        status: "ACTIVE",
        percentage: 0.15,
        startsAt: "2026-01-01T00:00:00Z",
        endsAt: null,
        customerSelection: {
          __typename: "DiscountCustomerSegments",
        },
      },
      {
        id: "gid://shopify/DiscountCodeNode/2091",
        code: "COLLONLY15",
        title: "Collection Only 15%",
        status: "ACTIVE",
        percentage: 0.15,
        startsAt: "2026-01-01T00:00:00Z",
        endsAt: null,
        itemsSelection: {
          __typename: "DiscountCollections",
        },
      },
      {
        id: "gid://shopify/DiscountCodeNode/2092",
        code: "LEGACY40",
        title: "Legacy 40% Off",
        status: "ACTIVE",
        percentage: 0.4,
        startsAt: "2026-01-01T00:00:00Z",
        endsAt: null,
      },
    );

    const paginatedCollections = Array.from({ length: 29 }, (_, idx) => ({
      id: `gid://shopify/Collection/70${String(idx).padStart(2, "0")}`,
      handle: `collection-${idx + 1}`,
      title: `Collection ${idx + 1}`,
    }));
    paginatedCollections.push({
      id: "gid://shopify/Collection/7099",
      handle: "flagship-locked",
      title: "Flagship Locked (Page 2)",
    });

    const paginatedMetafields = Array.from({ length: 54 }, (_, idx) => ({
      id: `gid://shopify/Metafield/80${String(idx).padStart(2, "0")}`,
      namespace: "bulk",
      key: `attr_${idx + 1}`,
      value: `val_${idx + 1}`,
      type: "single_line_text_field",
    }));
    paginatedMetafields.push({
      id: "gid://shopify/Metafield/8099",
      namespace: "custom",
      key: "page2_secret_field",
      value: "original-page2-value",
      type: "single_line_text_field",
    });

    seed.products.push({
      id: "gid://shopify/Product/1099",
      title: "Paginated Test Product",
      handle: "paginated-test-product",
      status: "ACTIVE",
      tags: ["standard"],
      collections: paginatedCollections,
      metafields: paginatedMetafields,
    });
    seed.variants.push({
      id: "gid://shopify/ProductVariant/10991",
      productId: "gid://shopify/Product/1099",
      title: "Default",
      sku: "SKU-PAG-1",
      price: "100.00",
    });

    // Also add an unprotected product with 55 metafields so we can commit & verify page-2 metafield update
    seed.products.push({
      id: "gid://shopify/Product/1100",
      title: "Paginated Metafields Product",
      handle: "paginated-metafields-product",
      status: "ACTIVE",
      tags: ["standard"],
      collections: [{ id: "gid://shopify/Collection/501", handle: "core-catalog", title: "Core Catalog" }],
      metafields: structuredClone(paginatedMetafields),
    });

    const mockShopify = createMockShopifyGraphQL({ seedStore: seed });
    const store = createMemoryStore();
    const engine = createShopFoilEngine({
      store,
      signingKeys: generateSigningKeyPair(),
      adapterFactory(shopDomain) {
        const client = createGraphQLClient({
          shopDomain,
          accessToken: "shpat_edge_cases",
          fetchImpl: mockShopify.fetchImpl,
          baseBackoffMs: 5,
          maxBackoffMs: 50,
        });
        return createShopifyOperationsAdapter(client);
      },
    });

    // (a) Targeted discounts (non-allCustomers and non-allItems) fail closed with 0 writes
    await assert.rejects(
      () =>
        engine.previewPlan({
          shopDomain: SHOP_A,
          actor: "agent",
          operation: "discount_plan",
          inputs: [{ discountId: "gid://shopify/DiscountCodeNode/2090", percentage: 10 }],
        }),
      /targeted discounts.*refusing to widen scope/i,
    );
    await assert.rejects(
      () =>
        engine.previewPlan({
          shopDomain: SHOP_A,
          actor: "agent",
          operation: "discount_plan",
          inputs: [{ discountId: "gid://shopify/DiscountCodeNode/2091", percentage: 10 }],
        }),
      /targeted discounts.*refusing to widen scope/i,
    );
    assert.equal(mockShopify.getWriteCount(), 0);

    // (b) Deactivating a 40% discount is NOT blocked by maxDiscountPct: 30
    const deactivatePreview = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "discount_plan",
      inputs: [{ discountId: "gid://shopify/DiscountCodeNode/2092", deactivate: true }],
    });
    assert.equal(deactivatePreview.decision, "ALLOW");
    const deactivateCommit = await engine.commitPlan({
      shopDomain: SHOP_A,
      planId: deactivatePreview.planId,
      actor: "agent",
    });
    assert.equal(deactivateCommit.committed, true);
    assert.equal(deactivateCommit.verified, true);
    assert.equal(
      mockShopify.getStoreState().discounts.find((d) => d.id === "gid://shopify/DiscountCodeNode/2092").status,
      "EXPIRED",
    );

    // (c) Paginated collections (>25): flagship-locked on page 2 MUST still block price_update!
    const pagCollPreview = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "price_update",
      inputs: [{ variantId: "gid://shopify/ProductVariant/10991", priceCents: 10200 }],
    });
    assert.equal(pagCollPreview.decision, "DENY");
    assert.ok(
      pagCollPreview.policyResult.violations.some((v) => v.code === "PROTECTED_ENTITY_BLOCKED"),
      "Protected collection on page 2 (>25 collections) must be read and enforced",
    );

    // (d) Paginated metafields (>50): metafield #55 on page 2 is read, updated, and verified!
    const pagMfPreview = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent",
      operation: "catalog_patch",
      inputs: [
        {
          productId: "gid://shopify/Product/1100",
          metafields: [
            {
              namespace: "custom",
              key: "page2_secret_field",
              value: "updated-page2-value",
              type: "single_line_text_field",
            },
          ],
        },
      ],
    });
    assert.equal(pagMfPreview.decision, "ALLOW");
    assert.equal(pagMfPreview.diff.changes[0].before, "original-page2-value");
    assert.equal(pagMfPreview.diff.changes[0].after, "updated-page2-value");
    const pagMfCommit = await engine.commitPlan({
      shopDomain: SHOP_A,
      planId: pagMfPreview.planId,
      actor: "agent",
    });
    assert.equal(pagMfCommit.committed, true);
    assert.equal(pagMfCommit.verified, true);

    // (e) Unique entity batch counting: 3 fields on 1 product = 1 entity (not 3)
    const multiFieldSingleEntityDiff = buildDiff({
      operation: "catalog_patch",
      shopDomain: SHOP_A,
      changes: [
        { entityType: "product", entityId: "gid://shopify/Product/1004", field: "title", before: "A", after: "B" },
        { entityType: "product", entityId: "gid://shopify/Product/1004", field: "tags", before: ["a"], after: ["b"] },
        { entityType: "product", entityId: "gid://shopify/Product/1004", field: "status", before: "ACTIVE", after: "DRAFT" },
      ],
    });
    const singleEntityPolicy = { ...DEFAULT_POLICY, maxEntitiesPerBatch: 2, approvalThresholdEntities: 2 };
    const singleEntityEval = evaluatePolicy(singleEntityPolicy, multiFieldSingleEntityDiff);
    assert.equal(singleEntityEval.summary.entityCount, 1);
    assert.equal(singleEntityEval.decision, "ALLOW");

    const threeDistinctDiff = buildDiff({
      operation: "catalog_patch",
      shopDomain: SHOP_A,
      changes: [
        { entityType: "product", entityId: "gid://shopify/Product/1004", field: "title", before: "A", after: "B" },
        { entityType: "product", entityId: "gid://shopify/Product/1005", field: "title", before: "A", after: "B" },
        { entityType: "product", entityId: "gid://shopify/Product/1006", field: "title", before: "A", after: "B" },
      ],
    });
    const threeDistinctEval = evaluatePolicy(singleEntityPolicy, threeDistinctDiff);
    assert.equal(threeDistinctEval.summary.entityCount, 3);
    assert.equal(threeDistinctEval.decision, "DENY");
    assert.ok(threeDistinctEval.violations.some((v) => v.code === "BATCH_EXCEEDS_MAX_ENTITIES"));

    // (f) Exact 20.0% IEEE-754 boundary check (2900 -> 2320 and 700 -> 560 are exact 20.0% drops)
    // With maxPriceDropPct: 20 and approvalPriceDropPct: 10, exact 20.0% MUST NOT be DENIED (must be NEEDS_APPROVAL)
    for (const [before, after] of [
      [1000, 800],
      [2900, 2320],
      [700, 560],
      [2995, 2396],
    ]) {
      const exact20Diff = buildDiff({
        operation: "price_update",
        shopDomain: SHOP_A,
        changes: [
          {
            entityType: "variant",
            entityId: "gid://shopify/ProductVariant/10011",
            field: "priceCents",
            before,
            after,
          },
        ],
      });
      const exact20Eval = evaluatePolicy(DEFAULT_POLICY, exact20Diff);
      assert.equal(
        exact20Eval.decision,
        "NEEDS_APPROVAL",
        `Exact 20.0% drop (${before} -> ${after}) must not trigger hard DENY`,
      );
      assert.equal(
        exact20Eval.violations.some((v) => v.code === "PRICE_DROP_EXCEEDS_MAX"),
        false,
      );
    }

    // One cent lower than exact 20.0% (2900 -> 2319 = 20.0345%) MUST trigger DENY
    const over20Diff = buildDiff({
      operation: "price_update",
      shopDomain: SHOP_A,
      changes: [
        {
          entityType: "variant",
          entityId: "gid://shopify/ProductVariant/10011",
          field: "priceCents",
          before: 2900,
          after: 2319,
        },
      ],
    });
    const over20Eval = evaluatePolicy(DEFAULT_POLICY, over20Diff);
    assert.equal(over20Eval.decision, "DENY");
    assert.ok(over20Eval.violations.some((v) => v.code === "PRICE_DROP_EXCEEDS_MAX"));
  });
});
