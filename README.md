# ShopFoil

**Pre-write dry-run diff, deterministic policy guardrails, independent GraphQL read-back verification, and 1-click snapshot rollback for Shopify Admin MCP agents.**

Wiring Claude Code or Cursor directly into Shopify Admin gives an agent raw mutation access over live store revenue. A single bad bulk edit can misprice SKUs to `$0.00`, push a `-50%` drop past margin floors, or overwrite `vip-locked` flagship products, with no pre-write diff and no instant rollback.

ShopFoil sits between your MCP client and the Shopify Admin GraphQL API (`2026-10`). Every write routed through ShopFoil follows a strict four-stage execution loop:

1. **Dry-run preview**: reads live Shopify state via GraphQL (zero writes), computes a content-hashed diff, and evaluates deterministic store guardrails (`ALLOW`, `NEEDS_APPROVAL`, or `DENY`).
2. **Pre-write snapshot**: before any mutation runs, snapshots the exact `before` values of every target entity. Denied plans and unapproved `NEEDS_APPROVAL` plans execute zero GraphQL writes.
3. **Independent GraphQL read-back**: after mutations execute, re-queries Shopify independently to compare actual live state against expected `after` values and flags silent drift or `userErrors`.
4. **Signed Ed25519 receipt and 1-click rollback**: binds the policy hash, snapshot hash, diff hash, and read-back hash into an offline-verifiable Ed25519 receipt, and lets merchants restore the exact pre-write snapshot in one click (with post-rollback read-back verification and a second signed receipt).

Zero external runtime dependencies. Built on Node.js >=20 ESM built-ins (`node:crypto`, `node:http`, `node:fs`, `node:path`, `node:test`, `node:readline`).

## Quickstart (Zero-Config Local Demo)

No Shopify Partner credentials are required to test the full approval UI, MCP server, policy engine, drift detector, and rollback loop locally. Demo mode runs an in-process Shopify Admin GraphQL `2026-10` simulator seeded with 18 SKUs (including `vip-locked` and `flagship-locked` items).

```bash
# 1. Run the embedded Shopify Admin UI + local API in demo mode
npm run demo

# 2. Run the stdio MCP server in demo mode (for Claude Code / Cursor)
npx -y shopfoil-mcp --demo
# Or from a local repo checkout:
npm run mcp:demo

# 3. Print copy-paste MCP client configuration snippets
npx -y shopfoil-mcp --setup claude-code
npx -y shopfoil-mcp --setup cursor
npx -y shopfoil-mcp --setup claude-desktop

# 4. Run the test suite
npm test
```

## MCP Tools (9)

The `shopfoil-mcp` CLI speaks JSON-RPC 2.0 over stdio and exposes 9 tools against either the local demo simulator (`--demo`) or a live ShopFoil backend (`SHOPFOIL_URL` + `SHOPFOIL_TOKEN`):

| Tool | Purpose |
| --- | --- |
| `shopfoil_get_policy` | Read the store's active guardrail thresholds and protected tags/collections |
| `shopfoil_preview_price_update` | Dry-run variant price changes against live state and policy rules (0 writes) |
| `shopfoil_preview_catalog_patch` | Dry-run product/metafield updates (status, titles, tags, metafields) |
| `shopfoil_preview_discount_plan` | Dry-run discount code creation or percentage updates |
| `shopfoil_preview_content_patch` | Dry-run Shopify page updates and URL redirect creation |
| `shopfoil_commit_plan` | Execute an eligible plan: snapshot -> mutate -> independent read-back -> Ed25519 receipt |
| `shopfoil_rollback_snapshot` | Restore exact pre-write snapshot state, verify via read-back, and sign rollback receipt (`force: true` requires a Shopify Admin human session; MCP API tokens return HTTP `403 ADMIN_SESSION_REQUIRED`) |
| `shopfoil_verify_receipt` | Verify a `shopfoil.receipt.v1` Ed25519 receipt (live backend uses the trusted server key; offline verification uses the exported JSON receipt and store public key from `GET /api/overview`) |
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

