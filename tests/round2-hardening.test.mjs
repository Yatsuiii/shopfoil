import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";

import {
  buildCspHeader,
  buildPostAuthRedirectUrl,
  decryptSecretValue,
  deriveShopDomainFromHostParam,
  encryptSecretValue,
} from "../apps/shopify-admin/auth.mjs";
import { createAppServer, isPaidActiveSubscription } from "../apps/shopify-admin/server.mjs";
import {
  createMemoryStore,
  createShopFoilEngine,
  generateSigningKeyPair,
  signReceipt,
  verifyReceipt,
} from "../packages/core/index.mjs";
import { createMcpHandler } from "../packages/mcp-server/src/protocol.mjs";
import { createRemoteBackend, executeTool } from "../packages/mcp-server/src/tools.mjs";
import {
  REQUIRED_SCOPES,
  createDefaultSeedStore,
  createGraphQLClient,
  createMockShopifyGraphQL,
  createShopifyOperationsAdapter,
} from "../packages/shopify-graphql/index.mjs";

const TEST_API_KEY = "shp_round2_key_0123456789";
const TEST_API_SECRET = "shpss_round2_secret_abcdef0123456789";
const SHOP_A = "round2-alpha.myshopify.com";
const SHOP_B = "round2-beta.myshopify.com";

function makeAppBridgeJwt(shopDomain, overrides = {}, secret = TEST_API_SECRET) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    iss: `https://${shopDomain}/admin`,
    dest: `https://${shopDomain}`,
    aud: TEST_API_KEY,
    sub: "merchant-101",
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

