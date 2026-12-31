function renderPublicLayout({ title, subtitle, activePath, bodyHtml }) {
  const navItems = [
    { href: "/privacy", label: "Privacy Policy" },
    { href: "/support", label: "Support & Setup" },
    { href: "/terms", label: "Terms of Service" }
  ];

  const navHtml = navItems
    .map((item) => {
      const active = item.href === activePath;
      return `<a href="${item.href}" class="nav-link${active ? " active" : ""}"${active ? ' aria-current="page"' : ""}>${item.label}</a>`;
    })
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} | ShopFoil</title>
  <style>
    :root {
      --bg: #F1F1F1;
      --surface: #FFFFFF;
      --surface-sub: #F7F7F7;
      --text: #303030;
      --muted: #616161;
      --border: #E3E3E3;
      --accent: #005BD3;
      --radius: 12px;
      --font: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font);
      font-size: 14px;
      line-height: 1.6;
      -webkit-font-smoothing: antialiased;
    }
    header {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
    }
    .header-inner {
      max-width: 820px;
      margin: 0 auto;
      padding: 12px 20px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      text-decoration: none;
      color: var(--text);
      font-weight: 650;
      font-size: 15px;
    }
    nav {
      display: flex;
      align-items: center;
      gap: 14px;
      flex-wrap: wrap;
    }
    .nav-link {
      color: var(--muted);
      text-decoration: none;
      font-size: 13px;
      font-weight: 500;
      padding: 4px 2px;
      border-bottom: 2px solid transparent;
    }
    .nav-link:hover { color: var(--text); }
    .nav-link.active {
      color: var(--text);
      font-weight: 600;
      border-bottom-color: var(--text);
    }
    main {
      max-width: 820px;
      margin: 24px auto 56px;
      padding: 0 20px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 28px;
      box-shadow: 0 1px 0 rgba(26, 26, 26, 0.06);
    }
    h1 {
      margin: 0 0 6px;
      font-size: 22px;
      line-height: 1.3;
      letter-spacing: -0.02em;
    }
    .subtitle {
      margin: 0 0 20px;
      color: var(--muted);
      font-size: 14px;
    }
    h2 {
      margin: 24px 0 8px;
      font-size: 16px;
      line-height: 1.35;
      border-top: 1px solid var(--border);
      padding-top: 18px;
    }
    h2:first-of-type {
      border-top: none;
      padding-top: 0;
      margin-top: 16px;
    }
    p { margin: 0 0 12px; }
    ul, ol { margin: 0 0 14px; padding-left: 20px; }
    li { margin-bottom: 6px; }
    code {
      font-family: var(--mono);
      font-size: 12.5px;
      background: var(--surface-sub);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 1px 5px;
    }
    pre {
      margin: 10px 0 16px;
      padding: 12px 14px;
      background: #1F2124;
      color: #F3F4F6;
      border-radius: 8px;
      font-family: var(--mono);
      font-size: 12.5px;
      overflow-x: auto;
      line-height: 1.5;
    }
    a { color: var(--accent); }
    .meta {
      font-size: 12.5px;
      color: var(--muted);
      margin-bottom: 18px;
    }
    .address-box {
      background: var(--surface-sub);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 14px;
      font-size: 13px;
      line-height: 1.55;
      margin: 10px 0 14px;
    }
    footer {
      max-width: 820px;
      margin: 20px auto 40px;
      padding: 0 20px;
      color: var(--muted);
      font-size: 12.5px;
      display: flex;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <a href="/support" class="brand">
        <svg viewBox="0 0 20 20" width="20" height="20" fill="none" aria-hidden="true">
          <rect x="1.5" y="1.5" width="17" height="17" rx="4.5" fill="#303030" />
          <path d="M5.75 7.25h8.5M5.75 10.25h5.25M5.75 13.25h3.5" stroke="#FFFFFF" stroke-width="1.6" stroke-linecap="round" />
          <circle cx="13.75" cy="12.75" r="2.25" fill="#4ADE80" />
        </svg>
        <span>ShopFoil</span>
      </a>
      <nav aria-label="ShopFoil documentation">${navHtml}</nav>
    </div>
  </header>
  <main>
    <article class="card">
      <h1>${title}</h1>
      <p class="subtitle">${subtitle}</p>
      ${bodyHtml}
    </article>
  </main>
  <footer>
    <span>ShopFoil (Agent Receipts)</span>
    <span>
      <a href="/privacy">Privacy Policy</a> &middot;
      <a href="/support">Support</a> &middot;
      <a href="/terms">Terms of Service</a>
    </span>
  </footer>
</body>
</html>`;
}

export function renderPrivacyPolicyHtml() {
  return renderPublicLayout({
    title: "Privacy Policy",
    subtitle: "How ShopFoil handles Shopify store configuration, execution diffs, snapshots, and tokens.",
    activePath: "/privacy",
    bodyHtml: `
      <p class="meta">Effective date: December 31, 2026</p>

      <h2>1. Overview and Zero Protected Customer Data Posture</h2>
      <p>
        ShopFoil is a Shopify Admin guardrail, dry-run diff, read-back verification, and rollback app for AI agents connecting via the Model Context Protocol (MCP).
        ShopFoil requests only four non-customer Shopify Admin GraphQL scopes: <code>write_products</code>, <code>write_discounts</code>, <code>write_content</code>, and <code>write_online_store_navigation</code>.
      </p>
      <p>
        ShopFoil does <strong>not</strong> request order, customer, draft order, checkout, or fulfillment scopes, and does <strong>not</strong> collect, process, or store Protected Customer Data (customer names, emails, phone numbers, shipping addresses, or order histories).
      </p>

      <h2>2. Store Operational Data Stored in Cloudflare D1</h2>
      <p>To enforce guardrails and support 1-click rollback for an installed store, ShopFoil stores only the following merchant-scoped operational records in Cloudflare D1:</p>
      <ul>
        <li><strong>Store installation record:</strong> your <code>.myshopify.com</code> domain, granted OAuth scope list, encrypted Shopify offline access and refresh tokens needed to execute approved Admin GraphQL calls, install and uninstall timestamps, and a short-lived billing subscription status cache.</li>
        <li><strong>Shopify staff user attribution IDs:</strong> Shopify staff user IDs formatted as <code>shopify-admin:&lt;userId&gt;</code>, recorded as <code>actor</code>, <code>approvedBy</code>, and <code>rejectedBy</code> on plans, approvals, rejections, snapshots, and receipts for audit accountability.</li>
        <li><strong>Guardrail policy settings:</strong> numeric price drop/increase caps, minimum price floor, batch limits, discount caps, human approval toggles, and protected product tags or collection handles.</li>
        <li><strong>Execution plans and pre-write snapshots:</strong> content-hashed before/after diffs and pre-write snapshots of targeted product variant prices, product metadata, discount rules, pages, and URL redirects.</li>
        <li><strong>Signed Ed25519 receipts:</strong> tamper-evident execution and rollback receipts binding policy hashes, snapshot hashes, diff hashes, and independent GraphQL read-back outcomes.</li>
        <li><strong>MCP API tokens:</strong> SHA-256 hashes, short prefixes, labels, and creation/revocation timestamps for Store MCP API tokens minted by the merchant. Raw token secrets are displayed once at creation and are never stored in plaintext.</li>
        <li><strong>Short-lived OAuth state nonces (10 min TTL):</strong> random CSRF-protection state tokens paired with an HttpOnly cookie during OAuth installation, automatically expiring after 10 minutes.</li>
        <li><strong>Webhook deduplication IDs (7 day TTL):</strong> Shopify <code>X-Shopify-Webhook-Id</code> delivery identifiers retained for 7 days to prevent duplicate replay processing of lifecycle and compliance webhooks.</li>
      </ul>

      <h2>3. Data Retention, Uninstall, and Deletion</h2>
      <ul>
        <li><strong>Active-install retention:</strong> operational records (policies, plans, snapshots, receipts, staff attribution IDs, and active tokens) are retained while ShopFoil remains installed on your store to support your audit trail and 1-click rollback. Short-lived OAuth state nonces expire after 10 minutes, and webhook deduplication IDs expire after 7 days.</li>
        <li><strong>Immediate uninstall token revocation:</strong> when you uninstall ShopFoil from Shopify Admin, Shopify sends the <code>app/uninstalled</code> webhook and ShopFoil immediately clears stored Shopify access and refresh tokens, clears the billing status cache, and revokes Store MCP API tokens for your store.</li>
        <li><strong>Full store purge (<code>shop/redact</code>):</strong> operational records are permanently purged when Shopify delivers the mandatory <code>shop/redact</code> compliance webhook (approximately 48 hours after uninstall, within 30 days maximum), or earlier upon merchant email request.</li>
      </ul>

      <h2>4. Mandatory Shopify Compliance Webhooks</h2>
      <p>
        ShopFoil implements timing-safe HMAC-SHA256 verification on Shopify's mandatory compliance endpoints:
        <code>POST /webhooks/customers/data_request</code>, <code>POST /webhooks/customers/redact</code>, and <code>POST /webhooks/shop/redact</code>.
        Because ShopFoil stores zero customer personal data, customer data requests and customer redaction webhooks are acknowledged with zero customer records held, while <code>shop/redact</code> purges all store operational data.
      </p>

      <h2>5. Security, Legal Basis, Merchant Rights, and Data Sharing</h2>
      <p>
        ShopFoil communicates exclusively with Shopify Admin over HTTPS using Shopify GraphQL Admin API <code>2026-10</code>, verifies embedded requests using App Bridge HS256 session tokens, and enforces strict <code>frame-ancestors</code> Content Security Policy headers.
        ShopFoil only intercepts, validates, snapshots, and verifies mutations routed through ShopFoil MCP or the ShopFoil API; edits performed outside ShopFoil (such as direct edits in Shopify Admin, third-party apps, or direct Shopify API clients) are not intercepted.
      </p>
      <p>
        <strong>Infrastructure and telemetry:</strong> ShopFoil does not sell merchant data or share store data with third-party advertisers. Infrastructure hosting and database storage are provided by Cloudflare Workers and Cloudflare D1 at the global edge, which also process standard request telemetry and error logs required for security and reliability.
      </p>
      <p>
        <strong>GDPR legal basis:</strong> we process merchant operational data and staff user attribution IDs on the basis of <em>contract performance</em> (providing the guardrails, diff previews, approvals, and rollbacks you install ShopFoil to run) and <em>legitimate interest in operational safety</em> (preventing unintended catalog edits, verifying mutation integrity, and blocking CSRF or webhook replay attacks).
      </p>
      <p>
        <strong>Merchant rights:</strong> you may request access to, correction of, export of, objection to processing of, or deletion of your store's operational records (including associated staff attribution IDs) by emailing <a href="mailto:support@agentreceipts.tech">support@agentreceipts.tech</a> from the store owner email address.
      </p>

      <h2>6. Contact and Data Deletion Requests</h2>
      <p>
        For privacy questions or early data deletion requests, email
        <a href="mailto:support@agentreceipts.tech">support@agentreceipts.tech</a>
        from the store owner email address and include your <code>.myshopify.com</code> domain.
      </p>
      <div class="address-box">
        <strong>Business Mailing Address:</strong><br />
        Agent Receipts / ShopFoil<br />
        350 Sansome St<br />
        Suite 820 PMB 1426<br />
        San Francisco, CA 94104<br />
        United States
      </div>
    `
  });
}

export function renderSupportPageHtml() {
  return renderPublicLayout({
    title: "Support & Setup Guide",
    subtitle: "Merchant setup, MCP agent configuration, rollback recovery, and direct support.",
    activePath: "/support",
    bodyHtml: `
      <h2>1. Direct Merchant Support</h2>
      <p>
        Need help configuring guardrails, connecting Claude Code or Cursor, or recovering a catalog change?
        Email <a href="mailto:support@agentreceipts.tech">support@agentreceipts.tech</a> with your <code>.myshopify.com</code> store domain and relevant plan or snapshot ID.
        We respond within <strong>1 to 2 business days</strong>.
      </p>

      <h2>2. Four-Step Setup</h2>
      <ol>
        <li><strong>Install ShopFoil from Shopify Admin:</strong> install the app and open ShopFoil directly inside Shopify Admin. Start on the Free plan ($0/mo) for unlimited read-only dry-run diffs, or choose Pro ($29/mo, 14-day free trial) via Shopify App Pricing to enable live writes, approvals, and rollbacks.</li>
        <li><strong>Review Store Guardrails:</strong> open the <em>Store Guardrails</em> tab to verify or adjust your maximum price drop percentage, minimum price floor, batch size cap, approval thresholds, and locked product tags or collection handles.</li>
        <li><strong>Mint a Store MCP API Token:</strong> open the <em>Connect Claude Code / Cursor</em> tab, enter a label (for example, <code>Claude Code Laptop</code>), click <em>Create API token</em>, and copy the secret token once.</li>
        <li><strong>Connect your MCP client:</strong> configure Claude Code, Cursor, or Claude Desktop using the open-source MCP server:
          <pre>npx shopfoil-mcp --setup claude-code
npx shopfoil-mcp --setup cursor
npx shopfoil-mcp --setup claude-desktop</pre>
          Provide your ShopFoil URL (<code>https://shopfoil.agentreceipts.tech</code>) and the minted <code>SHOPFOIL_TOKEN</code>.
        </li>
      </ol>

      <h2>3. Approving Plans, Rollbacks, and Routed-MCP Scope</h2>
      <ul>
        <li><strong>Approving or rejecting agent plans:</strong> changes exceeding approval thresholds pause in <em>Approvals &amp; Dry-Run Diffs</em> with zero GraphQL writes executed. API tokens cannot self-approve plans, access billing, modify guardrails, read or manage API tokens, or reject approvals. Inspect the before/after SKU diff in Shopify Admin and click <em>Approve &amp; apply</em> or <em>Reject</em>.</li>
        <li><strong>Protected tags scope:</strong> protected tags (such as <code>vip-locked</code>, <code>map-enforced</code>, and <code>do-not-discount</code>) block direct variant price and product catalog mutations on tagged products. Storewide discount codes are governed separately by <code>maxDiscountPct</code> and optional human approval.</li>
        <li><strong>1-click rollback:</strong> open <em>Snapshots &amp; 1-Click Rollback</em>, locate the committed snapshot, and click <em>1-click rollback</em>. ShopFoil restores the exact pre-write values via Shopify GraphQL Admin API <code>2026-10</code>, verifies restoration via independent GraphQL read-back, and issues a signed rollback receipt. Rolling back a ShopFoil-created discount code deactivates it (setting status to <code>EXPIRED</code>) rather than hard-deleting it from Shopify history.</li>
        <li><strong>Verifying receipts:</strong> live <code>shopfoil_verify_receipt</code> calls verify against the ShopFoil backend using the trusted server key. Downloaded JSON receipts combined with your store public key (<code>GET /api/overview</code>) support independent offline Ed25519 verification.</li>
        <li><strong>Routed-MCP enforcement boundary:</strong> ShopFoil enforces guardrails, snapshots, and read-back verification only for mutations routed through ShopFoil MCP or the ShopFoil API. Direct edits made outside ShopFoil (including manual changes in Shopify Admin, other Shopify apps, or direct Shopify API clients) are not intercepted.</li>
      </ul>

      <h2>4. Revoking API Tokens and Managing Billing</h2>
      <ul>
        <li><strong>Revoke a token:</strong> open <em>Connect Claude Code / Cursor</em> and click <em>Revoke</em> next to any token. Revoked tokens are rejected immediately with HTTP <code>401</code>.</li>
        <li><strong>Manage billing (Shopify App Pricing):</strong> Free ($0/mo) includes unlimited read-only dry-run diffs, guardrail policy configuration, and scoped Store MCP API tokens (dry-run previews only) with zero live Shopify writes. Pro ($29/mo per store, 14-day free trial) unlocks unlimited guarded live commits, human approvals, GraphQL <code>2026-10</code> read-back verification, and 1-click rollback. Subscriptions are billed natively through Shopify App Pricing and can be upgraded, downgraded, or canceled anytime in Shopify Admin.</li>
      </ul>

      <h2>5. Policies and Mailing Address</h2>
      <p>
        Review our <a href="/privacy">Privacy Policy</a> and <a href="/terms">Terms of Service</a>.
      </p>
      <div class="address-box">
        Agent Receipts / ShopFoil<br />
        350 Sansome St<br />
        Suite 820 PMB 1426<br />
        San Francisco, CA 94104<br />
        United States
      </div>
    `
  });
}

export function renderTermsOfServiceHtml() {
  return renderPublicLayout({
    title: "Terms of Service",
    subtitle: "Terms governing use of the ShopFoil Shopify Admin app and open-source MCP server.",
    activePath: "/terms",
    bodyHtml: `
      <p class="meta">Effective date: December 31, 2026</p>

      <h2>1. Service Description and Routed-MCP Scope</h2>
      <p>
        ShopFoil provides pre-write dry-run diffs, deterministic store guardrail evaluation, human approval workflows, independent Shopify Admin GraphQL <code>2026-10</code> read-back verification, signed Ed25519 execution receipts, and 1-click snapshot rollback for Shopify stores connected to AI agents via MCP using four non-customer scopes (<code>write_products</code>, <code>write_discounts</code>, <code>write_content</code>, and <code>write_online_store_navigation</code>).
      </p>
      <p>
        <strong>Bypass boundary disclosure:</strong> ShopFoil enforces guardrails, approvals, and pre-write snapshots only for mutations routed through ShopFoil MCP or the ShopFoil API. Edits made outside ShopFoil MCP/API (for example, direct edits in Shopify Admin, other installed Shopify apps, or direct Shopify API clients) are not intercepted or controlled by ShopFoil.
      </p>

      <h2>2. Merchant Responsibility for Guardrails and Approvals</h2>
      <p>
        You are responsible for configuring guardrail thresholds appropriate for your store, safeguarding Store MCP API tokens minted for your agents, and reviewing plans before clicking <em>Approve &amp; apply</em>.
        ShopFoil evaluates deterministic rules before mutation and captures pre-write snapshots for rollback, but merchants remain solely responsible for their catalog pricing, discounts, content, and legal compliance.
      </p>
      <ul>
        <li><strong>Protected tags and discount codes:</strong> protected tags (<code>vip-locked</code>, <code>map-enforced</code>, <code>do-not-discount</code>) block direct variant price and product catalog mutations on tagged products, while storewide discount codes are governed by <code>maxDiscountPct</code> and optional human approval.</li>
        <li><strong>Discount rollback behavior:</strong> rolling back a ShopFoil-created discount code deactivates it (<code>EXPIRED</code>) rather than hard-deleting it from Shopify history.</li>
        <li><strong>Receipt verification:</strong> live <code>shopfoil_verify_receipt</code> verifies against the ShopFoil backend using the trusted server key, while downloaded JSON receipts combined with the store public key (<code>GET /api/overview</code>) support independent offline Ed25519 verification.</li>
      </ul>

      <h2>3. Billing, Free Tier, and 14-Day Free Trial (Shopify App Pricing)</h2>
      <p>
        ShopFoil offers a single-store <strong>Free</strong> plan ($0/month) for unlimited read-only dry-run diffs, guardrail policy configuration, and scoped Store MCP API tokens (dry-run previews only) with zero live Shopify writes, and a single-store <strong>Pro</strong> plan ($29/month) for unlimited guarded live commits, human approvals, GraphQL <code>2026-10</code> read-back verification, signed receipts, and 1-click rollback.
        The Pro plan includes a 14-day free trial and is billed natively through Shopify App Pricing on your Shopify invoice. You may change plans or cancel at any time in Shopify Admin; uninstalling ShopFoil stops recurring charges according to Shopify's billing terms.
      </p>

      <h2>4. Open-Source MCP Server License</h2>
      <p>
        The companion <code>shopfoil-mcp</code> CLI package is licensed under the MIT License. Use of the hosted ShopFoil Shopify Admin backend is governed by these Terms and our <a href="/privacy">Privacy Policy</a>.
      </p>

      <h2>5. Availability and Limitation of Liability</h2>
      <p>
        ShopFoil is provided on an "as is" and "as available" basis. While ShopFoil performs read-back verification and maintains pre-write snapshots to help recover from unwanted changes, external Shopify API outages, third-party apps modifying the same entities concurrently, or merchant-approved mutations are outside ShopFoil's control.
        To the maximum extent permitted by applicable law, Agent Receipts / ShopFoil is not liable for indirect, incidental, or consequential damages, and aggregate liability is limited to fees paid by you for ShopFoil in the three months preceding the claim.
      </p>

      <h2>6. Contact</h2>
      <p>
        Questions about these terms may be sent to <a href="mailto:support@agentreceipts.tech">support@agentreceipts.tech</a>.
        See also <a href="/support">Support &amp; Setup</a> and <a href="/privacy">Privacy Policy</a>.
      </p>
      <div class="address-box">
        Agent Receipts / ShopFoil<br />
        350 Sansome St<br />
        Suite 820 PMB 1426<br />
        San Francisco, CA 94104<br />
        United States
      </div>
    `
  });
}
