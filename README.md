# ShopFoil

**Pre-write dry-run diff, deterministic policy guardrails, independent GraphQL read-back verification, and 1-click snapshot rollback for Shopify Admin MCP agents.**

Wiring Claude Code or Cursor directly into Shopify Admin gives an agent raw mutation access over live store revenue. A single bad bulk edit can misprice SKUs to `$0.00`, push a `-50%` drop past margin floors, or overwrite `vip-locked` flagship products, with no pre-write diff and no instant rollback.

ShopFoil sits between your MCP client and the Shopify Admin GraphQL API (`2026-01`). Every write follows a strict four-stage execution loop:

1. **Dry-run preview**: reads live Shopify state via GraphQL (zero writes), computes a content-hashed diff, and evaluates deterministic store guardrails (`ALLOW`, `NEEDS_APPROVAL`, or `DENY`).
2. **Pre-write snapshot**: before any mutation runs, snapshots the exact `before` values of every target entity. Denied plans and unapproved `NEEDS_APPROVAL` plans execute zero GraphQL writes.
3. **Independent GraphQL read-back**: after mutations execute, re-queries Shopify independently to compare actual live state against expected `after` values and flags silent drift or `userErrors`.
4. **Signed Ed25519 receipt and 1-click rollback**: binds the policy hash, snapshot hash, diff hash, and read-back hash into an offline-verifiable Ed25519 receipt, and lets merchants restore the exact pre-write snapshot in one click (with post-rollback read-back verification and a second signed receipt).

Zero external runtime dependencies. Built on Node.js >=20 ESM built-ins (`node:crypto`, `node:http`, `node:fs`, `node:path`, `node:test`, `node:readline`).

## Quickstart (Zero-Config Local Demo)

No Shopify Partner credentials are required to test the full approval UI, MCP server, policy engine, drift detector, and rollback loop locally. Demo mode runs an in-process Shopify Admin GraphQL `2026-01` simulator seeded with 18 SKUs (including `vip-locked` and `flagship-locked` items).

```bash
# 1. Run the embedded Shopify Admin UI + local API in demo mode
npm run demo

# 2. Run the stdio MCP server in demo mode (for Claude Code / Cursor)
npm run mcp:demo

# 3. Print copy-paste MCP client configuration snippets
node packages/mcp-server/bin/shopfoil-mcp.mjs --setup claude-code
node packages/mcp-server/bin/shopfoil-mcp.mjs --setup cursor
node packages/mcp-server/bin/shopfoil-mcp.mjs --setup claude-desktop

# 4. Run the test suite
npm test
```

## MCP Tools (9)

The `@shopfoil/mcp-server` CLI (`shopfoil-mcp`) speaks JSON-RPC 2.0 over stdio and exposes 9 tools against either the local demo simulator (`--demo`) or a live ShopFoil backend (`SHOPFOIL_URL` + `SHOPFOIL_TOKEN`):

| Tool | Purpose |
| --- | --- |
| `shopfoil_get_policy` | Read the store's active guardrail thresholds and protected tags/collections |
| `shopfoil_preview_price_update` | Dry-run variant price changes against live state and policy rules (0 writes) |
| `shopfoil_preview_catalog_patch` | Dry-run product/metafield updates (status, titles, tags, metafields) |
| `shopfoil_preview_discount_plan` | Dry-run discount code creation or percentage updates |
| `shopfoil_preview_content_patch` | Dry-run Shopify page updates and URL redirect creation |
| `shopfoil_commit_plan` | Execute an eligible plan: snapshot -> mutate -> independent read-back -> Ed25519 receipt |
| `shopfoil_rollback_snapshot` | Restore exact pre-write snapshot state, verify via read-back, and sign rollback receipt |
| `shopfoil_verify_receipt` | Offline cryptographic verification of a `shopfoil.receipt.v1` Ed25519 receipt |
| `shopfoil_list_audit_trail` | Inspect recent plans, snapshots, and signed execution/rollback receipts |

## Default Guardrail Policy

Every check fails closed (`DENY`) on missing, `NaN`, negative, or malformed numeric fields.

- **Hard `DENY` rules (0 GraphQL writes executed)**:
  - Target variant price `< minPriceCents` (default `100` cents / `$1.00`, including `$0.00` or negative)
  - Price drop `> maxPriceDropPct` (default `20%`)
  - Price increase `> maxPriceIncreasePct` (default `100%`)
  - Batch size `> maxEntitiesPerBatch` (default `50`)
  - Discount percentage `> maxDiscountPct` (default `30%`)
  - Entity carries a protected tag (`vip-locked`, `map-enforced`, `do-not-discount`) or belongs to a protected collection (`flagship-locked`)
  - Status change to `ARCHIVED` or deletion when `allowArchivedDeletion` is `false`
- **Human approval rules (`PENDING_APPROVAL`, 0 writes until approved in Shopify Admin)**:
  - Price drop `> approvalPriceDropPct` (default `10%`)
  - Batch size `> approvalThresholdEntities` (default `10`)
  - `requireHumanApprovalAllWrites: true`

## Shopify API Contract and v1 Scope Boundaries

- **GraphQL-only (`2026-01`)**: uses `productVariantsBulkUpdate`, `productUpdate`, `metafieldsSet`, `discountCodeBasicCreate`, `discountCodeBasicUpdate`, `pageUpdate`, and `urlRedirectCreate` with leaky-bucket `throttleStatus` tracking. Zero deprecated REST Admin API calls.
- **Zero-PCD OAuth scopes (4)**:
  - `write_products`
  - `write_discounts`
  - `write_metaobjects`
  - `write_content`
- **Compliance webhooks**: implements timing-safe HMAC-SHA256 verification on `/webhooks/customers/data_request`, `/webhooks/customers/redact`, and `/webhooks/shop/redact`, plus App Bridge HS256 JWT validation and `frame-ancestors` CSP headers.
- **Explicit v1 exclusions**:
  - `write_themes` is deferred to v2 because Shopify requires a Protected Scope Exemption review for theme writes.
  - Orders and Customers scopes are intentionally excluded in v1 so ShopFoil holds zero Protected Customer Data (zero-PII posture).

## Repository Layout

```text
packages/core/             Canonical JSON/SHA-256, fail-closed policy engine, diff builder,
                           Ed25519 receipts, atomic JSON store, and execution engine
packages/shopify-graphql/  Shopify 2026-01 GraphQL client, operations adapter, and fault-injectable simulator
packages/mcp-server/       Stdio JSON-RPC 2.0 MCP server CLI (--demo and --setup)
apps/shopify-admin/        Embedded Shopify Admin HTTP server, OAuth/JWT/HMAC auth, and Daylight Ledger UI
tests/                     Node built-in test suite (node --test)
```

## Pricing (Shopify Managed Pricing)

All paid plans include a 7-day free trial:

| Plan | Price | Store Limit |
| --- | --- | --- |
| Starter | `$19/mo` | 1 store |
| Pro | `$49/mo` | 5 stores |
| Agency | `$129/mo` | 25 stores |

## Configuration

Copy `.env.example` to `.env` (or export variables in your shell) when running against a real Shopify app instead of `--demo` mode.

## License

MIT. Author: Raghav Sharma.
