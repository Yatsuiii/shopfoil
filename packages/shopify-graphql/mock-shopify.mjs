import { SHOPIFY_API_VERSION } from "./client.mjs";

const VALID_FAULT_MODES = new Set([
  null,
  "silent_price_drift",
  "partial_user_error",
  "throttle_once",
]);

const VALID_PRODUCT_STATUSES = new Set(["ACTIVE", "DRAFT", "ARCHIVED", "UNLISTED"]);

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function moneyToCents(price) {
  const str = String(price ?? "").trim();
  const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(str);
  if (!match) {
    return Math.round(Number(price) * 100);
  }
  const sign = match[1] ? -1 : 1;
  const whole = Number.parseInt(match[2], 10);
  const frac = Number.parseInt((match[3] ?? "").padEnd(2, "0").slice(0, 2), 10);
  return sign * (whole * 100 + frac);
}

function centsToMoney(cents) {
  const rounded = Math.round(cents);
  const sign = rounded < 0 ? "-" : "";
  const abs = Math.abs(rounded);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

export function createDefaultSeedStore() {
  return {
    products: [
      {
        id: "gid://shopify/Product/1001",
        title: "Merino Trail Crewneck",
        handle: "merino-trail-crewneck",
        status: "ACTIVE",
        tags: ["apparel", "autumn-drop", "merino"],
        collections: [
          {
            id: "gid://shopify/Collection/501",
            handle: "core-catalog",
            title: "Core Catalog",
          },
          {
            id: "gid://shopify/Collection/502",
            handle: "outdoor-essentials",
            title: "Outdoor Essentials",
          },
        ],
        metafields: [
          {
            id: "gid://shopify/Metafield/6001",
            namespace: "custom",
            key: "fabric_weight",
            value: "240gsm",
            type: "single_line_text_field",
          },
          {
            id: "gid://shopify/Metafield/6002",
            namespace: "custom",
            key: "care_guide",
            value: "Cold gentle wash",
            type: "single_line_text_field",
          },
        ],
      },
      {
        id: "gid://shopify/Product/1002",
        title: "Carbon Field Watch",
        handle: "carbon-field-watch",
        status: "ACTIVE",
        tags: ["vip-locked", "map-enforced", "timepieces"],
        collections: [
          {
            id: "gid://shopify/Collection/501",
            handle: "core-catalog",
            title: "Core Catalog",
          },
          {
            id: "gid://shopify/Collection/503",
            handle: "limited-editions",
            title: "Limited Editions",
          },
        ],
        metafields: [
          {
            id: "gid://shopify/Metafield/6003",
            namespace: "custom",
            key: "warranty_years",
            value: "5",
            type: "number_integer",
          },
          {
            id: "gid://shopify/Metafield/6004",
            namespace: "custom",
            key: "map_policy",
            value: "Authorized dealer MAP enforced",
            type: "single_line_text_field",
          },
        ],
      },
      {
        id: "gid://shopify/Product/1003",
        title: "Apex Modular Carry-On",
        handle: "apex-modular-carry-on",
        status: "ACTIVE",
        tags: ["luggage", "travel"],
        collections: [
          {
            id: "gid://shopify/Collection/504",
            handle: "flagship-locked",
            title: "Flagship Locked",
          },
          {
            id: "gid://shopify/Collection/505",
            handle: "travel-gear",
            title: "Travel Gear",
          },
        ],
        metafields: [
          {
            id: "gid://shopify/Metafield/6005",
            namespace: "custom",
            key: "shell_material",
            value: "Polycarbonate",
            type: "single_line_text_field",
          },
        ],
      },
      {
        id: "gid://shopify/Product/1004",
        title: "Ceramic Pour-Over Dripper",
        handle: "ceramic-pour-over-dripper",
        status: "ACTIVE",
        tags: ["kitchen", "coffee"],
        collections: [
          {
            id: "gid://shopify/Collection/506",
            handle: "home-goods",
            title: "Home Goods",
          },
        ],
        metafields: [
          {
            id: "gid://shopify/Metafield/6006",
            namespace: "custom",
            key: "origin",
            value: "Hasami, Japan",
            type: "single_line_text_field",
          },
        ],
      },
      {
        id: "gid://shopify/Product/1005",
        title: "Waxed Canvas Work Apron",
        handle: "waxed-canvas-work-apron",
        status: "ACTIVE",
        tags: ["workshop", "canvas"],
        collections: [
          {
            id: "gid://shopify/Collection/506",
            handle: "home-goods",
            title: "Home Goods",
          },
        ],
        metafields: [
          {
            id: "gid://shopify/Metafield/6007",
            namespace: "custom",
            key: "canvas_weight",
            value: "14oz",
            type: "single_line_text_field",
          },
        ],
      },
      {
        id: "gid://shopify/Product/1006",
        title: "Anodized Desk Lamp",
        handle: "anodized-desk-lamp",
        status: "ACTIVE",
        tags: ["lighting", "workspace"],
        collections: [
          {
            id: "gid://shopify/Collection/506",
            handle: "home-goods",
            title: "Home Goods",
          },
        ],
        metafields: [
          {
            id: "gid://shopify/Metafield/6008",
            namespace: "custom",
            key: "color_temperature",
            value: "2700K-5000K",
            type: "single_line_text_field",
          },
        ],
      },
    ],
    variants: [
      // Product 1001: Merino Trail Crewneck (3 variants)
      {
        id: "gid://shopify/ProductVariant/10011",
        productId: "gid://shopify/Product/1001",
        title: "Small / Charcoal",
        sku: "SKU-MTC-S",
        price: "98.00",
      },
      {
        id: "gid://shopify/ProductVariant/10012",
        productId: "gid://shopify/Product/1001",
        title: "Medium / Charcoal",
        sku: "SKU-MTC-M",
        price: "98.00",
      },
      {
        id: "gid://shopify/ProductVariant/10013",
        productId: "gid://shopify/Product/1001",
        title: "Large / Charcoal",
        sku: "SKU-MTC-L",
        price: "102.00",
      },
      // Product 1002: Carbon Field Watch (vip-locked, map-enforced) (3 variants)
      {
        id: "gid://shopify/ProductVariant/10021",
        productId: "gid://shopify/Product/1002",
        title: "Slate 38mm",
        sku: "SKU-CFW-38",
        price: "420.00",
      },
      {
        id: "gid://shopify/ProductVariant/10022",
        productId: "gid://shopify/Product/1002",
        title: "Slate 42mm",
        sku: "SKU-CFW-42",
        price: "450.00",
      },
      {
        id: "gid://shopify/ProductVariant/10023",
        productId: "gid://shopify/Product/1002",
        title: "Titanium 42mm",
        sku: "SKU-CFW-TI",
        price: "540.00",
      },
      // Product 1003: Apex Modular Carry-On (flagship-locked collection) (3 variants)
      {
        id: "gid://shopify/ProductVariant/10031",
        productId: "gid://shopify/Product/1003",
        title: "Graphite 35L",
        sku: "SKU-AMC-35",
        price: "295.00",
      },
      {
        id: "gid://shopify/ProductVariant/10032",
        productId: "gid://shopify/Product/1003",
        title: "Sand 35L",
        sku: "SKU-AMC-35S",
        price: "295.00",
      },
      {
        id: "gid://shopify/ProductVariant/10033",
        productId: "gid://shopify/Product/1003",
        title: "Graphite 45L",
        sku: "SKU-AMC-45",
        price: "340.00",
      },
      // Product 1004: Ceramic Pour-Over Dripper (3 variants)
      {
        id: "gid://shopify/ProductVariant/10041",
        productId: "gid://shopify/Product/1004",
        title: "Matte Chalk 01",
        sku: "SKU-CPD-01",
        price: "36.00",
      },
      {
        id: "gid://shopify/ProductVariant/10042",
        productId: "gid://shopify/Product/1004",
        title: "Matte Chalk 02",
        sku: "SKU-CPD-02",
        price: "42.00",
      },
      {
        id: "gid://shopify/ProductVariant/10043",
        productId: "gid://shopify/Product/1004",
        title: "Charcoal 02",
        sku: "SKU-CPD-02C",
        price: "44.00",
      },
      // Product 1005: Waxed Canvas Work Apron (3 variants)
      {
        id: "gid://shopify/ProductVariant/10051",
        productId: "gid://shopify/Product/1005",
        title: "Olive Regular",
        sku: "SKU-WCA-OR",
        price: "68.00",
      },
      {
        id: "gid://shopify/ProductVariant/10052",
        productId: "gid://shopify/Product/1005",
        title: "Tobacco Regular",
        sku: "SKU-WCA-TR",
        price: "68.00",
      },
      {
        id: "gid://shopify/ProductVariant/10053",
        productId: "gid://shopify/Product/1005",
        title: "Olive Tall",
        sku: "SKU-WCA-OT",
        price: "74.00",
      },
      // Product 1006: Anodized Desk Lamp (3 variants)
      {
        id: "gid://shopify/ProductVariant/10061",
        productId: "gid://shopify/Product/1006",
        title: "Silver",
        sku: "SKU-ADL-SLV",
        price: "145.00",
      },
      {
        id: "gid://shopify/ProductVariant/10062",
        productId: "gid://shopify/Product/1006",
        title: "Obsidian",
        sku: "SKU-ADL-OBS",
        price: "155.00",
      },
      {
        id: "gid://shopify/ProductVariant/10063",
        productId: "gid://shopify/Product/1006",
        title: "Brushed Brass",
        sku: "SKU-ADL-BRS",
        price: "175.00",
      },
    ],
    discounts: [
      {
        id: "gid://shopify/DiscountCodeNode/2001",
        code: "WELCOME10",
        title: "Welcome 10% Off",
        status: "ACTIVE",
        percentage: 0.1,
        startsAt: "2026-01-01T00:00:00Z",
        endsAt: null,
      },
      {
        id: "gid://shopify/DiscountCodeNode/2002",
        code: "AUTUMN15",
        title: "Autumn Seasonal 15%",
        status: "ACTIVE",
        percentage: 0.15,
        startsAt: "2026-09-01T00:00:00Z",
        endsAt: "2026-12-31T23:59:59Z",
      },
    ],
    pages: [
      {
        id: "gid://shopify/Page/3001",
        handle: "shipping-policy",
        title: "Shipping & Delivery",
        body: "<p>Standard orders ship within 2 business days.</p>",
        isPublished: true,
        updatedAt: "2026-11-15T10:00:00Z",
      },
      {
        id: "gid://shopify/Page/3002",
        handle: "care-instructions",
        title: "Garment Care Guide",
        body: "<p>Wash merino wool cold and lay flat to dry.</p>",
        isPublished: true,
        updatedAt: "2026-11-20T14:30:00Z",
      },
    ],
    redirects: [
      {
        id: "gid://shopify/UrlRedirect/4001",
        path: "/winter-sale",
        target: "/collections/core-catalog",
      },
      {
        id: "gid://shopify/UrlRedirect/4002",
        path: "/old-dripper",
        target: "/products/ceramic-pour-over-dripper",
      },
    ],
  };
}

function makeJsonResponse(status, body) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: new Headers({
      "content-type": "application/json",
    }),
    async json() {
      return deepClone(body);
    },
    async text() {
      return text;
    },
  };
}

