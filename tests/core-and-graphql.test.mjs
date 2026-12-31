import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_POLICY,
  buildDiff,
  createMemoryStore,
  createShopFoilEngine,
  evaluatePolicy,
  generateSigningKeyPair,
  verifyReceipt,
} from "../packages/core/index.mjs";
import {
  REQUIRED_SCOPES,
  SHOPIFY_API_VERSION,
  createGraphQLClient,
  createMockShopifyGraphQL,
  createShopifyOperationsAdapter,
} from "../packages/shopify-graphql/index.mjs";

const SHOP_DOMAIN = "test-merchant.myshopify.com";

function createTestHarness({ faultMode = null, persistPath } = {}) {
  const mockShopify = createMockShopifyGraphQL({ faultMode });
  const store = createMemoryStore(persistPath ? { persistPath } : {});
  const signingKeys = generateSigningKeyPair();
  const clients = new Map();

  const engine = createShopFoilEngine({
    store,
    signingKeys,
    adapterFactory(shopDomain) {
      let client = clients.get(shopDomain);
      if (!client) {
        client = createGraphQLClient({
          shopDomain,
          accessToken: "shpat_test_suite_token",
          fetchImpl: mockShopify.fetchImpl,
          baseBackoffMs: 10,
          maxBackoffMs: 100,
        });
        clients.set(shopDomain, client);
      }
      return createShopifyOperationsAdapter(client);
    },
  });

  return {
    engine,
    store,
    mockShopify,
    signingKeys,
    getClient(domain = SHOP_DOMAIN) {
      return clients.get(domain);
    },
  };
}

test("(a) dry-run previews across all 4 operations execute ZERO GraphQL writes", async () => {
  const { engine, mockShopify } = createTestHarness();

  const pricePreview = await engine.previewPlan({
    shopDomain: SHOP_DOMAIN,
    actor: "agent-test",
    operation: "price_update",
    inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 10290 }],
  });
  assert.equal(pricePreview.decision, "ALLOW");
  assert.equal(pricePreview.status, "PLANNED");
  assert.equal(mockShopify.getWriteCount(), 0);

  const catalogPreview = await engine.previewPlan({
    shopDomain: SHOP_DOMAIN,
    actor: "agent-test",
    operation: "catalog_patch",
    inputs: [
      {
        productId: "gid://shopify/Product/1004",
        title: "Ceramic Pour-Over Dripper V2",
        tags: ["kitchen", "coffee", "featured"],
        metafields: [
          {
            namespace: "custom",
            key: "origin",
            value: "Kyoto, Japan",
            type: "single_line_text_field",
          },
        ],
      },
    ],
  });
  assert.equal(catalogPreview.decision, "ALLOW");
  assert.equal(catalogPreview.status, "PLANNED");
  assert.equal(mockShopify.getWriteCount(), 0);

  const discountPreview = await engine.previewPlan({
    shopDomain: SHOP_DOMAIN,
    actor: "agent-test",
    operation: "discount_plan",
    inputs: [{ code: "WINTER15", title: "Winter 15% Off", percentage: 15 }],
  });
  assert.equal(discountPreview.decision, "ALLOW");
  assert.equal(discountPreview.status, "PLANNED");
  assert.equal(mockShopify.getWriteCount(), 0);

  const contentPreview = await engine.previewPlan({
    shopDomain: SHOP_DOMAIN,
    actor: "agent-test",
    operation: "content_patch",
    inputs: [
      {
        entityType: "page",
        id: "gid://shopify/Page/3001",
        title: "Shipping & Express Delivery",
      },
      {
        entityType: "redirect",
        path: "/holiday-promo",
        target: "/collections/core-catalog",
      },
    ],
  });
  assert.equal(contentPreview.decision, "ALLOW");
  assert.equal(contentPreview.status, "PLANNED");
  assert.equal(mockShopify.getWriteCount(), 0);
});

