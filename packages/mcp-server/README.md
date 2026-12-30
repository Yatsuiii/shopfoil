# @shopfoil/mcp-server

Plan-first Shopify Admin MCP server with pre-write dry-run diffs, deterministic policy guardrails, independent GraphQL read-back verification, signed Ed25519 receipts, and 1-click snapshot rollback.

Zero external runtime dependencies. Requires Node.js >=20.

## Quickstart (Zero-Config Local Demo)

Run the stdio MCP server against the built-in Shopify `2026-01` GraphQL simulator (18 SKUs, including `vip-locked` and `flagship-locked` protected items) with no Shopify Partner credentials required:

```bash
npx -y @shopfoil/mcp-server --demo
```

Optional demo flags:
- `--shop <domain>`: override the simulated store domain (default `demo-store.myshopify.com`)
- `--fault <mode>`: inject simulator faults (`silent_price_drift`, `partial_user_error`, or `throttle_once`)
- `--persist <path>`: persist demo plans, snapshots, and receipts to a local JSON file

## Client Setup (`--setup`)

Print copy-paste MCP client configuration snippets without modifying any local files:

```bash
npx -y @shopfoil/mcp-server --setup claude-code
npx -y @shopfoil/mcp-server --setup cursor
npx -y @shopfoil/mcp-server --setup claude-desktop
```

Pass `--demo` to generate zero-config demo snippets, or add `--write` with a specific target (`claude-code`, `cursor`, or `claude-desktop`) to explicitly write the config file:

```bash
npx -y @shopfoil/mcp-server --setup claude-code --demo
npx -y @shopfoil/mcp-server --setup cursor --demo --write
```

## Connecting to a Live ShopFoil Backend

Mint a Bearer API token inside your embedded ShopFoil Shopify Admin app, then set `SHOPFOIL_URL` and `SHOPFOIL_TOKEN`:

```bash
SHOPFOIL_URL=https://shopfoil.onrender.com \
SHOPFOIL_TOKEN=sf_your_token_here \
npx -y @shopfoil/mcp-server
```

API tokens can preview plans, commit `ALLOW` plans, verify receipts, and roll back snapshots, but they cannot self-approve `PENDING_APPROVAL` plans. Human approval is enforced in Shopify Admin.

## 9 Plan-First MCP Tools

| Tool | Writes Shopify? | Purpose |
| --- | --- | --- |
| `shopfoil_get_policy` | No | Read active guardrail thresholds and protected tags/collections |
| `shopfoil_preview_price_update` | No | Dry-run variant price changes against live state and policy rules |
| `shopfoil_preview_catalog_patch` | No | Dry-run product status, titles, tags, and metafield updates |
| `shopfoil_preview_discount_plan` | No | Dry-run basic discount code creation or percentage updates |
| `shopfoil_preview_content_patch` | No | Dry-run storefront page edits and URL redirect creations |
| `shopfoil_commit_plan` | Only on eligible plans | Snapshot before-state, mutate via GraphQL, verify via independent read-back, and sign an Ed25519 receipt |
| `shopfoil_rollback_snapshot` | Yes (restore) | Restore exact pre-write snapshot state, verify via read-back, and sign a rollback receipt |
| `shopfoil_verify_receipt` | No | Offline cryptographic verification of a `shopfoil.receipt.v1` Ed25519 receipt |
| `shopfoil_list_audit_trail` | No | Inspect recent plans, pre-write snapshots, and signed receipts |

## Execution Loop and Guardrails

Every mutation follows a four-stage loop:

1. **Dry-run preview**: fetches live Shopify state over GraphQL `2026-01` (0 writes), builds a content-hashed before/after diff table, and evaluates fail-closed guardrails (`ALLOW`, `NEEDS_APPROVAL`, or `DENY`).
2. **Pre-write snapshot**: captures exact `before` values before mutating. `DENIED` plans and unapproved `PENDING_APPROVAL` plans execute 0 GraphQL writes.
3. **Independent GraphQL read-back**: re-queries Shopify after mutation to detect silent price drift or `userErrors`.
4. **Signed Ed25519 receipt and rollback**: hashes policy, snapshot, diff, and read-back into an offline-verifiable receipt and supports 1-click snapshot restoration.

## Shopify API Scope Posture

ShopFoil uses Shopify Admin GraphQL `2026-01` only and requests 4 non-PCD scopes: `write_products`, `write_discounts`, `write_metaobjects`, and `write_content`. Zero Protected Customer Data scopes and zero `write_themes` scope in v1.

## License

MIT. Author: Raghav Sharma.
