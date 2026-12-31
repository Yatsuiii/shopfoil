const boot = window.__SHOPFOIL_BOOT__ || {};

const state = {
  overview: null,
  billing: null,
  billingError: null,
  catalogVariants: [],
  activeTab: "approvals",
  planFilter: "ALL",
  planSearch: "",
  selectedPlanId: null,
  selectedSnapshotId: null,
  inlineVerifyResults: {},
  rollbackConflicts: {},
  rollbackConflictModal: null,
  selectedClient: "claude-code",
  lastMintedToken: null,
  modalReceipt: null,
  modalReceiptId: null,
  policyBaseline: null,
  policyDirty: false
};

const DEFAULT_PLANS_FALLBACK = {
  free: {
    id: "free",
    name: "Free",
    priceUsdMonthly: 0,
    priceLabel: "$0/mo",
    trialDays: 0,
    summary: "1 store / read-only dry-run diffs & policy rules",
    highlights: [
      "1 Shopify store",
      "Read-only dry-run diffs before any write",
      "Deterministic store guardrail rules & policy config",
      "Scoped Store MCP API tokens (preview only)"
    ]
  },
  pro: {
    id: "pro",
    name: "Pro",
    priceUsdMonthly: 29,
    priceLabel: "$29/mo",
    trialDays: 14,
    summary: "$29/mo via Shopify App Pricing (14-day free trial for eligible stores)",
    highlights: [
      "Everything in Free",
      "Guarded live commits & Shopify Admin approval queue",
      "Pre-write snapshots & independent GraphQL read-back",
      "Ed25519 signed receipts & 1-click rollback"
    ]
  }
};

const TAB_TO_PATH = {
  approvals: "/",
  snapshots: "/snapshots",
  policy: "/policy",
  connect: "/connect"
};

function pathToTab(pathname, hash = "") {
  const cleanPath = String(pathname || "/").replace(/\/+$/, "") || "/";
  if (cleanPath === "/snapshots") {
    return "snapshots";
  }
  if (cleanPath === "/policy") {
    return "policy";
  }
  if (cleanPath === "/connect") {
    return "connect";
  }
  const cleanHash = String(hash || "").replace(/^#/, "").trim().toLowerCase();
  if (cleanHash && Object.prototype.hasOwnProperty.call(TAB_TO_PATH, cleanHash)) {
    return cleanHash;
  }
  return "approvals";
}

const TAB_HEADER_META = {
  approvals: {
    title: "Approvals & dry-run diffs",
    subtitle: "Review pre-write SKU diffs, guardrail findings, and pending agent changes before any Shopify mutation runs."
  },
  snapshots: {
    title: "Snapshots & 1-click rollback",
    subtitle: "Inspect independent GraphQL read-back verification, Ed25519 signed receipts, and restore pre-write state."
  },
  policy: {
    title: "Store guardrails",
    subtitle: "Configure deterministic price floors, batch ceilings, approval thresholds, and locked catalog rules."
  },
  connect: {
    title: "Connect Claude Code / Cursor",
    subtitle: "Mint scoped Store MCP API tokens and connect AI coding agents through ShopFoil guardrails."
  }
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

function computeDeltaNumber(change) {
  if (typeof change?.priceDeltaPct === "number" && Number.isFinite(change.priceDeltaPct)) {
    return change.priceDeltaPct;
  }
  if (
    change?.field === "priceCents" &&
    typeof change.before === "number" &&
    change.before > 0 &&
    typeof change.after === "number"
  ) {
    return ((change.after - change.before) / change.before) * 100;
  }
  return null;
}

function formatDeltaPct(change) {
  const num = computeDeltaNumber(change);
  if (num === null) {
    return "-";
  }
  const sign = num > 0 ? "+" : "";
  return `${sign}${num.toFixed(1)}%`;
}

function maxDeltaSummary(changes) {
  let extreme = null;
  for (const c of changes || []) {
    const val = computeDeltaNumber(c);
    if (val === null) {
      continue;
    }
    if (extreme === null || Math.abs(val) > Math.abs(extreme)) {
      extreme = val;
    }
  }
  if (extreme === null) {
    return { text: "-", cls: "" };
  }
  const sign = extreme > 0 ? "+" : "";
  const cls = extreme < 0 ? "delta-neg" : extreme > 0 ? "delta-pos" : "";
  return { text: `${sign}${extreme.toFixed(1)}%`, cls };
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
    minute: "2-digit"
  });
}

let toastTimer = null;
function showToast(message, kind = "ok") {
  const bar = document.getElementById("toast-bar");
  if (!bar) {
    return;
  }
  bar.textContent = message;
  bar.className = `p-toast ${kind === "err" ? "p-toast-err" : kind === "warn" ? "p-toast-warn" : ""}`;
  bar.classList.remove("hidden");
  if (toastTimer) {
    clearTimeout(toastTimer);
  }
  toastTimer = setTimeout(() => {
    bar.classList.add("hidden");
  }, 5000);
}

async function getAuthHeaders({ forceFresh = false } = {}) {
  const headers = { Accept: "application/json" };
  let token = "";
  if (window.shopify && typeof window.shopify.idToken === "function") {
    try {
      token = (await window.shopify.idToken()) || "";
    } catch {
      // Fallback to URL id_token on initial iframe boot or non-embedded demo mode
    }
  }
  if (!token && !forceFresh) {
    try {
      token = new URLSearchParams(window.location.search).get("id_token") || "";
    } catch {
      // Ignore URL parsing errors
    }
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers["X-ShopFoil-Session-Token"] = token;
  }
  return headers;
}