test("(b) hard DENY negative controls refuse commitPlan with ZERO GraphQL writes", async () => {
  const { engine, mockShopify } = createTestHarness();

  const denyCases = [
    {
      name: "-50% price drop exceeds -20% cap",
      operation: "price_update",
      inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 4900 }],
      expectedCode: "PRICE_DROP_EXCEEDS_MAX",
    },
    {
      name: "$0.00 price violates minPriceCents floor",
      operation: "price_update",
      inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 0 }],
      expectedCode: "PRICE_BELOW_MIN_FLOOR",
    },
    {
      name: "negative price violates minPriceCents floor",
      operation: "price_update",
      inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: -500 }],
      expectedCode: "PRICE_BELOW_MIN_FLOOR",
    },
    {
      name: "protected tag vip-locked blocks write",
      operation: "price_update",
      inputs: [{ variantId: "gid://shopify/ProductVariant/10021", priceCents: 43000 }],
      expectedCode: "PROTECTED_ENTITY_BLOCKED",
    },
    {
      name: "protected collection flagship-locked blocks write",
      operation: "price_update",
      inputs: [{ variantId: "gid://shopify/ProductVariant/10031", priceCents: 30000 }],
      expectedCode: "PROTECTED_ENTITY_BLOCKED",
    },
    {
      name: "ARCHIVED status change blocked when allowArchivedDeletion is false",
      operation: "catalog_patch",
      inputs: [{ productId: "gid://shopify/Product/1004", status: "ARCHIVED" }],
      expectedCode: "ARCHIVED_DELETION_BLOCKED",
    },
    {
      name: "discount percentage > 30% blocked",
      operation: "discount_plan",
      inputs: [{ code: "MEGA45", title: "Mega 45%", percentage: 45 }],
      expectedCode: "DISCOUNT_EXCEEDS_MAX",
    },
  ];

  for (const tc of denyCases) {
    const preview = await engine.previewPlan({
      shopDomain: SHOP_DOMAIN,
      actor: "agent-test",
      operation: tc.operation,
      inputs: tc.inputs,
    });
    assert.equal(preview.decision, "DENY", `${tc.name}: expected DENY`);
    assert.equal(preview.status, "DENIED", `${tc.name}: expected DENIED status`);
    assert.ok(
      preview.policyResult.violations.some((v) => v.code === tc.expectedCode),
      `${tc.name}: expected violation code ${tc.expectedCode}`
    );

    // Even if approvedBy is passed, a hard DENY plan MUST still refuse with 0 writes.
    const commitRes = await engine.commitPlan({
      shopDomain: SHOP_DOMAIN,
      planId: preview.planId,
      actor: "agent-test",
      approvedBy: "merchant@store.com",
    });
    assert.equal(commitRes.committed, false, `${tc.name}: commitPlan must refuse`);
    assert.equal(commitRes.status, "DENIED", `${tc.name}: commitPlan status must be DENIED`);
    assert.equal(commitRes.graphqlWritesExecuted, 0, `${tc.name}: zero writes reported`);
    assert.equal(mockShopify.getWriteCount(), 0, `${tc.name}: zero actual mock writes`);
  }

  // NaN price: fails closed in evaluatePolicy AND rejected in previewPlan with 0 writes.
  const nanDiff = buildDiff({
    operation: "price_update",
    shopDomain: SHOP_DOMAIN,
    changes: [
      {
        entityType: "variant",
        entityId: "gid://shopify/ProductVariant/10011",
        label: "Merino Trail Crewneck / Small",
        field: "priceCents",
        before: 9800,
        after: Number.NaN,
      },
    ],
  });
  const nanEval = evaluatePolicy(DEFAULT_POLICY, nanDiff);
  assert.equal(nanEval.decision, "DENY");
  assert.ok(nanEval.violations.some((v) => v.code === "MALFORMED_NUMERIC_FIELD"));

  await assert.rejects(
    () =>
      engine.previewPlan({
        shopDomain: SHOP_DOMAIN,
        actor: "agent-test",
        operation: "price_update",
        inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: Number.NaN }],
      }),
    /finite number/i
  );
  assert.equal(mockShopify.getWriteCount(), 0);

  // Batch exceeding maxEntitiesPerBatch (both default 50 limit and tightened shop policy limit).
  const oversizedChanges = Array.from({ length: 51 }, (_, i) => ({
    entityType: "variant",
    entityId: `gid://shopify/ProductVariant/900${i}`,
    label: `Variant ${i}`,
    field: "priceCents",
    before: 5000,
    after: 5100,
  }));
  const oversizedDiff = buildDiff({
    operation: "price_update",
    shopDomain: SHOP_DOMAIN,
    changes: oversizedChanges,
  });
  const oversizedEval = evaluatePolicy(DEFAULT_POLICY, oversizedDiff);
  assert.equal(oversizedEval.decision, "DENY");
  assert.ok(oversizedEval.violations.some((v) => v.code === "BATCH_EXCEEDS_MAX_ENTITIES"));

  engine.updatePolicy(SHOP_DOMAIN, { maxEntitiesPerBatch: 2 });
  const batchPreview = await engine.previewPlan({
    shopDomain: SHOP_DOMAIN,
    actor: "agent-test",
    operation: "price_update",
    inputs: [
      { variantId: "gid://shopify/ProductVariant/10011", priceCents: 9900 },
      { variantId: "gid://shopify/ProductVariant/10012", priceCents: 9900 },
      { variantId: "gid://shopify/ProductVariant/10013", priceCents: 10300 },
    ],
  });
  assert.equal(batchPreview.decision, "DENY");
  assert.ok(
    batchPreview.policyResult.violations.some((v) => v.code === "BATCH_EXCEEDS_MAX_ENTITIES")
  );
  const batchCommit = await engine.commitPlan({
    shopDomain: SHOP_DOMAIN,
    planId: batchPreview.planId,
    actor: "agent-test",
  });
  assert.equal(batchCommit.committed, false);
  assert.equal(batchCommit.graphqlWritesExecuted, 0);
  assert.equal(mockShopify.getWriteCount(), 0);
});

