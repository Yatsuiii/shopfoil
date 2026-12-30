const boot = window.__SHOPFOIL_BOOT__ || {};

const state = {
  overview: null,
  catalogVariants: [],
  activeTab: "approvals",
  planFilter: "ALL",
  selectedClient: "claude-code",
  lastMintedToken: null,
  modalReceipt: null,
  modalReceiptId: null,
  busy: false
};

const DEFAULT_POLICY_FALLBACK = {
  maxPriceDropPct: 20,
  maxPriceIncreasePct: 100,
  minPriceCents: 100,
  maxEntitiesPerBatch: 50,
  maxDiscountPct: 30,
  approvalThresholdEntities: 10,
  approvalPriceDropPct: 10,
  protectedTags: ["vip-locked", "map-enforced", "do-not-discount"],
  protectedCollectionHandles: ["flagship-locked"],
  allowArchivedDeletion: false,
  requireHumanApprovalAllWrites: false
};

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatCents(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return String(value ?? "-");
  }
  return `$${(value / 100).toFixed(2)}`;
}

function formatFieldValue(field, value) {
  if (field === "priceCents" && typeof value === "number") {
    return formatCents(value);
  }
  if (typeof value === "object" && value !== null) {
    return JSON.stringify(value);
  }
  return String(value ?? "-");
}

function formatDeltaPct(change) {
  if (typeof change?.priceDeltaPct === "number" && Number.isFinite(change.priceDeltaPct)) {
    const sign = change.priceDeltaPct > 0 ? "+" : "";
    return `${sign}${change.priceDeltaPct.toFixed(1)}%`;
  }
  if (
    change?.field === "priceCents" &&
    typeof change.before === "number" &&
    change.before > 0 &&
    typeof change.after === "number"
  ) {
    const pct = ((change.after - change.before) / change.before) * 100;
    const sign = pct > 0 ? "+" : "";
    return `${sign}${pct.toFixed(1)}%`;
  }
  return "-";
}

function shortHash(hash) {
  if (!hash || typeof hash !== "string") {
    return "-";
  }
  return hash.length > 14 ? `${hash.slice(0, 12)}...` : hash;
}

