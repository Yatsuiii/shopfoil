import { createHash } from "node:crypto";

const SUPPORTED_OPERATIONS = new Set([
  "price_update",
  "catalog_patch",
  "discount_plan",
  "content_patch",
]);

const MAX_VARIANT_READ_BATCH_SIZE = 25;
const MAX_PRODUCT_READ_BATCH_SIZE = 10;
const MAX_MUTATION_BATCH_SIZE = 250;
const VALID_PRODUCT_STATUSES = new Set(["ACTIVE", "DRAFT", "ARCHIVED", "UNLISTED"]);

const LIST_SAMPLE_CATALOG_QUERY = `
  query ShopFoilListSampleCatalog($first: Int!) {
    products(first: $first) {
      nodes {
        id
        title
        status
        tags
        variants(first: 5) {
          nodes {
            id
            title
            sku
            price
          }
        }
      }
    }
  }
`;

const READ_VARIANTS_QUERY = `
  query ShopFoilReadVariants($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on ProductVariant {
        id
        title
        sku
        price
        product {
          id
          title
          handle
          status
          tags
          collections(first: 25) {
            nodes {
              id
              handle
              title
            }
            pageInfo {
              hasNextPage
              endCursor
            }
          }
        }
      }
    }
  }
`;

const READ_PRODUCTS_QUERY = `
  query ShopFoilReadProducts($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product {
        id
        title
        handle
        status
        tags
        collections(first: 25) {
          nodes {
            id
            handle
            title
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
        metafields(first: 50) {
          nodes {
            id
            namespace
            key
            value
            type
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }
  }
`;

const READ_PRODUCT_COLLECTIONS_PAGE_QUERY = `
  query ShopFoilReadProductCollectionsPage($id: ID!, $after: String!) {
    product(id: $id) {
      id
      collections(first: 50, after: $after) {
        nodes {
          id
          handle
          title
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
`;

const READ_PRODUCT_METAFIELDS_PAGE_QUERY = `
  query ShopFoilReadProductMetafieldsPage($id: ID!, $after: String!) {
    product(id: $id) {
      id
      metafields(first: 50, after: $after) {
        nodes {
          id
          namespace
          key
          value
          type
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
`;

const READ_DISCOUNT_BY_ID_QUERY = `
  query ShopFoilReadDiscountById($id: ID!) {
    codeDiscountNode(id: $id) {
      id
      codeDiscount {
        __typename
        ... on DiscountCodeBasic {
          title
          status
          startsAt
          endsAt
          codes(first: 5) {
            nodes {
              id
              code
            }
          }
          context {
            __typename
            ... on DiscountBuyerSelectionAll {
              all
            }
          }
          customerGets {
            value {
              __typename
              ... on DiscountPercentage {
                percentage
              }
            }
            items {
              __typename
              ... on AllDiscountItems {
                allItems
              }
            }
          }
        }
      }
    }
  }
`;

const READ_DISCOUNT_BY_CODE_QUERY = `
  query ShopFoilReadDiscountByCode($code: String!) {
    codeDiscountNodeByCode(code: $code) {
      id
      codeDiscount {
        __typename
        ... on DiscountCodeBasic {
          title
          status
          startsAt
          endsAt
          codes(first: 5) {
            nodes {
              id
              code
            }
          }
          context {
            __typename
            ... on DiscountBuyerSelectionAll {
              all
            }
          }
          customerGets {
            value {
              __typename
              ... on DiscountPercentage {
                percentage
              }
            }
            items {
              __typename
              ... on AllDiscountItems {
                allItems
              }
            }
          }
        }
      }
    }
  }
`;

const READ_PAGE_QUERY = `
  query ShopFoilReadPage($id: ID!) {
    page(id: $id) {
      id
      handle
      title
      body
      isPublished
      updatedAt
    }
  }
`;

const READ_REDIRECT_BY_ID_QUERY = `
  query ShopFoilReadRedirectById($id: ID!) {
    urlRedirect(id: $id) {
      id
      path
      target
    }
  }
`;

const READ_REDIRECTS_BY_QUERY = `
  query ShopFoilReadRedirectsByQuery($query: String!) {
    urlRedirects(first: 10, query: $query) {
      nodes {
        id
        path
        target
      }
    }
  }
`;