- **GraphQL-only (`2026-10`)**: uses `productVariantsBulkUpdate`, `productUpdate`, `metafieldsSet`, `metafieldsDelete`, `discountCodeBasicCreate`, `discountCodeBasicUpdate`, `discountCodeDeactivate`, `discountCodeActivate`, `pageUpdate`, `urlRedirectCreate`, `urlRedirectUpdate`, and `urlRedirectDelete` with leaky-bucket `throttleStatus` tracking. Zero deprecated REST Admin API calls.
- **Rollback semantics**: rolling back a ShopFoil-created discount code deactivates (`EXPIRED`) it rather than hard-deleting it from Shopify history. Force rollback (`force: true` when live state drifted after commit) requires a Shopify Admin human session; MCP API tokens receive HTTP `403 ADMIN_SESSION_REQUIRED`.
- **Receipt verification**: in live remote mode, `shopfoil_verify_receipt` verifies against the ShopFoil backend using the trusted server key. Offline verification uses the exported receipt JSON and the store public key returned by `GET /api/overview`.
- **Protected tags vs storewide discounts**: protected tags and collections block direct variant price and product catalog mutations on tagged products routed through ShopFoil. Storewide discount codes are governed by Max discount % and optional human approval.
- **Zero-PCD OAuth scopes (4)**:
  - `write_products`
  - `write_discounts`
  - `write_content`
  - `write_online_store_navigation`
- **Enforcement boundary**: ShopFoil only governs writes routed through ShopFoil MCP or Store MCP API tokens. Direct Shopify Admin edits, CSV imports, Shopify Flow, or agents holding separate Shopify Admin credentials bypass ShopFoil.
- **Compliance and lifecycle webhooks**: implements timing-safe HMAC-SHA256 verification on `/webhooks/app/uninstalled`, `/webhooks/app_subscriptions/update`, `/webhooks/customers/data_request`, `/webhooks/customers/redact`, and `/webhooks/shop/redact`, plus App Bridge HS256 JWT validation and strict `frame-ancestors` CSP headers.
- **Explicit v1 exclusions**:
  - `write_themes` is deferred to v2 because Shopify requires a Protected Scope Exemption review for theme writes.
  - Orders and Customers scopes are intentionally excluded in v1 so ShopFoil holds zero Protected Customer Data (zero-PII posture).
- **Deployment model**: hosted production runs on Cloudflare Workers + D1 (`apps/cloudflare-worker/`). The root `render.yaml` and `Dockerfile` are self-hosting templates for running the standalone Node.js server (`apps/shopify-admin/server.mjs`).

## Repository Layout

```text
packages/core/             Canonical JSON/SHA-256, fail-closed policy engine, diff builder,
                           Ed25519 receipts, atomic JSON store, and execution engine
packages/shopify-graphql/  Shopify 2026-10 GraphQL client, operations adapter, and fault-injectable simulator
packages/mcp-server/       Stdio JSON-RPC 2.0 MCP server CLI (--demo and --setup)
apps/shopify-admin/        Embedded Shopify Admin HTTP server, OAuth/JWT/HMAC auth, and Daylight Ledger UI
apps/cloudflare-worker/    Cloudflare Workers edge runtime, D1 SQLite store, AES-256-GCM encryption, and execution locks
tests/                     Node built-in test suite (node --test)
```

## Pricing (Shopify App Pricing)

Single-store pricing per Shopify store installation, billed natively through Shopify App Pricing:

| Plan | Price | Scope |
| --- | --- | --- |
| Free | `$0/mo` | 1 store: read-only dry-run diffs, guardrail rules, and policy configuration (zero live writes) |
| Pro | `$29/mo` (14-day free trial) | 1 store: everything in Free plus guarded live commits, approval queue, pre-write snapshots, read-back verification, Ed25519 receipts, and 1-click rollback |

## Configuration

Copy `.env.example` to `.env` (or export variables in your shell) when running against a real Shopify app instead of `--demo` mode.

## License

MIT. Author: Raghav Sharma.