test("(c) NEEDS_APPROVAL gate blocks without approvedBy and commits with approvedBy", async () => {
  const { engine, mockShopify } = createTestHarness();

  // -15% drop on 9800 cents -> 8330 cents (between 10% approval threshold and 20% hard deny)
  const preview = await engine.previewPlan({
    shopDomain: SHOP_DOMAIN,
    actor: "agent-test",
    operation: "price_update",
    inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 8330 }],
  });
  assert.equal(preview.decision, "NEEDS_APPROVAL");
  assert.equal(preview.status, "PENDING_APPROVAL");
  assert.ok(
    preview.policyResult.violations.some((v) => v.code === "PRICE_DROP_REQUIRES_APPROVAL")
  );
  assert.equal(mockShopify.getWriteCount(), 0);

  // Without approvedBy: MUST refuse with 0 writes
  const blocked = await engine.commitPlan({
    shopDomain: SHOP_DOMAIN,
    planId: preview.planId,
    actor: "agent-test",
  });
  assert.equal(blocked.committed, false);
  assert.equal(blocked.status, "PENDING_APPROVAL");
  assert.equal(blocked.graphqlWritesExecuted, 0);
  assert.equal(mockShopify.getWriteCount(), 0);

  // With approvedBy: snapshots, applies, verifies read-back, signs valid Ed25519 receipt
  const committed = await engine.commitPlan({
    shopDomain: SHOP_DOMAIN,
    planId: preview.planId,
    actor: "agent-test",
    approvedBy: "merchant@store.com",
  });
  assert.equal(committed.committed, true);
  assert.equal(committed.status, "COMMITTED");
  assert.equal(committed.verified, true);
  assert.equal(committed.mismatches.length, 0);
  assert.ok(committed.snapshotId);
  assert.ok(committed.receiptId);
  assert.equal(committed.receipt.payload.approvedBy, "merchant@store.com");
  assert.equal(mockShopify.getWriteCount(), 1);

  const sigCheck = engine.verifyReceipt(committed.receipt);
  assert.equal(sigCheck.valid, true);
  assert.equal(sigCheck.payloadHashMatches, true);
  assert.equal(sigCheck.signatureValid, true);
});

test("(d) independent read-back detects silent_price_drift fault", async () => {
  const { engine, mockShopify } = createTestHarness();
  mockShopify.setFaultMode("silent_price_drift");

  // +5% allowed price increase on 9800 cents -> 10290 cents
  const preview = await engine.previewPlan({
    shopDomain: SHOP_DOMAIN,
    actor: "agent-test",
    operation: "price_update",
    inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 10290 }],
  });
  assert.equal(preview.decision, "ALLOW");

  const committed = await engine.commitPlan({
    shopDomain: SHOP_DOMAIN,
    planId: preview.planId,
    actor: "agent-test",
  });
  assert.equal(committed.committed, true);
  assert.equal(committed.verified, false);
  assert.equal(committed.status, "COMMITTED_WITH_DRIFT");
  assert.equal(committed.userErrors.length, 0);
  assert.equal(committed.mismatches.length, 1);
  assert.equal(committed.mismatches[0].entityId, "gid://shopify/ProductVariant/10011");
  assert.equal(committed.mismatches[0].field, "priceCents");
  assert.equal(committed.mismatches[0].expected, 10290);
  assert.equal(committed.mismatches[0].actual, 10401);

  // Even a drift receipt must carry a valid Ed25519 signature attesting to the detected drift.
  assert.equal(committed.receipt.payload.verified, false);
  const sigCheck = engine.verifyReceipt(committed.receipt);
  assert.equal(sigCheck.valid, true);
});