const PRODUCT_VARIANTS_BULK_UPDATE_MUTATION = `
  mutation ShopFoilVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      product {
        id
      }
      productVariants {
        id
        price
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const PRODUCT_UPDATE_MUTATION = `
  mutation ShopFoilProductUpdate($product: ProductUpdateInput!) {
    productUpdate(product: $product) {
      product {
        id
        title
        status
        tags
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const METAFIELDS_SET_MUTATION = `
  mutation ShopFoilMetafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields {
        id
        namespace
        key
        value
        type
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

const METAFIELDS_DELETE_MUTATION = `
  mutation ShopFoilMetafieldsDelete($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) {
      deletedMetafields {
        ownerId
        namespace
        key
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const DISCOUNT_CODE_BASIC_CREATE_MUTATION = `
  mutation ShopFoilDiscountCodeBasicCreate($basicCodeDiscount: DiscountCodeBasicInput!) {
    discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
      codeDiscountNode {
        id
        codeDiscount {
          ... on DiscountCodeBasic {
            title
            status
            startsAt
            endsAt
          }
        }
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

const DISCOUNT_CODE_BASIC_UPDATE_MUTATION = `
  mutation ShopFoilDiscountCodeBasicUpdate($id: ID!, $basicCodeDiscount: DiscountCodeBasicInput!) {
    discountCodeBasicUpdate(id: $id, basicCodeDiscount: $basicCodeDiscount) {
      codeDiscountNode {
        id
        codeDiscount {
          ... on DiscountCodeBasic {
            title
            status
            startsAt
            endsAt
          }
        }
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

const DISCOUNT_CODE_DEACTIVATE_MUTATION = `
  mutation ShopFoilDiscountCodeDeactivate($id: ID!) {
    discountCodeDeactivate(id: $id) {
      codeDiscountNode {
        id
        codeDiscount {
          ... on DiscountCodeBasic {
            status
          }
        }
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

const DISCOUNT_CODE_ACTIVATE_MUTATION = `
  mutation ShopFoilDiscountCodeActivate($id: ID!) {
    discountCodeActivate(id: $id) {
      codeDiscountNode {
        id
        codeDiscount {
          ... on DiscountCodeBasic {
            status
          }
        }
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

const PAGE_UPDATE_MUTATION = `
  mutation ShopFoilPageUpdate($id: ID!, $page: PageUpdateInput!) {
    pageUpdate(id: $id, page: $page) {
      page {
        id
        handle
        title
        body
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const URL_REDIRECT_CREATE_MUTATION = `
  mutation ShopFoilUrlRedirectCreate($urlRedirect: UrlRedirectInput!) {
    urlRedirectCreate(urlRedirect: $urlRedirect) {
      urlRedirect {
        id
        path
        target
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const URL_REDIRECT_UPDATE_MUTATION = `
  mutation ShopFoilUrlRedirectUpdate($id: ID!, $urlRedirect: UrlRedirectInput!) {
    urlRedirectUpdate(id: $id, urlRedirect: $urlRedirect) {
      urlRedirect {
        id
        path
        target
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const URL_REDIRECT_DELETE_MUTATION = `
  mutation ShopFoilUrlRedirectDelete($id: ID!) {
    urlRedirectDelete(id: $id) {
      deletedUrlRedirectId
      userErrors {
        field
        message
      }
    }
  }
`;

function canonicalStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  const entries = keys.map(
    (k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`
  );
  return `{${entries.join(",")}}`;
}

function sha256Hex(input) {
  return createHash("sha256").update(String(input), "utf8").digest("hex");
}

function moneyStringToCents(price) {
  if (typeof price === "number" && Number.isFinite(price)) {
    return Math.round(price * 100);
  }
  const str = String(price ?? "").trim();
  const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(str);
  if (!match) {
    throw new Error(`Invalid Shopify money string: ${price}`);
  }
  const sign = match[1] ? -1 : 1;
  const whole = Number.parseInt(match[2], 10);
  const fracRaw = (match[3] ?? "").padEnd(2, "0").slice(0, 2);
  const frac = Number.parseInt(fracRaw, 10);
  return sign * (whole * 100 + frac);
}

function centsToMoneyString(cents) {
  if (typeof cents !== "number" || !Number.isFinite(cents)) {
    throw new Error(`Invalid priceCents: ${cents}`);
  }
  const rounded = Math.round(cents);
  const sign = rounded < 0 ? "-" : "";
  const abs = Math.abs(rounded);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${sign}${whole}.${frac}`;
}

function normalizePath(rawPath) {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) {
    return "";
  }
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function normalizeTagsList(tags) {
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

function tagSetsEqual(a, b) {
  const left = [...new Set(normalizeTagsList(a))].sort();
  const right = [...new Set(normalizeTagsList(b))].sort();
  if (left.length !== right.length) {
    return false;
  }
  return left.every((val, idx) => val === right[idx]);
}

function pctFromShopifyFloat(floatVal) {
  if (typeof floatVal !== "number" || !Number.isFinite(floatVal)) {
    return 0;
  }
  return Number((floatVal * 100).toFixed(4));
}

function shopifyFloatFromPct(pct) {
  const num = Number(pct);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid discount percentage: ${pct}`);
  }
  return Number((num / 100).toFixed(6));
}

function chunkArray(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function nowWholeSecondIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function timestampsEqual(a, b) {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  const ta = Date.parse(String(a));
  const tb = Date.parse(String(b));
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return Math.floor(ta / 1000) === Math.floor(tb / 1000);
  }
  return String(a) === String(b);
}

function isBasicPercentageDiscount(discount) {
  if (!discount || typeof discount !== "object") {
    return false;
  }
  if (discount.discountType && discount.discountType !== "DiscountCodeBasic") {
    return false;
  }
  if (discount.valueType && discount.valueType !== "DiscountPercentage") {
    return false;
  }
  return typeof discount.percentage === "number" && Number.isFinite(discount.percentage);
}

function assertBasicPercentageDiscount(discount) {
  if (!isBasicPercentageDiscount(discount)) {
    throw new Error(
      "Only percentage-based DiscountCodeBasic discounts can be updated in v1; refusing to overwrite fixed-amount or non-basic discount"
    );
  }
}

function isUntargetedDiscount(d) {
  if (!d || typeof d !== "object") {
    return false;
  }
  const hasAllBuyers =
    d.context !== undefined
      ? d.context?.__typename === "DiscountBuyerSelectionAll" && d.context?.all === "ALL"
      : d.customerSelection !== undefined
        ? d.customerSelection?.__typename === "DiscountCustomerAll" &&
          d.customerSelection?.allCustomers === true
        : false;
  return hasAllBuyers && d.allItems === true;
}

function assertUntargetedDiscount(discount) {
  if (!isUntargetedDiscount(discount)) {
    throw new Error(
      "Updating targeted discounts with custom customer/item segments is not supported in v1; refusing to widen scope"
    );
  }
}

function extractDiscountNode(node) {
  if (!node || !node.codeDiscount) {
    return null;
  }
  const d = node.codeDiscount;
  const discountType = d.__typename ?? null;
  const valueType = d.customerGets?.value?.__typename ?? null;
  const isBasic = !discountType || discountType === "DiscountCodeBasic";
  const isPctValue = !valueType || valueType === "DiscountPercentage";
  const primaryCode = d.codes?.nodes?.[0]?.code ?? null;
  const rawPct =
    isBasic && isPctValue ? d.customerGets?.value?.percentage : undefined;
  const hasNumericPct = typeof rawPct === "number" && Number.isFinite(rawPct);
  const allCustomers =
    d.context !== undefined
      ? d.context?.__typename === "DiscountBuyerSelectionAll" && d.context?.all === "ALL"
      : d.customerSelection !== undefined
        ? d.customerSelection?.__typename === "DiscountCustomerAll" &&
          d.customerSelection?.allCustomers === true
        : false;
  const allItems =
    d.customerGets?.items?.__typename !== undefined
      ? d.customerGets.items.__typename === "AllDiscountItems" &&
        d.customerGets.items.allItems === true
      : d.customerGets?.items?.allItems === true;
  return {
    id: node.id,
    code: primaryCode,
    title: d.title ?? "",
    status: d.status ?? "ACTIVE",
    startsAt: d.startsAt ?? null,
    endsAt: d.endsAt ?? null,
    percentage: hasNumericPct ? pctFromShopifyFloat(rawPct) : null,
    allCustomers,
    allItems,
    discountType,
    valueType,
    context: d.context,
    customerSelection: d.customerSelection,
    customerSelectionType: d.context?.__typename ?? d.customerSelection?.__typename ?? null,
    itemsSelectionType: d.customerGets?.items?.__typename ?? null,
  };
}

function assertOperation(operation) {
  if (!SUPPORTED_OPERATIONS.has(operation)) {
    throw new Error(
      `Unsupported operation "${operation}". Expected one of: ${[...SUPPORTED_OPERATIONS].join(", ")}`
    );
  }
}

function inferOperationFromChanges(changes) {
  if (!Array.isArray(changes) || changes.length === 0) {
    return "unknown";
  }
  const types = new Set(changes.map((c) => c.entityType));
  if (types.size === 1 && types.has("variant")) {
    return "price_update";
  }
  if ([...types].every((t) => t === "product" || t === "metafield")) {
    return "catalog_patch";
  }
  if (types.size === 1 && types.has("discount")) {
    return "discount_plan";
  }
  if ([...types].every((t) => t === "page" || t === "redirect")) {
    return "content_patch";
  }
  return "mixed";
}

function extractMetafieldParts(change) {
  const namespace =
    change.meta?.namespace ??
    change.namespace ??
    (typeof change.field === "string" && change.field.startsWith("metafield:")
      ? change.field.slice("metafield:".length).split(".")[0]
      : null);
  const key =
    change.meta?.key ??
    change.key ??
    (typeof change.field === "string" && change.field.startsWith("metafield:")
      ? change.field.slice("metafield:".length).split(".").slice(1).join(".")
      : null);
  const type =
    change.meta?.type ?? change.valueType ?? "single_line_text_field";
  return { namespace, key, type };
}

export function createShopifyOperationsAdapter(graphqlClient) {
  if (!graphqlClient || typeof graphqlClient.query !== "function") {
    throw new Error("graphqlClient with query(graphql, variables) is required");
  }

  async function paginateProductCollections(product) {
    if (!product?.id || !product.collections) {
      return;
    }
    const allNodes = [...(product.collections.nodes ?? [])];
    let pageInfo = product.collections.pageInfo;
    const seenCursors = new Set();

    while (
      pageInfo?.hasNextPage &&
      typeof pageInfo.endCursor === "string" &&
      pageInfo.endCursor.length > 0 &&
      !seenCursors.has(pageInfo.endCursor)
    ) {
      seenCursors.add(pageInfo.endCursor);
      const { data } = await graphqlClient.query(
        READ_PRODUCT_COLLECTIONS_PAGE_QUERY,
        { id: product.id, after: pageInfo.endCursor }
      );
      const conn = data?.product?.collections;
      if (!conn) {
        break;
      }
      allNodes.push(...(conn.nodes ?? []));
      pageInfo = conn.pageInfo;
    }

    product.collections = {
      nodes: allNodes,
      pageInfo: {
        hasNextPage: false,
        endCursor: pageInfo?.endCursor ?? null,
      },
    };
  }

  async function paginateProductMetafields(product) {
    if (!product?.id || !product.metafields) {
      return;
    }
    const allNodes = [...(product.metafields.nodes ?? [])];
    let pageInfo = product.metafields.pageInfo;
    const seenCursors = new Set();

    while (
      pageInfo?.hasNextPage &&
      typeof pageInfo.endCursor === "string" &&
      pageInfo.endCursor.length > 0 &&
      !seenCursors.has(pageInfo.endCursor)
    ) {
      seenCursors.add(pageInfo.endCursor);
      const { data } = await graphqlClient.query(
        READ_PRODUCT_METAFIELDS_PAGE_QUERY,
        { id: product.id, after: pageInfo.endCursor }
      );
      const conn = data?.product?.metafields;
      if (!conn) {
        break;
      }
      allNodes.push(...(conn.nodes ?? []));
      pageInfo = conn.pageInfo;
    }

    product.metafields = {
      nodes: allNodes,
      pageInfo: {
        hasNextPage: false,
        endCursor: pageInfo?.endCursor ?? null,
      },
    };
  }

  async function fetchVariantsById(ids) {
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (uniqueIds.length === 0) {
      return new Map();
    }
    const map = new Map();
    const paginatedCollectionsByProduct = new Map();

    for (const batch of chunkArray(uniqueIds, MAX_VARIANT_READ_BATCH_SIZE)) {
      const { data } = await graphqlClient.query(READ_VARIANTS_QUERY, {
        ids: batch,
      });
      for (const node of data?.nodes ?? []) {
        if (node?.id) {
          if (node.product?.id) {
            if (paginatedCollectionsByProduct.has(node.product.id)) {
              node.product.collections = paginatedCollectionsByProduct.get(
                node.product.id
              );
            } else {
              await paginateProductCollections(node.product);
              paginatedCollectionsByProduct.set(
                node.product.id,
                node.product.collections
              );
            }
          }
          map.set(node.id, node);
        }
      }
    }
    return map;
  }

  async function fetchProductsById(ids) {
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (uniqueIds.length === 0) {
      return new Map();
    }
    const map = new Map();
    for (const batch of chunkArray(uniqueIds, MAX_PRODUCT_READ_BATCH_SIZE)) {
      const { data } = await graphqlClient.query(READ_PRODUCTS_QUERY, {
        ids: batch,
      });
      for (const node of data?.nodes ?? []) {
        if (node?.id) {
          await paginateProductCollections(node);
          await paginateProductMetafields(node);
          map.set(node.id, node);
        }
      }
    }
    return map;
  }

  async function fetchDiscount({ discountId, code }) {
    if (discountId && !String(discountId).startsWith("discount:new:")) {
      const { data } = await graphqlClient.query(READ_DISCOUNT_BY_ID_QUERY, {
        id: discountId,
      });
      const found = extractDiscountNode(data?.codeDiscountNode);
      if (found) {
        return found;
      }
    }
    if (code) {
      const { data } = await graphqlClient.query(READ_DISCOUNT_BY_CODE_QUERY, {
        code: String(code).trim(),
      });
      return extractDiscountNode(data?.codeDiscountNodeByCode);
    }
    return null;
  }

  async function fetchPage(id) {
    if (!id) {
      return null;
    }
    const { data } = await graphqlClient.query(READ_PAGE_QUERY, { id });
    return data?.page ?? null;
  }

  async function fetchRedirect({ id, path }) {
    if (id && !String(id).startsWith("redirect:new:")) {
      const { data } = await graphqlClient.query(READ_REDIRECT_BY_ID_QUERY, {
        id,
      });
      if (data?.urlRedirect) {
        return data.urlRedirect;
      }
    }
    if (path) {
      const norm = normalizePath(path);
      const { data } = await graphqlClient.query(READ_REDIRECTS_BY_QUERY, {
        query: `path:${norm}`,
      });
      const nodes = data?.urlRedirects?.nodes ?? [];
      const exact = nodes.find((r) => normalizePath(r.path) === norm);
      return exact ?? null;
    }
    return null;
  }

  async function readTargets(operation, inputs = []) {
    assertOperation(operation);
    if (!Array.isArray(inputs)) {
      throw new Error("inputs must be an array");
    }
    if (inputs.length === 0) {
      return [];
    }

    if (operation === "price_update") {
      const seenVariantIds = new Set();
      const variantIds = [];
      for (const item of inputs) {
        const id = typeof item?.variantId === "string" ? item.variantId.trim() : "";
        if (!id) {
          const err = new Error("variantId must be a non-empty string");
          err.statusCode = 400;
          throw err;
        }
        if (seenVariantIds.has(id)) {
          const err = new Error(`Duplicate variantId in single price_update plan: ${id}`);
          err.statusCode = 400;
          throw err;
        }
        seenVariantIds.add(id);
        variantIds.push(id);
      }
      const variantMap = await fetchVariantsById(variantIds);
      const changes = [];

      for (const item of inputs) {
        const variantId = item.variantId.trim();
        const variant = variantMap.get(variantId);
        if (!variant) {
          throw new Error(`Shopify variant not found: ${variantId}`);
        }
        if (typeof item.priceCents !== "number" || !Number.isFinite(item.priceCents)) {
          throw new Error(`priceCents must be a finite number for ${variantId}`);
        }
        const before = moneyStringToCents(variant.price);
        const after = Math.round(item.priceCents);
        const priceDeltaPct =
          before > 0 ? Number((((after - before) / before) * 100).toFixed(4)) : 0;
        const product = variant.product ?? {};
        const tags = [...(product.tags ?? [])];
        const collectionHandles = (product.collections?.nodes ?? []).map(
          (c) => c.handle
        );
        const skuSuffix = variant.sku ? ` (${variant.sku})` : "";
        const label = `${product.title ?? "Product"} / ${variant.title ?? variant.id}${skuSuffix}`;

        changes.push({
          entityType: "variant",
          entityId: variant.id,
          parentId: product.id,
          label,
          sku: variant.sku ?? null,
          tags,
          collectionHandles,
          field: "priceCents",
          before,
          after,
          priceDeltaPct,
        });
      }
      return changes;
    }

    if (operation === "catalog_patch") {
      const productIds = inputs.map((item) => item.productId);
      const productMap = await fetchProductsById(productIds);
      const changes = [];

      for (const item of inputs) {
        const product = productMap.get(item.productId);
        if (!product) {
          throw new Error(`Shopify product not found: ${item.productId}`);
        }
        const tags = [...(product.tags ?? [])];
        const collectionHandles = (product.collections?.nodes ?? []).map(
          (c) => c.handle
        );
        const label = product.title ?? product.id;

        if (item.title !== undefined) {
          changes.push({
            entityType: "product",
            entityId: product.id,
            label,
            tags,
            collectionHandles,
            field: "title",
            before: product.title,
            after: String(item.title),
          });
        }
        if (item.status !== undefined) {
          const normalizedStatus = String(item.status).trim().toUpperCase();
          if (!VALID_PRODUCT_STATUSES.has(normalizedStatus)) {
            const err = new Error(
              `Invalid product status "${item.status}". Expected one of: ${[...VALID_PRODUCT_STATUSES].join(", ")}`
            );
            err.statusCode = 400;
            throw err;
          }
          changes.push({
            entityType: "product",
            entityId: product.id,
            label,
            tags,
            collectionHandles,
            field: "status",
            before: product.status,
            after: normalizedStatus,
          });
        }
        if (item.tags !== undefined) {
          changes.push({
            entityType: "product",
            entityId: product.id,
            label,
            tags,
            collectionHandles,
            field: "tags",
            before: [...tags],
            after: normalizeTagsList(item.tags),
          });
        }
        if (Array.isArray(item.metafields)) {
          const existingMfs = product.metafields?.nodes ?? [];
          for (const mf of item.metafields) {
            if (!mf?.namespace || !mf?.key) {
              throw new Error(
                `Metafield requires namespace and key on product ${product.id}`
              );
            }
            const existing = existingMfs.find(
              (m) => m.namespace === mf.namespace && m.key === mf.key
            );
            const mfType = mf.type ?? existing?.type ?? "single_line_text_field";
            changes.push({
              entityType: "metafield",
              entityId:
                existing?.id ??
                `metafield:${product.id}:${mf.namespace}.${mf.key}`,
              parentId: product.id,
              label: `${label} [${mf.namespace}.${mf.key}]`,
              tags,
              collectionHandles,
              field: `metafield:${mf.namespace}.${mf.key}`,
              before: existing ? existing.value : null,
              after: String(mf.value),
              meta: {
                namespace: mf.namespace,
                key: mf.key,
                type: mfType,
                existed: Boolean(existing),
                beforeType: existing?.type ?? null,
              },
            });
          }
        }
      }
      return changes;
    }

    if (operation === "discount_plan") {
      const changes = [];
      for (const item of inputs) {
        const existing = await fetchDiscount({
          discountId: item.discountId,
          code: item.code,
        });

        if (item.deactivate === true) {
          if (!existing) {
            throw new Error(
              `Discount not found for deactivation: ${item.discountId ?? item.code}`
            );
          }
          changes.push({
            entityType: "discount",
            entityId: existing.id,
            label: `Discount ${existing.code ?? existing.id} (${existing.title})`,
            tags: [],
            collectionHandles: [],
            field: "status",
            before: existing.status,
            after: "EXPIRED",
            ...(typeof existing.percentage === "number"
              ? { discountPct: existing.percentage }
              : {}),
            meta: {
              action: "deactivate",
              code: existing.code ?? item.code,
              title: existing.title,
              percentage: existing.percentage,
              startsAt: existing.startsAt,
              endsAt: existing.endsAt,
            },
          });
          continue;
        }

        const rawTargetPct = Number(item.percentage);
        if (!Number.isFinite(rawTargetPct)) {
          throw new Error(
            `Discount percentage must be a finite number for ${item.code ?? item.discountId}`
          );
        }
        const targetPct = Number(rawTargetPct.toFixed(4));

        if (existing) {
          assertBasicPercentageDiscount(existing);
          assertUntargetedDiscount(existing);
          const code = item.code ?? existing.code;
          const title = item.title ?? existing.title;
          const startsAt = item.startsAt ?? existing.startsAt;
          const endsAt = item.endsAt !== undefined ? item.endsAt : existing.endsAt;
          changes.push({
            entityType: "discount",
            entityId: existing.id,
            label: `Discount ${code} (${title})`,
            tags: [],
            collectionHandles: [],
            field: "percentage",
            before: existing.percentage,
            after: targetPct,
            discountPct: targetPct,
            meta: {
              action: "update",
              code,
              title,
              startsAt,
              endsAt,
              allCustomers: existing.allCustomers,
              allItems: existing.allItems,
              isBasicPercentage: true,
              discountType: existing.discountType,
              valueType: existing.valueType,
              ...(existing.context !== undefined ? { context: existing.context } : {}),
              ...(existing.customerSelection !== undefined
                ? { customerSelection: existing.customerSelection }
                : {}),
              beforeCode: existing.code,
              beforeTitle: existing.title,
              beforeStatus: existing.status,
              beforeStartsAt: existing.startsAt,
              beforeEndsAt: existing.endsAt,
            },
          });
        } else {
          if (!item.code) {
            throw new Error("New discount requires a code");
          }
          const code = String(item.code).trim();
          const title = item.title ?? code;
          const startsAt = item.startsAt ?? nowWholeSecondIso();
          const endsAt = item.endsAt ?? null;
          changes.push({
            entityType: "discount",
            entityId: `discount:new:${code.toUpperCase()}`,
            label: `Discount ${code} (${title})`,
            tags: [],
            collectionHandles: [],
            field: "percentage",
            before: null,
            after: targetPct,
            discountPct: targetPct,
            meta: {
              action: "create",
              code,
              title,
              startsAt,
              endsAt,
            },
          });
        }
      }
      return changes;
    }

    if (operation === "content_patch") {
      const changes = [];
      for (const item of inputs) {
        if (item.entityType === "page") {
          const page = await fetchPage(item.id);
          if (!page) {
            throw new Error(`Shopify page not found: ${item.id}`);
          }
          const label = `Page: ${page.title} (/${page.handle})`;
          if (item.title !== undefined) {
            changes.push({
              entityType: "page",
              entityId: page.id,
              label,
              tags: [],
              collectionHandles: [],
              field: "title",
              before: page.title,
              after: String(item.title),
            });
          }
          if (item.body !== undefined) {
            changes.push({
              entityType: "page",
              entityId: page.id,
              label,
              tags: [],
              collectionHandles: [],
              field: "body",
              before: page.body,
              after: String(item.body),
            });
          }
        } else if (item.entityType === "redirect") {
          const existing = await fetchRedirect({
            id: item.id,
            path: item.path,
          });
          const wantsDelete = item.delete === true || item.target === null;

          if (wantsDelete) {
            if (!existing) {
              throw new Error(
                `Shopify redirect not found for deletion: ${item.id ?? item.path}`
              );
            }
            changes.push({
              entityType: "redirect",
              entityId: existing.id,
              label: `Redirect ${existing.path} -> ${existing.target}`,
              tags: [],
              collectionHandles: [],
              field: "status",
              before: existing.target,
              after: "DELETE",
              meta: {
                action: "delete",
                path: existing.path,
                target: existing.target,
              },
            });
          } else if (existing) {
            const path = item.path ? normalizePath(item.path) : existing.path;
            const target = String(item.target);
            changes.push({
              entityType: "redirect",
              entityId: existing.id,
              label: `Redirect ${path}`,
              tags: [],
              collectionHandles: [],
              field: "target",
              before: existing.target,
              after: target,
              meta: {
                action: "update",
                path,
                beforePath: existing.path,
                beforeTarget: existing.target,
              },
            });
          } else {
            const path = normalizePath(item.path);
            if (!path || !item.target) {
              throw new Error("Creating a redirect requires both path and target");
            }
            changes.push({
              entityType: "redirect",
              entityId: `redirect:new:${path}`,
              label: `Redirect ${path}`,
              tags: [],
              collectionHandles: [],
              field: "target",
              before: null,
              after: String(item.target),
              meta: {
                action: "create",
                path,
              },
            });
          }
        } else {
          throw new Error(
            `Unsupported content_patch entityType: ${item.entityType}`
          );
        }
      }
      return changes;
    }

    return [];
  }

  async function snapshotEntities(changes = []) {
    if (!Array.isArray(changes)) {
      throw new Error("changes must be an array");
    }

    const operation = inferOperationFromChanges(changes);
    const entities = [];

    const variantIds = changes
      .filter((c) => c.entityType === "variant")
      .map((c) => c.entityId);
    const variantMap = await fetchVariantsById(variantIds);
    const seenVariants = new Set();
    for (const c of changes.filter((ch) => ch.entityType === "variant")) {
      if (seenVariants.has(c.entityId)) {
        continue;
      }
      seenVariants.add(c.entityId);
      const live = variantMap.get(c.entityId);
      if (!live) {
        entities.push({
          entityType: "variant",
          entityId: c.entityId,
          parentId: c.parentId ?? null,
          existed: false,
          mutatedFields: ["priceCents"],
          before: null,
        });
        continue;
      }
      const product = live.product ?? {};
      entities.push({
        entityType: "variant",
        entityId: live.id,
        parentId: product.id ?? c.parentId,
        sku: live.sku ?? null,
        tags: [...(product.tags ?? [])],
        collectionHandles: (product.collections?.nodes ?? []).map((col) => col.handle),
        mutatedFields: ["priceCents"],
        before: {
          priceCents: moneyStringToCents(live.price),
          price: live.price,
        },
      });
    }

    const productIds = changes
      .filter((c) => c.entityType === "product" || c.entityType === "metafield")
      .map((c) => (c.entityType === "product" ? c.entityId : c.parentId));
    const productMap = await fetchProductsById(productIds);

    const seenProducts = new Set();
    for (const c of changes.filter((ch) => ch.entityType === "product")) {
      if (seenProducts.has(c.entityId)) {
        continue;
      }
      seenProducts.add(c.entityId);
      const live = productMap.get(c.entityId);
      const mutatedFields = [
        ...new Set(
          changes
            .filter((ch) => ch.entityType === "product" && ch.entityId === c.entityId)
            .map((ch) => ch.field)
            .filter((f) => f === "title" || f === "status" || f === "tags")
        ),
      ];
      if (!live) {
        entities.push({
          entityType: "product",
          entityId: c.entityId,
          existed: false,
          mutatedFields,
          before: null,
        });
        continue;
      }
      entities.push({
        entityType: "product",
        entityId: live.id,
        tags: [...(live.tags ?? [])],
        collectionHandles: (live.collections?.nodes ?? []).map((col) => col.handle),
        mutatedFields,
        before: {
          title: live.title,
          status: live.status,
          tags: [...(live.tags ?? [])],
        },
      });
    }

    const seenMetafields = new Set();
    for (const c of changes.filter((ch) => ch.entityType === "metafield")) {
      const { namespace, key, type } = extractMetafieldParts(c);
      const dedupeKey = `${c.parentId}:${namespace}.${key}`;
      if (seenMetafields.has(dedupeKey)) {
        continue;
      }
      seenMetafields.add(dedupeKey);
      const liveProduct = productMap.get(c.parentId);
      const liveMf = (liveProduct?.metafields?.nodes ?? []).find(
        (m) => m.namespace === namespace && m.key === key
      );
      entities.push({
        entityType: "metafield",
        entityId: liveMf?.id ?? c.entityId,
        parentId: c.parentId,
        namespace,
        key,
        tags: [...(liveProduct?.tags ?? [])],
        collectionHandles: (liveProduct?.collections?.nodes ?? []).map((col) => col.handle),
        mutatedFields: ["value", "type"],
        parentExisted: Boolean(liveProduct),
        existed: Boolean(liveMf),
        before: liveMf
          ? {
              value: liveMf.value,
              type: liveMf.type,
            }
          : {
              value: null,
              type,
            },
      });
    }

    const seenDiscounts = new Set();
    for (const c of changes.filter((ch) => ch.entityType === "discount")) {
      const key = `${c.entityId}:${c.meta?.code ?? ""}`;
      if (seenDiscounts.has(key)) {
        continue;
      }
      seenDiscounts.add(key);
      const live = await fetchDiscount({
        discountId: c.entityId,
        code: c.meta?.code,
      });
      const discountChanges = changes.filter(
        (ch) =>
          ch.entityType === "discount" &&
          `${ch.entityId}:${ch.meta?.code ?? ""}` === key
      );
      const isDeactivateOnly =
        discountChanges.length > 0 &&
        discountChanges.every((ch) => ch.meta?.action === "deactivate");
      if (live && !isDeactivateOnly && discountChanges.some((ch) => ch.before !== null)) {
        assertBasicPercentageDiscount(live);
        assertUntargetedDiscount(live);
      }
      const mutatedFields = isDeactivateOnly
        ? ["status"]
        : ["percentage", "title", "startsAt", "endsAt", "status"];
      entities.push({
        entityType: "discount",
        entityId: live?.id ?? c.entityId,
        code: live?.code ?? c.meta?.code ?? null,
        mutatedFields,
        existed: Boolean(live),
        before: live
          ? {
              title: live.title,
              status: live.status,
              percentage: live.percentage,
              startsAt: live.startsAt,
              endsAt: live.endsAt,
              code: live.code,
              allCustomers: live.allCustomers,
              allItems: live.allItems,
              ...(live.discountType ? { discountType: live.discountType } : {}),
              ...(live.valueType ? { valueType: live.valueType } : {}),
              ...(live.context !== undefined ? { context: live.context } : {}),
              ...(live.customerSelection !== undefined
                ? { customerSelection: live.customerSelection }
                : {}),
            }
          : null,
      });
    }

    const seenPages = new Set();
    for (const c of changes.filter((ch) => ch.entityType === "page")) {
      if (seenPages.has(c.entityId)) {
        continue;
      }
      seenPages.add(c.entityId);
      const live = await fetchPage(c.entityId);
      const mutatedFields = [
        ...new Set(
          changes
            .filter((ch) => ch.entityType === "page" && ch.entityId === c.entityId)
            .map((ch) => ch.field)
            .filter((f) => f === "title" || f === "body")
        ),
      ];
      if (!live) {
        entities.push({
          entityType: "page",
          entityId: c.entityId,
          existed: false,
          mutatedFields,
          before: null,
        });
        continue;
      }
      entities.push({
        entityType: "page",
        entityId: live.id,
        mutatedFields,
        before: {
          title: live.title,
          body: live.body,
          handle: live.handle,
        },
      });
    }

    const seenRedirects = new Set();
    for (const c of changes.filter((ch) => ch.entityType === "redirect")) {
      const key = `${c.entityId}:${c.meta?.path ?? ""}`;
      if (seenRedirects.has(key)) {
        continue;
      }
      seenRedirects.add(key);
      const live = await fetchRedirect({
        id: c.entityId,
        path: c.meta?.path,
      });
      entities.push({
        entityType: "redirect",
        entityId: live?.id ?? c.entityId,
        path: live?.path ?? c.meta?.path ?? null,
        mutatedFields: c.after === "DELETE" ? ["status"] : ["path", "target"],
        existed: Boolean(live),
        before: live
          ? {
              id: live.id,
              path: live.path,
              target: live.target,
            }
          : null,
      });
    }

    const sortedEntities = [...entities].sort((a, b) =>
      `${a.entityType}:${a.entityId}`.localeCompare(`${b.entityType}:${b.entityId}`)
    );

    return {
      version: "shopfoil.snapshot.v1",
      operation,
      capturedAt: new Date().toISOString(),
      entities: sortedEntities,
      snapshotHash: sha256Hex(canonicalStringify(sortedEntities)),
    };
  }

  async function applyChanges(operation, changes = []) {
    assertOperation(operation);
    if (!Array.isArray(changes)) {
      throw new Error("changes must be an array");
    }

    const userErrors = [];
    const mutationLog = [];
    let appliedCount = 0;

    if (changes.length === 0) {
      return { appliedCount: 0, userErrors: [], mutationLog: [] };
    }

    if (operation === "price_update") {
      const byProduct = new Map();
      for (const change of changes) {
        if (!byProduct.has(change.parentId)) {
          byProduct.set(change.parentId, []);
        }
        byProduct.get(change.parentId).push(change);
      }

      for (const [productId, group] of byProduct.entries()) {
        const variantsInput = group.map((c) => ({
          id: c.entityId,
          price: centsToMoneyString(c.after),
        }));
        for (const batch of chunkArray(variantsInput, MAX_MUTATION_BATCH_SIZE)) {
          const { data } = await graphqlClient.query(
            PRODUCT_VARIANTS_BULK_UPDATE_MUTATION,
            { productId, variants: batch }
          );
          const payload = data?.productVariantsBulkUpdate ?? {};
          const errors = payload.userErrors ?? [];
          const updated = payload.productVariants ?? [];
          userErrors.push(...errors);
          appliedCount += updated.length;
          mutationLog.push({
            mutation: "productVariantsBulkUpdate",
            productId,
            requestedCount: batch.length,
            appliedCount: updated.length,
            userErrorCount: errors.length,
          });
        }
      }
      return { appliedCount, userErrors, mutationLog };
    }

    if (operation === "catalog_patch") {
      const productPatches = new Map();
      const metafieldInputs = [];

      for (const change of changes) {
        if (change.entityType === "product") {
          if (!productPatches.has(change.entityId)) {
            productPatches.set(change.entityId, { id: change.entityId });
          }
          const patch = productPatches.get(change.entityId);
          if (change.field === "title") {
            patch.title = change.after;
          } else if (change.field === "status") {
            patch.status = change.after;
          } else if (change.field === "tags") {
            patch.tags = normalizeTagsList(change.after);
          }
        } else if (change.entityType === "metafield") {
          const { namespace, key, type } = extractMetafieldParts(change);
          metafieldInputs.push({
            ownerId: change.parentId,
            namespace,
            key,
            value: String(change.after),
            type,
          });
        }
      }

      for (const patch of productPatches.values()) {
        const { data } = await graphqlClient.query(PRODUCT_UPDATE_MUTATION, {
          product: patch,
        });
        const payload = data?.productUpdate ?? {};
        const errors = payload.userErrors ?? [];
        userErrors.push(...errors);
        if (payload.product && errors.length === 0) {
          appliedCount += 1;
        }
        mutationLog.push({
          mutation: "productUpdate",
          productId: patch.id,
          fields: Object.keys(patch).filter((k) => k !== "id"),
          userErrorCount: errors.length,
        });
      }

      // Shopify caps metafieldsSet at 25 metafields per mutation call.
      for (let i = 0; i < metafieldInputs.length; i += 25) {
        const batch = metafieldInputs.slice(i, i + 25);
        const { data } = await graphqlClient.query(METAFIELDS_SET_MUTATION, {
          metafields: batch,
        });
        const payload = data?.metafieldsSet ?? {};
        const errors = payload.userErrors ?? [];
        const saved = payload.metafields ?? [];
        userErrors.push(...errors);
        appliedCount += saved.length;
        mutationLog.push({
          mutation: "metafieldsSet",
          requestedCount: batch.length,
          appliedCount: saved.length,
          userErrorCount: errors.length,
        });
      }

      return { appliedCount, userErrors, mutationLog };
    }

    if (operation === "discount_plan") {
      for (const change of changes) {
        const action = change.meta?.action ?? (change.before === null ? "create" : "update");

        if (action === "deactivate") {
          const { data } = await graphqlClient.query(
            DISCOUNT_CODE_DEACTIVATE_MUTATION,
            { id: change.entityId }
          );
          const payload = data?.discountCodeDeactivate ?? {};
          const errors = payload.userErrors ?? [];
          userErrors.push(...errors);
          if (payload.codeDiscountNode && errors.length === 0) {
            appliedCount += 1;
          }
          mutationLog.push({
            mutation: "discountCodeDeactivate",
            discountId: change.entityId,
            userErrorCount: errors.length,
          });
          continue;
        }

        const basicCodeDiscount = {
          title: change.meta?.title ?? change.meta?.code ?? "ShopFoil Discount",
          code: change.meta?.code,
          startsAt: change.meta?.startsAt ?? nowWholeSecondIso(),
          endsAt: change.meta?.endsAt ?? null,
          context: { all: "ALL" },
          customerGets: {
            value: {
              percentage: shopifyFloatFromPct(change.after),
            },
            items: { all: true },
          },
        };

        if (action === "create") {
          const { data } = await graphqlClient.query(
            DISCOUNT_CODE_BASIC_CREATE_MUTATION,
            { basicCodeDiscount }
          );
          const payload = data?.discountCodeBasicCreate ?? {};
          const errors = payload.userErrors ?? [];
          userErrors.push(...errors);
          if (payload.codeDiscountNode && errors.length === 0) {
            appliedCount += 1;
          }
          mutationLog.push({
            mutation: "discountCodeBasicCreate",
            code: basicCodeDiscount.code,
            createdId: payload.codeDiscountNode?.id ?? null,
            userErrorCount: errors.length,
          });
        } else {
          if (
            change.meta?.isBasicPercentage !== true ||
            !isUntargetedDiscount(change.meta)
          ) {
            const live = await fetchDiscount({
              discountId: change.entityId,
              code: change.meta?.code,
            });
            assertBasicPercentageDiscount(live);
            assertUntargetedDiscount(live);
          }
          const { data } = await graphqlClient.query(
            DISCOUNT_CODE_BASIC_UPDATE_MUTATION,
            { id: change.entityId, basicCodeDiscount }
          );
          const payload = data?.discountCodeBasicUpdate ?? {};
          const errors = payload.userErrors ?? [];
          userErrors.push(...errors);
          if (payload.codeDiscountNode && errors.length === 0) {
            appliedCount += 1;
          }
          mutationLog.push({
            mutation: "discountCodeBasicUpdate",
            discountId: change.entityId,
            userErrorCount: errors.length,
          });
        }
      }
      return { appliedCount, userErrors, mutationLog };
    }

    if (operation === "content_patch") {
      const pagePatches = new Map();
      const redirectChanges = [];

      for (const change of changes) {
        if (change.entityType === "page") {
          if (!pagePatches.has(change.entityId)) {
            pagePatches.set(change.entityId, {});
          }
          const patch = pagePatches.get(change.entityId);
          if (change.field === "title") {
            patch.title = change.after;
          } else if (change.field === "body") {
            patch.body = change.after;
          }
        } else if (change.entityType === "redirect") {
          redirectChanges.push(change);
        }
      }

      for (const [pageId, pageInput] of pagePatches.entries()) {
        const { data } = await graphqlClient.query(PAGE_UPDATE_MUTATION, {
          id: pageId,
          page: pageInput,
        });
        const payload = data?.pageUpdate ?? {};
        const errors = payload.userErrors ?? [];
        userErrors.push(...errors);
        if (payload.page && errors.length === 0) {
          appliedCount += 1;
        }
        mutationLog.push({
          mutation: "pageUpdate",
          pageId,
          fields: Object.keys(pageInput),
          userErrorCount: errors.length,
        });
      }

      for (const change of redirectChanges) {
        const action =
          change.meta?.action ??
          (change.after === "DELETE"
            ? "delete"
            : change.before === null
              ? "create"
              : "update");

        if (action === "delete") {
          const { data } = await graphqlClient.query(
            URL_REDIRECT_DELETE_MUTATION,
            { id: change.entityId }
          );
          const payload = data?.urlRedirectDelete ?? {};
          const errors = payload.userErrors ?? [];
          userErrors.push(...errors);
          if (payload.deletedUrlRedirectId && errors.length === 0) {
            appliedCount += 1;
          }
          mutationLog.push({
            mutation: "urlRedirectDelete",
            redirectId: change.entityId,
            userErrorCount: errors.length,
          });
        } else if (action === "create") {
          const { data } = await graphqlClient.query(
            URL_REDIRECT_CREATE_MUTATION,
            {
              urlRedirect: {
                path: normalizePath(change.meta?.path),
                target: String(change.after),
              },
            }
          );
          const payload = data?.urlRedirectCreate ?? {};
          const errors = payload.userErrors ?? [];
          userErrors.push(...errors);
          if (payload.urlRedirect && errors.length === 0) {
            appliedCount += 1;
          }
          mutationLog.push({
            mutation: "urlRedirectCreate",
            path: normalizePath(change.meta?.path),
            createdId: payload.urlRedirect?.id ?? null,
            userErrorCount: errors.length,
          });
        } else {
          const { data } = await graphqlClient.query(
            URL_REDIRECT_UPDATE_MUTATION,
            {
              id: change.entityId,
              urlRedirect: {
                path: normalizePath(change.meta?.path),
                target: String(change.after),
              },
            }
          );
          const payload = data?.urlRedirectUpdate ?? {};
          const errors = payload.userErrors ?? [];
          userErrors.push(...errors);
          if (payload.urlRedirect && errors.length === 0) {
            appliedCount += 1;
          }
          mutationLog.push({
            mutation: "urlRedirectUpdate",
            redirectId: change.entityId,
            userErrorCount: errors.length,
          });
        }
      }

      return { appliedCount, userErrors, mutationLog };
    }

    return { appliedCount, userErrors, mutationLog };
  }

  async function verifyAppliedState(operation, changes = []) {
    assertOperation(operation);
    const mismatches = [];
    const readbackRecords = [];

    if (changes.length === 0) {
      return {
        verified: true,
        mismatches: [],
        readbackHash: sha256Hex(canonicalStringify([])),
      };
    }

    if (operation === "price_update") {
      const variantMap = await fetchVariantsById(changes.map((c) => c.entityId));
      for (const change of changes) {
        const live = variantMap.get(change.entityId);
        const actual = live ? moneyStringToCents(live.price) : null;
        readbackRecords.push({
          entityType: "variant",
          entityId: change.entityId,
          field: "priceCents",
          actual,
        });
        if (actual !== change.after) {
          mismatches.push({
            entityId: change.entityId,
            field: "priceCents",
            expected: change.after,
            actual,
          });
        }
      }
    } else if (operation === "catalog_patch") {
      const productIds = changes.map((c) =>
        c.entityType === "product" ? c.entityId : c.parentId
      );
      const productMap = await fetchProductsById(productIds);
      for (const change of changes) {
        if (change.entityType === "product") {
          const live = productMap.get(change.entityId);
          let actual = null;
          let matched = false;
          if (live) {
            if (change.field === "title") {
              actual = live.title;
              matched = actual === change.after;
            } else if (change.field === "status") {
              actual = live.status;
              matched = actual === change.after;
            } else if (change.field === "tags") {
              actual = [...(live.tags ?? [])];
              matched = tagSetsEqual(actual, change.after);
            }
          }
          readbackRecords.push({
            entityType: "product",
            entityId: change.entityId,
            field: change.field,
            actual,
          });
          if (!matched) {
            mismatches.push({
              entityId: change.entityId,
              field: change.field,
              expected: change.after,
              actual,
            });
          }
        } else if (change.entityType === "metafield") {
          const liveProduct = productMap.get(change.parentId);
          const { namespace, key, type: expectedType } = extractMetafieldParts(change);
          const isCreateFailed =
            change.meta?.action === "create_failed" || change.action === "create_failed";
          const liveMf = (liveProduct?.metafields?.nodes ?? []).find(
            (m) => m.namespace === namespace && m.key === key
          );
          const actual = liveMf ? liveMf.value : null;
          const actualType = liveMf ? liveMf.type : null;
          readbackRecords.push({
            entityType: "metafield",
            entityId: change.entityId,
            ...(liveMf?.id ? { resolvedEntityId: liveMf.id } : {}),
            parentId: change.parentId,
            namespace,
            key,
            field: change.field,
            actual,
            type: actualType,
          });
          if (isCreateFailed) {
            if (actual !== null) {
              mismatches.push({
                entityId: change.entityId,
                field: change.field,
                expected: null,
                actual,
              });
            }
          } else {
            if (actual !== change.after) {
              mismatches.push({
                entityId: change.entityId,
                field: change.field,
                expected: change.after,
                actual,
              });
            }
            if (expectedType && change.after !== null && actualType !== expectedType) {
              mismatches.push({
                entityId: change.entityId,
                field: `${change.field}:type`,
                expected: expectedType,
                actual: actualType,
              });
            }
          }
        }
      }
    } else if (operation === "discount_plan") {
      for (const change of changes) {
        const live = await fetchDiscount({
          discountId: change.entityId,
          code: change.meta?.code,
        });
        const action =
          change.meta?.action ??
          change.action ??
          (change.before === null ? "create" : "update");
        const resolvedId = live?.id ?? change.entityId;
        if (action === "create_failed") {
          const actual = live ? (live.percentage ?? live.status ?? "EXISTS") : null;
          readbackRecords.push({
            entityType: "discount",
            entityId: resolvedId,
            code: live?.code ?? change.meta?.code ?? null,
            field: change.field,
            actual,
            title: live?.title ?? null,
            status: live?.status ?? null,
            startsAt: live?.startsAt ?? null,
            endsAt: live?.endsAt ?? null,
          });
          if (live !== null) {
            mismatches.push({
              entityId: resolvedId,
              field: change.field,
              expected: null,
              actual,
            });
          }
          continue;
        }
        const actual =
          change.field === "status"
            ? (live?.status ?? null)
            : (live?.percentage ?? null);
        readbackRecords.push({
          entityType: "discount",
          entityId: resolvedId,
          code: live?.code ?? change.meta?.code ?? null,
          field: change.field,
          actual,
          title: live?.title ?? null,
          status: live?.status ?? null,
          startsAt: live?.startsAt ?? null,
          endsAt: live?.endsAt ?? null,
        });
        if (actual !== change.after) {
          mismatches.push({
            entityId: resolvedId,
            field: change.field,
            expected: change.after,
            actual,
          });
        }
        if (action !== "deactivate") {
          if (action === "create") {
            const actualStatus = live?.status ?? null;
            if (change.meta?.status !== undefined) {
              if (actualStatus !== change.meta.status) {
                mismatches.push({
                  entityId: resolvedId,
                  field: "status",
                  expected: change.meta.status,
                  actual: actualStatus,
                });
              }
            } else {
              const startsAtMs = change.meta?.startsAt
                ? Date.parse(String(change.meta.startsAt))
                : Number.NaN;
              const isFutureScheduled =
                Number.isFinite(startsAtMs) && startsAtMs > Date.now();
              const allowedStatuses = isFutureScheduled
                ? ["ACTIVE", "SCHEDULED"]
                : ["ACTIVE"];
              if (!allowedStatuses.includes(actualStatus)) {
                mismatches.push({
                  entityId: resolvedId,
                  field: "status",
                  expected: isFutureScheduled ? "SCHEDULED" : "ACTIVE",
                  actual: actualStatus,
                });
              }
            }
          } else if (change.meta?.status !== undefined) {
            const actualStatus = live?.status ?? null;
            if (actualStatus !== change.meta.status) {
              mismatches.push({
                entityId: resolvedId,
                field: "status",
                expected: change.meta.status,
                actual: actualStatus,
              });
            }
          }
          if (change.meta?.title !== undefined) {
            const actualTitle = live?.title ?? null;
            if (actualTitle !== change.meta.title) {
              mismatches.push({
                entityId: resolvedId,
                field: "title",
                expected: change.meta.title,
                actual: actualTitle,
              });
            }
          }
          if (change.meta?.startsAt !== undefined) {
            const actualStartsAt = live?.startsAt ?? null;
            if (!timestampsEqual(actualStartsAt, change.meta.startsAt)) {
              mismatches.push({
                entityId: resolvedId,
                field: "startsAt",
                expected: change.meta.startsAt,
                actual: actualStartsAt,
              });
            }
          }
          if (change.meta?.endsAt !== undefined) {
            const actualEndsAt = live?.endsAt ?? null;
            if (!timestampsEqual(actualEndsAt, change.meta.endsAt)) {
              mismatches.push({
                entityId: resolvedId,
                field: "endsAt",
                expected: change.meta.endsAt,
                actual: actualEndsAt,
              });
            }
          }
        }
      }
    } else if (operation === "content_patch") {
      for (const change of changes) {
        if (change.entityType === "page") {
          const live = await fetchPage(change.entityId);
          const actual = live ? live[change.field] ?? null : null;
          readbackRecords.push({
            entityType: "page",
            entityId: change.entityId,
            field: change.field,
            actual,
          });
          if (actual !== change.after) {
            mismatches.push({
              entityId: change.entityId,
              field: change.field,
              expected: change.after,
              actual,
            });
          }
        } else if (change.entityType === "redirect") {
          const live = await fetchRedirect({
            id: change.entityId,
            path: change.meta?.path,
          });
          const action = change.meta?.action ?? change.action;
          if (action === "create_failed") {
            const actual = live ? live.target : null;
            readbackRecords.push({
              entityType: "redirect",
              entityId: live?.id ?? change.entityId,
              path: live ? normalizePath(live.path) : null,
              field: "target",
              actual,
            });
            if (live !== null) {
              mismatches.push({
                entityId: live.id ?? change.entityId,
                field: "target",
                expected: null,
                actual,
              });
            }
          } else if (change.after === "DELETE") {
            const actual = live ? live.target : "DELETED";
            readbackRecords.push({
              entityType: "redirect",
              entityId: change.entityId,
              field: "status",
              actual,
            });
            if (live !== null) {
              mismatches.push({
                entityId: change.entityId,
                field: "status",
                expected: "DELETED",
                actual: live.target,
              });
            }
          } else {
            const actual = live ? live.target : null;
            const actualPath = live ? normalizePath(live.path) : null;
            const expectedPath = change.meta?.path ? normalizePath(change.meta.path) : null;
            readbackRecords.push({
              entityType: "redirect",
              entityId: live?.id ?? change.entityId,
              path: actualPath,
              field: "target",
              actual,
            });
            if (actual !== change.after) {
              mismatches.push({
                entityId: live?.id ?? change.entityId,
                field: "target",
                expected: change.after,
                actual,
              });
            }
            if (expectedPath && actualPath !== expectedPath) {
              mismatches.push({
                entityId: live?.id ?? change.entityId,
                field: "path",
                expected: expectedPath,
                actual: actualPath,
              });
            }
          }
        }
      }
    }

    const canonicalReadback = [...readbackRecords].sort((a, b) =>
      `${a.entityType}:${a.entityId}:${a.field}`.localeCompare(
        `${b.entityType}:${b.entityId}:${b.field}`
      )
    );

    return {
      verified: mismatches.length === 0,
      mismatches,
      readbackHash: sha256Hex(canonicalStringify(canonicalReadback)),
      readbackRecords: canonicalReadback,
    };
  }

  function extractSnapshotEntities(snapshot) {
    const payload = snapshot?.payload ?? snapshot;
    if (Array.isArray(payload?.entities)) {
      return payload.entities;
    }
    if (Array.isArray(payload?.entities?.entities)) {
      return payload.entities.entities;
    }
    throw new Error("snapshot.entities must be an array");
  }

  async function restoreSnapshot(snapshot) {
    const entities = extractSnapshotEntities(snapshot);

    const userErrors = [];
    let restoredCount = 0;

    // 1. Restore variants grouped by parent product.
    const variantsByProduct = new Map();
    for (const entity of entities.filter((e) => e.entityType === "variant")) {
      if (!variantsByProduct.has(entity.parentId)) {
        variantsByProduct.set(entity.parentId, []);
      }
      variantsByProduct.get(entity.parentId).push(entity);
    }
    for (const [productId, group] of variantsByProduct.entries()) {
      const variantsInput = group.map((e) => ({
        id: e.entityId,
        price:
          e.before?.price ?? centsToMoneyString(e.before?.priceCents ?? 0),
      }));
      for (const batch of chunkArray(variantsInput, MAX_MUTATION_BATCH_SIZE)) {
        const { data } = await graphqlClient.query(
          PRODUCT_VARIANTS_BULK_UPDATE_MUTATION,
          { productId, variants: batch }
        );
        const res = data?.productVariantsBulkUpdate ?? {};
        userErrors.push(...(res.userErrors ?? []));
        restoredCount += (res.productVariants ?? []).length;
      }
    }

    // 2. Restore products (field-scoped to entity.mutatedFields so unmodified fields are never clobbered).
    for (const entity of entities.filter((e) => e.entityType === "product")) {
      const fieldsToRestore =
        Array.isArray(entity.mutatedFields) && entity.mutatedFields.length > 0
          ? entity.mutatedFields.filter(
              (f) => f === "title" || f === "status" || f === "tags"
            )
          : ["title", "status", "tags"];
      const productInput = { id: entity.entityId };
      for (const field of fieldsToRestore) {
        if (entity.before && Object.prototype.hasOwnProperty.call(entity.before, field)) {
          productInput[field] = entity.before[field];
        }
      }
      const { data } = await graphqlClient.query(PRODUCT_UPDATE_MUTATION, {
        product: productInput,
      });
      const res = data?.productUpdate ?? {};
      userErrors.push(...(res.userErrors ?? []));
      if (res.product && (res.userErrors ?? []).length === 0) {
        restoredCount += 1;
      }
    }

    // 3. Restore metafields (set prior value or delete newly created metafields).
    const mfsToSet = [];
    const mfsToDelete = [];
    for (const entity of entities.filter((e) => e.entityType === "metafield")) {
      if (entity.existed) {
        mfsToSet.push({
          ownerId: entity.parentId,
          namespace: entity.namespace,
          key: entity.key,
          value: String(entity.before.value),
          type: entity.before.type,
        });
      } else {
        mfsToDelete.push({
          ownerId: entity.parentId,
          namespace: entity.namespace,
          key: entity.key,
        });
      }
    }
    for (let i = 0; i < mfsToSet.length; i += 25) {
      const batch = mfsToSet.slice(i, i + 25);
      const { data } = await graphqlClient.query(METAFIELDS_SET_MUTATION, {
        metafields: batch,
      });
      const res = data?.metafieldsSet ?? {};
      userErrors.push(...(res.userErrors ?? []));
      restoredCount += (res.metafields ?? []).length;
    }
    for (const batch of chunkArray(mfsToDelete, MAX_MUTATION_BATCH_SIZE)) {
      const { data } = await graphqlClient.query(METAFIELDS_DELETE_MUTATION, {
        metafields: batch,
      });
      const res = data?.metafieldsDelete ?? {};
      userErrors.push(...(res.userErrors ?? []));
      restoredCount += (res.deletedMetafields ?? []).length;
    }

    // 4. Restore discounts.
    for (const entity of entities.filter((e) => e.entityType === "discount")) {
      if (!entity.existed) {
        const live = await fetchDiscount({
          discountId: entity.entityId,
          code: entity.code,
        });
        if (live) {
          const { data } = await graphqlClient.query(
            DISCOUNT_CODE_DEACTIVATE_MUTATION,
            { id: live.id }
          );
          const res = data?.discountCodeDeactivate ?? {};
          userErrors.push(...(res.userErrors ?? []));
          if (res.codeDiscountNode && (res.userErrors ?? []).length === 0) {
            restoredCount += 1;
          }
        }
      } else {
        const isStatusOnly =
          Array.isArray(entity.mutatedFields) &&
          entity.mutatedFields.length === 1 &&
          entity.mutatedFields[0] === "status";

        let updatedOk = true;
        let statusOk = true;

        if (!isStatusOnly) {
          assertBasicPercentageDiscount(entity.before);
          assertUntargetedDiscount(entity.before);

          if (
            entity.before.status === "ACTIVE" ||
            entity.before.status === "SCHEDULED"
          ) {
            const actRes = await graphqlClient.query(
              DISCOUNT_CODE_ACTIVATE_MUTATION,
              { id: entity.entityId }
            );
            const actErrs = actRes.data?.discountCodeActivate?.userErrors ?? [];
            userErrors.push(...actErrs);
            statusOk = actErrs.length === 0;
          }

          const { data } = await graphqlClient.query(
            DISCOUNT_CODE_BASIC_UPDATE_MUTATION,
            {
              id: entity.entityId,
              basicCodeDiscount: {
                title: entity.before.title,
                code: entity.before.code,
                startsAt: entity.before.startsAt,
                endsAt: entity.before.endsAt,
                context: { all: "ALL" },
                customerGets: {
                  value: {
                    percentage: shopifyFloatFromPct(entity.before.percentage),
                  },
                  items: { all: true },
                },
              },
            }
          );
          const res = data?.discountCodeBasicUpdate ?? {};
          const errs = res.userErrors ?? [];
          userErrors.push(...errs);
          updatedOk = Boolean(res.codeDiscountNode) && errs.length === 0;

          if (entity.before.status === "EXPIRED") {
            const deactRes = await graphqlClient.query(
              DISCOUNT_CODE_DEACTIVATE_MUTATION,
              { id: entity.entityId }
            );
            const deactErrs =
              deactRes.data?.discountCodeDeactivate?.userErrors ?? [];
            userErrors.push(...deactErrs);
            statusOk = deactErrs.length === 0;
          }
        } else if (
          entity.before.status === "ACTIVE" ||
          entity.before.status === "SCHEDULED"
        ) {
          const actRes = await graphqlClient.query(
            DISCOUNT_CODE_ACTIVATE_MUTATION,
            { id: entity.entityId }
          );
          const actErrs = actRes.data?.discountCodeActivate?.userErrors ?? [];
          userErrors.push(...actErrs);
          statusOk = actErrs.length === 0;

          if (
            entity.before.endsAt != null &&
            isBasicPercentageDiscount(entity.before) &&
            isUntargetedDiscount(entity.before)
          ) {
            const { data } = await graphqlClient.query(
              DISCOUNT_CODE_BASIC_UPDATE_MUTATION,
              {
                id: entity.entityId,
                basicCodeDiscount: {
                  title: entity.before.title,
                  code: entity.before.code,
                  startsAt: entity.before.startsAt,
                  endsAt: entity.before.endsAt,
                  context: { all: "ALL" },
                  customerGets: {
                    value: {
                      percentage: shopifyFloatFromPct(entity.before.percentage),
                    },
                    items: { all: true },
                  },
                },
              }
            );
            const res = data?.discountCodeBasicUpdate ?? {};
            const errs = res.userErrors ?? [];
            userErrors.push(...errs);
            updatedOk = Boolean(res.codeDiscountNode) && errs.length === 0;
          }
        } else if (entity.before.status === "EXPIRED") {
          const deactRes = await graphqlClient.query(
            DISCOUNT_CODE_DEACTIVATE_MUTATION,
            { id: entity.entityId }
          );
          const deactErrs =
            deactRes.data?.discountCodeDeactivate?.userErrors ?? [];
          userErrors.push(...deactErrs);
          statusOk = deactErrs.length === 0;
        }

        if (updatedOk && statusOk) {
          restoredCount += 1;
        }
      }
    }

    // 5. Restore pages (field-scoped to entity.mutatedFields so unmodified fields are never clobbered).
    for (const entity of entities.filter((e) => e.entityType === "page")) {
      const fieldsToRestore =
        Array.isArray(entity.mutatedFields) && entity.mutatedFields.length > 0
          ? entity.mutatedFields.filter((f) => f === "title" || f === "body")
          : ["title", "body"];
      const pageInput = {};
      for (const field of fieldsToRestore) {
        if (entity.before && Object.prototype.hasOwnProperty.call(entity.before, field)) {
          pageInput[field] = entity.before[field];
        }
      }
      const { data } = await graphqlClient.query(PAGE_UPDATE_MUTATION, {
        id: entity.entityId,
        page: pageInput,
      });
      const res = data?.pageUpdate ?? {};
      userErrors.push(...(res.userErrors ?? []));
      if (res.page && (res.userErrors ?? []).length === 0) {
        restoredCount += 1;
      }
    }

    // 6. Restore redirects.
    for (const entity of entities.filter((e) => e.entityType === "redirect")) {
      if (!entity.existed) {
        const live = await fetchRedirect({
          id: entity.entityId,
          path: entity.path,
        });
        if (live) {
          const { data } = await graphqlClient.query(
            URL_REDIRECT_DELETE_MUTATION,
            { id: live.id }
          );
          const res = data?.urlRedirectDelete ?? {};
          userErrors.push(...(res.userErrors ?? []));
          if (res.deletedUrlRedirectId && (res.userErrors ?? []).length === 0) {
            restoredCount += 1;
          }
        }
      } else {
        const live = await fetchRedirect({
          id: entity.entityId,
          path: entity.before.path,
        });
        if (live) {
          const { data } = await graphqlClient.query(
            URL_REDIRECT_UPDATE_MUTATION,
            {
              id: live.id,
              urlRedirect: {
                path: entity.before.path,
                target: entity.before.target,
              },
            }
          );
          const res = data?.urlRedirectUpdate ?? {};
          userErrors.push(...(res.userErrors ?? []));
          if (res.urlRedirect && (res.userErrors ?? []).length === 0) {
            restoredCount += 1;
          }
        } else {
          const { data } = await graphqlClient.query(
            URL_REDIRECT_CREATE_MUTATION,
            {
              urlRedirect: {
                path: entity.before.path,
                target: entity.before.target,
              },
            }
          );
          const res = data?.urlRedirectCreate ?? {};
          userErrors.push(...(res.userErrors ?? []));
          if (res.urlRedirect && (res.userErrors ?? []).length === 0) {
            restoredCount += 1;
          }
        }
      }
    }

    return {
      restoredCount,
      userErrors,
    };
  }

  async function verifyRestoredState(snapshot) {
    const entities = extractSnapshotEntities(snapshot);

    const mismatches = [];
    const readbackRecords = [];

    const variantIds = entities
      .filter((e) => e.entityType === "variant")
      .map((e) => e.entityId);
    const variantMap = await fetchVariantsById(variantIds);

    for (const entity of entities.filter((e) => e.entityType === "variant")) {
      const live = variantMap.get(entity.entityId);
      const actual = live ? moneyStringToCents(live.price) : null;
      const expected = entity.before.priceCents;
      readbackRecords.push({
        entityType: "variant",
        entityId: entity.entityId,
        field: "priceCents",
        actual,
      });
      if (actual !== expected) {
        mismatches.push({
          entityId: entity.entityId,
          field: "priceCents",
          expected,
          actual,
        });
      }
    }

    const productIds = entities
      .filter((e) => e.entityType === "product" || e.entityType === "metafield")
      .map((e) => (e.entityType === "product" ? e.entityId : e.parentId));
    const productMap = await fetchProductsById(productIds);

    for (const entity of entities.filter((e) => e.entityType === "product")) {
      const live = productMap.get(entity.entityId);
      const fieldsToCheck =
        Array.isArray(entity.mutatedFields) && entity.mutatedFields.length > 0
          ? entity.mutatedFields.filter(
              (f) => f === "title" || f === "status" || f === "tags"
            )
          : ["title", "status", "tags"];
      for (const field of fieldsToCheck) {
        const expected = entity.before[field];
        const actual = live ? live[field] : null;
        readbackRecords.push({
          entityType: "product",
          entityId: entity.entityId,
          field,
          actual,
        });
        const matched =
          field === "tags"
            ? live !== undefined && tagSetsEqual(actual, expected)
            : actual === expected;
        if (!matched) {
          mismatches.push({
            entityId: entity.entityId,
            field,
            expected,
            actual,
          });
        }
      }
    }

    for (const entity of entities.filter((e) => e.entityType === "metafield")) {
      const liveProduct = productMap.get(entity.parentId);
      const liveMf = (liveProduct?.metafields?.nodes ?? []).find(
        (m) => m.namespace === entity.namespace && m.key === entity.key
      );
      const expected = entity.existed ? entity.before.value : null;
      const actual = liveMf ? liveMf.value : null;
      const actualType = liveMf ? liveMf.type : null;
      const field = `metafield:${entity.namespace}.${entity.key}`;
      readbackRecords.push({
        entityType: "metafield",
        entityId: entity.entityId,
        parentId: entity.parentId,
        field,
        actual,
        type: actualType,
      });
      if (actual !== expected) {
        mismatches.push({
          entityId: entity.entityId,
          field,
          expected,
          actual,
        });
      }
      if (entity.existed && entity.before?.type && actualType !== entity.before.type) {
        mismatches.push({
          entityId: entity.entityId,
          field: `${field}:type`,
          expected: entity.before.type,
          actual: actualType,
        });
      }
    }

    for (const entity of entities.filter((e) => e.entityType === "discount")) {
      const live = await fetchDiscount({
        discountId: entity.entityId,
        code: entity.code ?? entity.before?.code,
      });
      if (!entity.existed) {
        const actualStatus = live ? live.status : "DELETED";
        readbackRecords.push({
          entityType: "discount",
          entityId: live?.id ?? entity.entityId,
          field: "status",
          actual: actualStatus,
        });
        if (live && live.status !== "EXPIRED") {
          mismatches.push({
            entityId: live.id,
            field: "status",
            expected: "EXPIRED",
            actual: live.status,
          });
        }
      } else {
        const isStatusOnly =
          Array.isArray(entity.mutatedFields) &&
          entity.mutatedFields.length === 1 &&
          entity.mutatedFields[0] === "status";
        const actualPct = live?.percentage ?? null;
        const actualStatus = live?.status ?? null;
        const actualTitle = live?.title ?? null;
        const actualStartsAt = live?.startsAt ?? null;
        const actualEndsAt = live?.endsAt ?? null;
        readbackRecords.push({
          entityType: "discount",
          entityId: entity.entityId,
          field: "percentage",
          actual: actualPct,
        });
        readbackRecords.push({
          entityType: "discount",
          entityId: entity.entityId,
          field: "status",
          actual: actualStatus,
        });
        if (actualPct !== entity.before.percentage) {
          mismatches.push({
            entityId: entity.entityId,
            field: "percentage",
            expected: entity.before.percentage,
            actual: actualPct,
          });
        }
        if (actualStatus !== entity.before.status) {
          mismatches.push({
            entityId: entity.entityId,
            field: "status",
            expected: entity.before.status,
            actual: actualStatus,
          });
        }
        if (!isStatusOnly) {
          readbackRecords.push({
            entityType: "discount",
            entityId: entity.entityId,
            field: "title",
            actual: actualTitle,
          });
          if (actualTitle !== entity.before.title) {
            mismatches.push({
              entityId: entity.entityId,
              field: "title",
              expected: entity.before.title,
              actual: actualTitle,
            });
          }
          if (!timestampsEqual(actualStartsAt, entity.before.startsAt)) {
            mismatches.push({
              entityId: entity.entityId,
              field: "startsAt",
              expected: entity.before.startsAt,
              actual: actualStartsAt,
            });
          }
          if (!timestampsEqual(actualEndsAt, entity.before.endsAt)) {
            mismatches.push({
              entityId: entity.entityId,
              field: "endsAt",
              expected: entity.before.endsAt,
              actual: actualEndsAt,
            });
          }
        }
      }
    }

    for (const entity of entities.filter((e) => e.entityType === "page")) {
      const live = await fetchPage(entity.entityId);
      const fieldsToCheck =
        Array.isArray(entity.mutatedFields) && entity.mutatedFields.length > 0
          ? entity.mutatedFields.filter((f) => f === "title" || f === "body")
          : ["title", "body"];
      for (const field of fieldsToCheck) {
        const expected = entity.before[field];
        const actual = live ? live[field] : null;
        readbackRecords.push({
          entityType: "page",
          entityId: entity.entityId,
          field,
          actual,
        });
        if (actual !== expected) {
          mismatches.push({
            entityId: entity.entityId,
            field,
            expected,
            actual,
          });
        }
      }
    }

    for (const entity of entities.filter((e) => e.entityType === "redirect")) {
      const live = await fetchRedirect({
        id: entity.entityId,
        path: entity.before?.path ?? entity.path,
      });
      if (!entity.existed) {
        const actual = live ? live.target : null;
        readbackRecords.push({
          entityType: "redirect",
          entityId: entity.entityId,
          field: "target",
          actual,
        });
        if (live !== null) {
          mismatches.push({
            entityId: entity.entityId,
            field: "target",
            expected: null,
            actual: live.target,
          });
        }
      } else {
        const actual = live ? live.target : null;
        const actualPath = live ? normalizePath(live.path) : null;
        const expectedPath = normalizePath(entity.before.path);
        readbackRecords.push({
          entityType: "redirect",
          entityId: live?.id ?? entity.entityId,
          field: "target",
          actual,
          path: actualPath,
        });
        if (actual !== entity.before.target) {
          mismatches.push({
            entityId: live?.id ?? entity.entityId,
            field: "target",
            expected: entity.before.target,
            actual,
          });
        }
        if (actualPath !== expectedPath) {
          mismatches.push({
            entityId: live?.id ?? entity.entityId,
            field: "path",
            expected: expectedPath,
            actual: actualPath,
          });
        }
      }
    }

    const canonicalReadback = [...readbackRecords].sort((a, b) =>
      `${a.entityType}:${a.entityId}:${a.field}`.localeCompare(
        `${b.entityType}:${b.entityId}:${b.field}`
      )
    );

    return {
      verified: mismatches.length === 0,
      mismatches,
      readbackHash: sha256Hex(canonicalStringify(canonicalReadback)),
    };
  }

  async function listSampleCatalog(limit = 10) {
    const rawLimit = Number(limit);
    const parsed = Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 10;
    const clamped = Math.max(1, Math.min(25, parsed));
    const { data } = await graphqlClient.query(LIST_SAMPLE_CATALOG_QUERY, {
      first: clamped,
    });
    const nodes = Array.isArray(data?.products?.nodes) ? data.products.nodes : [];
    const products = nodes.map((p) => ({
      id: p.id,
      title: p.title,
      status: p.status,
      tags: [...(p.tags ?? [])],
      variants: (p.variants?.nodes ?? []).map((v) => ({
        id: v.id,
        title: v.title,
        sku: v.sku ?? null,
        price: v.price,
        priceCents: moneyStringToCents(v.price),
      })),
    }));
    const variants = [];
    for (const p of products) {
      for (const v of p.variants) {
        variants.push({
          productId: p.id,
          productTitle: p.title,
          variantId: v.id,
          title: v.title,
          sku: v.sku,
          price: v.price,
          priceCents: v.priceCents,
          status: p.status,
          tags: [...p.tags],
        });
      }
    }
    return { products, variants };
  }

  return {
    listSampleCatalog,
    readTargets,
    snapshotEntities,
    applyChanges,
    verifyAppliedState,
    restoreSnapshot,
    verifyRestoredState,
  };
}
