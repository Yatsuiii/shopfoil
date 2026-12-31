import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const DEFAULT_DEMO_SHOP = "demo-store.myshopify.com";
const DEFAULT_ACTOR = "mcp-agent";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const LOCALHOST_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function validateRemoteBaseUrl(baseUrl, { allowInsecureHttp } = {}) {
  if (!baseUrl || typeof baseUrl !== "string" || !baseUrl.trim()) {
    throw new Error("createRemoteBackend requires a non-empty baseUrl.");
  }
  let parsed;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw new Error(`Invalid ShopFoil remote URL: "${baseUrl}". Provide a valid https:// URL.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}" in "${baseUrl}". Use https:// (or http://localhost for local development).`
    );
  }
  if (parsed.protocol === "http:") {
    const hostname = parsed.hostname.toLowerCase();
    const isLocalhost = LOCALHOST_HOSTNAMES.has(hostname);
    const insecureAllowed =
      allowInsecureHttp !== undefined
        ? Boolean(allowInsecureHttp)
        : process.env.SHOPFOIL_ALLOW_INSECURE_HTTP === "true";
    if (!isLocalhost && !insecureAllowed) {
      throw new Error(
        `Refusing non-localhost insecure HTTP URL "${baseUrl}". Use https:// (or http://localhost for local development). Set SHOPFOIL_ALLOW_INSECURE_HTTP=true to allow insecure HTTP for development only.`
      );
    }
  }
  return baseUrl.trim().replace(/\/+$/, "");
}