function formatTime(iso) {
  if (!iso) {
    return "-";
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return String(iso);
  }
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

let toastTimer = null;
function showToast(message, kind = "ok") {
  const bar = document.getElementById("toast-bar");
  if (!bar) {
    return;
  }
  bar.textContent = message;
  bar.className = `toast toast-${kind}`;
  bar.classList.remove("hidden");
  if (toastTimer) {
    clearTimeout(toastTimer);
  }
  toastTimer = setTimeout(() => {
    bar.classList.add("hidden");
  }, 5000);
}

async function getAuthHeaders() {
  const headers = { Accept: "application/json" };
  if (window.shopify && typeof window.shopify.idToken === "function") {
    try {
      const token = await window.shopify.idToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    } catch {
      // Fallback for non-embedded local demo mode
    }
  }
  return headers;
}

async function apiRequest(method, url, body) {
  const headers = await getAuthHeaders();
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  return { status: res.status, ok: res.ok, data };
}

function planIdOf(plan) {
  return plan?.planId || plan?.id || "";
}

function snapshotIdOf(snap) {
  return snap?.snapshotId || snap?.id || "";
}

function receiptIdOf(rec) {
  return rec?.receiptId || rec?.id || "";
}

function statusPillHtml(status) {
  switch (status) {
    case "COMMITTED":
    case "ALLOW":
    case "VERIFIED":
      return `<span class="pill pill-emerald">${escapeHtml(status)}</span>`;
    case "PENDING_APPROVAL":
    case "NEEDS_APPROVAL":
    case "PLANNED":
      return `<span class="pill pill-amber">${escapeHtml(status.replaceAll("_", " "))}</span>`;
    case "DENIED":
    case "DENY":
    case "COMMITTED_WITH_DRIFT":
    case "DRIFT_DETECTED":
      return `<span class="pill pill-crimson">${escapeHtml(status.replaceAll("_", " "))}</span>`;
    case "ROLLED_BACK":
    case "REJECTED":
    default:
      return `<span class="pill pill-neutral">${escapeHtml(String(status || "UNKNOWN").replaceAll("_", " "))}</span>`;
  }
}

function renderHeaderAndKpis() {
  const ov = state.overview;
  if (!ov) {
    return;
  }

  document.getElementById("shop-domain").textContent = ov.shopDomain || boot.shopDomain || "unknown";
  document.getElementById("api-version").textContent = `GraphQL ${ov.apiVersion || "2026-01"}`;

  const modePill = document.getElementById("mode-pill");
  if (ov.mode === "demo") {
    modePill.textContent = "Demo Sandbox";
    modePill.className = "pill pill-amber";
    document.getElementById("demo-launcher").classList.remove("hidden");
    document.getElementById("drift-control").classList.remove("hidden");
  } else {
    modePill.textContent = "Live Store";
    modePill.className = "pill pill-emerald";
    document.getElementById("demo-launcher").classList.add("hidden");
    document.getElementById("drift-control").classList.add("hidden");
  }

  const driftActive = ov.demoFaultMode === "silent_price_drift";
  const driftBtn = document.getElementById("btn-toggle-drift");
  const driftDot = document.getElementById("drift-dot");
  const driftLabel = document.getElementById("drift-label");
  if (driftBtn && driftDot && driftLabel) {
    driftBtn.setAttribute("aria-pressed", driftActive ? "true" : "false");
    driftDot.className = `status-dot ${driftActive ? "dot-fault" : "dot-ok"}`;
    driftLabel.textContent = driftActive ? "Fault Active: Silent Drift" : "Read-Back: Normal";
    driftBtn.className = driftActive ? "btn btn-danger-outline btn-sm" : "btn btn-subtle btn-sm";
  }

  const counts = ov.counts || {};
  const kpiPending = document.getElementById("kpi-pending");
  kpiPending.textContent = String(counts.pendingApprovals ?? 0);
  kpiPending.className = `kpi-value mono ${(counts.pendingApprovals || 0) > 0 ? "accent-amber" : ""}`;

  const kpiDenied = document.getElementById("kpi-denied");
  kpiDenied.textContent = String(counts.deniedPlans ?? 0);
  kpiDenied.className = `kpi-value mono ${(counts.deniedPlans || 0) > 0 ? "accent-crimson" : ""}`;

  const kpiVerified = document.getElementById("kpi-verified");
  kpiVerified.textContent = String(counts.verifiedReceipts ?? 0);
  kpiVerified.className = `kpi-value mono ${(counts.verifiedReceipts || 0) > 0 ? "accent-emerald" : ""}`;

  const kpiVerifiedNote = document.getElementById("kpi-verified-note");
  if ((counts.driftReceipts || 0) > 0) {
    kpiVerifiedNote.textContent = `${counts.driftReceipts} receipt(s) flagged read-back drift`;
  } else {
    kpiVerifiedNote.textContent = "Ed25519 signed & read-back matched";
  }

  document.getElementById("kpi-snapshots").textContent = String(counts.rollbackReadySnapshots ?? 0);
  document.getElementById("badge-approvals").textContent = String(counts.pendingApprovals ?? 0);
  document.getElementById("badge-snapshots").textContent = String(counts.totalSnapshots ?? 0);
}

function renderPlans() {
  const ov = state.overview;
  const container = document.getElementById("plans-list");
  const countLabel = document.getElementById("plans-count-label");
  if (!ov || !container) {
    return;
  }

  const allPlans = ov.plans || [];
  const filtered = allPlans.filter((plan) => {
    if (state.planFilter === "ALL") {
      return true;
    }
    if (state.planFilter === "COMMITTED") {
      return plan.status === "COMMITTED" || plan.status === "COMMITTED_WITH_DRIFT";
    }
    return plan.status === state.planFilter;
  });

  countLabel.textContent = `${filtered.length} of ${allPlans.length} plan(s)`;

  if (filtered.length === 0) {
    container.innerHTML = `<div class="empty-state">No execution plans match this filter.</div>`;
    return;
  }

  const policy = ov.policy || DEFAULT_POLICY_FALLBACK;
  const protectedTagSet = new Set((policy.protectedTags || []).map((t) => t.toLowerCase()));

  container.innerHTML = filtered
    .map((plan) => {
      const id = planIdOf(plan);
      const diff = plan.diff || {};
      const changes = Array.isArray(diff.changes) ? diff.changes : [];
      const violations = Array.isArray(plan.policyResult?.violations) ? plan.policyResult.violations : [];

      const violationsHtml =
        violations.length > 0
          ? `<div class="violation-list">${violations
              .map((v) => {
                const isApproval = v.severity === "NEEDS_APPROVAL";
                return `
                <div class="violation-item ${isApproval ? "severity-approval" : ""}">
                  <div>
                    <strong class="mono">${escapeHtml(v.code)}</strong>
                    <span>${escapeHtml(v.message)}</span>
                  </div>
                  <span class="mono">${escapeHtml(v.entityId || "")}</span>
                </div>`;
              })
              .join("")}</div>`
          : "";

      const rowsHtml =
        changes.length > 0
          ? changes
              .map((c) => {
                const deltaStr = formatDeltaPct(c);
                const deltaClass = deltaStr.startsWith("-")
                  ? "delta-neg"
                  : deltaStr.startsWith("+")
                    ? "delta-pos"
                    : "";
                const tags = Array.isArray(c.tags) ? c.tags : [];
                const tagsHtml =
                  tags.length > 0
                    ? tags
                        .map((t) => {
                          const locked = protectedTagSet.has(String(t).toLowerCase());
                          return `<span class="tag-chip ${locked ? "tag-chip-locked" : ""}">${escapeHtml(t)}</span>`;
                        })
                        .join("")
                    : `<span class="muted">-</span>`;
                return `
                  <tr>
                    <td>
                      <div><strong>${escapeHtml(c.label || c.entityId)}</strong></div>
                      <div class="mono small muted">${escapeHtml(c.entityId || "")}</div>
                    </td>
                    <td class="mono">${escapeHtml(c.field || "-")}</td>
                    <td>${tagsHtml}</td>
                    <td class="mono col-right">${escapeHtml(formatFieldValue(c.field, c.before))}</td>
                    <td class="mono col-right">${escapeHtml(formatFieldValue(c.field, c.after))}</td>
                    <td class="mono col-right ${deltaClass}">${escapeHtml(deltaStr)}</td>
                  </tr>`;
              })
              .join("")
          : `<tr><td colspan="6" class="muted">No entity changes recorded in diff.</td></tr>`;

      let actionsHtml = "";
      if (plan.status === "PENDING_APPROVAL") {
        actionsHtml = `
          <button type="button" class="btn btn-emerald btn-sm" data-action="approve-plan" data-plan-id="${escapeHtml(id)}">Approve &amp; Apply</button>
          <button type="button" class="btn btn-danger-outline btn-sm" data-action="reject-plan" data-plan-id="${escapeHtml(id)}">Reject</button>
        `;
      } else if (plan.status === "PLANNED") {
        actionsHtml = `
          <button type="button" class="btn btn-primary btn-sm" data-action="commit-plan" data-plan-id="${escapeHtml(id)}">Commit &amp; Verify</button>
          <button type="button" class="btn btn-subtle btn-sm" data-action="reject-plan" data-plan-id="${escapeHtml(id)}">Reject</button>
        `;
      }

      const zeroWriteHtml =
        plan.status === "DENIED"
          ? `<div class="zero-write-banner">Blocked before mutation: <strong class="mono">0 GraphQL writes executed</strong>. Guardrail policy prevented this plan from reaching Shopify.</div>`
          : "";

      return `
        <article class="ledger-item">
          <div class="ledger-item-head">
            <div>
              <div class="ledger-meta">
                ${statusPillHtml(plan.status)}
                <strong class="mono">${escapeHtml(diff.operation || plan.operation || "price_update")}</strong>
                <span class="mono small muted">${escapeHtml(id)}</span>
              </div>
              <div class="ledger-submeta">
                <span>Actor: <strong class="mono">${escapeHtml(plan.actor || "-")}</strong></span>
                <span>Entities: <strong class="mono">${escapeHtml(changes.length)}</strong></span>
                <span>Diff Hash: <span class="mono">${escapeHtml(shortHash(diff.diffHash))}</span></span>
                <span>Created: ${escapeHtml(formatTime(plan.createdAt))}</span>
              </div>
            </div>
            <div class="ledger-actions">${actionsHtml}</div>
          </div>
          <div class="ledger-body">
            ${violationsHtml}
            <div class="table-wrap">
              <table class="ledger-table">
                <thead>
                  <tr>
                    <th>SKU / Entity</th>
                    <th>Field</th>
                    <th>Tags</th>
                    <th class="col-right">Before</th>
                    <th class="col-right">After</th>
                    <th class="col-right">Delta</th>
                  </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
              </table>
            </div>
            ${zeroWriteHtml}
          </div>
        </article>`;
    })
    .join("");
}

function findReceiptForSnapshot(snapshot, receipts) {
  const snapId = snapshotIdOf(snapshot);
  const planId = snapshot?.planId;
  return (
    receipts.find((r) => r.snapshotId === snapId && r.kind !== "rollback") ||
    receipts.find((r) => planId && r.planId === planId) ||
    null
  );
}

function renderSnapshots() {
  const ov = state.overview;
  const container = document.getElementById("snapshots-list");
  if (!ov || !container) {
    return;
  }

  const snapshots = ov.snapshots || [];
  const receipts = ov.receipts || [];

  if (snapshots.length === 0) {
    container.innerHTML = `<div class="empty-state">No committed snapshots yet. Commit or approve a plan to capture a pre-write snapshot and signed receipt.</div>`;
    return;
  }

  container.innerHTML = snapshots
    .map((snap) => {
      const snapId = snapshotIdOf(snap);
      const linkedReceipt = findReceiptForSnapshot(snap, receipts);
      const recId = linkedReceipt ? receiptIdOf(linkedReceipt) : "";
      const isRolledBack = snap.status === "ROLLED_BACK" || Boolean(snap.rolledBackAt);

      let readbackBadge = `<span class="pill pill-neutral">Pending Receipt</span>`;
      if (linkedReceipt) {
        readbackBadge = linkedReceipt.verified
          ? `<span class="pill pill-emerald">VERIFIED</span>`
          : `<span class="pill pill-crimson">DRIFT DETECTED</span>`;
      }

      const mismatches = Array.isArray(linkedReceipt?.mismatches) ? linkedReceipt.mismatches : [];
      const mismatchHtml =
        mismatches.length > 0
          ? `
          <div class="violation-list">
            <div class="violation-item">
              <strong>Independent GraphQL read-back detected ${mismatches.length} mismatch(es) between expected and stored Shopify state.</strong>
            </div>
          </div>
          <div class="table-wrap" style="margin-bottom: 12px;">
            <table class="ledger-table">
              <thead>
                <tr>
                  <th>Entity</th>
                  <th>Field</th>
                  <th class="col-right">Expected After</th>
                  <th class="col-right">Actual Read-Back</th>
                </tr>
              </thead>
              <tbody>
                ${mismatches
                  .map(
                    (m) => `
                  <tr>
                    <td class="mono">${escapeHtml(m.entityId || "-")}</td>
                    <td class="mono">${escapeHtml(m.field || "-")}</td>
                    <td class="mono col-right">${escapeHtml(formatFieldValue(m.field, m.expected))}</td>
                    <td class="mono col-right delta-neg">${escapeHtml(formatFieldValue(m.field, m.actual))}</td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>`
          : "";

      const entities = Array.isArray(snap.entities)
        ? snap.entities
        : Array.isArray(snap.changes)
          ? snap.changes
          : [];

      const entityRowsHtml =
        entities.length > 0
          ? entities
              .map(
                (e) => `
              <tr>
                <td>
                  <div><strong>${escapeHtml(e.label || e.sku || e.entityId || e.variantId || "Entity")}</strong></div>
                  <div class="mono small muted">${escapeHtml(e.entityId || e.variantId || "")}</div>
                </td>
                <td class="mono">${escapeHtml(e.field || "priceCents")}</td>
                <td class="mono col-right">${escapeHtml(formatFieldValue(e.field || "priceCents", e.before ?? e.priceCents))}</td>
              </tr>`
              )
              .join("")
          : `<tr><td colspan="3" class="muted">Pre-write snapshot payload stored (${escapeHtml(shortHash(snap.snapshotHash))}).</td></tr>`;

      const receiptObj = linkedReceipt?.receipt || linkedReceipt;
      const keyId = receiptObj?.keyId || "-";

      return `
        <article class="ledger-item">
          <div class="ledger-item-head">
            <div>
              <div class="ledger-meta">
                ${readbackBadge}
                ${isRolledBack ? `<span class="pill pill-neutral">ROLLED BACK</span>` : ""}
                <strong class="mono">${escapeHtml(snapId)}</strong>
              </div>
              <div class="ledger-submeta">
                <span>Plan: <span class="mono">${escapeHtml(snap.planId || "-")}</span></span>
                <span>Snapshot Hash: <span class="mono">${escapeHtml(shortHash(snap.snapshotHash))}</span></span>
                <span>Key ID: <span class="mono">${escapeHtml(shortHash(keyId))}</span></span>
                <span>Captured: ${escapeHtml(formatTime(snap.createdAt))}</span>
              </div>
            </div>
            <div class="ledger-actions">
              <button type="button" class="btn btn-amber-outline btn-sm" data-action="rollback-snapshot" data-snapshot-id="${escapeHtml(snapId)}" ${isRolledBack ? "disabled" : ""}>
                ${isRolledBack ? "Rolled Back" : "1-Click Rollback"}
              </button>
              ${
                recId
                  ? `
                  <button type="button" class="btn btn-emerald-outline btn-sm" data-action="verify-receipt" data-receipt-id="${escapeHtml(recId)}">Verify Signature</button>
                  <button type="button" class="btn btn-subtle btn-sm" data-action="view-receipt" data-receipt-id="${escapeHtml(recId)}">Receipt JSON</button>
                `
                  : ""
              }
            </div>
          </div>
          <div class="ledger-body">
            <div id="verify-inline-${escapeHtml(recId)}" class="verify-banner hidden"></div>
            ${mismatchHtml}
            <div class="table-wrap">
              <table class="ledger-table">
                <thead>
                  <tr>
                    <th>Captured Entity</th>
                    <th>Field</th>
                    <th class="col-right">Saved Pre-Write Value</th>
                  </tr>
                </thead>
                <tbody>${entityRowsHtml}</tbody>
              </table>
            </div>
          </div>
        </article>`;
    })
    .join("");
}

function renderPolicyForm() {
  const ov = state.overview;
  const form = document.getElementById("policy-form");
  if (!ov || !form) {
    return;
  }
  const p = ov.policy || DEFAULT_POLICY_FALLBACK;

  form.elements.maxPriceDropPct.value = p.maxPriceDropPct ?? 20;
  form.elements.maxPriceIncreasePct.value = p.maxPriceIncreasePct ?? 100;
  form.elements.minPriceUsd.value = ((p.minPriceCents ?? 100) / 100).toFixed(2);
  form.elements.maxEntitiesPerBatch.value = p.maxEntitiesPerBatch ?? 50;
  form.elements.maxDiscountPct.value = p.maxDiscountPct ?? 30;
  form.elements.approvalPriceDropPct.value = p.approvalPriceDropPct ?? 10;
  form.elements.approvalThresholdEntities.value = p.approvalThresholdEntities ?? 10;
  form.elements.protectedTags.value = Array.isArray(p.protectedTags) ? p.protectedTags.join(", ") : "";
  form.elements.protectedCollectionHandles.value = Array.isArray(p.protectedCollectionHandles)
    ? p.protectedCollectionHandles.join(", ")
    : "";
  form.elements.requireHumanApprovalAllWrites.checked = Boolean(p.requireHumanApprovalAllWrites);
  form.elements.allowArchivedDeletion.checked = Boolean(p.allowArchivedDeletion);

  const scopePills = document.getElementById("scope-pills");
  if (scopePills) {
    const scopes = Array.isArray(ov.scopes) ? ov.scopes : [];
    scopePills.innerHTML = [
      ...scopes.map((s) => `<span class="pill pill-emerald mono">${escapeHtml(s)}</span>`),
      `<span class="pill pill-neutral">0 PCD Scopes</span>`,
      `<span class="pill pill-neutral">0 Theme Write Scopes</span>`
    ].join("");
  }
}

function renderTokensAndSetup() {
  const ov = state.overview;
  if (!ov) {
    return;
  }

  const tbody = document.getElementById("tokens-tbody");
  const tokens = ov.tokens || [];
  if (tbody) {
    if (tokens.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" class="muted">No API tokens minted yet. Create one above to connect Claude Code or Cursor.</td></tr>`;
    } else {
      tbody.innerHTML = tokens
        .map(
          (t) => `
          <tr>
            <td><strong>${escapeHtml(t.label || "API Token")}</strong></td>
            <td class="mono">${escapeHtml(t.prefix || "-")}</td>
            <td class="small muted">${escapeHtml(formatTime(t.createdAt))}</td>
            <td>${t.active ? `<span class="pill pill-emerald">Active</span>` : `<span class="pill pill-neutral">Revoked</span>`}</td>
            <td class="col-right">
              <button type="button" class="btn btn-danger-outline btn-sm" data-action="revoke-token" data-token-id="${escapeHtml(t.id)}" ${t.active ? "" : "disabled"}>
                ${t.active ? "Revoke" : "Revoked"}
              </button>
            </td>
          </tr>`
        )
        .join("");
    }
  }

  const origin = window.location.origin;
  const tokenPlaceholder = state.lastMintedToken || "sf_live_replace_with_your_token";
  const client = state.selectedClient;

  const cliEl = document.getElementById("snippet-cli");
  const jsonEl = document.getElementById("snippet-json");
  if (cliEl) {
    cliEl.textContent = `npx @shopfoil/mcp-server --setup ${client}`;
  }
  if (jsonEl) {
    const configObj = {
      mcpServers: {
        shopfoil: {
          command: "npx",
          args: ["-y", "@shopfoil/mcp-server"],
          env: {
            SHOPFOIL_URL: origin,
            SHOPFOIL_TOKEN: tokenPlaceholder
          }
        }
      }
    };
    jsonEl.textContent = JSON.stringify(configObj, null, 2);
  }

  const pricingGrid = document.getElementById("pricing-grid");
  const plansObj = ov.pricingPlans || boot.plans || {};
  const planList = Object.values(plansObj);
  if (pricingGrid && planList.length > 0) {
    pricingGrid.innerHTML = planList
      .map(
        (p) => `
        <div class="pricing-card">
          <div class="pricing-name">${escapeHtml(p.name)}</div>
          <div class="pricing-price mono">${escapeHtml(p.priceLabel)}</div>
          <div class="pricing-meta">${escapeHtml(p.maxStores)} store(s) / ${escapeHtml(p.trialDays)}-day free trial</div>
          <ul class="pricing-list">
            ${(p.highlights || []).map((h) => `<li>${escapeHtml(h)}</li>`).join("")}
          </ul>
        </div>`
      )
      .join("");
  }
}

function renderAll() {
  renderHeaderAndKpis();
  renderPlans();
  renderSnapshots();
  renderPolicyForm();
  renderTokensAndSetup();
}

async function refreshData() {
  const res = await apiRequest("GET", "/api/overview");
  if (!res.ok) {
    showToast(res.data?.error || "Failed to load ShopFoil overview", "err");
    return;
  }
  state.overview = res.data;

  if (state.overview.mode === "demo") {
    const cat = await apiRequest("GET", "/api/demo/catalog");
    if (cat.ok && Array.isArray(cat.data?.variants)) {
      state.catalogVariants = cat.data.variants;
    }
  }

  renderAll();
}

function pickScenarioUpdates(scenario) {
  const variants = state.catalogVariants || [];
  const policy = state.overview?.policy || DEFAULT_POLICY_FALLBACK;
  const protectedTags = new Set((policy.protectedTags || []).map((t) => t.toLowerCase()));
  const protectedCollections = new Set((policy.protectedCollectionHandles || []).map((h) => h.toLowerCase()));

  const isLocked = (v) =>
    (v.tags || []).some((t) => protectedTags.has(String(t).toLowerCase())) ||
    (v.collectionHandles || []).some((h) => protectedCollections.has(String(h).toLowerCase()));

  const safe = variants.filter((v) => !isLocked(v) && v.priceCents >= 500);
  const locked = variants.filter((v) => isLocked(v));

  if (scenario === "vip") {
    const target = locked[0] || variants[0];
    if (!target) {
      return [];
    }
    const nextPrice = Math.max(100, Math.round(target.priceCents * 0.95));
    return [
      {
        variantId: target.variantId,
        priceCents: nextPrice
      }
    ];
  }

  const multiplier = scenario === "drop45" ? 0.55 : scenario === "drop15" ? 0.85 : 1.05;
  const picks = (safe.length >= 2 ? safe.slice(0, 2) : variants.slice(0, 2));
  return picks.map((v) => {
    const nextPrice = Math.max(100, Math.round(v.priceCents * multiplier));
    return {
      variantId: v.variantId,
      priceCents: nextPrice
    };
  });
}

async function runDemoScenario(scenario) {
  if (state.catalogVariants.length === 0) {
    await refreshData();
  }
  const updates = pickScenarioUpdates(scenario);
  if (updates.length === 0) {
    showToast("Demo catalog has no variants available for preview", "err");
    return;
  }

  const actorMap = {
    drop45: "demo-simulator:clearance-agent",
    drop15: "demo-simulator:promo-agent",
    up5: "demo-simulator:margin-agent",
    vip: "demo-simulator:vip-override-attempt"
  };

  const res = await apiRequest("POST", "/api/plans/preview", {
    operation: "price_update",
    actor: actorMap[scenario] || "demo-simulator",
    inputs: updates
  });

  if (!res.ok) {
    showToast(res.data?.error || "Dry-run preview failed", "err");
    return;
  }

  const status = res.data?.status || res.data?.decision || "PLANNED";
  const toastKind = status === "DENIED" ? "err" : status === "PENDING_APPROVAL" ? "warn" : "ok";
  showToast(`Dry-run complete: ${status} (${res.data?.planId || "new plan"})`, toastKind);
  state.planFilter = "ALL";
  syncFilterChips();
  await refreshData();
}

function syncFilterChips() {
  document.querySelectorAll("[data-filter]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.filter === state.planFilter);
  });
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll(".tab").forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".panel").forEach((panel) => {
    panel.classList.toggle("hidden", panel.id !== `panel-${tabName}`);
  });
}