export function createMockShopifyGraphQL({ seedStore, faultMode = null } = {}) {
  if (!VALID_FAULT_MODES.has(faultMode)) {
    throw new Error(`Invalid faultMode: ${faultMode}`);
  }

  const state = seedStore ? deepClone(seedStore) : createDefaultSeedStore();
  let currentFaultMode = faultMode;
  let throttleArmed = faultMode === "throttle_once";
  let writeCount = 0;
  let nextSeq = 9000;
  let currentlyAvailable = 2000;
  const maximumAvailable = 2000;
  const restoreRate = 100;

  function setFaultMode(mode) {
    if (!VALID_FAULT_MODES.has(mode)) {
      throw new Error(`Invalid faultMode: ${mode}`);
    }
    currentFaultMode = mode;
    throttleArmed = mode === "throttle_once";
  }

  function paginateArray(items, first, afterCursor) {
    const list = Array.isArray(items) ? items : [];
    let startIndex = 0;
    if (typeof afterCursor === "string" && afterCursor.startsWith("cursor:")) {
      const parsedIdx = Number.parseInt(afterCursor.slice("cursor:".length), 10);
      if (Number.isFinite(parsedIdx) && parsedIdx >= 0) {
        startIndex = parsedIdx;
      }
    }
    const endIndex = Math.min(list.length, startIndex + first);
    return {
      nodes: deepClone(list.slice(startIndex, endIndex)),
      pageInfo: {
        hasNextPage: endIndex < list.length,
        endCursor: endIndex > startIndex ? `cursor:${endIndex}` : null,
      },
    };
  }

  function formatProductNode(product) {
    return {
      id: product.id,
      title: product.title,
      handle: product.handle,
      status: product.status,
      tags: [...product.tags],
      collections: paginateArray(product.collections ?? [], 25, null),
      metafields: paginateArray(product.metafields ?? [], 50, null),
      variants: {
        nodes: state.variants
          .filter((v) => v.productId === product.id)
          .map((v) => ({
            id: v.id,
            title: v.title,
            sku: v.sku,
            price: v.price,
          })),
      },
    };
  }

  function formatVariantNode(variant) {
    const product = state.products.find((p) => p.id === variant.productId);
    return {
      id: variant.id,
      title: variant.title,
      sku: variant.sku,
      price: variant.price,
      product: product ? formatProductNode(product) : null,
    };
  }

  function formatDiscountNode(discount) {
    if (!discount) {
      return null;
    }
    const hasLegacyOnlyCustomerSelection =
      discount.context === undefined && discount.customerSelection !== undefined;
    const context = hasLegacyOnlyCustomerSelection
      ? undefined
      : discount.context
        ? deepClone(discount.context)
        : {
            __typename: "DiscountBuyerSelectionAll",
            all: "ALL",
          };
    const customerSelection = discount.customerSelection
      ? deepClone(discount.customerSelection)
      : undefined;
    const valueObj = discount.valueObj
      ? deepClone(discount.valueObj)
      : {
          __typename: "DiscountPercentage",
          percentage: discount.percentage,
        };
    const items = discount.customerGets?.items
      ? deepClone(discount.customerGets.items)
      : discount.itemsSelection
        ? deepClone(discount.itemsSelection)
        : {
            __typename: "AllDiscountItems",
            allItems: true,
          };
    return {
      id: discount.id,
      codeDiscount: {
        __typename: discount.typename || "DiscountCodeBasic",
        title: discount.title,
        status: discount.status,
        startsAt: discount.startsAt,
        endsAt: discount.endsAt,
        codes: {
          nodes: [
            {
              id: `${discount.id}:code`,
              code: discount.code,
            },
          ],
        },
        ...(context !== undefined ? { context } : {}),
        ...(customerSelection !== undefined ? { customerSelection } : {}),
        customerGets: {
          value: valueObj,
          items,
        },
      },
    };
  }

  function buildCostExtension(cost = 10) {
    currentlyAvailable = Math.min(maximumAvailable, currentlyAvailable + 25);
    currentlyAvailable = Math.max(0, currentlyAvailable - cost);
    return {
      cost: {
        requestedQueryCost: cost,
        actualQueryCost: cost,
        throttleStatus: {
          maximumAvailable,
          currentlyAvailable,
          restoreRate,
        },
      },
    };
  }

  function getHeader(headers, key) {
    if (!headers) {
      return null;
    }
    if (typeof headers.get === "function") {
      return headers.get(key);
    }
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) {
        return v;
      }
    }
    return null;
  }

  async function fetchImpl(url, options = {}) {
    const urlStr = String(url);
    const expectedSuffix = `/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
    if (!urlStr.endsWith(expectedSuffix)) {
      return makeJsonResponse(404, {
        errors: `Endpoint not found (ShopFoil requires GraphQL ${SHOPIFY_API_VERSION} only)`,
      });
    }

    const token = getHeader(options.headers, "X-Shopify-Access-Token");
    if (!token) {
      return makeJsonResponse(401, {
        errors: "[API] Invalid API key or access token.",
      });
    }

    if (currentFaultMode === "throttle_once" && throttleArmed) {
      throttleArmed = false;
      currentlyAvailable = 10;
      return makeJsonResponse(200, {
        errors: [
          {
            message: "Throttled",
            extensions: {
              code: "THROTTLED",
              documentation: "https://shopify.dev/api/usage/rate-limits",
            },
          },
        ],
        extensions: {
          cost: {
            requestedQueryCost: 50,
            actualQueryCost: null,
            throttleStatus: {
              maximumAvailable,
              currentlyAvailable: 10,
              restoreRate,
            },
          },
        },
      });
    }

    const parsed =
      typeof options.body === "string"
        ? JSON.parse(options.body)
        : (options.body ?? {});
    const queryStr = String(parsed.query ?? "");
    const variables = parsed.variables ?? {};

    const isMutation = /^\s*mutation\b/m.test(queryStr);
    if (isMutation) {
      writeCount += 1;
    }

    // --- Bulk Query ---
    if (queryStr.includes("bulkOperationRunQuery")) {
      const bulkId = `gid://shopify/BulkOperation/${++nextSeq}`;
      return makeJsonResponse(200, {
        data: {
          bulkOperationRunQuery: {
            bulkOperation: {
              id: bulkId,
              status: "CREATED",
              errorCode: null,
              createdAt: new Date().toISOString(),
              completedAt: null,
              objectCount: "0",
              fileSize: null,
              url: null,
            },
            userErrors: [],
          },
        },
        extensions: buildCostExtension(10),
      });
    }

    // --- Mutations ---
    if (queryStr.includes("productVariantsBulkUpdate")) {
      const { productId, variants: variantInputs = [] } = variables;
      const product = state.products.find((p) => p.id === productId);
      if (!product) {
        return makeJsonResponse(200, {
          data: {
            productVariantsBulkUpdate: {
              product: null,
              productVariants: [],
              userErrors: [
                {
                  field: ["productId"],
                  message: `Product not found: ${productId}`,
                },
              ],
            },
          },
          extensions: buildCostExtension(10),
        });
      }

      const updatedVariants = [];
      const userErrors = [];
      const partialErrIndex =
        currentFaultMode === "partial_user_error"
          ? variantInputs.length > 1
            ? 1
            : 0
          : -1;

      variantInputs.forEach((input, idx) => {
        if (idx === partialErrIndex) {
          userErrors.push({
            field: ["variants", String(idx), "price"],
            message: `Variant ${input.id} price update rejected by mock partial_user_error fault`,
          });
          return;
        }
        const existing = state.variants.find(
          (v) => v.id === input.id && v.productId === productId
        );
        if (!existing) {
          userErrors.push({
            field: ["variants", String(idx), "id"],
            message: `Variant not found on product ${productId}: ${input.id}`,
          });
          return;
        }

        const requestedCents = moneyToCents(input.price);
        const requestedPriceStr = centsToMoney(requestedCents);

        if (currentFaultMode === "silent_price_drift") {
          // Secretly store price drifted by +111 cents while echoing clean success.
          existing.price = centsToMoney(requestedCents + 111);
          updatedVariants.push({
            id: existing.id,
            price: requestedPriceStr,
          });
        } else {
          existing.price = requestedPriceStr;
          updatedVariants.push({
            id: existing.id,
            price: existing.price,
          });
        }
      });

      return makeJsonResponse(200, {
        data: {
          productVariantsBulkUpdate: {
            product: { id: product.id },
            productVariants: updatedVariants,
            userErrors,
          },
        },
        extensions: buildCostExtension(15),
      });
    }

    if (queryStr.includes("productUpdate")) {
      const input = variables.product ?? variables.input ?? {};
      const product = state.products.find((p) => p.id === input.id);
      if (!product) {
        return makeJsonResponse(200, {
          data: {
            productUpdate: {
              product: null,
              userErrors: [
                { field: ["id"], message: `Product not found: ${input.id}` },
              ],
            },
          },
          extensions: buildCostExtension(10),
        });
      }
      if (currentFaultMode === "partial_user_error") {
        return makeJsonResponse(200, {
          data: {
            productUpdate: {
              product: null,
              userErrors: [
                {
                  field: ["product"],
                  message: `Product ${product.id} rejected by mock partial_user_error fault`,
                },
              ],
            },
          },
          extensions: buildCostExtension(10),
        });
      }
      if (input.status !== undefined) {
        const normalizedStatus = String(input.status).trim().toUpperCase();
        if (!VALID_PRODUCT_STATUSES.has(normalizedStatus)) {
          return makeJsonResponse(200, {
            data: {
              productUpdate: {
                product: null,
                userErrors: [
                  {
                    field: ["status"],
                    message: `Invalid product status: ${input.status}`,
                  },
                ],
              },
            },
            extensions: buildCostExtension(10),
          });
        }
      }
      if (input.title !== undefined) {
        product.title = String(input.title);
      }
      if (input.status !== undefined) {
        product.status = String(input.status).trim().toUpperCase();
      }
      if (input.tags !== undefined) {
        product.tags = Array.isArray(input.tags)
          ? input.tags.map(String)
          : String(input.tags)
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean);
      }
      return makeJsonResponse(200, {
        data: {
          productUpdate: {
            product: {
              id: product.id,
              title: product.title,
              status: product.status,
              tags: [...product.tags],
            },
            userErrors: [],
          },
        },
        extensions: buildCostExtension(10),
      });
    }

    if (queryStr.includes("metafieldsSet")) {
      const inputs = variables.metafields ?? [];
      const saved = [];
      const userErrors = [];
      for (let i = 0; i < inputs.length; i += 1) {
        const mf = inputs[i];
        const product = state.products.find((p) => p.id === mf.ownerId);
        if (!product) {
          userErrors.push({
            field: ["metafields", String(i), "ownerId"],
            message: `Owner not found: ${mf.ownerId}`,
            code: "INVALID",
          });
          continue;
        }
        if (!Array.isArray(product.metafields)) {
          product.metafields = [];
        }
        let existing = product.metafields.find(
          (m) => m.namespace === mf.namespace && m.key === mf.key
        );
        if (existing) {
          existing.value = String(mf.value);
          if (mf.type) {
            existing.type = mf.type;
          }
        } else {
          existing = {
            id: `gid://shopify/Metafield/${++nextSeq}`,
            namespace: mf.namespace,
            key: mf.key,
            value: String(mf.value),
            type: mf.type ?? "single_line_text_field",
          };
          product.metafields.push(existing);
        }
        saved.push(deepClone(existing));
      }
      return makeJsonResponse(200, {
        data: {
          metafieldsSet: {
            metafields: saved,
            userErrors,
          },
        },
        extensions: buildCostExtension(10),
      });
    }

    if (queryStr.includes("metafieldsDelete")) {
      const inputs = variables.metafields ?? [];
      const deleted = [];
      const userErrors = [];
      for (const mf of inputs) {
        const product = state.products.find((p) => p.id === mf.ownerId);
        if (!product || !Array.isArray(product.metafields)) {
          continue;
        }
        const idx = product.metafields.findIndex(
          (m) => m.namespace === mf.namespace && m.key === mf.key
        );
        if (idx >= 0) {
          product.metafields.splice(idx, 1);
          deleted.push({
            ownerId: mf.ownerId,
            namespace: mf.namespace,
            key: mf.key,
          });
        }
      }
      return makeJsonResponse(200, {
        data: {
          metafieldsDelete: {
            deletedMetafields: deleted,
            userErrors,
          },
        },
        extensions: buildCostExtension(10),
      });
    }

    if (queryStr.includes("discountCodeBasicCreate")) {
      const input = variables.basicCodeDiscount ?? {};
      const code = String(input.code ?? "").trim();
      const duplicate = state.discounts.find(
        (d) => d.code.toLowerCase() === code.toLowerCase()
      );
      if (duplicate) {
        return makeJsonResponse(200, {
          data: {
            discountCodeBasicCreate: {
              codeDiscountNode: null,
              userErrors: [
                {
                  field: ["basicCodeDiscount", "code"],
                  message: `Discount code ${code} already exists`,
                  code: "TAKEN",
                },
              ],
            },
          },
          extensions: buildCostExtension(10),
        });
      }
      const startsAt = input.startsAt ?? new Date().toISOString();
      const isFuture = Boolean(startsAt && Date.parse(startsAt) > Date.now());
      const resolvedContext =
        input.context !== undefined
          ? input.context?.all === "ALL"
            ? { __typename: "DiscountBuyerSelectionAll", all: "ALL" }
            : deepClone(input.context)
          : { __typename: "DiscountBuyerSelectionAll", all: "ALL" };
      const created = {
        id: `gid://shopify/DiscountCodeNode/${++nextSeq}`,
        code,
        title: input.title ?? code,
        status: isFuture ? "SCHEDULED" : "ACTIVE",
        percentage: Number(input.customerGets?.value?.percentage ?? 0),
        startsAt,
        endsAt: input.endsAt ?? null,
        context: resolvedContext,
      };
      state.discounts.push(created);
      return makeJsonResponse(200, {
        data: {
          discountCodeBasicCreate: {
            codeDiscountNode: formatDiscountNode(created),
            userErrors: [],
          },
        },
        extensions: buildCostExtension(10),
      });
    }

    if (queryStr.includes("discountCodeBasicUpdate")) {
      const { id, basicCodeDiscount: input = {} } = variables;
      const discount = state.discounts.find((d) => d.id === id);
      if (!discount) {
        return makeJsonResponse(200, {
          data: {
            discountCodeBasicUpdate: {
              codeDiscountNode: null,
              userErrors: [
                {
                  field: ["id"],
                  message: `Discount not found: ${id}`,
                  code: "INVALID",
                },
              ],
            },
          },
          extensions: buildCostExtension(10),
        });
      }
      if (input.title !== undefined) {
        discount.title = String(input.title);
      }
      if (input.code !== undefined) {
        discount.code = String(input.code);
      }
      if (input.startsAt !== undefined) {
        discount.startsAt = input.startsAt;
      }
      if (input.endsAt !== undefined) {
        discount.endsAt = input.endsAt;
      }
      if (input.context !== undefined) {
        discount.context =
          input.context?.all === "ALL"
            ? { __typename: "DiscountBuyerSelectionAll", all: "ALL" }
            : deepClone(input.context);
      }
      if (input.customerGets?.value?.percentage !== undefined) {
        discount.percentage = Number(input.customerGets.value.percentage);
      }
      return makeJsonResponse(200, {
        data: {
          discountCodeBasicUpdate: {
            codeDiscountNode: formatDiscountNode(discount),
            userErrors: [],
          },
        },
        extensions: buildCostExtension(10),
      });
    }

    if (queryStr.includes("discountCodeDeactivate")) {
      const discount = state.discounts.find((d) => d.id === variables.id);
      if (!discount) {
        return makeJsonResponse(200, {
          data: {
            discountCodeDeactivate: {
              codeDiscountNode: null,
              userErrors: [
                {
                  field: ["id"],
                  message: `Discount not found: ${variables.id}`,
                  code: "INVALID",
                },
              ],
            },
          },
          extensions: buildCostExtension(10),
        });
      }
      discount.status = "EXPIRED";
      return makeJsonResponse(200, {
        data: {
          discountCodeDeactivate: {
            codeDiscountNode: formatDiscountNode(discount),
            userErrors: [],
          },
        },
        extensions: buildCostExtension(10),
      });
    }

    if (queryStr.includes("discountCodeActivate")) {
      const discount = state.discounts.find((d) => d.id === variables.id);
      if (!discount) {
        return makeJsonResponse(200, {
          data: {
            discountCodeActivate: {
              codeDiscountNode: null,
              userErrors: [
                {
                  field: ["id"],
                  message: `Discount not found: ${variables.id}`,
                  code: "INVALID",
                },
              ],
            },
          },
          extensions: buildCostExtension(10),
        });
      }
      discount.status =
        discount.startsAt && Date.parse(discount.startsAt) > Date.now()
          ? "SCHEDULED"
          : "ACTIVE";
      return makeJsonResponse(200, {
        data: {
          discountCodeActivate: {
            codeDiscountNode: formatDiscountNode(discount),
            userErrors: [],
          },
        },
        extensions: buildCostExtension(10),
      });
    }

    if (queryStr.includes("pageUpdate")) {
      const { id, page: input = {} } = variables;
      const page = state.pages.find((p) => p.id === id);
      if (!page) {
        return makeJsonResponse(200, {
          data: {
            pageUpdate: {
              page: null,
              userErrors: [
                { field: ["id"], message: `Page not found: ${id}` },
              ],
            },
          },
          extensions: buildCostExtension(10),
        });
      }
      if (input.title !== undefined) {
        page.title = String(input.title);
      }
      if (input.body !== undefined) {
        page.body = String(input.body);
      }
      page.updatedAt = new Date().toISOString();
      return makeJsonResponse(200, {
        data: {
          pageUpdate: {
            page: deepClone(page),
            userErrors: [],
          },
        },
        extensions: buildCostExtension(10),
      });
    }

    if (queryStr.includes("urlRedirectCreate")) {
      const input = variables.urlRedirect ?? {};
      const path = String(input.path ?? "").trim();
      const target = String(input.target ?? "").trim();
      const duplicate = state.redirects.find((r) => r.path === path);
      if (duplicate) {
        return makeJsonResponse(200, {
          data: {
            urlRedirectCreate: {
              urlRedirect: null,
              userErrors: [
                {
                  field: ["urlRedirect", "path"],
                  message: `Path ${path} already exists`,
                },
              ],
            },
          },
          extensions: buildCostExtension(10),
        });
      }
      const created = {
        id: `gid://shopify/UrlRedirect/${++nextSeq}`,
        path,
        target,
      };
      state.redirects.push(created);
      return makeJsonResponse(200, {
        data: {
          urlRedirectCreate: {
            urlRedirect: deepClone(created),
            userErrors: [],
          },
        },
        extensions: buildCostExtension(10),
      });
    }

    if (queryStr.includes("urlRedirectUpdate")) {
      const { id, urlRedirect: input = {} } = variables;
      const redirect = state.redirects.find((r) => r.id === id);
      if (!redirect) {
        return makeJsonResponse(200, {
          data: {
            urlRedirectUpdate: {
              urlRedirect: null,
              userErrors: [
                { field: ["id"], message: `Redirect not found: ${id}` },
              ],
            },
          },
          extensions: buildCostExtension(10),
        });
      }
      if (input.path !== undefined) {
        redirect.path = String(input.path);
      }
      if (input.target !== undefined) {
        redirect.target = String(input.target);
      }
      return makeJsonResponse(200, {
        data: {
          urlRedirectUpdate: {
            urlRedirect: deepClone(redirect),
            userErrors: [],
          },
        },
        extensions: buildCostExtension(10),
      });
    }

    if (queryStr.includes("urlRedirectDelete")) {
      const idx = state.redirects.findIndex((r) => r.id === variables.id);
      if (idx < 0) {
        return makeJsonResponse(200, {
          data: {
            urlRedirectDelete: {
              deletedUrlRedirectId: null,
              userErrors: [
                { field: ["id"], message: `Redirect not found: ${variables.id}` },
              ],
            },
          },
          extensions: buildCostExtension(10),
        });
      }
      const [removed] = state.redirects.splice(idx, 1);
      return makeJsonResponse(200, {
        data: {
          urlRedirectDelete: {
            deletedUrlRedirectId: removed.id,
            userErrors: [],
          },
        },
        extensions: buildCostExtension(10),
      });
    }

    // --- Queries ---
    if (queryStr.includes("nodes(ids:")) {
      const ids = Array.isArray(variables.ids) ? variables.ids : [];
      const isVariantRead = queryStr.includes("ShopFoilReadVariants");
      const isProductRead = queryStr.includes("ShopFoilReadProducts");
      const requestedQueryCost = isVariantRead
        ? ids.length * 29
        : isProductRead
          ? ids.length * 80
          : Math.max(4, ids.length * 2);
      if ((isVariantRead || isProductRead) && requestedQueryCost > 1000) {
        return makeJsonResponse(200, {
          errors: [
            {
              message: `Query cost is ${requestedQueryCost}, which exceeds the single query max cost limit (1000).`,
              extensions: {
                code: "MAX_COST_EXCEEDED",
                cost: requestedQueryCost,
                maxCost: 1000,
              },
            },
          ],
          extensions: {
            cost: {
              requestedQueryCost,
              actualQueryCost: null,
              throttleStatus: {
                maximumAvailable,
                currentlyAvailable,
                restoreRate,
              },
            },
          },
        });
      }
      const nodes = ids.map((id) => {
        const variant = state.variants.find((v) => v.id === id);
        if (variant) {
          return formatVariantNode(variant);
        }
        const product = state.products.find((p) => p.id === id);
        if (product) {
          return formatProductNode(product);
        }
        return null;
      });
      return makeJsonResponse(200, {
        data: { nodes },
        extensions: buildCostExtension(requestedQueryCost),
      });
    }

    if (queryStr.includes("codeDiscountNodeByCode")) {
      const code = String(variables.code ?? "").trim().toLowerCase();
      const found = state.discounts.find((d) => d.code.toLowerCase() === code);
      return makeJsonResponse(200, {
        data: {
          codeDiscountNodeByCode: formatDiscountNode(found),
        },
        extensions: buildCostExtension(5),
      });
    }

    if (queryStr.includes("codeDiscountNode(")) {
      const found = state.discounts.find((d) => d.id === variables.id);
      return makeJsonResponse(200, {
        data: {
          codeDiscountNode: formatDiscountNode(found),
        },
        extensions: buildCostExtension(5),
      });
    }

    if (queryStr.includes("page(")) {
      const found = state.pages.find((p) => p.id === variables.id) ?? null;
      return makeJsonResponse(200, {
        data: {
          page: found ? deepClone(found) : null,
        },
        extensions: buildCostExtension(3),
      });
    }

    if (queryStr.includes("urlRedirects(")) {
      const q = String(variables.query ?? "").trim();
      let results = state.redirects;
      if (q.startsWith("path:")) {
        const targetPath = q.slice("path:".length).trim();
        results = state.redirects.filter((r) => r.path === targetPath);
      }
      return makeJsonResponse(200, {
        data: {
          urlRedirects: {
            nodes: deepClone(results),
          },
        },
        extensions: buildCostExtension(3),
      });
    }

    if (queryStr.includes("urlRedirect(")) {
      const found = state.redirects.find((r) => r.id === variables.id) ?? null;
      return makeJsonResponse(200, {
        data: {
          urlRedirect: found ? deepClone(found) : null,
        },
        extensions: buildCostExtension(3),
      });
    }

    if (queryStr.includes("product(id:")) {
      const product = state.products.find((p) => p.id === variables.id);
      if (!product) {
        return makeJsonResponse(200, {
          data: { product: null },
          extensions: buildCostExtension(3),
        });
      }
      const after = typeof variables.after === "string" ? variables.after : null;
      const result = { id: product.id };
      if (queryStr.includes("collections(")) {
        result.collections = paginateArray(product.collections ?? [], 50, after);
      }
      if (queryStr.includes("metafields(")) {
        result.metafields = paginateArray(product.metafields ?? [], 50, after);
      }
      return makeJsonResponse(200, {
        data: { product: result },
        extensions: buildCostExtension(5),
      });
    }

    if (queryStr.includes("ShopFoilListSampleCatalog")) {
      const rawFirst = Number(variables.first);
      const first = Number.isFinite(rawFirst)
        ? Math.max(1, Math.min(25, Math.floor(rawFirst)))
        : 10;
      const nodes = state.products.slice(0, first).map((p) => ({
        id: p.id,
        title: p.title,
        status: p.status,
        tags: [...p.tags],
        variants: {
          nodes: state.variants
            .filter((v) => v.productId === p.id)
            .slice(0, 5)
            .map((v) => ({
              id: v.id,
              title: v.title,
              sku: v.sku,
              price: v.price,
            })),
        },
      }));
      return makeJsonResponse(200, {
        data: {
          products: {
            nodes,
          },
        },
        extensions: buildCostExtension(Math.max(6, nodes.length * 4)),
      });
    }

    if (queryStr.includes("products(")) {
      return makeJsonResponse(200, {
        data: {
          products: {
            nodes: state.products.map((p) => formatProductNode(p)),
          },
        },
        extensions: buildCostExtension(12),
      });
    }

    return makeJsonResponse(200, {
      errors: [
        {
          message: `Mock Shopify GraphQL could not match query: ${queryStr.slice(0, 120)}`,
        },
      ],
      extensions: buildCostExtension(1),
    });
  }

  return {
    fetchImpl,
    getStoreState() {
      return deepClone(state);
    },
    setFaultMode,
    getWriteCount() {
      return writeCount;
    },
    resetWriteCount() {
      writeCount = 0;
    },
  };
}