async function apiRequest(method, url, body, { retried = false } = {}) {
  const headers = await getAuthHeaders({ forceFresh: retried });
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch {
    return {
      status: 0,
      ok: false,
      data: { ok: false, error: "Network error reaching ShopFoil server" }
    };
  }
  if (
    res.status === 401 &&
    !retried &&
    res.headers.get("X-Shopify-Retry-Invalid-Session-Request") === "1" &&
    window.shopify &&
    typeof window.shopify.idToken === "function"
  ) {
    return apiRequest(method, url, body, { retried: true });
  }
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

function polarisStatusBadge(status) {
  switch (status) {
    case "COMMITTED":
      return `<span class="p-badge p-badge-success"><span class="p-dot p-dot-success"></span>Committed</span>`;
    case "ALLOW":
      return `<span class="p-badge p-badge-success"><span class="p-dot p-dot-success"></span>Allowed</span>`;
    case "VERIFIED":
      return `<span class="p-badge p-badge-success"><span class="p-dot p-dot-success"></span>Verified</span>`;
    case "PLANNED":
      return `<span class="p-badge p-badge-info"><span class="p-dot p-dot-info"></span>Ready to commit</span>`;
    case "PENDING_APPROVAL":
    case "NEEDS_APPROVAL":
      return `<span class="p-badge p-badge-warning"><span class="p-dot p-dot-warning"></span>Pending approval</span>`;
    case "DENIED":
    case "DENY":
      return `<span class="p-badge p-badge-critical"><span class="p-dot p-dot-critical"></span>Blocked</span>`;
    case "COMMITTED_WITH_DRIFT":
    case "DRIFT_DETECTED":
      return `<span class="p-badge p-badge-critical"><span class="p-dot p-dot-critical"></span>Drift detected</span>`;
    case "PARTIAL_FAILURE":
      return `<span class="p-badge p-badge-critical"><span class="p-dot p-dot-critical"></span>Partial failure</span>`;
    case "STALE_PLAN_CONFLICT":
      return `<span class="p-badge p-badge-warning"><span class="p-dot p-dot-warning"></span>Stale conflict</span>`;
    case "ROLLBACK_FAILED":
      return `<span class="p-badge p-badge-critical"><span class="p-dot p-dot-critical"></span>Rollback failed</span>`;
    case "ROLLED_BACK":
      return `<span class="p-badge p-badge-neutral"><span class="p-dot p-dot-neutral"></span>Rolled back</span>`;
    case "REJECTED":
      return `<span class="p-badge p-badge-neutral"><span class="p-dot p-dot-neutral"></span>Rejected</span>`;
    default:
      return `<span class="p-badge p-badge-neutral">${escapeHtml(String(status || "Unknown"))}</span>`;
  }
}

function formatOperationName(op) {
  const map = {
    price_update: "Price update",
    catalog_patch: "Catalog patch",
    discount_plan: "Discount plan",
    content_patch: "Content patch"
  };
  return map[op] || String(op || "Change plan");
}

function renderHeaderAndKpis() {
  const ov = state.overview;
  if (!ov) {
    return;
  }

  document.getElementById("shop-domain").textContent = ov.shopDomain || boot.shopDomain || "unknown";
  document.getElementById("api-version").textContent = `GraphQL ${ov.apiVersion || "2026-10"}`;

  const modePill = document.getElementById("mode-pill");
  const simWrap = document.getElementById("simulate-menu-wrap");
  const demoBanner = document.getElementById("demo-banner");

  if (ov.mode === "demo") {
    modePill.textContent = "Sandbox";
    modePill.className = "p-badge p-badge-info";
    simWrap?.classList.remove("hidden");
    demoBanner?.classList.remove("hidden");
  } else {
    modePill.textContent = "Live";
    modePill.className = "p-badge p-badge-success";
    simWrap?.classList.add("hidden");
    demoBanner?.classList.add("hidden");
  }

  const driftActive = ov.demoFaultMode === "silent_price_drift";
  const driftBtn = document.getElementById("btn-toggle-drift");
  const driftDot = document.getElementById("drift-dot");
  const driftLabel = document.getElementById("drift-label");
  if (driftBtn && driftDot && driftLabel) {
    driftBtn.setAttribute("aria-pressed", driftActive ? "true" : "false");
    driftDot.className = `p-dot ${driftActive ? "p-dot-critical" : "p-dot-success"}`;
    driftLabel.textContent = driftActive
      ? "Simulate read-back drift: On"
      : "Simulate read-back drift: Off";
    driftBtn.className = driftActive
      ? "p-btn p-btn-critical-outline p-btn-sm"
      : "p-btn p-btn-secondary p-btn-sm";
  }

  const counts = ov.counts || {};
  const pendingCount = counts.pendingApprovals ?? 0;
  document.getElementById("kpi-pending").textContent = String(pendingCount);
  const pendingBadge = document.getElementById("kpi-pending-badge");
  if (pendingBadge) {
    if (pendingCount > 0) {
      pendingBadge.textContent = "Review";
      pendingBadge.className = "p-badge p-badge-warning";
    } else {
      pendingBadge.classList.add("hidden");
    }
  }

  document.getElementById("kpi-denied").textContent = String(counts.deniedPlans ?? 0);
  document.getElementById("kpi-verified").textContent = String(counts.verifiedReceipts ?? 0);

  const kpiVerifiedNote = document.getElementById("kpi-verified-note");
  if ((counts.driftReceipts || 0) > 0) {
    kpiVerifiedNote.textContent = `${counts.driftReceipts} receipt(s) flagged read-back drift`;
  } else {
    kpiVerifiedNote.textContent = "Ed25519 signed & read-back matched";
  }

  document.getElementById("kpi-snapshots").textContent = String(counts.rollbackReadySnapshots ?? 0);
  document.getElementById("badge-approvals").textContent = String(pendingCount);
  document.getElementById("badge-snapshots").textContent = String(counts.totalSnapshots ?? 0);
}

function renderPlanInspector(plan, protectedTagSet) {
  const id = planIdOf(plan);
  const diff = plan.diff || {};
  const changes = Array.isArray(diff.changes) ? diff.changes : [];
  const violations = Array.isArray(plan.policyResult?.violations) ? plan.policyResult.violations : [];

  const violationsHtml =
    violations.length > 0
      ? `<div class="p-violation-stack">${violations
          .map((v) => {
            const isApproval = v.severity === "NEEDS_APPROVAL";
            return `
              <div class="p-violation-banner ${isApproval ? "p-violation-approval" : "p-violation-deny"}">
                <div>
                  <strong class="mono">${escapeHtml(v.code)}</strong>
                  <span> ${escapeHtml(v.message)}</span>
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
                      return `<span class="p-tag ${locked ? "p-tag-locked" : ""}">${escapeHtml(t)}</span>`;
                    })
                    .join("")
                : `<span class="p-muted">-</span>`;
            return `
              <tr>
                <td>
                  <div class="p-cell-primary">${escapeHtml(c.label || c.entityId)}</div>
                  <div class="p-cell-sub mono">${escapeHtml(c.entityId || "")}</div>
                </td>
                <td class="mono">${escapeHtml(c.field || "-")}</td>
                <td>${tagsHtml}</td>
                <td class="mono col-right">${escapeHtml(formatFieldValue(c.field, c.before))}</td>
                <td class="mono col-right">${escapeHtml(formatFieldValue(c.field, c.after))}</td>
                <td class="mono col-right ${deltaClass}">${escapeHtml(deltaStr)}</td>
              </tr>`;
          })
          .join("")
      : `<tr><td colspan="6" class="p-muted">No entity changes recorded in diff.</td></tr>`;

  let actionsHtml = "";
  if (plan.status === "PENDING_APPROVAL") {
    actionsHtml = `
      <button type="button" class="p-btn p-btn-critical-outline p-btn-sm" data-action="reject-plan" data-plan-id="${escapeHtml(id)}">Reject</button>
      <button type="button" class="p-btn p-btn-primary p-btn-sm" data-action="approve-plan" data-plan-id="${escapeHtml(id)}">Approve &amp; apply</button>
    `;
  } else if (plan.status === "PLANNED") {
    actionsHtml = `
      <button type="button" class="p-btn p-btn-secondary p-btn-sm" data-action="reject-plan" data-plan-id="${escapeHtml(id)}">Reject</button>
      <button type="button" class="p-btn p-btn-primary p-btn-sm" data-action="commit-plan" data-plan-id="${escapeHtml(id)}">Commit plan</button>
    `;
  }

  const zeroWriteHtml =
    plan.status === "DENIED"
      ? `<div class="p-zero-write-note">Blocked before mutation: <strong class="mono">0 GraphQL writes executed</strong>. Store guardrails prevented this plan from reaching Shopify.</div>`
      : "";

  const partialFailureHtml =
    plan.status === "PARTIAL_FAILURE"
      ? `<div class="p-banner p-banner-critical" style="margin-top: 10px; margin-bottom: 0;">
           <div class="p-banner-body">
             <strong>Partial failure during commit.</strong>
             ${plan.snapshotId ? ` Recovery pre-write snapshot: <strong class="mono">${escapeHtml(plan.snapshotId)}</strong>.` : ""}
             Inspect the Snapshots tab to review read-back state and roll back.
           </div>
           ${plan.snapshotId ? `<div class="p-banner-actions"><button type="button" class="p-btn p-btn-secondary p-btn-sm" data-action="inspect-recovery-snapshot" data-snapshot-id="${escapeHtml(plan.snapshotId)}">Open recovery snapshot</button></div>` : ""}
         </div>`
      : "";

  return `
    <tr class="p-inspector-row">
      <td colspan="6">
        <div class="p-inspector">
          <div class="p-inspector-head">
            <div class="p-inspector-meta">
              <span>Plan ID: <strong class="mono">${escapeHtml(id)}</strong></span>
              <span>Actor: <strong class="mono">${escapeHtml(plan.actor || "-")}</strong></span>
              <span>Diff hash: <strong class="mono">${escapeHtml(shortHash(diff.diffHash))}</strong></span>
              <span>Entities: <strong class="mono">${escapeHtml(changes.length)}</strong></span>
            </div>
            <div class="p-inspector-actions">${actionsHtml}</div>
          </div>
          ${violationsHtml}
          <div class="p-subtable-wrap">
            <table class="p-subtable">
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
          ${partialFailureHtml}
        </div>
      </td>
    </tr>`;
}

