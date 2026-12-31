export const SHOPIFY_API_VERSION = "2026-10";

// Strictly zero Protected Customer Data (PCD) scopes and zero write_themes in v1.
export const REQUIRED_SCOPES = Object.freeze([
  "write_products",
  "write_discounts",
  "write_content",
  "write_online_store_navigation",
]);

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_BACKOFF_MS = 50;
const DEFAULT_MAX_BACKOFF_MS = 2000;
const DEFAULT_MIN_AVAILABLE_POINTS = 50;

const BULK_OPERATION_RUN_QUERY_MUTATION = `
  mutation ShopFoilBulkOperationRunQuery($query: String!) {
    bulkOperationRunQuery(query: $query) {
      bulkOperation {
        id
        status
        errorCode
        createdAt
        completedAt
        objectCount
        fileSize
        url
      }
      userErrors {
        field
        message
      }
    }
  }
`;

function normalizeShopDomain(rawDomain) {
  if (typeof rawDomain !== "string" || rawDomain.trim().length === 0) {
    throw new Error("shopDomain must be a non-empty string");
  }
  const cleaned = rawDomain
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  if (cleaned.includes("/") || cleaned.includes("?")) {
    throw new Error(`Invalid shopDomain: ${rawDomain}`);
  }
  return cleaned.toLowerCase();
}