function openReceiptModal(receiptRecord) {
  const modal = document.getElementById("receipt-modal");
  const pre = document.getElementById("receipt-json-pre");
  const sub = document.getElementById("receipt-modal-sub");
  const banner = document.getElementById("modal-verify-result");
  if (!modal || !pre) {
    return;
  }
  const recId = receiptIdOf(receiptRecord);
  const receiptObj = receiptRecord?.receipt || receiptRecord;
  state.modalReceipt = receiptObj;
  state.modalReceiptId = recId;

  sub.textContent = `${recId} / ${receiptObj?.algorithm || "Ed25519"} / key ${shortHash(receiptObj?.keyId)}`;
  pre.textContent = JSON.stringify(receiptObj, null, 2);
  banner.classList.add("hidden");
  modal.classList.remove("hidden");
}

function closeReceiptModal() {
  const modal = document.getElementById("receipt-modal");
  if (modal) {
    modal.classList.add("hidden");
  }
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`Copied ${label} to clipboard`, "ok");
  } catch {
    showToast(`Clipboard access unavailable; copy ${label} manually`, "warn");
  }
}

async function handleActionClick(target) {
  const action = target.dataset.action;
  if (!action) {
    return;
  }

  if (action === "approve-plan") {
    const planId = target.dataset.planId;
    target.disabled = true;
    const res = await apiRequest("POST", `/api/plans/${encodeURIComponent(planId)}/approve`, {});
    if (res.ok) {
      const verified = res.data?.verified !== false;
      showToast(
        verified
          ? `Approved and applied ${planId} with verified GraphQL read-back`
          : `Applied ${planId}, but read-back detected drift. Inspect Snapshots tab.`,
        verified ? "ok" : "err"
      );
      await refreshData();
    } else {
      target.disabled = false;
      showToast(res.data?.reason || res.data?.error || "Approval failed", "err");
    }
    return;
  }

  if (action === "commit-plan") {
    const planId = target.dataset.planId;
    target.disabled = true;
    const res = await apiRequest("POST", `/api/plans/${encodeURIComponent(planId)}/commit`, {});
    if (res.ok) {
      const verified = res.data?.verified !== false;
      showToast(
        verified
          ? `Committed ${planId} and verified GraphQL read-back`
          : `Committed ${planId}, but read-back detected drift. Inspect Snapshots tab.`,
        verified ? "ok" : "err"
      );
      await refreshData();
    } else {
      target.disabled = false;
      showToast(res.data?.reason || res.data?.error || "Commit blocked", "warn");
      await refreshData();
    }
    return;
  }

  if (action === "reject-plan") {
    const planId = target.dataset.planId;
    target.disabled = true;
    const res = await apiRequest("POST", `/api/plans/${encodeURIComponent(planId)}/reject`, {
      reason: "Rejected by merchant in Shopify Admin"
    });
    if (res.ok) {
      showToast(`Rejected plan ${planId}`, "ok");
      await refreshData();
    } else {
      target.disabled = false;
      showToast(res.data?.error || "Reject failed", "err");
    }
    return;
  }

  if (action === "rollback-snapshot") {
    const snapshotId = target.dataset.snapshotId;
    target.disabled = true;
    const res = await apiRequest("POST", `/api/snapshots/${encodeURIComponent(snapshotId)}/rollback`, {});
    if (res.ok) {
      const verified = res.data?.verified !== false;
      showToast(
        verified
          ? `Rolled back ${snapshotId} and verified pre-write state restored`
          : `Rollback executed for ${snapshotId}, but post-rollback verification found mismatches`,
        verified ? "ok" : "warn"
      );
      await refreshData();
    } else {
      target.disabled = false;
      showToast(res.data?.error || "Rollback failed", "err");
    }
    return;
  }

  if (action === "verify-receipt") {
    const receiptId = target.dataset.receiptId;
    const res = await apiRequest("POST", "/api/receipts/verify", { receiptId });
    const inlineBanner = document.getElementById(`verify-inline-${receiptId}`);
    if (res.ok && res.data?.valid) {
      const msg = `VALID Ed25519 signature (payloadHashMatches=${String(res.data.payloadHashMatches)}, signatureValid=${String(res.data.signatureValid)})`;
      if (inlineBanner) {
        inlineBanner.textContent = msg;
        inlineBanner.className = "verify-banner ok";
      }
      showToast(`Receipt ${receiptId} signature verified`, "ok");
    } else {
      const msg = `INVALID receipt signature: ${res.data?.reason || res.data?.error || "verification failed"}`;
      if (inlineBanner) {
        inlineBanner.textContent = msg;
        inlineBanner.className = "verify-banner fail";
      }
      showToast(msg, "err");
    }
    return;
  }

  if (action === "view-receipt") {
    const receiptId = target.dataset.receiptId;
    const found = (state.overview?.receipts || []).find((r) => receiptIdOf(r) === receiptId);
    if (found) {
      openReceiptModal(found);
    }
    return;
  }

  if (action === "revoke-token") {
    const tokenId = target.dataset.tokenId;
    target.disabled = true;
    const res = await apiRequest("DELETE", `/api/tokens/${encodeURIComponent(tokenId)}`);
    if (res.ok) {
      showToast("Revoked API token", "ok");
      await refreshData();
    } else {
      target.disabled = false;
      showToast(res.data?.error || "Failed to revoke token", "err");
    }
  }
}

