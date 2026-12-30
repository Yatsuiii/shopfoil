import { createHash } from "node:crypto";

const SUPPORTED_OPERATIONS = new Set([
  "price_update",
  "catalog_patch",
  "discount_plan",
  "content_patch",
]);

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
        }
        metafields(first: 50) {
          nodes {
            id
            namespace
            key
            value
            type
          }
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
          customerGets {
            value {
              ... on DiscountPercentage {
                percentage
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
          customerGets {
            value {
              ... on DiscountPercentage {
                percentage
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

function extractDiscountNode(node) {
  if (!node || !node.codeDiscount) {
    return null;
  }
  const d = node.codeDiscount;
  const primaryCode = d.codes?.nodes?.[0]?.code ?? null;
  const rawPct = d.customerGets?.value?.percentage;
  return {
    id: node.id,
    code: primaryCode,
    title: d.title ?? "",
    status: d.status ?? "ACTIVE",
    startsAt: d.startsAt ?? null,
    endsAt: d.endsAt ?? null,
    percentage: pctFromShopifyFloat(rawPct),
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

  async function fetchVariantsById(ids) {
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (uniqueIds.length === 0) {
      return new Map();
    }
    const { data } = await graphqlClient.query(READ_VARIANTS_QUERY, {
      ids: uniqueIds,
    });
    const map = new Map();
    for (const node of data?.nodes ?? []) {
      if (node?.id) {
        map.set(node.id, node);
      }
    }
    return map;
  }

  async function fetchProductsById(ids) {
    const uniqueIds = [...new Set(ids.filter(Boolean))];
    if (uniqueIds.length === 0) {
      return new Map();
    }
    const { data } = await graphqlClient.query(READ_PRODUCTS_QUERY, {
      ids: uniqueIds,
    });
    const map = new Map();
    for (const node of data?.nodes ?? []) {
      if (node?.id) {
        map.set(node.id, node);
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
      const variantIds = inputs.map((item) => item.variantId);
      const variantMap = await fetchVariantsById(variantIds);
      const changes = [];

      for (const item of inputs) {
        const variant = variantMap.get(item.variantId);
        if (!variant) {
          throw new Error(`Shopify variant not found: ${item.variantId}`);
        }
        if (typeof item.priceCents !== "number" || !Number.isFinite(item.priceCents)) {
          throw new Error(`priceCents must be a finite number for ${item.variantId}`);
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
          changes.push({
            entityType: "product",
            entityId: product.id,
            label,
            tags,
            collectionHandles,
            field: "status",
            before: product.status,
            after: String(item.status).toUpperCase(),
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
            discountPct: existing.percentage,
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

        const targetPct = Number(item.percentage);
        if (!Number.isFinite(targetPct)) {
          throw new Error(
            `Discount percentage must be a finite number for ${item.code ?? item.discountId}`
          );
        }

        if (existing) {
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
          const startsAt = item.startsAt ?? new Date().toISOString();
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
        throw new Error(`Cannot snapshot missing variant: ${c.entityId}`);
      }
      entities.push({
        entityType: "variant",
        entityId: live.id,
        parentId: live.product?.id ?? c.parentId,
        sku: live.sku ?? null,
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
      if (!live) {
        throw new Error(`Cannot snapshot missing product: ${c.entityId}`);
      }
      entities.push({
        entityType: "product",
        entityId: live.id,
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
      entities.push({
        entityType: "discount",
        entityId: live?.id ?? c.entityId,
        code: live?.code ?? c.meta?.code ?? null,
        existed: Boolean(live),
        before: live
          ? {
              title: live.title,
              status: live.status,
              percentage: live.percentage,
              startsAt: live.startsAt,
              endsAt: live.endsAt,
              code: live.code,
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
      if (!live) {
        throw new Error(`Cannot snapshot missing page: ${c.entityId}`);
      }
      entities.push({
        entityType: "page",
        entityId: live.id,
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
        const { data } = await graphqlClient.query(
          PRODUCT_VARIANTS_BULK_UPDATE_MUTATION,
          { productId, variants: variantsInput }
        );
        const payload = data?.productVariantsBulkUpdate ?? {};
        const errors = payload.userErrors ?? [];
        const updated = payload.productVariants ?? [];
        userErrors.push(...errors);
        appliedCount += updated.length;
        mutationLog.push({
          mutation: "productVariantsBulkUpdate",
          productId,
          requestedCount: variantsInput.length,
          appliedCount: updated.length,
          userErrorCount: errors.length,
        });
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
          startsAt: change.meta?.startsAt ?? new Date().toISOString(),
          endsAt: change.meta?.endsAt ?? null,
          customerSelection: { all: true },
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
          const { namespace, key } = extractMetafieldParts(change);
          const liveMf = (liveProduct?.metafields?.nodes ?? []).find(
            (m) => m.namespace === namespace && m.key === key
          );
          const actual = liveMf ? liveMf.value : null;
          readbackRecords.push({
            entityType: "metafield",
            entityId: change.entityId,
            parentId: change.parentId,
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
        }
      }
    } else if (operation === "discount_plan") {
      for (const change of changes) {
        const live = await fetchDiscount({
          discountId: change.entityId,
          code: change.meta?.code,
        });
        const actual =
          change.field === "status"
            ? (live?.status ?? null)
            : (live?.percentage ?? null);
        readbackRecords.push({
          entityType: "discount",
          entityId: live?.id ?? change.entityId,
          code: live?.code ?? change.meta?.code ?? null,
          field: change.field,
          actual,
        });
        if (actual !== change.after) {
          mismatches.push({
            entityId: live?.id ?? change.entityId,
            field: change.field,
            expected: change.after,
            actual,
          });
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
          if (change.after === "DELETE") {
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
            readbackRecords.push({
              entityType: "redirect",
              entityId: live?.id ?? change.entityId,
              path: change.meta?.path ?? null,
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
      const { data } = await graphqlClient.query(
        PRODUCT_VARIANTS_BULK_UPDATE_MUTATION,
        { productId, variants: variantsInput }
      );
      const res = data?.productVariantsBulkUpdate ?? {};
      userErrors.push(...(res.userErrors ?? []));
      restoredCount += (res.productVariants ?? []).length;
    }

    // 2. Restore products.
    for (const entity of entities.filter((e) => e.entityType === "product")) {
      const { data } = await graphqlClient.query(PRODUCT_UPDATE_MUTATION, {
        product: {
          id: entity.entityId,
          title: entity.before.title,
          status: entity.before.status,
          tags: entity.before.tags,
        },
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
    if (mfsToDelete.length > 0) {
      const { data } = await graphqlClient.query(METAFIELDS_DELETE_MUTATION, {
        metafields: mfsToDelete,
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
        const { data } = await graphqlClient.query(
          DISCOUNT_CODE_BASIC_UPDATE_MUTATION,
          {
            id: entity.entityId,
            basicCodeDiscount: {
              title: entity.before.title,
              code: entity.before.code,
              startsAt: entity.before.startsAt,
              endsAt: entity.before.endsAt,
              customerSelection: { all: true },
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
        userErrors.push(...(res.userErrors ?? []));

        if (entity.before.status === "ACTIVE") {
          const actRes = await graphqlClient.query(
            DISCOUNT_CODE_ACTIVATE_MUTATION,
            { id: entity.entityId }
          );
          userErrors.push(
            ...(actRes.data?.discountCodeActivate?.userErrors ?? [])
          );
        } else if (entity.before.status === "EXPIRED") {
          const deactRes = await graphqlClient.query(
            DISCOUNT_CODE_DEACTIVATE_MUTATION,
            { id: entity.entityId }
          );
          userErrors.push(
            ...(deactRes.data?.discountCodeDeactivate?.userErrors ?? [])
          );
        }

        if (res.codeDiscountNode && (res.userErrors ?? []).length === 0) {
          restoredCount += 1;
        }
      }
    }

    // 5. Restore pages.
    for (const entity of entities.filter((e) => e.entityType === "page")) {
      const { data } = await graphqlClient.query(PAGE_UPDATE_MUTATION, {
        id: entity.entityId,
        page: {
          title: entity.before.title,
          body: entity.before.body,
        },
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
      for (const field of ["title", "status", "tags"]) {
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
      const field = `metafield:${entity.namespace}.${entity.key}`;
      readbackRecords.push({
        entityType: "metafield",
        entityId: entity.entityId,
        parentId: entity.parentId,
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
        const actualPct = live?.percentage ?? null;
        const actualStatus = live?.status ?? null;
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
      }
    }

    for (const entity of entities.filter((e) => e.entityType === "page")) {
      const live = await fetchPage(entity.entityId);
      for (const field of ["title", "body"]) {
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
        readbackRecords.push({
          entityType: "redirect",
          entityId: live?.id ?? entity.entityId,
          field: "target",
          actual,
        });
        if (actual !== entity.before.target) {
          mismatches.push({
            entityId: live?.id ?? entity.entityId,
            field: "target",
            expected: entity.before.target,
            actual,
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

  return {
    readTargets,
    snapshotEntities,
    applyChanges,
    verifyAppliedState,
    restoreSnapshot,
    verifyRestoredState,
  };
}
