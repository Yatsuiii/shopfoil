# ShopFoil Shopify App Store Listing Copy Sheet

Ready-to-paste copy for the Shopify Partner Dashboard App Store listing. All character counts verified against Shopify App Store field limits.

## App Name (<= 30 chars)

- **Primary (8 chars):** `ShopFoil`
- **Alternative (29 chars):** `ShopFoil: AI Agent Guardrails`

## Tagline (58 / 62 chars)

```text
Dry-run diffs, guardrails & 1-click rollback for AI agents
```

## Key Benefits (3 bullets, <= 80 chars each)

1. *(72 / 80 chars)*
   `Preview SKU price, catalog, discount & page diffs before any write runs.`
2. *(77 / 80 chars)*
   `Block unsafe price drops, bulk edits & locked tags; approve changes in Admin.`
3. *(74 / 80 chars)*
   `Verify writes via GraphQL read-back, sign receipts & roll back in 1 click.`

## App Details (473 / 500 chars)

```text
ShopFoil adds a safety layer between AI agents (Claude Code, Cursor, Claude Desktop via MCP) and Shopify Admin. Writes routed through ShopFoil start with a read-only dry-run diff checked against your price floors, drop caps, batch limits, and locked tags. Blocked or unapproved plans execute zero writes. Approved writes snapshot pre-write state, verify applied values via GraphQL read-back, sign an Ed25519 receipt, and support 1-click rollback. Zero customer data scopes.
```

## Enforcement Boundary

- ShopFoil only governs writes routed through ShopFoil MCP or Store MCP API tokens.
- Direct Shopify Admin edits, CSV imports, Shopify Flow automations, or agents holding separate Shopify Admin credentials bypass ShopFoil.

## Shopify Admin API Contract (v1)

- **API version:** GraphQL Admin API `2026-10` only (zero REST Admin API endpoints).
- **OAuth scopes (4, zero PCD, zero `write_themes`):**
  - `write_products`
  - `write_discounts`
  - `write_content`
  - `write_online_store_navigation`

## Pricing Tiers (Shopify App Pricing)

Single-store pricing per Shopify store installation, billed natively through Shopify App Pricing:

- **Free** - `$0/month`
  - 1 Shopify store
  - Read-only dry-run diffs before any write
  - Deterministic guardrail rules and policy configuration
  - Scoped Store MCP API tokens (dry-run previews only; zero live writes)
- **Pro** - `$29/month` (14-day free trial)
  - 1 Shopify store
  - Everything in Free
  - Guarded live commits and Shopify Admin human approval queue
  - Pre-write snapshots and independent GraphQL read-back verification
  - Ed25519 signed execution and rollback receipts
  - 1-click snapshot rollback

## Listing URLs

- **App URL:** `https://shopfoil.agentreceipts.tech`
- **Privacy Policy URL:** `https://shopfoil.agentreceipts.tech/privacy`
- **Support / FAQ URL:** `https://shopfoil.agentreceipts.tech/support`
- **Terms of Service URL:** `https://shopfoil.agentreceipts.tech/terms`
- **Support Email:** `support@agentreceipts.tech`

## Screencast Outline and Reviewer Test Instructions

```text
TEST CREDENTIALS & PREREQUISITES
- No external account or separate login is required. ShopFoil embeds directly inside Shopify Admin using Shopify Managed Installation, App Bridge session tokens, and Shopify App Pricing.
- Ensure the development store has at least 2 products with variants priced above $10.00 (optional: add tag "vip-locked" to 1 product to test locked-tag blocking).

STEP-BY-STEP REVIEWER VERIFICATION
1. Install and Embedded Load
   - Install ShopFoil on the development store and open it inside Shopify Admin.
   - Confirm the embedded UI loads inside Shopify Admin with the store myshopify.com domain in the header and "Live" + "GraphQL 2026-10" badges.
   - Confirm the top-level banner shows the Free dry-run plan status with a "Start 14-day Pro trial" action before a subscription is activated.

2. Billing / Shopify App Pricing
   - Click "Start 14-day Pro trial" in the banner (or open "Connect Claude Code / Cursor" -> Shopify App Pricing) to open the Shopify App Pricing page.
   - Approve the test Pro subscription ($29/mo with a 14-day free trial) and return to ShopFoil to confirm the active plan status banner.

3. Configure Store Guardrails
   - Open the "Store Guardrails" tab.
   - Confirm the Enforcement boundary callout clearly states that ShopFoil only governs writes routed through ShopFoil MCP or API tokens.
   - Review default rules (Max price drop: 20%, Minimum price floor: $1.00, Approval price drop threshold: 10%, Protected tags: vip-locked, map-enforced, do-not-discount).
   - Edit a threshold (for example, change Max price drop to 25%), click "Save" on the contextual Save Bar, reload, and confirm persistence.

4. Mint a Store MCP API Token
   - Open "Connect Claude Code / Cursor", enter a token label (for example, "Reviewer Test"), and click "Create API token".
   - Copy the generated sf_tok_... Bearer token (shown once).

5. Test Dry-Run Preview, Hard Deny (0 Writes), and Human Approval
   - Using either shopfoil-mcp (SHOPFOIL_URL=https://shopfoil.agentreceipts.tech and SHOPFOIL_TOKEN=<token>) or a direct POST to /api/plans/preview with Authorization: Bearer <token>:
     a) Submit a -45% price drop on a test variant. Confirm decision "DENY" / status "DENIED", verify it appears under "Approvals & Dry-Run Diffs" as "Blocked", and confirm 0 writes occurred in Shopify Admin Products.
     b) Submit a -15% price drop on a test variant. Confirm decision "NEEDS_APPROVAL" / status "PENDING_APPROVAL" with 0 writes. Confirm an API token attempting POST /api/plans/<planId>/approve receives HTTP 403 (tokens cannot self-approve).
     c) In Shopify Admin under "Approvals & Dry-Run Diffs", click the pending row to inspect the before/after SKU diff, then click "Approve & apply".
     d) Confirm the variant price updates in Shopify Admin Products and ShopFoil records a verified GraphQL read-back check.

6. Verify Signed Ed25519 Receipt and 1-Click Rollback
   - Open "Snapshots & 1-Click Rollback".
   - Click "Inspect receipt" and click "Verify signature" to confirm "Valid Ed25519 signature".
   - Click "1-click rollback" on the snapshot. Confirm the variant price in Shopify Admin Products returns to its exact pre-write value and the snapshot status updates to "Rolled back".

7. Token Revocation and Uninstall
   - In "Connect Claude Code / Cursor", click "Revoke" on the test token and confirm subsequent API calls with that token return HTTP 401.
   - Uninstall the app; confirm POST /webhooks/app/uninstalled clears stored tokens, revokes all active Store MCP API tokens, and compliance webhooks (/webhooks/customers/data_request, /webhooks/customers/redact, /webhooks/shop/redact) enforce HMAC-SHA256 verification and purge store data on shop/redact.
```