function bindEvents() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    refreshData().then(() => showToast("Refreshed ledger state", "ok"));
  });

  document.getElementById("btn-toggle-drift")?.addEventListener("click", async () => {
    const res = await apiRequest("POST", "/api/demo/simulate-drift", {});
    if (res.ok) {
      const enabled = Boolean(res.data?.driftEnabled);
      showToast(
        enabled
          ? "Simulated silent_price_drift ENABLED: next committed price update will trigger read-back drift detection"
          : "Simulated silent_price_drift DISABLED: read-back restored to normal",
        enabled ? "warn" : "ok"
      );
      await refreshData();
    } else {
      showToast(res.data?.error || "Could not toggle drift mode", "err");
    }
  });

  document.querySelectorAll("[data-scenario]").forEach((btn) => {
    btn.addEventListener("click", () => runDemoScenario(btn.dataset.scenario));
  });

  document.querySelectorAll("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.planFilter = btn.dataset.filter;
      syncFilterChips();
      renderPlans();
    });
  });

  document.querySelectorAll("[data-client]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedClient = btn.dataset.client;
      document.querySelectorAll("[data-client]").forEach((b) => {
        b.classList.toggle("active", b.dataset.client === state.selectedClient);
      });
      renderTokensAndSetup();
    });
  });

  document.getElementById("policy-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const splitCsv = (str) =>
      String(str || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

    const patch = {
      maxPriceDropPct: Number(form.elements.maxPriceDropPct.value),
      maxPriceIncreasePct: Number(form.elements.maxPriceIncreasePct.value),
      minPriceCents: Math.round(Number(form.elements.minPriceUsd.value) * 100),
      maxEntitiesPerBatch: Number(form.elements.maxEntitiesPerBatch.value),
      maxDiscountPct: Number(form.elements.maxDiscountPct.value),
      approvalPriceDropPct: Number(form.elements.approvalPriceDropPct.value),
      approvalThresholdEntities: Number(form.elements.approvalThresholdEntities.value),
      protectedTags: splitCsv(form.elements.protectedTags.value),
      protectedCollectionHandles: splitCsv(form.elements.protectedCollectionHandles.value),
      requireHumanApprovalAllWrites: Boolean(form.elements.requireHumanApprovalAllWrites.checked),
      allowArchivedDeletion: Boolean(form.elements.allowArchivedDeletion.checked)
    };

    const res = await apiRequest("PUT", "/api/policy", patch);
    if (res.ok) {
      showToast("Saved store guardrails", "ok");
      await refreshData();
    } else {
      showToast(res.data?.error || "Failed to save policy", "err");
    }
  });

  document.getElementById("btn-policy-defaults")?.addEventListener("click", async () => {
    const res = await apiRequest("PUT", "/api/policy", DEFAULT_POLICY_FALLBACK);
    if (res.ok) {
      showToast("Reset store guardrails to defaults", "ok");
      await refreshData();
    } else {
      showToast(res.data?.error || "Failed to reset policy", "err");
    }
  });

  document.getElementById("token-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("token-label-input");
    const label = input?.value?.trim() || "Claude Code / Cursor";
    const res = await apiRequest("POST", "/api/tokens", { label });
    if (res.ok && res.data?.token) {
      state.lastMintedToken = res.data.token;
      document.getElementById("new-token-value").textContent = res.data.token;
      document.getElementById("new-token-banner").classList.remove("hidden");
      if (input) {
        input.value = "";
      }
      showToast("Created store MCP API token", "ok");
      await refreshData();
    } else {
      showToast(res.data?.error || "Failed to create API token", "err");
    }
  });

  document.getElementById("btn-copy-new-token")?.addEventListener("click", () => {
    if (state.lastMintedToken) {
      copyText(state.lastMintedToken, "API token");
    }
  });

  document.getElementById("btn-copy-cli")?.addEventListener("click", () => {
    const text = document.getElementById("snippet-cli")?.textContent || "";
    copyText(text, "CLI command");
  });

  document.getElementById("btn-copy-json")?.addEventListener("click", () => {
    const text = document.getElementById("snippet-json")?.textContent || "";
    copyText(text, "MCP JSON config");
  });

  // Delegated actions for plans, snapshots, tokens
  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (btn) {
      handleActionClick(btn);
      return;
    }
    if (e.target.closest("[data-close-modal='true']")) {
      closeReceiptModal();
    }
  });

  document.getElementById("btn-modal-close")?.addEventListener("click", closeReceiptModal);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeReceiptModal();
    }
  });

  document.getElementById("btn-modal-copy")?.addEventListener("click", () => {
    if (state.modalReceipt) {
      copyText(JSON.stringify(state.modalReceipt, null, 2), "receipt JSON");
    }
  });

  document.getElementById("btn-modal-download")?.addEventListener("click", () => {
    if (!state.modalReceipt) {
      return;
    }
    const blob = new Blob([JSON.stringify(state.modalReceipt, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${state.modalReceiptId || "shopfoil-receipt"}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  document.getElementById("btn-modal-verify")?.addEventListener("click", async () => {
    if (!state.modalReceipt) {
      return;
    }
    const banner = document.getElementById("modal-verify-result");
    const res = await apiRequest("POST", "/api/receipts/verify", { receipt: state.modalReceipt });
    if (res.ok && res.data?.valid) {
      banner.textContent = `VALID Ed25519 signature (payloadHashMatches=${String(res.data.payloadHashMatches)}, signatureValid=${String(res.data.signatureValid)})`;
      banner.className = "verify-banner ok";
    } else {
      banner.textContent = `INVALID signature: ${res.data?.reason || res.data?.error || "verification failed"}`;
      banner.className = "verify-banner fail";
    }
  });
}

bindEvents();
refreshData();