test("(e) full 1-click rollback restores original values across all 4 ops and refuses double-rollback", async () => {
  const { engine, mockShopify } = createTestHarness();
  const initialState = mockShopify.getStoreState();

  // 1. price_update commit + rollback + double-rollback refusal
  const pricePlan = await engine.previewPlan({
    shopDomain: SHOP_DOMAIN,
    actor: "agent-test",
    operation: "price_update",
    inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 10290 }],
  });
  const priceCommit = await engine.commitPlan({
    shopDomain: SHOP_DOMAIN,
    planId: pricePlan.planId,
    actor: "agent-test",
  });
  assert.equal(priceCommit.verified, true);
  assert.equal(
    mockShopify.getStoreState().variants.find((v) => v.id === "gid://shopify/ProductVariant/10011")
      .price,
    "102.90"
  );

  const priceRollback = await engine.rollbackSnapshot({
    shopDomain: SHOP_DOMAIN,
    snapshotId: priceCommit.snapshotId,
    actor: "merchant@store.com",
  });
  assert.equal(priceRollback.rolledBack, true);
  assert.equal(priceRollback.verified, true);
  assert.equal(priceRollback.mismatches.length, 0);
  assert.equal(engine.verifyReceipt(priceRollback.receipt).valid, true);
  assert.equal(
    mockShopify.getStoreState().variants.find((v) => v.id === "gid://shopify/ProductVariant/10011")
      .price,
    initialState.variants.find((v) => v.id === "gid://shopify/ProductVariant/10011").price
  );

  // Double-rollback refusal with 0 extra GraphQL writes
  const writesBeforeDouble = mockShopify.getWriteCount();
  const secondRollback = await engine.rollbackSnapshot({
    shopDomain: SHOP_DOMAIN,
    snapshotId: priceCommit.snapshotId,
    actor: "merchant@store.com",
  });
  assert.equal(secondRollback.rolledBack, false);
  assert.equal(secondRollback.alreadyRolledBack, true);
  assert.equal(secondRollback.graphqlWritesExecuted, 0);
  assert.equal(mockShopify.getWriteCount(), writesBeforeDouble);

  // 2. catalog_patch commit + rollback
  const catPlan = await engine.previewPlan({
    shopDomain: SHOP_DOMAIN,
    actor: "agent-test",
    operation: "catalog_patch",
    inputs: [
      {
        productId: "gid://shopify/Product/1004",
        title: "Ceramic Pour-Over Dripper V2",
        tags: ["kitchen", "coffee", "limited"],
        metafields: [
          {
            namespace: "custom",
            key: "origin",
            value: "Kyoto, Japan",
            type: "single_line_text_field",
          },
          {
            namespace: "custom",
            key: "batch_tag",
            value: "2026-Q4",
            type: "single_line_text_field",
          },
        ],
      },
    ],
  });
  const catCommit = await engine.commitPlan({
    shopDomain: SHOP_DOMAIN,
    planId: catPlan.planId,
    actor: "agent-test",
  });
  assert.equal(catCommit.verified, true);
  const catRollback = await engine.rollbackSnapshot({
    shopDomain: SHOP_DOMAIN,
    snapshotId: catCommit.snapshotId,
    actor: "merchant@store.com",
  });
  assert.equal(catRollback.rolledBack, true);
  assert.equal(catRollback.verified, true);
  assert.equal(engine.verifyReceipt(catRollback.receipt).valid, true);
  const restoredProduct = mockShopify
    .getStoreState()
    .products.find((p) => p.id === "gid://shopify/Product/1004");
  const origProduct = initialState.products.find((p) => p.id === "gid://shopify/Product/1004");
  assert.equal(restoredProduct.title, origProduct.title);
  assert.deepEqual(restoredProduct.tags, origProduct.tags);
  assert.equal(
    restoredProduct.metafields.find((m) => m.key === "origin")?.value,
    "Hasami, Japan"
  );
  assert.equal(
    restoredProduct.metafields.find((m) => m.key === "batch_tag"),
    undefined
  );

  // 3. discount_plan commit + rollback
  const discPlan = await engine.previewPlan({
    shopDomain: SHOP_DOMAIN,
    actor: "agent-test",
    operation: "discount_plan",
    inputs: [
      { discountId: "gid://shopify/DiscountCodeNode/2001", percentage: 20 },
      { code: "FLASH12", title: "Flash 12%", percentage: 12 },
    ],
  });
  const discCommit = await engine.commitPlan({
    shopDomain: SHOP_DOMAIN,
    planId: discPlan.planId,
    actor: "agent-test",
  });
  assert.equal(discCommit.verified, true);
  const discRollback = await engine.rollbackSnapshot({
    shopDomain: SHOP_DOMAIN,
    snapshotId: discCommit.snapshotId,
    actor: "merchant@store.com",
  });
  assert.equal(discRollback.rolledBack, true);
  assert.equal(discRollback.verified, true);
  assert.equal(engine.verifyReceipt(discRollback.receipt).valid, true);
  const restoredWelcome = mockShopify
    .getStoreState()
    .discounts.find((d) => d.id === "gid://shopify/DiscountCodeNode/2001");
  assert.equal(restoredWelcome.percentage, 0.1);
  const restoredFlash = mockShopify
    .getStoreState()
    .discounts.find((d) => d.code === "FLASH12");
  assert.equal(restoredFlash.status, "EXPIRED");

  // 4. content_patch commit + rollback
  const contentPlan = await engine.previewPlan({
    shopDomain: SHOP_DOMAIN,
    actor: "agent-test",
    operation: "content_patch",
    inputs: [
      {
        entityType: "page",
        id: "gid://shopify/Page/3001",
        title: "Updated Shipping Policy",
        body: "<p>Ships overnight.</p>",
      },
      {
        entityType: "redirect",
        path: "/promo-temp",
        target: "/collections/core-catalog",
      },
    ],
  });
  const contentCommit = await engine.commitPlan({
    shopDomain: SHOP_DOMAIN,
    planId: contentPlan.planId,
    actor: "agent-test",
  });
  assert.equal(contentCommit.verified, true);
  const contentRollback = await engine.rollbackSnapshot({
    shopDomain: SHOP_DOMAIN,
    snapshotId: contentCommit.snapshotId,
    actor: "merchant@store.com",
  });
  assert.equal(contentRollback.rolledBack, true);
  assert.equal(contentRollback.verified, true);
  assert.equal(engine.verifyReceipt(contentRollback.receipt).valid, true);
  const restoredPage = mockShopify
    .getStoreState()
    .pages.find((p) => p.id === "gid://shopify/Page/3001");
  assert.equal(restoredPage.title, "Shipping & Delivery");
  assert.equal(
    mockShopify.getStoreState().redirects.find((r) => r.path === "/promo-temp"),
    undefined
  );
});