function loadOrCreatePersistSigningKeys(persistPath, core) {
  const keyFilePath = `${persistPath}.keys.json`;
  if (existsSync(keyFilePath)) {
    const raw = readFileSync(keyFilePath, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Corrupt signing key sidecar file "${keyFilePath}": ${err.message}`);
    }
    if (
      !parsed ||
      typeof parsed.publicKeyPem !== "string" ||
      !parsed.publicKeyPem.trim() ||
      typeof parsed.privateKeyPem !== "string" ||
      !parsed.privateKeyPem.trim() ||
      typeof parsed.keyId !== "string" ||
      !parsed.keyId.trim()
    ) {
      throw new Error(
        `Invalid signing key sidecar file "${keyFilePath}": expected publicKeyPem, privateKeyPem, and keyId.`
      );
    }
    return {
      publicKeyPem: parsed.publicKeyPem,
      privateKeyPem: parsed.privateKeyPem,
      keyId: parsed.keyId
    };
  }

  const generated = core.generateSigningKeyPair();
  const dir = dirname(keyFilePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${keyFilePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const serialized = `${JSON.stringify(
    {
      publicKeyPem: generated.publicKeyPem,
      privateKeyPem: generated.privateKeyPem,
      keyId: generated.keyId
    },
    null,
    2
  )}\n`;
  try {
    writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, keyFilePath);
    try {
      chmodSync(keyFilePath, 0o600);
    } catch {
      // Best effort on filesystems that do not support POSIX file modes.
    }
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup error while rethrowing write failure.
    }
    throw err;
  }
  return generated;
}

const PREVIEW_NOTICE =
  "Dry-run only. Never mutates Shopify. Returns a plan_id, before/after diff table, and policy verdict.";

export const TOOL_DEFINITIONS = [
  {
    name: "shopfoil_get_policy",
    description:
      "Read the active ShopFoil guardrail policy for the store (min price floor, max price drop and increase percentages, max discount percentage, batch limits, protected tags and collections, and human approval thresholds). Read-only; never mutates Shopify.",
    inputSchema: {
      type: "object",
      properties: {
        shop_domain: {
          type: "string",
          description:
            "Optional Shopify store domain (for example demo-store.myshopify.com). Defaults to the active configured store."
        }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "shopfoil_preview_price_update",
    description: `Preview variant price updates against live Shopify state and store guardrail rules. ${PREVIEW_NOTICE}`,
    inputSchema: {
      type: "object",
      properties: {
        updates: {
          type: "array",
          description: "Explicit list of variant price changes to preview.",
          items: {
            type: "object",
            properties: {
              variant_id: {
                type: "string",
                description: "Shopify ProductVariant GID (e.g. gid://shopify/ProductVariant/1001)."
              },
              price_cents: {
                type: "integer",
                description: "Target variant price in integer cents (e.g. 2999 for $29.99)."
              }
            },
            required: ["variant_id", "price_cents"]
          }
        },
        reason: {
          type: "string",
          description: "Short explanation of why this price update is proposed."
        },
        actor: {
          type: "string",
          description: "Optional caller or agent identifier recorded on the plan."
        },
        shop_domain: {
          type: "string",
          description: "Optional Shopify store domain override."
        }
      },
      required: ["updates"]
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "shopfoil_preview_catalog_patch",
    description: `Preview product metadata, tags, status, or metafield changes against live Shopify catalog state and guardrails. ${PREVIEW_NOTICE}`,
    inputSchema: {
      type: "object",
      properties: {
        patches: {
          type: "array",
          description: "List of product or metafield patches to preview.",
          items: {
            type: "object",
            properties: {
              product_id: {
                type: "string",
                description: "Shopify Product GID (e.g. gid://shopify/Product/101)."
              },
              title: { type: "string", description: "Updated product title." },
              status: {
                type: "string",
                enum: ["ACTIVE", "DRAFT", "ARCHIVED"],
                description: "Target product status."
              },
              tags: {
                type: "array",
                items: { type: "string" },
                description: "Complete replacement tag list."
              },
              metafields: {
                type: "array",
                description: "Metafields to set on this product.",
                items: {
                  type: "object",
                  properties: {
                    namespace: { type: "string" },
                    key: { type: "string" },
                    type: { type: "string" },
                    value: { type: "string" }
                  },
                  required: ["namespace", "key", "value"]
                }
              }
            },
            required: ["product_id"]
          }
        },
        reason: {
          type: "string",
          description: "Short explanation of why this catalog patch is proposed."
        },
        actor: {
          type: "string",
          description: "Optional caller or agent identifier recorded on the plan."
        },
        shop_domain: {
          type: "string",
          description: "Optional Shopify store domain override."
        }
      },
      required: ["patches"]
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "shopfoil_preview_discount_plan",
    description: `Preview creating, updating, or deactivating a Shopify basic percentage discount code against store discount caps and guardrails. ${PREVIEW_NOTICE}`,
    inputSchema: {
      type: "object",
      properties: {
        discount_id: {
          type: "string",
          description: "Optional existing discount GID to update or deactivate. Omit to create a new discount code."
        },
        code: {
          type: "string",
          description: "Discount code customers enter at checkout (e.g. SPRING15)."
        },
        title: {
          type: "string",
          description: "Human-readable discount title."
        },
        percentage: {
          type: "number",
          description: "Discount percentage off (0 to 100, e.g. 15 for 15% off)."
        },
        starts_at: {
          type: "string",
          description: "Optional ISO-8601 start timestamp."
        },
        ends_at: {
          type: "string",
          description: "Optional ISO-8601 end timestamp."
        },
        deactivate: {
          type: "boolean",
          description: "Set true to deactivate an existing discount code."
        },
        discounts: {
          type: "array",
          description: "Optional batch list of discount definitions.",
          items: {
            type: "object",
            properties: {
              discount_id: { type: "string" },
              code: { type: "string" },
              title: { type: "string" },
              percentage: { type: "number" },
              starts_at: { type: "string" },
              ends_at: { type: "string" },
              deactivate: { type: "boolean" }
            }
          }
        },
        reason: {
          type: "string",
          description: "Short explanation of why this discount is proposed."
        },
        actor: {
          type: "string",
          description: "Optional caller or agent identifier recorded on the plan."
        },
        shop_domain: {
          type: "string",
          description: "Optional Shopify store domain override."
        }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "shopfoil_preview_content_patch",
    description: `Preview Shopify storefront page edits or URL redirect changes against guardrails. ${PREVIEW_NOTICE}`,
    inputSchema: {
      type: "object",
      properties: {
        pages: {
          type: "array",
          description: "Storefront page updates to preview.",
          items: {
            type: "object",
            properties: {
              page_id: { type: "string", description: "Shopify Page GID." },
              title: { type: "string", description: "Updated page title." },
              body_html: { type: "string", description: "Updated page HTML body." }
            },
            required: ["page_id"]
          }
        },
        redirects: {
          type: "array",
          description: "URL redirects to preview.",
          items: {
            type: "object",
            properties: {
              redirect_id: { type: "string", description: "Optional existing Shopify UrlRedirect GID." },
              path: { type: "string", description: "Source storefront path (e.g. /old-sale)." },
              target: { type: "string", description: "Destination path or URL (e.g. /collections/spring)." },
              delete: { type: "boolean", description: "Set true to delete an existing redirect." }
            }
          }
        },
        reason: {
          type: "string",
          description: "Short explanation of why this content patch is proposed."
        },
        actor: {
          type: "string",
          description: "Optional caller or agent identifier recorded on the plan."
        },
        shop_domain: {
          type: "string",
          description: "Optional Shopify store domain override."
        }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "shopfoil_commit_plan",
    description:
      "Commit a previously previewed ShopFoil plan to Shopify Admin GraphQL. Captures an immutable pre-write snapshot, executes GraphQL mutations, independently reads back affected entities to catch silent drift, and returns a signed Ed25519 receipt. Automatically refuses DENIED plans and unapproved PENDING_APPROVAL plans with zero Shopify writes; human approval must happen in Shopify Admin.",
    inputSchema: {
      type: "object",
      properties: {
        plan_id: {
          type: "string",
          description: "The plan_id returned by a shopfoil_preview_* tool."
        },
        actor: {
          type: "string",
          description: "Optional caller or agent identifier recorded on the execution receipt."
        },
        shop_domain: {
          type: "string",
          description: "Optional Shopify store domain override."
        }
      },
      required: ["plan_id"]
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: "shopfoil_rollback_snapshot",
    description:
      "Restore Shopify entities to the exact pre-write state stored in a ShopFoil snapshot, independently verify restored values via GraphQL read-back, and sign an Ed25519 rollback receipt. Refuses rollback if live Shopify state changed since commit unless force is explicitly set to true. Note: force=true requires a Shopify Admin human session; MCP API tokens return HTTP 403 ADMIN_SESSION_REQUIRED.",
    inputSchema: {
      type: "object",
      properties: {
        snapshot_id: {
          type: "string",
          description: "The snapshot_id captured when a plan was committed."
        },
        force: {
          type: "boolean",
          description: "Optional override to force rollback even if live Shopify state changed since commit. Defaults to false. Requires a Shopify Admin human session (MCP API tokens return HTTP 403 ADMIN_SESSION_REQUIRED)."
        },
        actor: {
          type: "string",
          description: "Optional caller or agent identifier recorded on the rollback receipt."
        },
        shop_domain: {
          type: "string",
          description: "Optional Shopify store domain override."
        }
      },
      required: ["snapshot_id"]
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: "shopfoil_verify_receipt",
    description:
      "Verify a ShopFoil Ed25519 execution or rollback receipt against its canonical payload hash and signing public key. In live remote mode, verification runs against the ShopFoil backend using the trusted server key; offline verification uses the exported JSON receipt and store public key (available from GET /api/overview). Read-only; never mutates Shopify.",
    inputSchema: {
      type: "object",
      properties: {
        receipt: {
          type: "object",
          description: "Full signed shopfoil.receipt.v1 JSON object to verify."
        },
        receipt_id: {
          type: "string",
          description: "Optional stored receipt_id to load and verify if the full receipt object is not provided."
        },
        public_key_pem: {
          type: "string",
          description: "Optional PEM-encoded Ed25519 public key. Defaults to the active ShopFoil engine public key."
        },
        shop_domain: {
          type: "string",
          description: "Optional Shopify store domain override."
        }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: "shopfoil_list_audit_trail",
    description:
      "List recent ShopFoil dry-run plans, immutable pre-write snapshots, and signed Ed25519 receipts for the store. Read-only; never mutates Shopify.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["all", "plans", "snapshots", "receipts"],
          description: "Which audit records to return. Defaults to all."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of items per category. Defaults to 20."
        },
        shop_domain: {
          type: "string",
          description: "Optional Shopify store domain override."
        }
      }
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  }
];

function pick(obj, ...keys) {
  if (!obj || typeof obj !== "object") {
    return undefined;
  }
  for (const key of keys) {
    if (obj[key] !== undefined) {
      return obj[key];
    }
  }
  return undefined;
}

function formatCellValue(field, value) {
  if (value === undefined || value === null) {
    return "null";
  }
  if (field === "priceCents" || field === "compareAtPriceCents" || field === "amountCents") {
    if (typeof value === "number" && Number.isFinite(value)) {
      return `$${(value / 100).toFixed(2)} (${value}c)`;
    }
  }
  if (typeof value === "string") {
    const clean = value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
    return clean.length > 60 ? `${clean.slice(0, 57)}...` : clean;
  }
  const serialized = JSON.stringify(value).replace(/\|/g, "\\|");
  return serialized.length > 60 ? `${serialized.slice(0, 57)}...` : serialized;
}

export function formatDiffTable(diff) {
  const changes = Array.isArray(diff?.changes) ? diff.changes : [];
  if (changes.length === 0) {
    return "| Entity | Field | Before | After | Delta |\n| --- | --- | --- | --- | --- |\n| (no changes) | - | - | - | - |";
  }

  const lines = [
    "| Entity | Field | Before | After | Delta |",
    "| --- | --- | --- | --- | --- |"
  ];

  for (const change of changes) {
    const entity = String(change.label || change.entityId || "unknown").replace(/\|/g, "\\|");
    const field = String(change.field || "-").replace(/\|/g, "\\|");
    const before = formatCellValue(change.field, change.before);
    const after = formatCellValue(change.field, change.after);
    let delta = "-";
    if (typeof change.priceDeltaPct === "number" && Number.isFinite(change.priceDeltaPct)) {
      const sign = change.priceDeltaPct > 0 ? "+" : "";
      delta = `${sign}${change.priceDeltaPct.toFixed(2)}%`;
    } else if (typeof change.discountPct === "number" && Number.isFinite(change.discountPct)) {
      delta = `-${change.discountPct.toFixed(2)}%`;
    }
    lines.push(`| ${entity} | ${field} | ${before} | ${after} | ${delta} |`);
  }

  return lines.join("\n");
}

function toFiniteNumber(val) {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function normalizePriceUpdateInputs(args) {
  let rawItems;
  if (Array.isArray(args)) {
    rawItems = args;
  } else {
    const candidate = pick(args, "updates", "inputs", "variants", "changes");
    if (Array.isArray(candidate)) {
      rawItems = candidate;
    } else if (pick(args, "variantId", "variant_id", "id") !== undefined) {
      rawItems = [args];
    } else {
      rawItems = [];
    }
  }

  return rawItems.map((item) => {
    const variantId = pick(item, "variantId", "variant_id", "id");
    let priceCents = toFiniteNumber(
      pick(item, "priceCents", "price_cents", "newPriceCents", "new_price_cents")
    );
    if (priceCents === undefined) {
      const dollars = toFiniteNumber(
        pick(item, "new_price_dollars", "newPriceDollars", "price_dollars", "priceDollars", "price")
      );
      if (dollars !== undefined) {
        priceCents = Math.round(dollars * 100);
      }
    }
    return {
      variantId,
      priceCents
    };
  });
}

function normalizeCatalogPatchInputs(args) {
  let rawItems;
  if (Array.isArray(args)) {
    rawItems = args;
  } else {
    const candidate = pick(args, "patches", "inputs", "products", "changes");
    if (Array.isArray(candidate)) {
      rawItems = candidate;
    } else if (pick(args, "productId", "product_id", "entityId", "entity_id", "id") !== undefined) {
      rawItems = [args];
    } else {
      rawItems = [];
    }
  }

  return rawItems.map((item) => {
    const entry = {
      productId: pick(item, "productId", "product_id", "entityId", "entity_id", "id")
    };
    const title = pick(item, "title");
    if (title !== undefined) {
      entry.title = title;
    }
    const status = pick(item, "status");
    if (status !== undefined) {
      entry.status = status;
    }
    const tags = pick(item, "tags");
    if (tags !== undefined) {
      entry.tags = tags;
    }
    const metafields = pick(item, "metafields");
    if (Array.isArray(metafields)) {
      entry.metafields = metafields.map((mf) => {
        const mapped = {
          namespace: pick(mf, "namespace"),
          key: pick(mf, "key"),
          value: pick(mf, "value")
        };
        const mfType = pick(mf, "type");
        if (mfType !== undefined) {
          mapped.type = mfType;
        }
        return mapped;
      });
    }
    return entry;
  });
}

function normalizeDiscountPlanInputs(args) {
  let rawItems;
  if (Array.isArray(args)) {
    rawItems = args;
  } else {
    const candidate = pick(args, "discounts", "inputs", "plans", "changes");
    if (Array.isArray(candidate)) {
      rawItems = candidate;
    } else if (
      pick(
        args,
        "code",
        "discountId",
        "discount_id",
        "percentage",
        "percent_off",
        "percentOff",
        "discountPct",
        "discount_pct",
        "value",
        "deactivate"
      ) !== undefined
    ) {
      rawItems = [args];
    } else {
      rawItems = [];
    }
  }

  return rawItems.map((item) => {
    const entry = {};
    const discountId = pick(item, "discountId", "discount_id", "id");
    if (discountId !== undefined) {
      entry.discountId = discountId;
    }
    const code = pick(item, "code");
    if (code !== undefined) {
      entry.code = code;
    }
    const title = pick(item, "title");
    if (title !== undefined) {
      entry.title = title;
    }
    const pct = toFiniteNumber(
      pick(item, "percentage", "percent_off", "percentOff", "discountPct", "discount_pct", "value")
    );
    if (pct !== undefined) {
      entry.percentage = pct;
    }
    const startsAt = pick(item, "startsAt", "starts_at");
    if (startsAt !== undefined) {
      entry.startsAt = startsAt;
    }
    const endsAt = pick(item, "endsAt", "ends_at");
    if (endsAt !== undefined) {
      entry.endsAt = endsAt;
    }
    const deactivate = pick(item, "deactivate");
    if (deactivate !== undefined) {
      entry.deactivate = Boolean(deactivate);
    }
    return entry;
  });
}

function normalizeContentEntry(item, fallbackType) {
  const explicitType = pick(item, "entityType", "entity_type");
  let entityType = explicitType || fallbackType;
  if (!entityType) {
    if (pick(item, "pageId", "page_id", "body", "bodyHtml", "body_html") !== undefined) {
      entityType = "page";
    } else if (pick(item, "path", "oldPath", "old_path", "target", "newPath", "new_path") !== undefined) {
      entityType = "redirect";
    }
  }

  if (entityType === "page") {
    const entry = {
      entityType: "page",
      id: pick(item, "id", "pageId", "page_id")
    };
    const title = pick(item, "title");
    if (title !== undefined) {
      entry.title = title;
    }
    const body = pick(item, "body", "bodyHtml", "body_html");
    if (body !== undefined) {
      entry.body = body;
    }
    return entry;
  }

  const entry = {
    entityType: "redirect"
  };
  const id = pick(item, "id", "redirectId", "redirect_id");
  if (id !== undefined) {
    entry.id = id;
  }
  const pathVal = pick(item, "path", "oldPath", "old_path");
  if (pathVal !== undefined) {
    entry.path = pathVal;
  }
  const targetVal = pick(item, "target", "newPath", "new_path");
  if (targetVal !== undefined) {
    entry.target = targetVal;
  }
  const deleteVal = pick(item, "delete");
  if (deleteVal !== undefined) {
    entry.delete = Boolean(deleteVal);
  }
  return entry;
}

function normalizeContentPatchInputs(args) {
  if (Array.isArray(args)) {
    return args.map((item) => normalizeContentEntry(item, null));
  }

  const directArray = pick(args, "inputs", "patches", "items", "changes");
  if (Array.isArray(directArray)) {
    return directArray.map((item) => normalizeContentEntry(item, null));
  }

  const result = [];
  const rawPages = pick(args, "pages");
  if (Array.isArray(rawPages)) {
    for (const page of rawPages) {
      result.push(normalizeContentEntry(page, "page"));
    }
  }
  const rawRedirects = pick(args, "redirects");
  if (Array.isArray(rawRedirects)) {
    for (const redirect of rawRedirects) {
      result.push(normalizeContentEntry(redirect, "redirect"));
    }
  }

  if (result.length === 0 && pick(args, "entityType", "entity_type", "pageId", "page_id", "path", "target") !== undefined) {
    result.push(normalizeContentEntry(args, null));
  }

  return result;
}

function nextStepForDecision(decision) {
  if (decision === "ALLOW") {
    return "Call shopfoil_commit_plan with this plan_id to snapshot, apply, and verify in Shopify.";
  }
  if (decision === "NEEDS_APPROVAL") {
    return "Human approval is required in Shopify Admin before this plan can be committed.";
  }
  return "Blocked by store policy. Modify the proposed change or update store guardrails before previewing again.";
}

function buildPreviewResponse(result) {
  const planId = result.planId ?? result.plan_id ?? null;
  const decision = result.decision ?? result.policyResult?.decision ?? result.status;
  const diffTable = formatDiffTable(result.diff);
  const violations = result.policyResult?.violations ?? result.violations ?? [];
  const summary = result.policyResult?.summary ?? result.summary ?? {};

  const payload = {
    plan_id: planId,
    planId,
    status: result.status,
    decision,
    policy_verdict: decision,
    dry_run: true,
    shopify_mutated: false,
    policy_hash: result.policyHash ?? result.policy_hash ?? null,
    policyHash: result.policyHash ?? result.policy_hash ?? null,
    entity_count: result.diff?.entityCount ?? result.diff?.changes?.length ?? 0,
    diff_table: diffTable,
    diff: result.diff,
    policy_result: result.policyResult ?? null,
    policyResult: result.policyResult ?? null,
    violations,
    summary,
    next_step: nextStepForDecision(decision)
  };

  const mdLines = [
    `Dry-run preview complete (no Shopify writes executed).`,
    `plan_id: ${planId}`,
    `policy_verdict: ${decision} (status: ${result.status})`,
    "",
    diffTable
  ];

  if (violations.length > 0) {
    mdLines.push("", "Policy findings:");
    for (const v of violations) {
      mdLines.push(`- [${v.severity}] ${v.code} (${v.entityId || "batch"}): ${v.message}`);
    }
  }
  mdLines.push("", `Next step: ${payload.next_step}`);

  return {
    content: [
      { type: "text", text: JSON.stringify(payload, null, 2) },
      { type: "text", text: mdLines.join("\n") }
    ],
    structuredContent: payload,
    isError: false
  };
}

function buildJsonToolResponse(payload, summaryText = null) {
  const content = [{ type: "text", text: JSON.stringify(payload, null, 2) }];
  if (summaryText) {
    content.push({ type: "text", text: summaryText });
  }
  return {
    content,
    structuredContent: payload,
    isError: false
  };
}

function buildToolError(message, details = undefined) {
  const payload = { error: message, ...(details ? { details } : {}) };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: true
  };
}

export async function executeTool(backend, toolName, rawArgs = {}, extra = {}) {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  const signal = extra && typeof extra === "object" ? extra.signal : undefined;
  const shopDomain = pick(args, "shop_domain", "shopDomain");
  const actor = pick(args, "actor") || DEFAULT_ACTOR;

  switch (toolName) {
    case "shopfoil_get_policy": {
      const result = await backend.getPolicy({ shopDomain, signal });
      const resolvedShop = result.shopDomain ?? shopDomain ?? null;
      const policy = result.policy ?? result;
      const payload = {
        shop_domain: resolvedShop,
        shopDomain: resolvedShop,
        policy
      };
      return buildJsonToolResponse(payload);
    }

    case "shopfoil_preview_price_update": {
      const inputs = normalizePriceUpdateInputs(args);
      if (inputs.length === 0) {
        return buildToolError(
          "shopfoil_preview_price_update requires at least one variant price update."
        );
      }
      const result = await backend.previewPlan({
        shopDomain,
        actor,
        operation: "price_update",
        inputs,
        signal
      });
      return buildPreviewResponse(result);
    }

    case "shopfoil_preview_catalog_patch": {
      const inputs = normalizeCatalogPatchInputs(args);
      if (inputs.length === 0) {
        return buildToolError("shopfoil_preview_catalog_patch requires a non-empty patches array.");
      }
      const result = await backend.previewPlan({
        shopDomain,
        actor,
        operation: "catalog_patch",
        inputs,
        signal
      });
      return buildPreviewResponse(result);
    }

    case "shopfoil_preview_discount_plan": {
      const inputs = normalizeDiscountPlanInputs(args);
      if (inputs.length === 0) {
        return buildToolError(
          "shopfoil_preview_discount_plan requires at least one discount definition."
        );
      }
      const result = await backend.previewPlan({
        shopDomain,
        actor,
        operation: "discount_plan",
        inputs,
        signal
      });
      return buildPreviewResponse(result);
    }

    case "shopfoil_preview_content_patch": {
      const inputs = normalizeContentPatchInputs(args);
      if (inputs.length === 0) {
        return buildToolError(
          "shopfoil_preview_content_patch requires at least one entry in pages or redirects."
        );
      }
      const result = await backend.previewPlan({
        shopDomain,
        actor,
        operation: "content_patch",
        inputs,
        signal
      });
      return buildPreviewResponse(result);
    }

    case "shopfoil_commit_plan": {
      const planId = pick(args, "plan_id", "planId");
      if (!planId || typeof planId !== "string") {
        return buildToolError("shopfoil_commit_plan requires a string plan_id.");
      }
      const result = await backend.commitPlan({
        shopDomain,
        planId,
        actor,
        signal
      });
      const isPartialFailure =
        result.partialFailure === true || result.status === "PARTIAL_FAILURE";
      const graphqlWritesExecuted =
        result.graphqlWritesExecuted ??
        result.graphql_writes_executed ??
        (isPartialFailure ? null : result.committed ? undefined : 0);
      const payload = {
        ...result,
        plan_id: result.planId ?? planId,
        planId: result.planId ?? planId,
        snapshot_id: result.snapshotId ?? result.snapshot_id ?? null,
        snapshotId: result.snapshotId ?? result.snapshot_id ?? null,
        receipt_id: result.receiptId ?? result.receipt_id ?? null,
        receiptId: result.receiptId ?? result.receipt_id ?? null,
        graphql_writes_executed: graphqlWritesExecuted
      };
      return buildJsonToolResponse(payload);
    }

    case "shopfoil_rollback_snapshot": {
      const snapshotId = pick(args, "snapshot_id", "snapshotId");
      if (!snapshotId || typeof snapshotId !== "string") {
        return buildToolError("shopfoil_rollback_snapshot requires a string snapshot_id.");
      }
      const force = Boolean(pick(args, "force"));
      const result = await backend.rollbackSnapshot({
        shopDomain,
        snapshotId,
        actor,
        force,
        signal
      });
      const payload = {
        ...result,
        rolled_back: Boolean(result.rolledBack ?? result.rolled_back),
        rolledBack: Boolean(result.rolledBack ?? result.rolled_back),
        snapshot_id: result.snapshotId ?? snapshotId,
        snapshotId: result.snapshotId ?? snapshotId,
        receipt_id: result.receiptId ?? result.receipt_id ?? null,
        receiptId: result.receiptId ?? result.receipt_id ?? null
      };
      return buildJsonToolResponse(payload);
    }

    case "shopfoil_verify_receipt": {
      const receipt = pick(args, "receipt");
      const receiptId = pick(args, "receipt_id", "receiptId");
      const publicKeyPem = pick(args, "public_key_pem", "publicKeyPem");
      if (!receipt && !receiptId) {
        return buildToolError("shopfoil_verify_receipt requires either receipt or receipt_id.");
      }
      const result = await backend.verifyReceipt({
        shopDomain,
        receipt,
        receiptId,
        publicKeyPem,
        signal
      });
      const payload = {
        ...result,
        valid: Boolean(result.valid),
        payload_hash_matches: Boolean(result.payloadHashMatches ?? result.payload_hash_matches),
        payloadHashMatches: Boolean(result.payloadHashMatches ?? result.payload_hash_matches),
        signature_valid: Boolean(result.signatureValid ?? result.signature_valid),
        signatureValid: Boolean(result.signatureValid ?? result.signature_valid)
      };
      return buildJsonToolResponse(payload);
    }

    case "shopfoil_list_audit_trail": {
      const kind = pick(args, "kind") || "all";
      const rawLimit = pick(args, "limit");
      const limit =
        typeof rawLimit === "number" && Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(100, Math.floor(rawLimit)))
          : 20;
      const result = await backend.listAuditTrail({
        shopDomain,
        kind,
        limit,
        signal
      });
      const resolvedShop = result.shopDomain ?? result.shop_domain ?? shopDomain ?? null;
      const payload = {
        ...result,
        shop_domain: resolvedShop,
        shopDomain: resolvedShop,
        kind
      };
      return buildJsonToolResponse(payload);
    }

    default:
      throw Object.assign(new Error(`Unknown tool: ${toolName}`), {
        code: -32602
      });
  }
}

async function importWithFallback(primarySpecifier, fallbackSpecifier) {
  try {
    return await import(primarySpecifier);
  } catch (err) {
    if (err && (err.code === "ERR_MODULE_NOT_FOUND" || err.code === "ENOENT")) {
      return import(fallbackSpecifier);
    }
    throw err;
  }
}

export function createLocalBackend(options = {}) {
  const defaultShop = options.shopDomain || DEFAULT_DEMO_SHOP;
  let contextPromise = null;

  async function ensureContext() {
    if (options.engine) {
      return {
        engine: options.engine,
        store: options.store ?? options.engine.store ?? null,
        mockShopify: options.mockShopify ?? null,
        signingKeys: options.signingKeys ?? null,
        core: options.core ?? null
      };
    }

    if (!contextPromise) {
      contextPromise = (async () => {
        const [core, shopify] = await Promise.all([
          importWithFallback("../vendor/core/index.mjs", "../../core/index.mjs"),
          importWithFallback(
            "../vendor/shopify-graphql/index.mjs",
            "../../shopify-graphql/index.mjs"
          )
        ]);

        const store =
          options.store ??
          core.createMemoryStore(
            options.persistPath ? { persistPath: options.persistPath } : {}
          );
        const signingKeys =
          options.signingKeys ??
          (options.persistPath
            ? loadOrCreatePersistSigningKeys(options.persistPath, core)
            : core.generateSigningKeyPair());
        const mockShopify =
          options.mockShopify ??
          shopify.createMockShopifyGraphQL({
            seedStore: options.seedStore,
            faultMode: options.faultMode ?? null
          });

        const adapterFactory = (domain) => {
          const client = shopify.createGraphQLClient({
            shopDomain: domain,
            accessToken: "demo-offline-token",
            fetchImpl: mockShopify.fetchImpl
          });
          return shopify.createShopifyOperationsAdapter(client);
        };

        const engine = core.createShopFoilEngine({
          store,
          adapterFactory,
          signingKeys
        });

        return { engine, store, mockShopify, signingKeys, core };
      })();
    }

    return contextPromise;
  }

  function resolveShop(shopDomain) {
    return shopDomain || defaultShop;
  }

  return {
    mode: "local",
    defaultShop,

    async ready() {
      return ensureContext();
    },

    async getPolicy({ shopDomain } = {}) {
      const { engine } = await ensureContext();
      const domain = resolveShop(shopDomain);
      const policy = await engine.getPolicy(domain);
      return { shopDomain: domain, policy };
    },

    async previewPlan({ shopDomain, actor = DEFAULT_ACTOR, operation, inputs }) {
      const { engine } = await ensureContext();
      const domain = resolveShop(shopDomain);
      const result = await engine.previewPlan({
        shopDomain: domain,
        actor,
        operation,
        inputs
      });
      return { shopDomain: domain, ...result };
    },

    async commitPlan({ shopDomain, planId, actor = DEFAULT_ACTOR, approvedBy }) {
      const { engine } = await ensureContext();
      const domain = resolveShop(shopDomain);
      return engine.commitPlan({
        shopDomain: domain,
        planId,
        actor,
        approvedBy
      });
    },

    async rollbackSnapshot({ shopDomain, snapshotId, actor = DEFAULT_ACTOR, force = false }) {
      const { engine } = await ensureContext();
      const domain = resolveShop(shopDomain);
      return engine.rollbackSnapshot({
        shopDomain: domain,
        snapshotId,
        actor,
        force: Boolean(force)
      });
    },

    async verifyReceipt({ shopDomain, receipt, receiptId, publicKeyPem } = {}) {
      const { engine, store, core } = await ensureContext();
      const domain = resolveShop(shopDomain);
      let targetReceipt = receipt;

      if (!targetReceipt && receiptId) {
        if (!store || typeof store.getReceipt !== "function") {
          throw new Error("Local store does not support receipt lookup by receipt_id.");
        }
        const stored = await store.getReceipt(receiptId, domain);
        if (!stored) {
          throw new Error(`Receipt not found: ${receiptId}`);
        }
        targetReceipt = stored.receipt ?? stored;
      }

      if (publicKeyPem && core && typeof core.verifyReceipt === "function") {
        return core.verifyReceipt(targetReceipt, publicKeyPem);
      }
      return engine.verifyReceipt(targetReceipt, publicKeyPem);
    },

    async listAuditTrail({ shopDomain, kind = "all", limit = 20 } = {}) {
      const { store } = await ensureContext();
      const domain = resolveShop(shopDomain);
      const allPlans = store && typeof store.listPlans === "function" ? await store.listPlans(domain) : [];
      const allSnapshots =
        store && typeof store.listSnapshots === "function" ? await store.listSnapshots(domain) : [];
      const allReceipts =
        store && typeof store.listReceipts === "function" ? await store.listReceipts(domain) : [];

      const sliceRecent = (items) => {
        if (!Array.isArray(items)) {
          return [];
        }
        return items.slice(0, limit);
      };

      const plans = kind === "all" || kind === "plans" ? sliceRecent(allPlans) : [];
      const snapshots = kind === "all" || kind === "snapshots" ? sliceRecent(allSnapshots) : [];
      const receipts = kind === "all" || kind === "receipts" ? sliceRecent(allReceipts) : [];

      return {
        shopDomain: domain,
        counts: {
          plans: Array.isArray(allPlans) ? allPlans.length : 0,
          snapshots: Array.isArray(allSnapshots) ? allSnapshots.length : 0,
          receipts: Array.isArray(allReceipts) ? allReceipts.length : 0
        },
        plans,
        snapshots,
        receipts
      };
    }
  };
}

export function createRemoteBackend(options = {}) {
  const {
    baseUrl,
    token,
    shopDomain,
    fetchImpl = globalThis.fetch,
    allowInsecureHttp
  } = options;
  if (typeof fetchImpl !== "function") {
    throw new Error("createRemoteBackend requires a fetch implementation.");
  }

  const normalizedBase = validateRemoteBaseUrl(baseUrl, { allowInsecureHttp });
  const rawTimeout = Number(options.requestTimeoutMs ?? process.env.SHOPFOIL_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_REQUEST_TIMEOUT_MS;

  async function apiRequest(method, path, { body, shop, allowPolicyRefusal = false, signal } = {}) {
    const activeShop = shop || shopDomain;
    const querySuffix =
      method === "GET" && activeShop ? `?shop=${encodeURIComponent(activeShop)}` : "";
    const url = `${normalizedBase}${path}${querySuffix}`;

    const headers = {
      Accept: "application/json"
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (activeShop) {
      headers["X-ShopFoil-Shop"] = activeShop;
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => {
      controller.abort(signal.reason);
    };
    if (signal) {
      if (signal.aborted) {
        controller.abort(signal.reason);
      } else {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`ShopFoil API request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    let response;
    let rawText;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
      rawText = await response.text();
    } catch (err) {
      if (timedOut) {
        throw new Error(`ShopFoil API request timed out after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onExternalAbort);
      }
    }

    let parsed = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { raw: rawText };
      }
    }

    if (!response.ok) {
      if (
        allowPolicyRefusal &&
        parsed &&
        typeof parsed === "object" &&
        (parsed.committed === false ||
          parsed.rolledBack === false ||
          parsed.code === "SUBSCRIPTION_REQUIRED" ||
          response.status === 402)
      ) {
        return parsed;
      }
      const errMessage =
        (parsed && (parsed.error || parsed.message || parsed.reason)) ||
        `HTTP ${response.status}`;
      const err = new Error(`ShopFoil API error (${response.status}): ${errMessage}`);
      err.status = response.status;
      err.body = parsed;
      throw err;
    }

    return parsed ?? {};
  }

  return {
    mode: "remote",
    baseUrl: normalizedBase,

    async getPolicy({ shopDomain: overrideShop, signal } = {}) {
      const data = await apiRequest("GET", "/api/policy", { shop: overrideShop, signal });
      if (data && data.policy) {
        return {
          shopDomain: data.shopDomain ?? overrideShop ?? shopDomain ?? null,
          policy: data.policy
        };
      }
      return {
        shopDomain: overrideShop ?? shopDomain ?? null,
        policy: data
      };
    },

    async previewPlan({ shopDomain: overrideShop, actor = DEFAULT_ACTOR, operation, inputs, signal }) {
      return apiRequest("POST", "/api/plans/preview", {
        shop: overrideShop,
        signal,
        body: {
          shopDomain: overrideShop ?? shopDomain,
          actor,
          operation,
          inputs
        }
      });
    },

    async commitPlan({ shopDomain: overrideShop, planId, actor = DEFAULT_ACTOR, approvedBy, signal }) {
      return apiRequest("POST", `/api/plans/${encodeURIComponent(planId)}/commit`, {
        shop: overrideShop,
        allowPolicyRefusal: true,
        signal,
        body: {
          shopDomain: overrideShop ?? shopDomain,
          planId,
          actor,
          ...(approvedBy ? { approvedBy } : {})
        }
      });
    },

    async rollbackSnapshot({ shopDomain: overrideShop, snapshotId, actor = DEFAULT_ACTOR, force = false, signal }) {
      return apiRequest("POST", `/api/snapshots/${encodeURIComponent(snapshotId)}/rollback`, {
        shop: overrideShop,
        allowPolicyRefusal: true,
        signal,
        body: {
          shopDomain: overrideShop ?? shopDomain,
          snapshotId,
          actor,
          ...(force ? { force: true } : {})
        }
      });
    },

    async verifyReceipt({ shopDomain: overrideShop, receipt, receiptId, publicKeyPem, signal }) {
      return apiRequest("POST", "/api/receipts/verify", {
        shop: overrideShop,
        signal,
        body: {
          shopDomain: overrideShop ?? shopDomain,
          ...(receipt ? { receipt } : {}),
          ...(receiptId ? { receiptId } : {}),
          ...(publicKeyPem ? { publicKeyPem } : {})
        }
      });
    },

    async listAuditTrail({ shopDomain: overrideShop, kind = "all", limit = 20, signal } = {}) {
      const data = await apiRequest("GET", "/api/overview", { shop: overrideShop, signal });
      const allPlans = Array.isArray(data.plans) ? data.plans : [];
      const allSnapshots = Array.isArray(data.snapshots) ? data.snapshots : [];
      const allReceipts = Array.isArray(data.receipts) ? data.receipts : [];

      return {
        shopDomain: data.shopDomain ?? overrideShop ?? shopDomain ?? null,
        counts: {
          plans: allPlans.length,
          snapshots: allSnapshots.length,
          receipts: allReceipts.length
        },
        plans: kind === "all" || kind === "plans" ? allPlans.slice(0, limit) : [],
        snapshots: kind === "all" || kind === "snapshots" ? allSnapshots.slice(0, limit) : [],
        receipts: kind === "all" || kind === "receipts" ? allReceipts.slice(0, limit) : []
      };
    }
  };
}