function makePaidProSubscription(overrides = {}) {
  return {
    id: "gid://shopify/AppSubscription/8801",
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

async function createLiveHarness({
  seedStore,
  getActiveSubscriptions,
  tokenExchangeImpl,
  tokenRefreshImpl,
  graphqlFetchWrapper,
} = {}) {
  const store = createMemoryStore();
  const signingKeys = generateSigningKeyPair();
  const mockShopify = createMockShopifyGraphQL({ seedStore });

  for (const shop of [SHOP_A, SHOP_B]) {
    store.upsertShop({
      shopDomain: shop,
      accessToken: `shpat_live_${shop.split(".")[0]}`,
      scope: REQUIRED_SCOPES.join(","),
      installedAt: "2026-12-30T00:00:00Z",
    });
  }

  let billingQueryCount = 0;
  const resolveSubs =
    typeof getActiveSubscriptions === "function"
      ? getActiveSubscriptions
      : () => [makePaidProSubscription()];

  const graphqlFetchImpl = async (url, init) => {
    const bodyText = typeof init?.body === "string" ? init.body : "";
    if (bodyText.includes("ShopFoilActiveSubscriptions") || bodyText.includes("activeSubscriptions")) {
      billingQueryCount += 1;
      const subs = resolveSubs(url, init);
      return new Response(
        JSON.stringify({
          data: {
            currentAppInstallation: {
              activeSubscriptions: subs,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (typeof graphqlFetchWrapper === "function") {
      return graphqlFetchWrapper(url, init, mockShopify.fetchImpl);
    }
    return mockShopify.fetchImpl(url, init);
  };

  const appServer = createAppServer({
    store,
    signingKeys,
    graphqlFetchImpl,
    tokenExchangeImpl,
    tokenRefreshImpl,
    config: {
      demoMode: false,
      shopifyApiKey: TEST_API_KEY,
      shopifyApiSecret: TEST_API_SECRET,
      shopifyAppHandle: "shopfoil",
    },
  });

  const started = await appServer.start(0);
  return {
    appServer,
    baseUrl: started.url,
    store,
    signingKeys,
    mockShopify,
    getBillingQueryCount() {
      return billingQueryCount;
    },
  };
}

function createDirectEngine({ seedStore, fetchWrapper } = {}) {
  const store = createMemoryStore();
  const signingKeys = generateSigningKeyPair();
  const mockShopify = createMockShopifyGraphQL({ seedStore });

  const engine = createShopFoilEngine({
    store,
    signingKeys,
    adapterFactory(domain) {
      const client = createGraphQLClient({
        shopDomain: domain,
        accessToken: "shpat_direct_test",
        fetchImpl: fetchWrapper
          ? (url, init) => fetchWrapper(url, init, mockShopify.fetchImpl)
          : mockShopify.fetchImpl,
      });
      return createShopifyOperationsAdapter(client);
    },
  });

  return { engine, store, signingKeys, mockShopify };
}

describe("Round 2 Hardening Negative-Control Regression Suite", () => {
  test("1. Whole-second discount creation, future-start SCHEDULED discount lifecycle, and deactivated SCHEDULED discount rollback via discountCodeActivate", async () => {
    const seed = createDefaultSeedStore();
    seed.discounts.push({
      id: "gid://shopify/DiscountCodeNode/2099",
      code: "FUTUREDEACT20",
      title: "Scheduled Launch 20%",
      status: "SCHEDULED",
      percentage: 0.2,
      startsAt: "2028-08-01T00:00:00Z",
      endsAt: "2028-09-01T00:00:00Z",
    });

    const { engine, mockShopify } = createDirectEngine({ seedStore: seed });

    // (a) Whole-second discount creation (no milliseconds), verified: true, clean rollback without 409
    const wholePreview = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent-r2",
      operation: "discount_plan",
      inputs: [{ code: "WHOLE10", title: "Whole Second 10%", percentage: 10 }],
    });
    assert.equal(wholePreview.decision, "ALLOW");
    const generatedStartsAt = wholePreview.diff.changes[0].meta.startsAt;
    assert.match(
      generatedStartsAt,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
      "Generated discount startsAt must be truncated to whole seconds",
    );

    const wholeCommit = await engine.commitPlan({
      shopDomain: SHOP_A,
      planId: wholePreview.planId,
      actor: "agent-r2",
    });
    assert.equal(wholeCommit.committed, true);
    assert.equal(wholeCommit.verified, true);
    assert.deepEqual(wholeCommit.mismatches, []);

    const wholeRollback = await engine.rollbackSnapshot({
      shopDomain: SHOP_A,
      snapshotId: wholeCommit.snapshotId,
      actor: "merchant",
    });
    assert.equal(wholeRollback.rolledBack, true);
    assert.equal(wholeRollback.verified, true);
    assert.deepEqual(wholeRollback.mismatches, []);

    // (b) Future-start SCHEDULED discount creation + verification + rollback
    const schedPreview = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent-r2",
      operation: "discount_plan",
      inputs: [
        {
          code: "FUTURE15",
          title: "Future Promo 15%",
          percentage: 15,
          startsAt: "2028-06-01T00:00:00Z",
          endsAt: "2028-06-30T23:59:59Z",
        },
      ],
    });
    const schedCommit = await engine.commitPlan({
      shopDomain: SHOP_A,
      planId: schedPreview.planId,
      actor: "agent-r2",
    });
    assert.equal(schedCommit.committed, true);
    assert.equal(schedCommit.verified, true);
    assert.deepEqual(schedCommit.mismatches, []);

    const liveSched = mockShopify.getStoreState().discounts.find((d) => d.code === "FUTURE15");
    assert.equal(liveSched.status, "SCHEDULED");

    const schedRollback = await engine.rollbackSnapshot({
      shopDomain: SHOP_A,
      snapshotId: schedCommit.snapshotId,
      actor: "merchant",
    });
    assert.equal(schedRollback.rolledBack, true);
    assert.equal(schedRollback.verified, true);
    assert.equal(
      mockShopify.getStoreState().discounts.find((d) => d.code === "FUTURE15").status,
      "EXPIRED",
    );

    // (c) Deactivating a SCHEDULED discount and rolling back restores SCHEDULED via discountCodeActivate
    const deactPreview = await engine.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent-r2",
      operation: "discount_plan",
      inputs: [{ discountId: "gid://shopify/DiscountCodeNode/2099", deactivate: true }],
    });
    assert.equal(deactPreview.decision, "ALLOW");
    const deactCommit = await engine.commitPlan({
      shopDomain: SHOP_A,
      planId: deactPreview.planId,
      actor: "agent-r2",
    });
    assert.equal(deactCommit.committed, true);
    assert.equal(deactCommit.verified, true);
    assert.equal(
      mockShopify.getStoreState().discounts.find((d) => d.id === "gid://shopify/DiscountCodeNode/2099").status,
      "EXPIRED",
    );

    const deactRollback = await engine.rollbackSnapshot({
      shopDomain: SHOP_A,
      snapshotId: deactCommit.snapshotId,
      actor: "merchant",
    });
    assert.equal(deactRollback.rolledBack, true);
    assert.equal(deactRollback.verified, true);
    const restoredSched = mockShopify
      .getStoreState()
      .discounts.find((d) => d.id === "gid://shopify/DiscountCodeNode/2099");
    assert.equal(restoredSched.status, "SCHEDULED");
    assert.equal(restoredSched.endsAt, "2028-09-01T00:00:00Z");
  });

  test("2. Fixed-amount DiscountAmount discount refused and market-scoped DiscountMarkets context refused", async () => {
    const seed = createDefaultSeedStore();
    seed.discounts.push(
      {
        id: "gid://shopify/DiscountCodeNode/2101",
        code: "FLAT10USD",
        title: "$10 Off Fixed Amount",
        status: "ACTIVE",
        percentage: null,
        valueObj: {
          __typename: "DiscountAmount",
          amount: { amount: "10.00", currencyCode: "USD" },
        },
        startsAt: "2026-01-01T00:00:00Z",
        endsAt: null,
      },
      {
        id: "gid://shopify/DiscountCodeNode/2102",
        code: "EUMARKET10",
        title: "EU Market Only 10%",
        status: "ACTIVE",
        percentage: 0.1,
        context: {
          __typename: "DiscountMarkets",
          marketIds: ["gid://shopify/Market/42"],
        },
        startsAt: "2026-01-01T00:00:00Z",
        endsAt: null,
      },
    );

    const { engine, mockShopify } = createDirectEngine({ seedStore: seed });

    await assert.rejects(
      () =>
        engine.previewPlan({
          shopDomain: SHOP_A,
          actor: "agent-r2",
          operation: "discount_plan",
          inputs: [{ discountId: "gid://shopify/DiscountCodeNode/2101", code: "FLAT10USD", percentage: 12 }],
        }),
      /Only percentage-based DiscountCodeBasic|fixed-amount/i,
    );

    await assert.rejects(
      () =>
        engine.previewPlan({
          shopDomain: SHOP_A,
          actor: "agent-r2",
          operation: "discount_plan",
          inputs: [{ discountId: "gid://shopify/DiscountCodeNode/2102", code: "EUMARKET10", percentage: 12 }],
        }),
      /targeted discounts|refusing to widen scope/i,
    );

    assert.equal(mockShopify.getWriteCount(), 0, "Refused discounts must execute 0 GraphQL writes");
  });

  test("3. Pre-commit CAS detects concurrent discount endsAt/startsAt/code, redirect path, metafield type, and deleted entities (409 STALE_PLAN_CONFLICT, 0 writes)", async () => {
    const seed = createDefaultSeedStore();
    let liveMutator = null;
    const ctx = await createLiveHarness({
      seedStore: seed,
      graphqlFetchWrapper: async (url, init, defaultFetch) => {
        if (typeof liveMutator === "function") {
          const fn = liveMutator;
          liveMutator = null;
          await fn(url, init, defaultFetch);
        }
        return defaultFetch(url, init);
      },
    });

    try {
      const adminJwt = makeAppBridgeJwt(SHOP_A);
      const authHeaders = {
        Authorization: `Bearer ${adminJwt}`,
        "Content-Type": "application/json",
      };

      const previewAndCommitStale = async ({ operation, inputs, tamperFn }) => {
        const prevRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ operation, inputs }),
        });
        assert.equal(prevRes.status, 200);
        const prev = await prevRes.json();

        // Execute direct out-of-band GraphQL mutation against mock Shopify to simulate concurrent merchant edit
        await tamperFn();
        const writesBeforeCommit = ctx.mockShopify.getWriteCount();

        const commitRes = await fetch(
          `${ctx.baseUrl}/api/plans/${encodeURIComponent(prev.planId)}/commit`,
          { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
        );
        assert.equal(commitRes.status, 409, `Expected 409 STALE_PLAN_CONFLICT for ${operation}`);
        const commitBody = await commitRes.json();
        assert.equal(commitBody.status, "STALE_PLAN_CONFLICT");
        assert.equal(commitBody.committed, false);
        assert.equal(commitBody.graphqlWritesExecuted, 0);
        assert.equal(
          ctx.mockShopify.getWriteCount(),
          writesBeforeCommit,
          "Stale commit must execute 0 GraphQL writes",
        );
        return commitBody;
      };

      const runRawGql = async (query, variables) => {
        const res = await ctx.mockShopify.fetchImpl(
          `https://${SHOP_A}/admin/api/2026-10/graphql.json`,
          {
            method: "POST",
            headers: { "X-Shopify-Access-Token": "shpat_tamper" },
            body: JSON.stringify({ query, variables }),
          },
        );
        return res.json();
      };

      // (a) Concurrent discount endsAt change
      const endsAtConflict = await previewAndCommitStale({
        operation: "discount_plan",
        inputs: [{ discountId: "gid://shopify/DiscountCodeNode/2001", percentage: 12 }],
        tamperFn: () =>
          runRawGql(
            "mutation { discountCodeBasicUpdate(id: $id, basicCodeDiscount: $basicCodeDiscount) { codeDiscountNode { id } } }",
            {
              id: "gid://shopify/DiscountCodeNode/2001",
              basicCodeDiscount: { endsAt: "2027-05-01T00:00:00Z" },
            },
          ),
      });
      assert.ok(endsAtConflict.mismatches.some((m) => m.field === "endsAt"));

      // (b) Concurrent discount startsAt change
      const startsAtConflict = await previewAndCommitStale({
        operation: "discount_plan",
        inputs: [{ discountId: "gid://shopify/DiscountCodeNode/2001", percentage: 12 }],
        tamperFn: () =>
          runRawGql(
            "mutation { discountCodeBasicUpdate(id: $id, basicCodeDiscount: $basicCodeDiscount) { codeDiscountNode { id } } }",
            {
              id: "gid://shopify/DiscountCodeNode/2001",
              basicCodeDiscount: { startsAt: "2026-02-01T00:00:00Z" },
            },
          ),
      });
      assert.ok(startsAtConflict.mismatches.some((m) => m.field === "startsAt"));

      // (c) Concurrent discount code rename
      const codeConflict = await previewAndCommitStale({
        operation: "discount_plan",
        inputs: [{ discountId: "gid://shopify/DiscountCodeNode/2001", percentage: 12 }],
        tamperFn: () =>
          runRawGql(
            "mutation { discountCodeBasicUpdate(id: $id, basicCodeDiscount: $basicCodeDiscount) { codeDiscountNode { id } } }",
            {
              id: "gid://shopify/DiscountCodeNode/2001",
              basicCodeDiscount: { code: "WELCOME10_RENAMED" },
            },
          ),
      });
      assert.ok(codeConflict.mismatches.some((m) => m.field === "code"));

      // (d) Concurrent redirect path change
      const redirectConflict = await previewAndCommitStale({
        operation: "content_patch",
        inputs: [
          {
            entityType: "redirect",
            id: "gid://shopify/UrlRedirect/4001",
            path: "/winter-sale",
            target: "/collections/home-goods",
          },
        ],
        tamperFn: () =>
          runRawGql(
            "mutation { urlRedirectUpdate(id: $id, urlRedirect: $urlRedirect) { urlRedirect { id } } }",
            {
              id: "gid://shopify/UrlRedirect/4001",
              urlRedirect: { path: "/winter-sale-moved", target: "/collections/core-catalog" },
            },
          ),
      });
      assert.ok(redirectConflict.mismatches.some((m) => m.field === "path"));

      // (e) Concurrent metafield type change (value unchanged, type mutated)
      const mfTypeConflict = await previewAndCommitStale({
        operation: "catalog_patch",
        inputs: [
          {
            productId: "gid://shopify/Product/1001",
            metafields: [
              {
                namespace: "custom",
                key: "fabric_weight",
                value: "260gsm",
                type: "single_line_text_field",
              },
            ],
          },
        ],
        tamperFn: () =>
          runRawGql("mutation { metafieldsSet(metafields: $metafields) { metafields { id } } }", {
            metafields: [
              {
                ownerId: "gid://shopify/Product/1001",
                namespace: "custom",
                key: "fabric_weight",
                value: "240gsm",
                type: "multi_line_text_field",
              },
            ],
          }),
      });
      assert.ok(mfTypeConflict.mismatches.some((m) => m.field.endsWith(":type")));

      // (f) Deleted entity between preview and commit (redirect deleted externally)
      const deletedConflict = await previewAndCommitStale({
        operation: "content_patch",
        inputs: [
          {
            entityType: "redirect",
            id: "gid://shopify/UrlRedirect/4002",
            path: "/old-dripper",
            target: "/collections/home-goods",
          },
        ],
        tamperFn: () =>
          runRawGql("mutation { urlRedirectDelete(id: $id) { deletedUrlRedirectId } }", {
            id: "gid://shopify/UrlRedirect/4002",
          }),
      });
      assert.ok(deletedConflict.mismatches.length >= 1);
    } finally {
      await ctx.appServer.close();
    }
  });

  test("4. rollbackSnapshot uncaught throw persists ROLLBACK_FAILED + signed receipt and retries cleanly (discount GID/timestamp & metafield :type); verifyAppliedState throw persists COMMITTED_WITH_DRIFT + signed receipt", async () => {
    // (a) Newly created discount rollback fails once after discountCodeDeactivate (leaving EXPIRED in live store), then retries cleanly without false 409
    let failOnDeactivateReadback = false;
    let sawDeactivateMutation = false;
    const { engine: engA, store: storeA, signingKeys: keysA } = createDirectEngine({
      fetchWrapper: async (url, init, defaultFetch) => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (failOnDeactivateReadback && bodyStr.includes("discountCodeDeactivate")) {
          sawDeactivateMutation = true;
          return defaultFetch(url, init);
        }
        if (failOnDeactivateReadback && sawDeactivateMutation && bodyStr.includes("ShopFoilReadDiscountById")) {
          failOnDeactivateReadback = false;
          throw new Error("Simulated transient network error during rollback verify");
        }
        return defaultFetch(url, init);
      },
    });

    const discPrev = await engA.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent-r2",
      operation: "discount_plan",
      inputs: [
        {
          code: "RETRYDISC12",
          title: "Retry Test 12%",
          percentage: 12,
          startsAt: "2028-04-01T00:00:00Z",
        },
      ],
    });
    const discCommit = await engA.commitPlan({
      shopDomain: SHOP_A,
      planId: discPrev.planId,
      actor: "agent-r2",
    });
    assert.equal(discCommit.committed, true);
    assert.equal(discCommit.verified, true);

    failOnDeactivateReadback = true;
    const firstRollback = await engA.rollbackSnapshot({
      shopDomain: SHOP_A,
      snapshotId: discCommit.snapshotId,
      actor: "merchant",
    });
    assert.equal(firstRollback.rolledBack, false);
    assert.equal(firstRollback.status, "ROLLBACK_FAILED");
    assert.ok(firstRollback.receipt);
    assert.equal(verifyReceipt(firstRollback.receipt, keysA.publicKeyPem).valid, true);
    assert.equal(storeA.getSnapshot(discCommit.snapshotId, SHOP_A).status, "ROLLBACK_FAILED");

    // Retry rollback: live discount is already EXPIRED (matching !entity.existed before state) and real GID is stored
    const retryRollback = await engA.rollbackSnapshot({
      shopDomain: SHOP_A,
      snapshotId: discCommit.snapshotId,
      actor: "merchant",
    });
    assert.equal(retryRollback.rolledBack, true);
    assert.equal(retryRollback.verified, true);
    assert.equal(storeA.getSnapshot(discCommit.snapshotId, SHOP_A).status, "ROLLED_BACK");

    // (b) Metafield type + value rollback fails after metafieldsSet succeeds, then retry succeeds without false 409 on :type
    let failOnMfVerifyOnce = false;
    let sawMfRestoreMutation = false;
    const { engine: engB, store: storeB } = createDirectEngine({
      fetchWrapper: async (url, init, defaultFetch) => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (failOnMfVerifyOnce && bodyStr.includes("metafieldsSet")) {
          sawMfRestoreMutation = true;
          return defaultFetch(url, init);
        }
        if (failOnMfVerifyOnce && sawMfRestoreMutation && bodyStr.includes("ShopFoilReadProducts")) {
          failOnMfVerifyOnce = false;
          throw new Error("Simulated metafield readback failure after restore");
        }
        return defaultFetch(url, init);
      },
    });

    const mfPrev = await engB.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent-r2",
      operation: "catalog_patch",
      inputs: [
        {
          productId: "gid://shopify/Product/1001",
          metafields: [
            {
              namespace: "custom",
              key: "fabric_weight",
              value: "280gsm",
              type: "multi_line_text_field",
            },
          ],
        },
      ],
    });
    const mfCommit = await engB.commitPlan({
      shopDomain: SHOP_A,
      planId: mfPrev.planId,
      actor: "agent-r2",
    });
    assert.equal(mfCommit.committed, true);
    assert.equal(mfCommit.verified, true);

    failOnMfVerifyOnce = true;
    const mfFailRb = await engB.rollbackSnapshot({
      shopDomain: SHOP_A,
      snapshotId: mfCommit.snapshotId,
      actor: "merchant",
    });
    assert.equal(mfFailRb.rolledBack, false);
    assert.equal(mfFailRb.status, "ROLLBACK_FAILED");

    const mfRetryRb = await engB.rollbackSnapshot({
      shopDomain: SHOP_A,
      snapshotId: mfCommit.snapshotId,
      actor: "merchant",
    });
    assert.equal(mfRetryRb.rolledBack, true);
    assert.equal(mfRetryRb.verified, true);
    assert.equal(storeB.getSnapshot(mfCommit.snapshotId, SHOP_A).status, "ROLLED_BACK");

    // (c) commitPlan post-mutation verifyAppliedState throw persists COMMITTED_WITH_DRIFT + signed receipt
    const storeC = createMemoryStore();
    const keysC = generateSigningKeyPair();
    const mockC = createMockShopifyGraphQL();
    const engC = createShopFoilEngine({
      store: storeC,
      signingKeys: keysC,
      adapterFactory(domain) {
        const client = createGraphQLClient({
          shopDomain: domain,
          accessToken: "shpat_drift_test",
          fetchImpl: mockC.fetchImpl,
        });
        const base = createShopifyOperationsAdapter(client);
        return {
          ...base,
          async verifyAppliedState() {
            throw new Error("Simulated post-mutation readback timeout");
          },
        };
      },
    });

    const driftPrev = await engC.previewPlan({
      shopDomain: SHOP_A,
      actor: "agent-r2",
      operation: "price_update",
      inputs: [{ variantId: "gid://shopify/ProductVariant/10041", priceCents: 3780 }],
    });
    const driftCommit = await engC.commitPlan({
      shopDomain: SHOP_A,
      planId: driftPrev.planId,
      actor: "agent-r2",
    });
    assert.equal(driftCommit.committed, true);
    assert.equal(driftCommit.status, "COMMITTED_WITH_DRIFT");
    assert.equal(driftCommit.verified, false);
    assert.match(driftCommit.readBackError, /readback timeout/i);
    assert.equal(storeC.getPlan(driftPrev.planId, SHOP_A).status, "COMMITTED_WITH_DRIFT");
    assert.equal(verifyReceipt(driftCommit.receipt, keysC.publicKeyPem).valid, true);
  });

  test("5. verifyReceipt with crafted non-ASCII 20-char keyId returns valid: false without throwing RangeError", () => {
    const keys = generateSigningKeyPair();
    const validReceipt = signReceipt(
      {
        receiptId: "rcp_unicode_test",
        kind: "COMMIT",
        shopDomain: SHOP_A,
        verified: true,
      },
      keys,
    );

    const craftedTop = structuredClone(validReceipt);
    craftedTop.keyId = "\u00e9".repeat(20);
    const resTop = verifyReceipt(craftedTop, keys.publicKeyPem);
    assert.equal(resTop.valid, false);
    assert.equal(resTop.keyIdMatches, false);

    const craftedPayload = structuredClone(validReceipt);
    craftedPayload.payload.keyId = "\u00e9".repeat(20);
    const resPayload = verifyReceipt(craftedPayload, keys.publicKeyPem);
    assert.equal(resPayload.valid, false);
    assert.equal(resPayload.keyIdMatches, false);
  });

  test("6. Remote MCP shopfoil-mcp preserves pricingUrl and SUBSCRIPTION_REQUIRED on HTTP 402 (tools.mjs + protocol.mjs) and does not coerce graphql_writes_executed to 0 on 502 PARTIAL_FAILURE", async () => {
    let subs = [];
    let throwMidBatch = false;
    const ctx = await createLiveHarness({
      getActiveSubscriptions: () => subs,
      graphqlFetchWrapper: async (url, init, defaultFetch) => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (throwMidBatch && bodyStr.includes("productVariantsBulkUpdate")) {
          return new Response(
            JSON.stringify({ errors: [{ message: "Simulated Shopify GraphQL write failure" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return defaultFetch(url, init);
      },
    });

    try {
      const minted = ctx.store.createApiToken(SHOP_A, "mcp-r2");
      const remoteBackend = createRemoteBackend({
        baseUrl: ctx.baseUrl,
        token: minted.token,
        shopDomain: SHOP_A,
      });
      const mcpHandler = createMcpHandler({ backend: remoteBackend });

      // Preview succeeds on Free tier
      const prevCall = await mcpHandler.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "shopfoil_preview_price_update",
          arguments: {
            updates: [{ variant_id: "gid://shopify/ProductVariant/10041", price_cents: 3780 }],
          },
        },
      });
      assert.equal(prevCall.result.isError, false);
      const planId = prevCall.result.structuredContent.plan_id;
      assert.ok(planId);

      // (a) HTTP 402 via tools.mjs (allowPolicyRefusal preserves pricingUrl and code)
      const commit402Tool = await executeTool(remoteBackend, "shopfoil_commit_plan", {
        plan_id: planId,
      });
      assert.equal(commit402Tool.structuredContent.code, "SUBSCRIPTION_REQUIRED");
      assert.match(
        commit402Tool.structuredContent.pricingUrl,
        /admin\.shopify\.com\/store\/round2-alpha\/charges\/shopfoil\/pricing_plans/,
      );

      // (b) HTTP 402 error-catch preservation in protocol.mjs when backend throws an Error with status/body
      const throwingBackend = {
        ...remoteBackend,
        async commitPlan() {
          const err = new Error("ShopFoil API error (402): Active subscription required");
          err.status = 402;
          err.body = {
            code: "SUBSCRIPTION_REQUIRED",
            pricingUrl: "https://admin.shopify.com/store/round2-alpha/charges/shopfoil/pricing_plans",
          };
          throw err;
        },
      };
      const throwingMcp = createMcpHandler({ backend: throwingBackend });
      const errCall = await throwingMcp.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "shopfoil_commit_plan",
          arguments: { plan_id: planId },
        },
      });
      assert.equal(errCall.result.isError, true);
      assert.equal(errCall.result.structuredContent.status, 402);
      assert.equal(errCall.result.structuredContent.code, "SUBSCRIPTION_REQUIRED");
      assert.equal(
        errCall.result.structuredContent.pricingUrl,
        "https://admin.shopify.com/store/round2-alpha/charges/shopfoil/pricing_plans",
      );

      // (c) 502 PARTIAL_FAILURE must NOT coerce graphql_writes_executed to 0
      subs = [makePaidProSubscription()];
      throwMidBatch = true;
      const partialCall = await mcpHandler.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "shopfoil_commit_plan",
          arguments: { plan_id: planId },
        },
      });
      assert.equal(partialCall.result.structuredContent.status, "PARTIAL_FAILURE");
      assert.equal(partialCall.result.structuredContent.partialFailure, true);
      assert.equal(
        partialCall.result.structuredContent.graphql_writes_executed,
        null,
        "PARTIAL_FAILURE must not falsely report graphql_writes_executed: 0",
      );
      assert.notEqual(partialCall.result.structuredContent.graphql_writes_executed, 0);
    } finally {
      await ctx.appServer.close();
    }
  });

  test("7. Billing gate rejects expired currentPeriodEnd and $0 Free AppSubscription, and does not negative-cache newly upgraded Pro merchants", async () => {
    const expiredSub = makePaidProSubscription({
      id: "gid://shopify/AppSubscription/9001",
      currentPeriodEnd: "2020-01-01T00:00:00Z",
    });
    const freeZeroSub = makePaidProSubscription({
      id: "gid://shopify/AppSubscription/9002",
      name: "Free",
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
    const paidProSub = makePaidProSubscription();

    assert.equal(isPaidActiveSubscription(expiredSub), false);
    assert.equal(isPaidActiveSubscription(freeZeroSub), false);
    assert.equal(isPaidActiveSubscription(paidProSub), true);

    let activeSubs = [expiredSub];
    const ctx = await createLiveHarness({
      getActiveSubscriptions: () => activeSubs,
    });

    try {
      const adminJwt = makeAppBridgeJwt(SHOP_A);
      const authHeaders = {
        Authorization: `Bearer ${adminJwt}`,
        "Content-Type": "application/json",
      };

      const prevRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          operation: "price_update",
          inputs: [{ variantId: "gid://shopify/ProductVariant/10041", priceCents: 3780 }],
        }),
      });
      const prev = await prevRes.json();

      // Expired currentPeriodEnd -> 402
      const expiredCommit = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(prev.planId)}/commit`,
        { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
      );
      assert.equal(expiredCommit.status, 402);

      // $0 Free AppSubscription -> 402
      activeSubs = [freeZeroSub];
      const freeCommit = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(prev.planId)}/commit`,
        { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
      );
      assert.equal(freeCommit.status, 402);

      // Immediate upgrade to paid Pro (without any webhook!) succeeds right away (no negative cache lockout)
      activeSubs = [paidProSub];
      const upgradedCommit = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(prev.planId)}/commit`,
        { method: "POST", headers: authHeaders, body: JSON.stringify({}) },
      );
      assert.equal(upgradedCommit.status, 200);
      const committed = await upgradedCommit.json();
      assert.equal(committed.committed, true);
      assert.equal(committed.verified, true);
    } finally {
      await ctx.appServer.close();
    }
  });

  test("8. Anti-spoofing: api_token cannot forge actor/approvedBy on preview/commit/rollback; staff session cannot forge approvedBy/rejectedBy", async () => {
    const ctx = await createLiveHarness();

    try {
      const minted = ctx.store.createApiToken(SHOP_A, "ci-bot");
      const tokenHeaders = {
        Authorization: `Bearer ${minted.token}`,
        "Content-Type": "application/json",
      };

      // api_token attempting to spoof actor on preview
      const prevRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: tokenHeaders,
        body: JSON.stringify({
          actor: "shopify-admin:owner",
          operation: "price_update",
          inputs: [{ variantId: "gid://shopify/ProductVariant/10041", priceCents: 3780 }],
        }),
      });
      assert.equal(prevRes.status, 200);
      const prev = await prevRes.json();
      assert.equal(prev.actor, "mcp-token:ci-bot");
      assert.notEqual(prev.actor, "shopify-admin:owner");

      // api_token attempting to spoof actor & approvedBy on commit
      const commitRes = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(prev.planId)}/commit`,
        {
          method: "POST",
          headers: tokenHeaders,
          body: JSON.stringify({
            actor: "shopify-admin:owner",
            approvedBy: "shopify-admin:owner",
          }),
        },
      );
      assert.equal(commitRes.status, 200);
      const committed = await commitRes.json();
      assert.equal(committed.receipt.payload.actor, "mcp-token:ci-bot");
      assert.equal(committed.receipt.payload.approvedBy, null);

      // api_token attempting to spoof actor & approvedBy on rollback
      const rbRes = await fetch(
        `${ctx.baseUrl}/api/snapshots/${encodeURIComponent(committed.snapshotId)}/rollback`,
        {
          method: "POST",
          headers: tokenHeaders,
          body: JSON.stringify({
            actor: "shopify-admin:owner",
            approvedBy: "shopify-admin:owner",
          }),
        },
      );
      assert.equal(rbRes.status, 200);
      const rb = await rbRes.json();
      assert.equal(rb.receipt.payload.actor, "mcp-token:ci-bot");
      assert.equal(rb.receipt.payload.approvedBy, null);

      // Staff session attempting to forge approvedBy on /approve and rejectedBy on /reject
      const staffJwt = makeAppBridgeJwt(SHOP_A, { sub: "staff-99" });
      const staffHeaders = {
        Authorization: `Bearer ${staffJwt}`,
        "Content-Type": "application/json",
      };

      // Preview a NEEDS_APPROVAL price drop (-15% on $36.00 -> $30.60)
      const needsApprovalRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: tokenHeaders,
        body: JSON.stringify({
          operation: "price_update",
          inputs: [{ variantId: "gid://shopify/ProductVariant/10041", priceCents: 3060 }],
        }),
      });
      const needsApproval = await needsApprovalRes.json();
      assert.equal(needsApproval.decision, "NEEDS_APPROVAL");

      const approveRes = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(needsApproval.planId)}/approve`,
        {
          method: "POST",
          headers: staffHeaders,
          body: JSON.stringify({
            actor: "shopify-admin:owner",
            approvedBy: "shopify-admin:owner",
          }),
        },
      );
      assert.equal(approveRes.status, 200);
      const approved = await approveRes.json();
      assert.equal(approved.receipt.payload.actor, "shopify-admin:staff-99");
      assert.equal(approved.receipt.payload.approvedBy, "shopify-admin:staff-99");

      // Preview another plan and reject it with forged rejectedBy
      const rejectTargetRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: tokenHeaders,
        body: JSON.stringify({
          operation: "price_update",
          inputs: [{ variantId: "gid://shopify/ProductVariant/10042", priceCents: 4300 }],
        }),
      });
      const rejectTarget = await rejectTargetRes.json();
      const rejectRes = await fetch(
        `${ctx.baseUrl}/api/plans/${encodeURIComponent(rejectTarget.planId)}/reject`,
        {
          method: "POST",
          headers: staffHeaders,
          body: JSON.stringify({
            rejectedBy: "shopify-admin:owner",
            reason: "Not ready",
          }),
        },
      );
      assert.equal(rejectRes.status, 200);
      const rejected = await rejectRes.json();
      assert.equal(rejected.rejectedBy, "shopify-admin:staff-99");
    } finally {
      await ctx.appServer.close();
    }
  });

  test("9. AuthZ & Input validation: api_token 403 on /api/tokens & /api/billing, overview tokens: [], no tokenHash leak, cross-tenant body.receipt 404, bad JSON / empty inputs / %ZZ params return 400", async () => {
    const ctx = await createLiveHarness();

    try {
      const jwtA = makeAppBridgeJwt(SHOP_A);
      const jwtB = makeAppBridgeJwt(SHOP_B);

      // POST /api/tokens omits tokenHash
      const mintRes = await fetch(`${ctx.baseUrl}/api/tokens`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwtA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ label: "r2-token" }),
      });
      assert.equal(mintRes.status, 201);
      const minted = await mintRes.json();
      assert.ok(minted.token.startsWith("sf_tok_"));
      assert.equal(Object.prototype.hasOwnProperty.call(minted, "tokenHash"), false);

      // api_token receives 403 on GET /api/tokens and GET /api/billing, and tokens: [] on GET /api/overview
      const tokAuth = { Authorization: `Bearer ${minted.token}` };
      const tokens403 = await fetch(`${ctx.baseUrl}/api/tokens`, { headers: tokAuth });
      assert.equal(tokens403.status, 403);

      const billing403 = await fetch(`${ctx.baseUrl}/api/billing`, { headers: tokAuth });
      assert.equal(billing403.status, 403);

      const overviewRes = await fetch(`${ctx.baseUrl}/api/overview`, { headers: tokAuth });
      assert.equal(overviewRes.status, 200);
      const overview = await overviewRes.json();
      assert.deepEqual(overview.tokens, []);

      // Direct body.receipt cross-tenant verification returns 404
      const shopBReceipt = signReceipt(
        {
          receiptId: "rcp_shop_b_secret",
          kind: "COMMIT",
          shopDomain: SHOP_B,
          verified: true,
        },
        ctx.signingKeys,
      );
      const crossTenantRes = await fetch(`${ctx.baseUrl}/api/receipts/verify`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwtA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ receipt: shopBReceipt }),
      });
      assert.equal(crossTenantRes.status, 404);

      // Verify Shop B CAN verify its own receipt
      const ownBRes = await fetch(`${ctx.baseUrl}/api/receipts/verify`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwtB}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ receipt: shopBReceipt }),
      });
      assert.equal(ownBRes.status, 200);
      assert.equal((await ownBRes.json()).valid, true);

      // Non-object JSON (null), empty preview inputs, and malformed %ZZ URI params return 400
      const nullJsonRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: { Authorization: `Bearer ${jwtA}`, "Content-Type": "application/json" },
        body: "null",
      });
      assert.equal(nullJsonRes.status, 400);

      const emptyArrRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: { Authorization: `Bearer ${jwtA}`, "Content-Type": "application/json" },
        body: JSON.stringify({ operation: "price_update", inputs: [] }),
      });
      assert.equal(emptyArrRes.status, 400);

      const emptyUpdatesRes = await fetch(`${ctx.baseUrl}/api/plans/preview`, {
        method: "POST",
        headers: { Authorization: `Bearer ${jwtA}`, "Content-Type": "application/json" },
        body: JSON.stringify({ operation: "price_update", inputs: { updates: [] } }),
      });
      assert.equal(emptyUpdatesRes.status, 400);

      for (const [method, badPath] of [
        ["POST", "/api/plans/%ZZ/commit"],
        ["POST", "/api/snapshots/%ZZ/rollback"],
        ["DELETE", "/api/tokens/%ZZ"],
      ]) {
        const badUriRes = await fetch(`${ctx.baseUrl}${badPath}`, {
          method,
          headers: { Authorization: `Bearer ${jwtA}`, "Content-Type": "application/json" },
          ...(method === "POST" ? { body: JSON.stringify({}) } : {}),
        });
        assert.equal(badUriRes.status, 400, `${method} ${badPath} must return 400`);
      }
    } finally {
      await ctx.appServer.close();
    }
  });

  test("10. Lazy token refresh & self-healing, host validation, and encryption key/prefix fail-closed checks", async () => {
    let refreshCalls = 0;
    let exchangeCalls = 0;

    const ctx = await createLiveHarness({
      async tokenRefreshImpl() {
        refreshCalls += 1;
        throw new Error("Revoked refresh token");
      },
      async tokenExchangeImpl({ shopDomain }) {
        exchangeCalls += 1;
        return {
          access_token: `shpua_self_healed_${shopDomain}`,
          refresh_token: `shpat_new_refresh_${shopDomain}`,
          expires_in: 3600,
          scope: REQUIRED_SCOPES.join(","),
        };
      },
    });

    try {
      // Expire SHOP_A's access token and attach a revoked refreshToken
      ctx.store.upsertShop({
        shopDomain: SHOP_A,
        accessToken: "shpua_expired_token",
        refreshToken: "shpat_revoked_refresh",
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
        scope: REQUIRED_SCOPES.join(","),
      });

      const minted = ctx.store.createApiToken(SHOP_A, "readonly-check");
      const jwtA = makeAppBridgeJwt(SHOP_A);

      // Local read-only routes succeed without touching expired/revoked refresh token
      for (const headers of [
        { Authorization: `Bearer ${minted.token}` },
        { Authorization: `Bearer ${jwtA}` },
      ]) {
        const ovRes = await fetch(`${ctx.baseUrl}/api/overview`, { headers });
        assert.equal(ovRes.status, 200);
        const polRes = await fetch(`${ctx.baseUrl}/api/policy`, { headers });
        assert.equal(polRes.status, 200);
      }
      assert.equal(refreshCalls, 0, "Local routes must not invoke token refresh");
      assert.equal(exchangeCalls, 0, "Local routes must not invoke token exchange");

      // Admin session_token hitting Shopify GraphQL route (/api/billing) attempts refresh, then self-heals via exchangeSessionToken
      const billingRes = await fetch(`${ctx.baseUrl}/api/billing`, {
        headers: { Authorization: `Bearer ${jwtA}` },
      });
      assert.equal(billingRes.status, 200);
      const billingBody = await billingRes.json();
      assert.equal(billingBody.active, true);
      assert.equal(refreshCalls, 1);
      assert.equal(exchangeCalls, 1);
      assert.equal(ctx.store.getShop(SHOP_A).accessToken, `shpua_self_healed_${SHOP_A}`);

      // Host validation rejects /store/ and /store/foo/extra
      const emptyStoreHost = Buffer.from("admin.shopify.com/store/", "utf8").toString("base64");
      const extraPathHost = Buffer.from("admin.shopify.com/store/foo/extra", "utf8").toString("base64");
      assert.equal(deriveShopDomainFromHostParam(emptyStoreHost), null);
      assert.equal(deriveShopDomainFromHostParam(extraPathHost), null);
      assert.equal(buildCspHeader("", emptyStoreHost), "frame-ancestors 'none';");
      assert.equal(buildCspHeader("", extraPathHost), "frame-ancestors 'none';");

      // buildPostAuthRedirectUrl ignores mismatched host and uses authenticated shop
      const mismatchedHost = Buffer.from("admin.shopify.com/store/other-shop", "utf8").toString("base64");
      const redirectUrl = buildPostAuthRedirectUrl({
        shop: "real-shop.myshopify.com",
        host: mismatchedHost,
        shopifyApiKey: TEST_API_KEY,
        demoMode: false,
      });
      assert.equal(
        redirectUrl,
        `https://admin.shopify.com/store/real-shop/apps/${TEST_API_KEY}`,
      );

      // decryptSecretValue throws on unknown enc:v2: prefix and deriveAes256Key rejects whitespace-only key
      assert.throws(
        () => decryptSecretValue("enc:v2:abc.def.ghi", "valid-master-encryption-key-32-chars"),
        /Unsupported encrypted secret format prefix/,
      );
      assert.throws(
        () => encryptSecretValue("shpat_secret", "    \t\n   "),
        /Encryption key material is required/,
      );
      const encrypted = encryptSecretValue("shpat_secret", "valid-master-encryption-key-32-chars", "aad");
      assert.throws(
        () => decryptSecretValue(encrypted, "   "),
        /Encryption key material is required/,
      );
    } finally {
      await ctx.appServer.close();
    }
  });
});