function sleep(ms) {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isThrottledGraphQLError(errors) {
  if (!Array.isArray(errors) || errors.length === 0) {
    return false;
  }
  return errors.some((err) => {
    const code = err?.extensions?.code;
    if (code === "THROTTLED") {
      return true;
    }
    return typeof err?.message === "string" && /throttl/i.test(err.message);
  });
}

function parseRetryAfterMs(headers) {
  if (!headers || typeof headers.get !== "function") {
    return null;
  }
  const raw = headers.get("retry-after");
  if (!raw) {
    return null;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  return null;
}

export function createGraphQLClient({
  shopDomain,
  accessToken,
  fetchImpl,
  maxRetries = DEFAULT_MAX_RETRIES,
  baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
  maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  minAvailablePoints = DEFAULT_MIN_AVAILABLE_POINTS,
} = {}) {
  const normalizedDomain = normalizeShopDomain(shopDomain);
  if (typeof accessToken !== "string" || accessToken.trim().length === 0) {
    throw new Error("accessToken must be a non-empty string");
  }
  const activeFetch = fetchImpl ?? globalThis.fetch;
  if (typeof activeFetch !== "function") {
    throw new Error("No fetch implementation available");
  }

  const endpoint = `https://${normalizedDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;

  const throttleStatus = {
    maximumAvailable: 2000,
    currentlyAvailable: 2000,
    restoreRate: 100,
  };

  let lastUpdatedMs = 0;
  let totalRequests = 0;
  let totalRetries = 0;
  let totalThrottled = 0;
  let totalCostConsumed = 0;
  let lastQueryCost = null;

  function updateThrottleFromExtensions(extensions) {
    const cost = extensions?.cost;
    if (!cost || typeof cost !== "object") {
      return;
    }
    if (typeof cost.actualQueryCost === "number" && Number.isFinite(cost.actualQueryCost)) {
      lastQueryCost = cost.actualQueryCost;
      totalCostConsumed += cost.actualQueryCost;
    } else if (
      typeof cost.requestedQueryCost === "number" &&
      Number.isFinite(cost.requestedQueryCost)
    ) {
      lastQueryCost = cost.requestedQueryCost;
    }

    const status = cost.throttleStatus;
    if (status && typeof status === "object") {
      if (typeof status.maximumAvailable === "number") {
        throttleStatus.maximumAvailable = status.maximumAvailable;
      }
      if (typeof status.currentlyAvailable === "number") {
        throttleStatus.currentlyAvailable = status.currentlyAvailable;
      }
      if (typeof status.restoreRate === "number" && status.restoreRate > 0) {
        throttleStatus.restoreRate = status.restoreRate;
      }
      lastUpdatedMs = Date.now();
    }
  }

  async function waitForLeakyBucketHeadroom() {
    if (lastUpdatedMs === 0 || throttleStatus.currentlyAvailable >= minAvailablePoints) {
      return;
    }
    const elapsedSec = Math.max(0, (Date.now() - lastUpdatedMs) / 1000);
    const projectedAvailable = Math.min(
      throttleStatus.maximumAvailable,
      throttleStatus.currentlyAvailable + elapsedSec * throttleStatus.restoreRate
    );
    if (projectedAvailable >= minAvailablePoints) {
      throttleStatus.currentlyAvailable = projectedAvailable;
      return;
    }
    const deficit = minAvailablePoints - projectedAvailable;
    const rawWaitMs = Math.ceil((deficit / throttleStatus.restoreRate) * 1000);
    const boundedWaitMs = Math.min(maxBackoffMs, Math.max(baseBackoffMs, rawWaitMs));
    await sleep(boundedWaitMs);
  }

  async function query(graphql, variables = {}) {
    if (typeof graphql !== "string" || graphql.trim().length === 0) {
      throw new Error("GraphQL query must be a non-empty string");
    }

    let attempt = 0;

    while (true) {
      await waitForLeakyBucketHeadroom();
      totalRequests += 1;

      const response = await activeFetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Shopify-Access-Token": accessToken,
        },
        body: JSON.stringify({
          query: graphql,
          variables,
        }),
      });

      const status = response.status;
      if (status === 429 || status === 502 || status === 503 || status === 504) {
        if (status === 429) {
          totalThrottled += 1;
        }
        if (attempt < maxRetries) {
          totalRetries += 1;
          const retryAfterMs = parseRetryAfterMs(response.headers);
          const backoffMs = Math.min(
            maxBackoffMs,
            retryAfterMs ?? baseBackoffMs * 2 ** attempt
          );
          attempt += 1;
          await sleep(backoffMs);
          continue;
        }
        const errorText = await response.text().catch(() => "");
        const err = new Error(
          `Shopify GraphQL HTTP ${status} after ${attempt + 1} attempts: ${errorText.slice(0, 300)}`
        );
        err.code = status === 429 ? "SHOPIFY_THROTTLED" : "SHOPIFY_HTTP_ERROR";
        err.status = status;
        throw err;
      }

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        const err = new Error(
          `Shopify GraphQL HTTP ${status}: ${errorText.slice(0, 300)}`
        );
        err.code = "SHOPIFY_HTTP_ERROR";
        err.status = status;
        throw err;
      }

      const body = await response.json();
      updateThrottleFromExtensions(body?.extensions);

      if (isThrottledGraphQLError(body?.errors)) {
        totalThrottled += 1;
        if (attempt < maxRetries) {
          totalRetries += 1;
          const backoffMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** attempt);
          attempt += 1;
          await sleep(backoffMs);
          continue;
        }
        const err = new Error(
          `Shopify GraphQL throttled after ${attempt + 1} attempts`
        );
        err.code = "SHOPIFY_THROTTLED";
        err.errors = body.errors;
        throw err;
      }

      if (Array.isArray(body?.errors) && body.errors.length > 0) {
        const summary = body.errors.map((e) => e?.message ?? String(e)).join("; ");
        const err = new Error(`Shopify GraphQL error: ${summary}`);
        err.code = "SHOPIFY_GRAPHQL_ERROR";
        err.errors = body.errors;
        throw err;
      }

      return {
        data: body?.data ?? null,
        extensions: body?.extensions ?? null,
        cost: body?.extensions?.cost ?? null,
      };
    }
  }

  async function runBulkQuery(graphqlQuery) {
    if (typeof graphqlQuery !== "string" || graphqlQuery.trim().length === 0) {
      throw new Error("graphqlQuery must be a non-empty string");
    }
    const result = await query(BULK_OPERATION_RUN_QUERY_MUTATION, {
      query: graphqlQuery,
    });
    const payload = result.data?.bulkOperationRunQuery ?? {};
    return {
      bulkOperation: payload.bulkOperation ?? null,
      userErrors: payload.userErrors ?? [],
      extensions: result.extensions,
    };
  }

  function getStats() {
    return {
      shopDomain: normalizedDomain,
      apiVersion: SHOPIFY_API_VERSION,
      endpoint,
      requiredScopes: [...REQUIRED_SCOPES],
      totalRequests,
      totalRetries,
      totalThrottled,
      totalCostConsumed,
      lastQueryCost,
      throttleStatus: {
        maximumAvailable: throttleStatus.maximumAvailable,
        currentlyAvailable: throttleStatus.currentlyAvailable,
        restoreRate: throttleStatus.restoreRate,
      },
      lastUpdatedAt: lastUpdatedMs ? new Date(lastUpdatedMs).toISOString() : null,
    };
  }

  return {
    query,
    runBulkQuery,
    getStats,
  };
}