test("(f) Ed25519 receipt tamper negative controls fail verification", async () => {
  const { engine } = createTestHarness();
  const preview = await engine.previewPlan({
    shopDomain: SHOP_DOMAIN,
    actor: "agent-test",
    operation: "price_update",
    inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 10000 }],
  });
  const committed = await engine.commitPlan({
    shopDomain: SHOP_DOMAIN,
    planId: preview.planId,
    actor: "agent-test",
  });
  const original = committed.receipt;
  assert.equal(engine.verifyReceipt(original).valid, true);

  // Tamper 1 character in payload
  const tamperedPayload = structuredClone(original);
  tamperedPayload.payload.actor = "agent-tesX";
  const payloadCheck = engine.verifyReceipt(tamperedPayload);
  assert.equal(payloadCheck.valid, false);
  assert.equal(payloadCheck.payloadHashMatches, false);

  // Tamper 1 hex character in signatureHex
  const tamperedSig = structuredClone(original);
  const firstChar = tamperedSig.signatureHex[0];
  const flippedChar = firstChar === "0" ? "1" : "0";
  tamperedSig.signatureHex = flippedChar + tamperedSig.signatureHex.slice(1);
  const sigCheck = engine.verifyReceipt(tamperedSig);
  assert.equal(sigCheck.valid, false);
  assert.equal(sigCheck.payloadHashMatches, true);
  assert.equal(sigCheck.signatureValid, false);

  // Verify against a mismatched Ed25519 public key
  const otherKeys = generateSigningKeyPair();
  const wrongKeyCheck = verifyReceipt(original, otherKeys.publicKeyPem);
  assert.equal(wrongKeyCheck.valid, false);
  assert.equal(wrongKeyCheck.signatureValid, false);
});

