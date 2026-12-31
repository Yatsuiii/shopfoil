# shopfoil-mcp

Plan-first Shopify Admin MCP server with pre-write dry-run diffs, deterministic policy guardrails, independent GraphQL read-back verification, signed Ed25519 receipts, and 1-click snapshot rollback.

Zero external runtime dependencies. Requires Node.js >=20.

## Quickstart (Zero-Config Local Demo)

Run the stdio MCP server against the built-in Shopify `2026-10` GraphQL simulator (18 SKUs, including `vip-locked` and `flagship-locked` protected items) with no Shopify Partner credentials required:

```bash
npx -y shopfoil-mcp --demo
```

Optional demo flags:
- `--shop <domain>`: override the simulated store domain (default `demo-store.myshopify.com`)
- `--fault <mode>`: inject simulator faults (`silent_price_drift`, `partial_user_error`, or `throttle_once`)
- `--persist <path>`: persist demo plans, snapshots, and receipts to a local JSON file (signing keys are persisted in a `<path>.keys.json` sidecar written with mode `0o600` so receipts verify across restarts)

## Client Setup (`--setup`)

Print copy-paste MCP client configuration snippets without modifying any local files:

```bash
npx -y shopfoil-mcp --setup claude-code
npx -y shopfoil-mcp --setup cursor
npx -y shopfoil-mcp --setup claude-desktop
```

Pass `--demo` to generate zero-config demo snippets, or add `--write` with a specific target (`claude-code`, `cursor`, or `claude-desktop`) to explicitly write the config file:

```bash
npx -y shopfoil-mcp --setup claude-code --demo
npx -y shopfoil-mcp --setup cursor --demo --write
```

## Connecting to a Live ShopFoil Backend

Mint a Bearer API token inside your embedded ShopFoil Shopify Admin app, then set `SHOPFOIL_URL` and `SHOPFOIL_TOKEN`:

```bash
SHOPFOIL_URL=https://shopfoil.agentreceipts.tech \
SHOPFOIL_TOKEN=sf_your_token_here \
npx -y shopfoil-mcp
```

API tokens can preview plans, commit `ALLOW` plans, verify receipts, and run standard conflict-checked rollbacks, but they cannot self-approve `PENDING_APPROVAL` plans or force rollback over drift. Human approval and `force: true` rollback are enforced in Shopify Admin (API tokens receive HTTP `403 ADMIN_SESSION_REQUIRED`).

Environment variables for remote mode:
- `SHOPFOIL_URL` (required): ShopFoil backend base URL. `https://` is required for all non-localhost hosts; `http://localhost`, `http://127.0.0.1`, and `http://[::1]` are permitted for local development.
- `SHOPFOIL_TOKEN`: Bearer API token created in ShopFoil Admin.
- `SHOPFOIL_SHOP` (optional): default Shopify store domain override.
- `SHOPFOIL_TIMEOUT_MS` (optional): HTTP request timeout in milliseconds (default `30000`).
- `SHOPFOIL_ALLOW_INSECURE_HTTP` (optional): set to `true` to allow non-localhost `http://` URLs for development only.

## 9 Plan-First MCP Tools

| Tool | Writes Shopify? | Purpose |
| --- | --- | --- |
| `shopfoil_get_policy` | No | Read active guardrail thresholds and protected tags/collections |
| `shopfoil_preview_price_update` | No | Dry-run variant price changes against live state and policy rules |
| `shopfoil_preview_catalog_patch` | No | Dry-run product status, titles, tags, and metafield updates |
| `shopfoil_preview_discount_plan` | No | Dry-run basic discount code creation or percentage updates |
| `shopfoil_preview_content_patch` | No | Dry-run storefront page edits and URL redirect creations |
| `shopfoil_commit_plan` | Only on eligible plans | Snapshot before-state, mutate via GraphQL, verify via independent read-back, and sign an Ed25519 receipt |
| `shopfoil_rollback_snapshot` | Yes (restore) | Restore exact pre-write snapshot state, verify via read-back, and sign a rollback receipt (`force: true` requires a Shopify Admin human session; MCP API tokens return HTTP `403 ADMIN_SESSION_REQUIRED`) |
| `shopfoil_verify_receipt` | No | Verify a `shopfoil.receipt.v1` Ed25519 receipt (live remote mode verifies against the ShopFoil backend using the trusted server key; offline verification uses the exported JSON receipt and store public key from `GET /api/overview`) |
| `shopfoil_list_audit_trail` | No | Inspect recent plans, pre-write snapshots, and signed receipts |

## Execution Loop and Guardrails

Every mutation follows a four-stage loop:

1. **Dry-run preview**: fetches live Shopify state over GraphQL `2026-10` (0 writes), builds a content-hashed before/after diff table, and evaluates fail-closed guardrails (`ALLOW`, `NEEDS_APPROVAL`, or `DENY`).
2. **Pre-write snapshot and live CAS check**: re-reads live Shopify state, aborts on stale drift (`STALE_PLAN_CONFLICT`), re-evaluates live store policy, and persists exact `before` values before mutating. `DENIED` plans and unapproved `PENDING_APPROVAL` plans execute 0 GraphQL writes.
3. **Independent GraphQL read-back**: re-queries Shopify after mutation to detect silent price drift or `userErrors`.
4. **Signed Ed25519 receipt and rollback**: hashes policy, snapshot, diff, `userErrors`, and read-back into an offline-verifiable receipt and supports 1-click snapshot restoration with pre-rollback conflict detection.

## Shopify API Scope Posture

ShopFoil uses Shopify Admin GraphQL `2026-10` only and requests 4 non-PCD scopes: `write_products`, `write_discounts`, `write_content`, and `write_online_store_navigation`. Zero Protected Customer Data scopes and zero `write_themes` scope in v1.

## Governance and Bypass Boundary

ShopFoil governs writes routed through ShopFoil MCP tools or the ShopFoil API. It cannot intercept or block direct edits made in Shopify Admin, writes performed by other installed Shopify apps, or external scripts holding separate Shopify Admin API tokens. If an external actor modifies an entity between preview and commit, or between commit and rollback, ShopFoil's compare-and-swap checks detect the drift and refuse to overwrite silently (`STALE_PLAN_CONFLICT` or `ROLLBACK_CONFLICT`).

## License

MIT. Author: Raghav Sharma.