function renderPlans() {
  const ov = state.overview;
  const tbody = document.getElementById("plans-tbody");
  const countLabel = document.getElementById("plans-count-label");
  if (!ov || !tbody) {
    return;
  }

  const allPlans = ov.plans || [];
  const query = state.planSearch.trim().toLowerCase();

  const filtered = allPlans.filter((plan) => {
    if (state.planFilter !== "ALL") {
      if (state.planFilter === "COMMITTED") {
        if (plan.status !== "COMMITTED" && plan.status !== "COMMITTED_WITH_DRIFT") {
          return false;
        }
      } else if (plan.status !== state.planFilter) {
        return false;
      }
    }
    if (!query) {
      return true;
    }
    const id = planIdOf(plan).toLowerCase();
    const actor = String(plan.actor || "").toLowerCase();
    const op = String(plan.diff?.operation || plan.operation || "").toLowerCase();
    const changesText = (plan.diff?.changes || [])
      .map((c) => `${c.label || ""} ${c.entityId || ""} ${(c.tags || []).join(" ")}`)
      .join(" ")
      .toLowerCase();
    return id.includes(query) || actor.includes(query) || op.includes(query) || changesText.includes(query);
  });

  if (countLabel) {
    countLabel.textContent = `${filtered.length} of ${allPlans.length} plan(s)`;
  }

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="p-empty-cell">No execution plans match the active filter.</td></tr>`;
    return;
  }

  // Default to selecting the first pending approval or first visible plan
  const hasSelected = state.selectedPlanId && filtered.some((p) => planIdOf(p) === state.selectedPlanId);
  if (!hasSelected && state.selectedPlanId === null) {
    const firstPending = filtered.find((p) => p.status === "PENDING_APPROVAL");
    state.selectedPlanId = planIdOf(firstPending || filtered[0]);
  }

  const policy = ov.policy || DEFAULT_POLICY_FALLBACK;
  const protectedTagSet = new Set((policy.protectedTags || []).map((t) => t.toLowerCase()));

  tbody.innerHTML = filtered
    .map((plan) => {
      const id = planIdOf(plan);
      const isSelected = state.selectedPlanId === id;
      const changes = Array.isArray(plan.diff?.changes) ? plan.diff.changes : [];
      const firstLabel = changes[0]?.label || changes[0]?.entityId || "No targets";
      const extraCount = changes.length > 1 ? ` +${changes.length - 1} more` : "";
      const delta = maxDeltaSummary(changes);

      let inlineAction = "";
      if (plan.status === "PENDING_APPROVAL") {
        inlineAction = `<button type="button" class="p-btn p-btn-primary p-btn-sm" data-action="approve-plan" data-plan-id="${escapeHtml(id)}">Approve &amp; apply</button>`;
      } else if (plan.status === "PLANNED") {
        inlineAction = `<button type="button" class="p-btn p-btn-secondary p-btn-sm" data-action="commit-plan" data-plan-id="${escapeHtml(id)}">Commit</button>`;
      }

      const inspectBtn = `<button type="button" class="p-btn p-btn-plain p-btn-sm" data-action="toggle-plan" data-plan-id="${escapeHtml(id)}">${isSelected ? "Hide" : "Inspect"}</button>`;

      const rowHtml = `
        <tr class="p-row-clickable ${isSelected ? "p-row-selected" : ""}" data-select-plan="${escapeHtml(id)}">
          <td>
            <div class="p-cell-primary">${escapeHtml(formatOperationName(plan.diff?.operation || plan.operation))}</div>
            <div class="p-cell-sub mono">${escapeHtml(id)}</div>
          </td>
          <td>
            <div class="p-cell-primary">${escapeHtml(firstLabel)}</div>
            <div class="p-cell-sub">${escapeHtml(changes.length)} entity change(s)${escapeHtml(extraCount)}</div>
          </td>
          <td class="mono col-right ${delta.cls}">${escapeHtml(delta.text)}</td>
          <td>${polarisStatusBadge(plan.status)}</td>
          <td class="p-cell-sub">${escapeHtml(formatTime(plan.createdAt))}</td>
          <td class="col-right">
            <div class="p-row-actions">
              ${inlineAction}
              ${inspectBtn}
            </div>
          </td>
        </tr>`;

      return isSelected ? rowHtml + renderPlanInspector(plan, protectedTagSet) : rowHtml;
    })
    .join("");
}

function findReceiptForSnapshot(snapshot, receipts) {
  const snapId = snapshotIdOf(snapshot);
  const planId = snapshot?.planId;
  return (
    receipts.find((r) => r.snapshotId === snapId && String(r.kind || "").toUpperCase() !== "ROLLBACK") ||
    receipts.find((r) => planId && r.planId === planId) ||
    null
  );
}

function renderSnapshotInspector(snap, linkedReceipt) {
  const snapId = snapshotIdOf(snap);
  const recId = linkedReceipt ? receiptIdOf(linkedReceipt) : "";
  const mismatches = Array.isArray(linkedReceipt?.mismatches) ? linkedReceipt.mismatches : [];
  const verifyState = recId ? state.inlineVerifyResults[recId] : null;
  const conflictState = snapId ? state.rollbackConflicts[snapId] : null;

  const verifyHtml = verifyState
    ? `<div class="p-banner ${verifyState.valid ? "p-banner-success" : "p-banner-critical"}" style="margin-bottom: 12px;">${escapeHtml(verifyState.message)}</div>`
    : "";

  const conflictHtml =
    conflictState && Array.isArray(conflictState.mismatches) && conflictState.mismatches.length > 0
      ? `
        <div class="p-banner p-banner-warning" style="margin-bottom: 10px;">
          <div class="p-banner-body">
            <strong>Rollback conflict (409):</strong> ${escapeHtml(conflictState.reason || "Live Shopify state changed since commit.")}
          </div>
          <div class="p-banner-actions">
            <button type="button" class="p-btn p-btn-critical-outline p-btn-sm" data-action="open-rollback-conflict" data-snapshot-id="${escapeHtml(snapId)}">Review &amp; force rollback</button>
          </div>
        </div>`
      : "";

  const mismatchHtml =
    mismatches.length > 0
      ? `
        <div class="p-banner p-banner-critical" style="margin-bottom: 10px;">
          Independent GraphQL read-back detected ${mismatches.length} mismatch(es) between expected and stored Shopify state.
        </div>
        <div class="p-subtable-wrap" style="margin-bottom: 12px;">
          <table class="p-subtable">
            <thead>
              <tr>
                <th>Entity</th>
                <th>Field</th>
                <th class="col-right">Expected after</th>
                <th class="col-right">Actual read-back</th>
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

  const entities = Array.isArray(snap.changes)
    ? snap.changes
    : Array.isArray(snap.entities)
      ? snap.entities
      : [];

  const entityRows =
    entities.length > 0
      ? entities
          .map(
            (e) => `
            <tr>
              <td>
                <div class="p-cell-primary">${escapeHtml(e.label || e.sku || e.entityId || e.variantId || "Entity")}</div>
                <div class="p-cell-sub mono">${escapeHtml(e.entityId || e.variantId || "")}</div>
              </td>
              <td class="mono">${escapeHtml(e.field || "priceCents")}</td>
              <td class="mono col-right">${escapeHtml(formatFieldValue(e.field || "priceCents", e.before ?? e.priceCents))}</td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="3" class="p-muted">Pre-write snapshot payload captured (${escapeHtml(shortHash(snap.snapshotHash))}).</td></tr>`;

  const receiptObj = linkedReceipt?.receipt || linkedReceipt;

  return `
    <tr class="p-inspector-row">
      <td colspan="5">
        <div class="p-inspector">
          <div class="p-inspector-head">
            <div class="p-inspector-meta">
              <span>Plan: <strong class="mono">${escapeHtml(snap.planId || "-")}</strong></span>
              <span>Snapshot hash: <strong class="mono">${escapeHtml(shortHash(snap.snapshotHash))}</strong></span>
              <span>Key ID: <strong class="mono">${escapeHtml(shortHash(receiptObj?.keyId))}</strong></span>
            </div>
          </div>
          ${verifyHtml}
          ${conflictHtml}
          ${mismatchHtml}
          <div class="p-subtable-wrap">
            <table class="p-subtable">
              <thead>
                <tr>
                  <th>Captured entity</th>
                  <th>Field</th>
                  <th class="col-right">Saved pre-write value</th>
                </tr>
              </thead>
              <tbody>${entityRows}</tbody>
            </table>
          </div>
        </div>
      </td>
    </tr>`;
}

function renderSnapshots() {
  const ov = state.overview;
  const tbody = document.getElementById("snapshots-tbody");
  const countLabel = document.getElementById("snapshots-count-label");
  if (!ov || !tbody) {
    return;
  }

  const snapshots = ov.snapshots || [];
  const receipts = ov.receipts || [];
  if (countLabel) {
    countLabel.textContent = `${snapshots.length} snapshot(s)`;
  }

  if (snapshots.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="p-empty-cell">No committed snapshots yet. Commit or approve a plan to capture a pre-write snapshot and signed receipt.</td></tr>`;
    return;
  }

  tbody.innerHTML = snapshots
    .map((snap) => {
      const snapId = snapshotIdOf(snap);
      const linkedReceipt = findReceiptForSnapshot(snap, receipts);
      const recId = linkedReceipt ? receiptIdOf(linkedReceipt) : "";
      const isRolledBack = snap.status === "ROLLED_BACK" || Boolean(snap.rolledBackAt);
      const hasDrift = linkedReceipt && linkedReceipt.verified === false;
      const isSelected = state.selectedSnapshotId === snapId || (hasDrift && state.selectedSnapshotId === null);

      const entities = Array.isArray(snap.changes)
        ? snap.changes
        : Array.isArray(snap.entities)
          ? snap.entities
          : [];
      const primaryEntity = entities[0]?.label || entities[0]?.sku || entities[0]?.entityId || "Captured state";

      let statusBadge = `<span class="p-badge p-badge-neutral">Pending</span>`;
      if (isRolledBack) {
        statusBadge = polarisStatusBadge("ROLLED_BACK");
      } else if (snap.status === "ROLLBACK_FAILED") {
        statusBadge = polarisStatusBadge("ROLLBACK_FAILED");
      } else if (linkedReceipt) {
        statusBadge = linkedReceipt.verified
          ? polarisStatusBadge("VERIFIED")
          : polarisStatusBadge("DRIFT_DETECTED");
      }

      const rollbackLabel = isRolledBack
        ? "Rolled back"
        : snap.status === "ROLLBACK_FAILED"
          ? "Retry rollback"
          : "1-click rollback";

      const rowHtml = `
        <tr class="p-row-clickable ${isSelected ? "p-row-selected" : ""}" data-select-snapshot="${escapeHtml(snapId)}">
          <td>
            <div class="p-cell-primary mono">${escapeHtml(snapId)}</div>
            <div class="p-cell-sub">${escapeHtml(formatOperationName(snap.operation))} / ${escapeHtml(shortHash(snap.snapshotHash))}</div>
          </td>
          <td>
            <div class="p-cell-primary">${escapeHtml(primaryEntity)}</div>
            <div class="p-cell-sub">${escapeHtml(entities.length)} entity record(s)</div>
          </td>
          <td>${statusBadge}</td>
          <td class="p-cell-sub">${escapeHtml(formatTime(snap.createdAt))}</td>
          <td class="col-right">
            <div class="p-row-actions">
              ${
                recId
                  ? `
                    <button type="button" class="p-btn p-btn-secondary p-btn-sm" data-action="verify-receipt" data-receipt-id="${escapeHtml(recId)}" data-snapshot-id="${escapeHtml(snapId)}">Verify signature</button>
                    <button type="button" class="p-btn p-btn-secondary p-btn-sm" data-action="view-receipt" data-receipt-id="${escapeHtml(recId)}">Inspect receipt</button>
                  `
                  : ""
              }
              <button type="button" class="p-btn ${isRolledBack ? "p-btn-secondary" : "p-btn-primary"} p-btn-sm" data-action="rollback-snapshot" data-snapshot-id="${escapeHtml(snapId)}" ${isRolledBack ? "disabled" : ""}>
                ${rollbackLabel}
              </button>
            </div>
          </td>
        </tr>`;

      return isSelected ? rowHtml + renderSnapshotInspector(snap, linkedReceipt) : rowHtml;
    })
    .join("");
}

function readPolicyFormPatch(form) {
  const splitCsv = (str) =>
    String(str || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  return {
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
}

function updateSaveBarVisibility() {
  const saveBar = document.getElementById("save-bar");
  const form = document.getElementById("policy-form");
  if (!saveBar || !form || !state.policyBaseline) {
    return;
  }
  const current = readPolicyFormPatch(form);
  const dirty = JSON.stringify(current) !== JSON.stringify(state.policyBaseline);
  state.policyDirty = dirty;
  saveBar.classList.toggle("hidden", !dirty);
}

function populatePolicyForm(policy) {
  const form = document.getElementById("policy-form");
  if (!form) {
    return;
  }
  const p = policy || DEFAULT_POLICY_FALLBACK;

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

  state.policyBaseline = readPolicyFormPatch(form);
  state.policyDirty = false;
  document.getElementById("save-bar")?.classList.add("hidden");
}

function renderPolicyForm(forceReset = false) {
  const ov = state.overview;
  if (!ov) {
    return;
  }
  if (!state.policyDirty || forceReset) {
    populatePolicyForm(ov.policy || DEFAULT_POLICY_FALLBACK);
  }

  const scopePills = document.getElementById("scope-pills");
  if (scopePills) {
    const scopes = Array.isArray(ov.scopes) ? ov.scopes : [];
    scopePills.innerHTML = [
      ...scopes.map(
        (s) =>
          `<span class="p-badge p-badge-success mono"><span class="p-dot p-dot-success"></span>${escapeHtml(s)}</span>`
      ),
      `<span class="p-badge p-badge-neutral">0 Protected Customer Data scopes</span>`,
      `<span class="p-badge p-badge-neutral">0 Theme write scopes</span>`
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
      tbody.innerHTML = `<tr><td colspan="5" class="p-empty-cell">No API tokens minted yet. Create one above to connect Claude Code or Cursor.</td></tr>`;
    } else {
      tbody.innerHTML = tokens
        .map(
          (t) => `
          <tr>
            <td class="p-cell-primary">${escapeHtml(t.label || "API token")}</td>
            <td class="mono">${escapeHtml(t.prefix || "-")}</td>
            <td class="p-cell-sub">${escapeHtml(formatTime(t.createdAt))}</td>
            <td>${t.active ? `<span class="p-badge p-badge-success"><span class="p-dot p-dot-success"></span>Active</span>` : `<span class="p-badge p-badge-neutral">Revoked</span>`}</td>
            <td class="col-right">
              <button type="button" class="p-btn p-btn-critical-outline p-btn-sm" data-action="revoke-token" data-token-id="${escapeHtml(t.id)}" ${t.active ? "" : "disabled"}>
                ${t.active ? "Revoke" : "Revoked"}
              </button>
            </td>
          </tr>`
        )
        .join("");
    }
  }

  const origin = window.location.origin;
  const tokenPlaceholder = state.lastMintedToken || "sf_tok_replace_with_your_token";
  const client = state.selectedClient;

  const cliEl = document.getElementById("snippet-cli");
  const jsonEl = document.getElementById("snippet-json");
  if (cliEl) {
    cliEl.textContent = `npx shopfoil-mcp --setup ${client}`;
  }
  if (jsonEl) {
    const configObj = {
      mcpServers: {
        shopfoil: {
          command: "npx",
          args: ["-y", "shopfoil-mcp"],
          env: {
            SHOPFOIL_URL: origin,
            SHOPFOIL_TOKEN: tokenPlaceholder
          }
        }
      }
    };
    jsonEl.textContent = JSON.stringify(configObj, null, 2);
  }

  const billing = state.billing;
  const billingError = state.billingError;
  const isLive = ov.mode === "live" || billing?.mode === "live";
  const pricingUrl = billing?.pricingUrl || null;
  const activeSubs = Array.isArray(billing?.activeSubscriptions)
    ? billing.activeSubscriptions.filter((s) => s?.status === "ACTIVE")
    : [];
  const activeSubNames = new Set(activeSubs.map((s) => String(s?.name || "").trim().toLowerCase()));
  const manageBtn = document.getElementById("btn-manage-billing");
  const billingBanner = document.getElementById("billing-status-banner");

  if (manageBtn) {
    if (pricingUrl) {
      manageBtn.classList.remove("hidden");
      manageBtn.textContent = billing?.active ? "Manage billing" : "Upgrade to Pro";
    } else {
      manageBtn.classList.add("hidden");
    }
  }

  if (billingBanner) {
    if (billingError) {
      billingBanner.classList.remove("hidden");
      billingBanner.className = "p-banner p-banner-critical";
      billingBanner.innerHTML = `
        <div class="p-banner-body">
          <strong>Could not load Shopify App Pricing status:</strong> ${escapeHtml(billingError)}
        </div>
        <div class="p-banner-actions">
          <button type="button" class="p-btn p-btn-secondary p-btn-sm" data-action="retry-billing">Retry</button>
        </div>
      `;
    } else if (billing) {
      billingBanner.classList.remove("hidden");
      if (billing.mode === "demo") {
        billingBanner.className = "p-banner p-banner-info";
        billingBanner.innerHTML = `<div class="p-banner-body"><strong>Sandbox billing preview:</strong> Pro (Demo) active. In live Shopify stores, ShopFoil offers a Free dry-run plan ($0/mo) and Pro ($29/mo with a 14-day free trial) via Shopify App Pricing.</div>`;
      } else if (billing.active) {
        const names = activeSubs.map((s) => s.name).filter(Boolean).join(", ") || "Pro";
        const trialDays = activeSubs.reduce((max, s) => Math.max(max, Number(s.trialDays) || 0), 0);
        const trialNote = trialDays > 0 ? ` (includes ${trialDays}-day free trial)` : "";
        billingBanner.className = "p-banner p-banner-success";
        billingBanner.innerHTML = `
          <div class="p-banner-body">
            <strong>Active Shopify App Pricing plan:</strong> ${escapeHtml(names)}${escapeHtml(trialNote)}.
          </div>
          ${pricingUrl ? `<div class="p-banner-actions"><button type="button" class="p-btn p-btn-secondary p-btn-sm" data-action="open-pricing">Manage billing</button></div>` : ""}
        `;
      } else {
        billingBanner.className = "p-banner p-banner-warning";
        billingBanner.innerHTML = `
          <div class="p-banner-body">
            <strong>Free dry-run plan active.</strong> $29/mo via Shopify App Pricing (14-day free trial for eligible stores) to run guarded live commits and 1-click rollbacks.
          </div>
          ${pricingUrl ? `<div class="p-banner-actions"><button type="button" class="p-btn p-btn-primary p-btn-sm" data-action="open-pricing">Upgrade to Pro</button></div>` : ""}
        `;
      }
    } else {
      billingBanner.classList.add("hidden");
    }
  }

  const pricingGrid = document.getElementById("pricing-grid");
  const plansObj = billing?.plans || ov.pricingPlans || boot.plans || DEFAULT_PLANS_FALLBACK;
  const planList = Object.values(plansObj);
  if (pricingGrid && planList.length > 0) {
    pricingGrid.innerHTML = planList
      .map((p) => {
        const isPro = p.id === "pro";
        const isFree = p.id === "free" || Number(p.priceUsdMonthly) === 0;
        const isCurrent = isLive
          ? isFree
            ? Boolean(billing && !billing.active && !billingError)
            : Boolean(
                billing?.active &&
                  (activeSubNames.size === 0 ||
                    activeSubNames.has(String(p.name || "").trim().toLowerCase()))
              )
          : false;

        let ctaLabel;
        let ctaDisabled = false;
        if (isCurrent) {
          ctaLabel = "Current plan";
          ctaDisabled = true;
        } else if (isLive) {
          if (isFree) {
            ctaLabel = pricingUrl ? "Manage plan" : "Included";
            ctaDisabled = !pricingUrl;
          } else {
            ctaLabel = pricingUrl ? "Upgrade to Pro" : "Billing unavailable";
            ctaDisabled = !pricingUrl;
          }
        } else {
          ctaLabel = isFree ? "Included in sandbox" : "Sandbox preview";
          ctaDisabled = isFree;
        }

        const ctaClass = isCurrent
          ? "p-btn p-btn-secondary p-btn-sm"
          : isPro
            ? "p-btn p-btn-primary p-btn-sm"
            : "p-btn p-btn-secondary p-btn-sm";

        const badgeHtml = isCurrent
          ? `<span class="p-badge p-badge-success">Active</span>`
          : isPro
            ? `<span class="p-badge p-badge-info">${escapeHtml(p.trialDays || 14)}-day free trial</span>`
            : `<span class="p-badge p-badge-neutral">Free</span>`;

        const defaultMeta = isFree
          ? "Read-only dry-run diffs & policy rules"
          : "$29/mo via Shopify App Pricing (14-day free trial for eligible stores)";

        return `
          <div class="p-pricing-card ${isPro ? "p-pricing-card-featured" : ""}">
            <div class="p-pricing-top">
              <span class="p-pricing-name">${escapeHtml(p.name)}</span>
              ${badgeHtml}
            </div>
            <div class="p-pricing-price mono">${escapeHtml(p.priceLabel)}</div>
            <div class="p-pricing-meta">${escapeHtml(p.summary || defaultMeta)}</div>
            <ul class="p-pricing-list">
              ${(p.highlights || []).map((h) => `<li>${escapeHtml(h)}</li>`).join("")}
            </ul>
            <div class="p-pricing-footer">
              <button type="button" class="${ctaClass}" data-action="open-pricing" ${ctaDisabled ? "disabled" : ""}>${escapeHtml(ctaLabel)}</button>
            </div>
          </div>`;
      })
      .join("");
  }
}

function renderGlobalBillingBanner() {
  const banner = document.getElementById("global-billing-banner");
  const ov = state.overview;
  if (!banner || !ov) {
    return;
  }

  if (state.billingError) {
    banner.className = "p-banner p-banner-critical";
    banner.innerHTML = `
      <div class="p-banner-body">
        <strong>Could not verify Shopify App Pricing status:</strong> ${escapeHtml(state.billingError)}
      </div>
      <div class="p-banner-actions">
        <button type="button" class="p-btn p-btn-secondary p-btn-sm" data-action="retry-billing">Retry</button>
      </div>
    `;
    banner.classList.remove("hidden");
    return;
  }

  if (ov.mode === "live" && !state.billing?.active) {
    const pricingUrl = state.billing?.pricingUrl || null;
    banner.className = "p-banner p-banner-warning";
    banner.innerHTML = `
      <div class="p-banner-body">
        <strong>Free dry-run plan active.</strong> $29/mo via Shopify App Pricing (14-day free trial for eligible stores) to run guarded live commits and 1-click rollbacks.
      </div>
      ${pricingUrl ? `<div class="p-banner-actions"><button type="button" class="p-btn p-btn-primary p-btn-sm" data-action="open-pricing">Upgrade to Pro</button></div>` : ""}
    `;
    banner.classList.remove("hidden");
    return;
  }

  banner.classList.add("hidden");
}

function openShopifyPricing() {
  const pricingUrl = state.billing?.pricingUrl;
  if (pricingUrl) {
    window.open(pricingUrl, "_top");
    return;
  }
  if (state.overview?.mode === "demo") {
    showToast("Sandbox mode active: Shopify App Pricing opens inside a live Shopify Admin store.", "ok");
    return;
  }
  showToast("Shopify App Pricing URL is unavailable. Retry billing check or reload the app.", "err");
}

function openRollbackConflictModal(snapshotId, reason, mismatches) {
  const modal = document.getElementById("rollback-conflict-modal");
  const sub = document.getElementById("rollback-conflict-sub");
  const reasonEl = document.getElementById("rollback-conflict-reason");
  const tbody = document.getElementById("rollback-conflict-tbody");
  if (!modal || !tbody) {
    return;
  }
  const items = Array.isArray(mismatches) ? mismatches : [];
  state.rollbackConflictModal = { snapshotId, reason, mismatches: items };
  if (sub) {
    sub.textContent = `Snapshot ${snapshotId}`;
  }
  if (reasonEl) {
    reasonEl.textContent =
      reason ||
      "Live Shopify state changed since this snapshot was committed. Review the mismatches below before forcing rollback.";
  }
  tbody.innerHTML =
    items.length > 0
      ? items
          .map(
            (m) => `
            <tr>
              <td class="mono">${escapeHtml(m.entityId || "-")}</td>
              <td class="mono">${escapeHtml(m.field || "-")}</td>
              <td class="mono col-right">${escapeHtml(formatFieldValue(m.field, m.expected))}</td>
              <td class="mono col-right delta-neg">${escapeHtml(formatFieldValue(m.field, m.actual))}</td>
            </tr>`
          )
          .join("")
      : `<tr><td colspan="4" class="p-muted">External changes were detected since commit.</td></tr>`;
  modal.classList.remove("hidden");
}

function closeRollbackConflictModal() {
  const modal = document.getElementById("rollback-conflict-modal");
  if (modal) {
    modal.classList.add("hidden");
  }
  state.rollbackConflictModal = null;
}

function handleWriteActionError(res, fallbackMessage) {
  const code = String(res?.data?.code || res?.data?.status || "").toUpperCase();
  if (res?.status === 402 || code === "SUBSCRIPTION_REQUIRED") {
    if (res?.data?.pricingUrl) {
      state.billing = {
        ...(state.billing || { mode: "live" }),
        active: false,
        pricingUrl: res.data.pricingUrl
      };
      state.billingError = null;
      renderGlobalBillingBanner();
      renderTokensAndSetup();
    }
    showToast(
      res?.data?.reason ||
        res?.data?.error ||
        "Pro subscription required for live writes and rollbacks. Upgrade to Pro ($29/mo via Shopify App Pricing; 14-day free trial for eligible stores).",
      "warn"
    );
    return;
  }

  if (res?.status === 502 && (code === "PARTIAL_FAILURE" || res?.data?.partialFailure)) {
    const recoverySnapId = res?.data?.snapshotId || "";
    if (recoverySnapId) {
      state.selectedSnapshotId = recoverySnapId;
    }
    const recoveryHint = recoverySnapId
      ? ` Recovery snapshot ${recoverySnapId} was captured before mutation. Open the Snapshots tab to roll back.`
      : " Open the Snapshots tab to inspect recovery state.";
    showToast(
      `Partial failure (502): ${res?.data?.error || res?.data?.reason || "Mutation failed mid-batch"}.${recoveryHint}`,
      "err"
    );
    return;
  }

  if (res?.status === 409) {
    if (code === "STALE_PLAN_CONFLICT") {
      showToast(
        res?.data?.reason ||
          res?.data?.error ||
          "Store state changed since dry-run preview (409 conflict). Re-run preview before committing.",
        "warn"
      );
      return;
    }
    if (code === "ROLLBACK_CONFLICT") {
      const mismatches = Array.isArray(res?.data?.mismatches) ? res.data.mismatches : [];
      const mismatchSummary =
        mismatches.length > 0
          ? ` (${mismatches.length} mismatch(es): ${mismatches
              .slice(0, 2)
              .map((m) => `${m.field || "field"} expected ${formatFieldValue(m.field, m.expected)}, live ${formatFieldValue(m.field, m.actual)}`)
              .join("; ")})`
          : "";
      showToast(
        `${res?.data?.reason || res?.data?.error || "Store state changed since commit (409 rollback conflict)"}${mismatchSummary}`,
        "warn"
      );
      return;
    }
    showToast(res?.data?.reason || res?.data?.error || fallbackMessage, "warn");
    return;
  }

  showToast(res?.data?.reason || res?.data?.error || fallbackMessage, "err");
}

function renderAll(forcePolicyReset = false) {
  renderHeaderAndKpis();
  renderGlobalBillingBanner();
  renderPlans();
  renderSnapshots();
  renderPolicyForm(forcePolicyReset);
  renderTokensAndSetup();
}

async function refreshData(forcePolicyReset = false, { refreshBilling = false } = {}) {
  const billingUrl = refreshBilling ? "/api/billing?refresh=1" : "/api/billing";
  const [res, billingRes] = await Promise.all([
    apiRequest("GET", "/api/overview"),
    apiRequest("GET", billingUrl)
  ]);
  if (!res.ok) {
    showToast(res.data?.error || "Failed to load ShopFoil overview", "err");
    return;
  }
  state.overview = res.data;
  if (billingRes.ok && billingRes.data) {
    state.billing = billingRes.data;
    state.billingError = null;
  } else {
    state.billing = null;
    state.billingError =
      billingRes.data?.error || `Billing status check failed (HTTP ${billingRes.status})`;
  }

  if (state.overview.mode === "demo") {
    const cat = await apiRequest("GET", "/api/demo/catalog");
    if (cat.ok && Array.isArray(cat.data?.variants)) {
      state.catalogVariants = cat.data.variants;
    }
  }

  renderAll(forcePolicyReset);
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
    return [{ variantId: target.variantId, priceCents: nextPrice }];
  }

  const multiplier = scenario === "drop45" ? 0.55 : scenario === "drop15" ? 0.85 : 1.05;
  const picks = safe.length >= 2 ? safe.slice(0, 2) : variants.slice(0, 2);
  return picks.map((v) => ({
    variantId: v.variantId,
    priceCents: Math.max(100, Math.round(v.priceCents * multiplier))
  }));
}

function closeSimulatePopover() {
  const pop = document.getElementById("simulate-popover");
  const btn = document.getElementById("btn-simulate-menu");
  if (pop) {
    pop.classList.add("hidden");
  }
  if (btn) {
    btn.setAttribute("aria-expanded", "false");
  }
}

async function runDemoScenario(scenario) {
  closeSimulatePopover();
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
  state.selectedPlanId = res.data?.planId || null;
  syncFilterChips();
  switchTab("approvals");
  await refreshData();
}

function syncFilterChips() {
  document.querySelectorAll("[data-filter]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.filter === state.planFilter);
  });
}

function switchTab(tabName, { pushHistory = true } = {}) {
  if (!TAB_HEADER_META[tabName]) {
    return;
  }
  state.activeTab = tabName;

  if (pushHistory && window.history && typeof window.history.pushState === "function") {
    const targetPath = TAB_TO_PATH[tabName] || "/";
    const currentPath = window.location.pathname.replace(/\/+$/, "") || "/";
    if (currentPath !== targetPath) {
      try {
        window.history.pushState({ tab: tabName }, "", `${targetPath}${window.location.search || ""}`);
      } catch {
        // Ignore History API restrictions in sandboxed environments
      }
    }
  }

  const meta = TAB_HEADER_META[tabName];
  const titleEl = document.getElementById("page-title");
  const subEl = document.getElementById("page-subtitle");
  if (titleEl) {
    titleEl.textContent = meta.title;
  }
  if (subEl) {
    subEl.textContent = meta.subtitle;
  }

  document.querySelectorAll(".subnav-tab").forEach((btn) => {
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

function setLivePreviewError(message) {
  const banner = document.getElementById("live-preview-error");
  if (!banner) {
    return;
  }
  if (!message) {
    banner.textContent = "";
    banner.classList.add("hidden");
    return;
  }
  banner.textContent = message;
  banner.classList.remove("hidden");
}

function syncLivePreviewOperationFields() {
  const op = document.getElementById("preview-operation-select")?.value || "price_update";
  const priceWrap = document.getElementById("preview-fields-price");
  const discountWrap = document.getElementById("preview-fields-discount");
  if (priceWrap) {
    priceWrap.classList.toggle("hidden", op !== "price_update");
  }
  if (discountWrap) {
    discountWrap.classList.toggle("hidden", op !== "discount_plan");
  }
}

function syncLivePreviewManualGidVisibility() {
  const select = document.getElementById("preview-variant-select");
  const manualWrap = document.getElementById("preview-manual-gid-wrap");
  if (!select || !manualWrap) {
    return;
  }
  manualWrap.classList.toggle("hidden", select.value !== "__manual__");
}

function normalizeSampleVariants(data) {
  if (!data || typeof data !== "object") {
    return [];
  }
  const out = [];
  if (Array.isArray(data.variants)) {
    for (const v of data.variants) {
      const id = v?.variantId || v?.id || "";
      if (!id) {
        continue;
      }
      const label = v?.label || [v?.productTitle, v?.title].filter(Boolean).join(" / ") || v?.sku || id;
      const priceCents =
        typeof v?.priceCents === "number" && Number.isFinite(v.priceCents)
          ? v.priceCents
          : typeof v?.price === "string" || typeof v?.price === "number"
            ? Math.round(Number(v.price) * 100)
            : null;
      out.push({ variantId: String(id), label: String(label), sku: v?.sku ? String(v.sku) : "", priceCents });
    }
    return out;
  }
  if (Array.isArray(data.products)) {
    for (const p of data.products) {
      const variants = Array.isArray(p?.variants) ? p.variants : [];
      for (const v of variants) {
        const id = v?.variantId || v?.id || "";
        if (!id) {
          continue;
        }
        const label = v?.label || [p?.title, v?.title].filter(Boolean).join(" / ") || v?.sku || id;
        const priceCents =
          typeof v?.priceCents === "number" && Number.isFinite(v.priceCents)
            ? v.priceCents
            : typeof v?.price === "string" || typeof v?.price === "number"
              ? Math.round(Number(v.price) * 100)
              : null;
        out.push({ variantId: String(id), label: String(label), sku: v?.sku ? String(v.sku) : "", priceCents });
      }
    }
  }
  return out;
}

function populatePreviewVariantSelect(variants, helpText = "") {
  const select = document.getElementById("preview-variant-select");
  const helpEl = document.getElementById("preview-variant-help");
  const priceInput = document.getElementById("preview-target-price");
  if (!select) {
    return;
  }
  const previousValue = select.value;
  select.innerHTML = "";
  for (const v of variants) {
    const opt = document.createElement("option");
    opt.value = v.variantId;
    const priceSuffix =
      typeof v.priceCents === "number" && Number.isFinite(v.priceCents)
        ? ` (${(v.priceCents / 100).toFixed(2)})`
        : "";
    const skuSuffix = v.sku ? ` [${v.sku}]` : "";
    opt.textContent = `${v.label}${skuSuffix}${priceSuffix}`;
    if (typeof v.priceCents === "number" && Number.isFinite(v.priceCents)) {
      opt.dataset.priceCents = String(v.priceCents);
    }
    select.appendChild(opt);
  }
  const manualOpt = document.createElement("option");
  manualOpt.value = "__manual__";
  manualOpt.textContent = "Enter Variant GID manually...";
  select.appendChild(manualOpt);

  if (variants.some((v) => v.variantId === previousValue)) {
    select.value = previousValue;
  } else if (variants.length > 0) {
    select.value = variants[0].variantId;
    if (priceInput && !priceInput.value && typeof variants[0].priceCents === "number") {
      priceInput.value = (variants[0].priceCents / 100).toFixed(2);
    }
  } else {
    select.value = "__manual__";
  }

  if (helpEl && helpText) {
    helpEl.textContent = helpText;
  }
  syncLivePreviewManualGidVisibility();
}

async function openLivePreviewModal() {
  const modal = document.getElementById("live-preview-modal");
  if (!modal) {
    return;
  }
  setLivePreviewError("");
  syncLivePreviewOperationFields();
  modal.classList.remove("hidden");

  populatePreviewVariantSelect(
    state.catalogVariants || [],
    "Loading store variants from GET /api/catalog/sample..."
  );

  const sampleRes = await apiRequest("GET", "/api/catalog/sample");
  if (sampleRes.ok && sampleRes.data) {
    const sampleVariants = normalizeSampleVariants(sampleRes.data);
    if (sampleVariants.length > 0) {
      populatePreviewVariantSelect(
        sampleVariants,
        `Loaded ${sampleVariants.length} variant(s) from store catalog. Choose manual entry to paste any ProductVariant GID.`
      );
      return;
    }
  }

  if (Array.isArray(state.catalogVariants) && state.catalogVariants.length > 0) {
    populatePreviewVariantSelect(
      state.catalogVariants,
      "Loaded sandbox catalog variants. Choose manual entry to paste any ProductVariant GID."
    );
    return;
  }

  populatePreviewVariantSelect(
    [],
    "No sample variants returned. Enter a Shopify ProductVariant GID manually below."
  );
}

function closeLivePreviewModal() {
  const modal = document.getElementById("live-preview-modal");
  if (modal) {
    modal.classList.add("hidden");
  }
  setLivePreviewError("");
}

async function submitLivePreviewForm() {
  const op = document.getElementById("preview-operation-select")?.value || "price_update";
  const submitBtn = document.getElementById("btn-preview-submit");
  setLivePreviewError("");

  let payload;
  if (op === "price_update") {
    const selectVal = document.getElementById("preview-variant-select")?.value || "__manual__";
    const manualVal = document.getElementById("preview-variant-gid")?.value?.trim() || "";
    const variantId = selectVal === "__manual__" ? manualVal : selectVal;
    if (!variantId) {
      setLivePreviewError("Select a store variant or enter a valid ProductVariant GID.");
      return;
    }
    const rawPrice = document.getElementById("preview-target-price")?.value;
    const priceNum = Number(rawPrice);
    if (rawPrice === "" || rawPrice === undefined || !Number.isFinite(priceNum) || priceNum < 0) {
      setLivePreviewError("Enter a valid non-negative target price in store currency.");
      return;
    }
    const priceCents = Math.round(priceNum * 100);
    payload = {
      operation: "price_update",
      inputs: [{ variantId, priceCents }]
    };
  } else {
    const code = document.getElementById("preview-discount-code")?.value?.trim() || "";
    const title = document.getElementById("preview-discount-title")?.value?.trim() || "";
    const rawPct = document.getElementById("preview-discount-pct")?.value;
    const percentage = Number(rawPct);
    if (!code) {
      setLivePreviewError("Enter a discount code (for example SPRING15).");
      return;
    }
    if (rawPct === "" || rawPct === undefined || !Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
      setLivePreviewError("Enter a valid discount percentage between 0 and 100.");
      return;
    }
    const entry = { code, percentage };
    if (title) {
      entry.title = title;
    }
    payload = {
      operation: "discount_plan",
      inputs: [entry]
    };
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = "Running preview...";
  }
  try {
    const res = await apiRequest("POST", "/api/plans/preview", payload);
    if (!res.ok) {
      setLivePreviewError(
        res.data?.error || res.data?.reason || `Dry-run preview failed (HTTP ${res.status})`
      );
      return;
    }
    const planId = res.data?.planId || res.data?.plan_id || null;
    const status = res.data?.status || res.data?.decision || "PLANNED";
    const toastKind = status === "DENIED" ? "err" : status === "PENDING_APPROVAL" ? "warn" : "ok";

    closeLivePreviewModal();
    state.planFilter = "ALL";
    state.planSearch = "";
    const searchInput = document.getElementById("plan-search-input");
    if (searchInput) {
      searchInput.value = "";
    }
    state.selectedPlanId = planId;
    syncFilterChips();
    switchTab("approvals");
    await refreshData();
    showToast(`Dry-run preview complete: ${status}${planId ? ` (${planId})` : ""}`, toastKind);
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "Run dry-run preview";
    }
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

async function savePolicyForm() {
  const form = document.getElementById("policy-form");
  if (!form) {
    return;
  }
  const patch = readPolicyFormPatch(form);
  const res = await apiRequest("PUT", "/api/policy", patch);
  if (res.ok) {
    showToast("Saved store guardrails", "ok");
    await refreshData(true);
  } else {
    showToast(res.data?.error || "Failed to save policy", "err");
  }
}

async function executeRollbackRequest(snapshotId, { force = false } = {}) {
  const res = await apiRequest(
    "POST",
    `/api/snapshots/${encodeURIComponent(snapshotId)}/rollback`,
    force ? { force: true } : {}
  );
  if (res.ok) {
    delete state.rollbackConflicts[snapshotId];
    closeRollbackConflictModal();
    const verified = res.data?.verified !== false;
    showToast(
      verified
        ? `Rolled back ${snapshotId} and verified pre-write state restored`
        : `Rollback executed for ${snapshotId}, but post-rollback verification found mismatches`,
      verified ? "ok" : "warn"
    );
    await refreshData();
    return;
  }

  handleWriteActionError(res, "Rollback failed");
  const code = String(res?.data?.code || res?.data?.status || "").toUpperCase();
  if (res.status === 409 && code === "ROLLBACK_CONFLICT") {
    const mismatches = Array.isArray(res?.data?.mismatches) ? res.data.mismatches : [];
    const reason =
      res?.data?.reason ||
      res?.data?.error ||
      "Live Shopify state changed since commit; review mismatches before forcing rollback.";
    state.rollbackConflicts[snapshotId] = { reason, mismatches };
    state.selectedSnapshotId = snapshotId;
    openRollbackConflictModal(snapshotId, reason, mismatches);
  }
  if (res.status === 403 || res.status === 409 || res.status === 502) {
    await refreshData();
  }
}

async function handleActionClick(target) {
  const action = target.dataset.action;
  if (!action) {
    return;
  }

  if (action === "toggle-plan") {
    const planId = target.dataset.planId;
    state.selectedPlanId = state.selectedPlanId === planId ? "" : planId;
    renderPlans();
    return;
  }

  if (action === "inspect-recovery-snapshot") {
    const snapshotId = target.dataset.snapshotId;
    if (snapshotId) {
      state.selectedSnapshotId = snapshotId;
      switchTab("snapshots");
      renderSnapshots();
    }
    return;
  }

  if (action === "open-rollback-conflict") {
    const snapshotId = target.dataset.snapshotId;
    const conflict = snapshotId ? state.rollbackConflicts[snapshotId] : null;
    if (snapshotId && conflict) {
      openRollbackConflictModal(snapshotId, conflict.reason, conflict.mismatches);
    }
    return;
  }

  if (action === "approve-plan") {
    const planId = target.dataset.planId;
    target.disabled = true;
    try {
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
        handleWriteActionError(res, "Approval failed");
        if (res.status === 403 || res.status === 409 || res.status === 502) {
          await refreshData();
        }
      }
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (action === "commit-plan") {
    const planId = target.dataset.planId;
    target.disabled = true;
    try {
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
        handleWriteActionError(res, "Commit blocked");
        await refreshData();
      }
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (action === "reject-plan") {
    const planId = target.dataset.planId;
    target.disabled = true;
    try {
      const res = await apiRequest("POST", `/api/plans/${encodeURIComponent(planId)}/reject`, {
        reason: "Rejected by merchant in Shopify Admin"
      });
      if (res.ok) {
        showToast(`Rejected plan ${planId}`, "ok");
        await refreshData();
      } else {
        showToast(res.data?.error || "Reject failed", "err");
      }
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (action === "rollback-snapshot") {
    const snapshotId = target.dataset.snapshotId;
    target.disabled = true;
    try {
      await executeRollbackRequest(snapshotId, { force: false });
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (action === "verify-receipt") {
    const receiptId = target.dataset.receiptId;
    const snapshotId = target.dataset.snapshotId;
    target.disabled = true;
    try {
      const res = await apiRequest("POST", "/api/receipts/verify", { receiptId });
      if (res.ok && res.data?.valid) {
        const msg = `Valid Ed25519 signature (payloadHashMatches=${String(res.data.payloadHashMatches)}, signatureValid=${String(res.data.signatureValid)})`;
        state.inlineVerifyResults[receiptId] = { valid: true, message: msg };
        if (snapshotId) {
          state.selectedSnapshotId = snapshotId;
        }
        renderSnapshots();
        showToast(`Receipt ${receiptId} signature verified`, "ok");
      } else {
        const msg = `Invalid receipt signature: ${res.data?.reason || res.data?.error || "verification failed"}`;
        state.inlineVerifyResults[receiptId] = { valid: false, message: msg };
        if (snapshotId) {
          state.selectedSnapshotId = snapshotId;
        }
        renderSnapshots();
        showToast(msg, "err");
      }
    } finally {
      target.disabled = false;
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

  if (action === "open-pricing") {
    openShopifyPricing();
    return;
  }

  if (action === "retry-billing") {
    target.disabled = true;
    try {
      await refreshData(false, { refreshBilling: true });
      if (!state.billingError) {
        showToast("Updated Shopify App Pricing status", "ok");
      }
    } finally {
      target.disabled = false;
    }
    return;
  }

  if (action === "revoke-token") {
    const tokenId = target.dataset.tokenId;
    target.disabled = true;
    try {
      const res = await apiRequest("DELETE", `/api/tokens/${encodeURIComponent(tokenId)}`);
      if (res.ok) {
        showToast("Revoked API token", "ok");
        await refreshData();
      } else {
        showToast(res.data?.error || "Failed to revoke token", "err");
      }
    } finally {
      target.disabled = false;
    }
  }
}

function bindEvents() {
  document.querySelectorAll(".subnav-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  document.querySelectorAll("[data-nav-tab]").forEach((link) => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      switchTab(link.dataset.navTab);
    });
  });

  document.getElementById("btn-manage-billing")?.addEventListener("click", openShopifyPricing);

  window.addEventListener("popstate", () => {
    switchTab(pathToTab(window.location.pathname, window.location.hash), { pushHistory: false });
  });

  document.addEventListener("shopify:navigate", (e) => {
    const rawHref =
      e?.target?.getAttribute?.("href") ||
      e?.detail?.url ||
      e?.detail?.href ||
      window.location.pathname;
    let navPath = window.location.pathname;
    let navHash = window.location.hash;
    try {
      const parsed = new URL(String(rawHref), window.location.origin);
      navPath = parsed.pathname;
      navHash = parsed.hash;
    } catch {
      navPath = String(rawHref || "/");
    }
    switchTab(pathToTab(navPath, navHash));
  });

  document.getElementById("btn-refresh")?.addEventListener("click", () => {
    refreshData().then(() => showToast("Refreshed ledger state", "ok"));
  });

  document.getElementById("btn-new-preview")?.addEventListener("click", () => {
    openLivePreviewModal();
  });

  document.getElementById("preview-operation-select")?.addEventListener("change", () => {
    setLivePreviewError("");
    syncLivePreviewOperationFields();
  });

  document.getElementById("preview-variant-select")?.addEventListener("change", (e) => {
    syncLivePreviewManualGidVisibility();
    const opt = e.currentTarget.selectedOptions?.[0];
    const priceInput = document.getElementById("preview-target-price");
    if (opt?.dataset?.priceCents && priceInput) {
      priceInput.value = (Number(opt.dataset.priceCents) / 100).toFixed(2);
    }
  });

  document.getElementById("live-preview-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    await submitLivePreviewForm();
  });

  const simBtn = document.getElementById("btn-simulate-menu");
  const simPop = document.getElementById("simulate-popover");
  simBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const isHidden = simPop?.classList.contains("hidden");
    if (simPop) {
      simPop.classList.toggle("hidden", !isHidden);
      simBtn.setAttribute("aria-expanded", isHidden ? "true" : "false");
    }
  });

  document.getElementById("btn-toggle-drift")?.addEventListener("click", async () => {
    const res = await apiRequest("POST", "/api/demo/simulate-drift", {});
    if (res.ok) {
      const enabled = Boolean(res.data?.driftEnabled);
      showToast(
        enabled
          ? "Read-back drift fault enabled: next committed price update will trigger drift detection"
          : "Read-back drift fault disabled: read-back restored to normal",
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

  document.getElementById("plan-search-input")?.addEventListener("input", (e) => {
    state.planSearch = e.currentTarget.value || "";
    renderPlans();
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

  const policyForm = document.getElementById("policy-form");
  policyForm?.addEventListener("input", updateSaveBarVisibility);
  policyForm?.addEventListener("change", updateSaveBarVisibility);
  policyForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    await savePolicyForm();
  });

  document.getElementById("btn-savebar-save")?.addEventListener("click", () => {
    savePolicyForm();
  });

  document.getElementById("btn-savebar-discard")?.addEventListener("click", () => {
    populatePolicyForm(state.overview?.policy || DEFAULT_POLICY_FALLBACK);
    showToast("Discarded unsaved policy changes", "ok");
  });

  document.getElementById("btn-policy-defaults")?.addEventListener("click", async () => {
    const res = await apiRequest("PUT", "/api/policy", DEFAULT_POLICY_FALLBACK);
    if (res.ok) {
      showToast("Reset store guardrails to defaults", "ok");
      await refreshData(true);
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

  // Delegated actions for tables, rows, popovers, and modal
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#simulate-menu-wrap")) {
      closeSimulatePopover();
    }

    const actionBtn = e.target.closest("[data-action]");
    if (actionBtn) {
      e.stopPropagation();
      handleActionClick(actionBtn);
      return;
    }

    const planRow = e.target.closest("[data-select-plan]");
    if (planRow) {
      const id = planRow.dataset.selectPlan;
      state.selectedPlanId = state.selectedPlanId === id ? "" : id;
      renderPlans();
      return;
    }

    const snapRow = e.target.closest("[data-select-snapshot]");
    if (snapRow) {
      const id = snapRow.dataset.selectSnapshot;
      state.selectedSnapshotId = state.selectedSnapshotId === id ? "" : id;
      renderSnapshots();
      return;
    }

    if (e.target.closest("[data-close-modal='true']")) {
      closeReceiptModal();
      return;
    }

    if (e.target.closest("[data-close-rollback-modal='true']")) {
      closeRollbackConflictModal();
      return;
    }

    if (e.target.closest("[data-close-preview-modal='true']")) {
      closeLivePreviewModal();
    }
  });

  document.getElementById("btn-modal-close")?.addEventListener("click", closeReceiptModal);
  document.getElementById("btn-rollback-modal-close")?.addEventListener("click", closeRollbackConflictModal);
  document.getElementById("btn-rollback-modal-cancel")?.addEventListener("click", closeRollbackConflictModal);
  document.getElementById("btn-preview-modal-close")?.addEventListener("click", closeLivePreviewModal);
  document.getElementById("btn-preview-modal-cancel")?.addEventListener("click", closeLivePreviewModal);
  document.getElementById("btn-rollback-modal-force")?.addEventListener("click", async (e) => {
    const modalState = state.rollbackConflictModal;
    if (!modalState?.snapshotId) {
      return;
    }
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await executeRollbackRequest(modalState.snapshotId, { force: true });
    } finally {
      btn.disabled = false;
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeReceiptModal();
      closeRollbackConflictModal();
      closeLivePreviewModal();
      closeSimulatePopover();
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
      banner.textContent = `Valid Ed25519 signature (payloadHashMatches=${String(res.data.payloadHashMatches)}, signatureValid=${String(res.data.signatureValid)})`;
      banner.className = "p-banner p-banner-success";
    } else {
      banner.textContent = `Invalid signature: ${res.data?.reason || res.data?.error || "verification failed"}`;
      banner.className = "p-banner p-banner-critical";
    }
  });
}

bindEvents();
switchTab(pathToTab(window.location.pathname, window.location.hash), { pushHistory: false });
refreshData(true);