test("(g) GraphQL-only 2026-10, zero-PCD scopes, throttle_once retry, and runBulkQuery", async () => {
  assert.equal(SHOPIFY_API_VERSION, "2026-10");
  assert.deepEqual(
    [...REQUIRED_SCOPES],
    ["write_products", "write_discounts", "write_content", "write_online_store_navigation"]
  );
  for (const scope of REQUIRED_SCOPES) {
    assert.equal(/orders|customers|themes/i.test(scope), false, `Forbidden scope: ${scope}`);
  }

  const mockShopify = createMockShopifyGraphQL({ faultMode: "throttle_once" });

  // REST endpoints must be rejected
  const restRes = await mockShopify.fetchImpl(
    `https://${SHOP_DOMAIN}/admin/api/2026-10/products.json`,
    {
      method: "GET",
      headers: { "X-Shopify-Access-Token": "shpat_test" },
    }
  );
  assert.equal(restRes.status, 404);

  const client = createGraphQLClient({
    shopDomain: SHOP_DOMAIN,
    accessToken: "shpat_test",
    fetchImpl: mockShopify.fetchImpl,
    baseBackoffMs: 10,
    maxBackoffMs: 100,
  });

  // throttle_once fails first attempt with THROTTLED and succeeds on retry
  const adapter = createShopifyOperationsAdapter(client);
  const targets = await adapter.readTargets("price_update", [
    { variantId: "gid://shopify/ProductVariant/10011", priceCents: 10100 },
  ]);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].before, 9800);

  const stats = client.getStats();
  assert.equal(stats.apiVersion, "2026-10");
  assert.ok(stats.totalRetries >= 1);
  assert.ok(stats.totalThrottled >= 1);
  assert.ok(stats.totalCostConsumed > 0);
  assert.ok(stats.throttleStatus.currentlyAvailable > 0);

  // runBulkQuery works over GraphQL 2026-10
  const bulk = await client.runBulkQuery("{ products { edges { node { id title } } } }");
  assert.equal(bulk.userErrors.length, 0);
  assert.equal(bulk.bulkOperation.status, "CREATED");
  assert.ok(bulk.bulkOperation.id.startsWith("gid://shopify/BulkOperation/"));
});

test("(h) createMemoryStore atomic JSON persistence reloads plans, snapshots, receipts, and tokens", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shopfoil-store-test-"));
  const persistPath = path.join(tmpDir, "state.json");

  try {
    const { engine, store } = createTestHarness({ persistPath });
    store.upsertShop({ shopDomain: SHOP_DOMAIN, accessToken: "shpat_persisted" });
    engine.updatePolicy(SHOP_DOMAIN, { maxPriceDropPct: 18 });
    const tokenRecord = store.createApiToken(SHOP_DOMAIN, "claude-code-ci");

    const preview = await engine.previewPlan({
      shopDomain: SHOP_DOMAIN,
      actor: "persist-test",
      operation: "price_update",
      inputs: [{ variantId: "gid://shopify/ProductVariant/10011", priceCents: 10150 }],
    });
    const committed = await engine.commitPlan({
      shopDomain: SHOP_DOMAIN,
      planId: preview.planId,
      actor: "persist-test",
    });

    assert.equal(fs.existsSync(persistPath), true);

    // Reload from disk in a completely fresh store instance
    const reloaded = createMemoryStore({ persistPath });
    assert.equal(reloaded.getShop(SHOP_DOMAIN)?.accessToken, "shpat_persisted");
    assert.equal(reloaded.getPolicy(SHOP_DOMAIN)?.maxPriceDropPct, 18);
    assert.equal(reloaded.getPlan(preview.planId)?.status, "COMMITTED");
    assert.equal(reloaded.getSnapshot(committed.snapshotId)?.planId, preview.planId);
    assert.equal(reloaded.getReceipt(committed.receiptId)?.verified, true);

    const resolved = reloaded.resolveApiToken(tokenRecord.token);
    assert.equal(resolved?.shopDomain, SHOP_DOMAIN);
    assert.equal(resolved?.label, "claude-code-ci");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
