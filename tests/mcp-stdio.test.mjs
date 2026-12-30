import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MCP_BIN = path.join(REPO_ROOT, "packages", "mcp-server", "bin", "shopfoil-mcp.mjs");

const EXPECTED_TOOLS = [
  "shopfoil_get_policy",
  "shopfoil_preview_price_update",
  "shopfoil_preview_catalog_patch",
  "shopfoil_preview_discount_plan",
  "shopfoil_preview_content_patch",
  "shopfoil_commit_plan",
  "shopfoil_rollback_snapshot",
  "shopfoil_verify_receipt",
  "shopfoil_list_audit_trail",
];

function runCli(args) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [MCP_BIN, ...args],
      { cwd: REPO_ROOT, timeout: 10000 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(error);
          return;
        }
        resolve({
          exitCode: error ? error.code : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      }
    );
  });
}

function createStdioMcpClient(extraArgs = ["--demo"]) {
  const child = spawn(process.execPath, [MCP_BIN, ...extraArgs], {
    cwd: REPO_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rawStdoutLines = [];
  const stderrChunks = [];
  const pending = new Map();
  let stdoutBuffer = "";
  let nextId = 1;

  child.stderr.on("data", (chunk) => {
    stderrChunks.push(chunk.toString("utf8"));
  });

  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString("utf8");
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim().length === 0) {
        continue;
      }
      rawStdoutLines.push(line);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        for (const { reject } of pending.values()) {
          reject(new Error(`Non-JSON line emitted on stdout: ${line} (${err.message})`));
        }
        pending.clear();
        return;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        entry.resolve(msg);
      }
    }
  });

  child.on("exit", (code) => {
    for (const { reject } of pending.values()) {
      reject(
        new Error(
          `MCP child process exited early with code ${code}. stderr: ${stderrChunks.join("")}`
        )
      );
    }
    pending.clear();
  });

  function sendRequest(method, params = undefined) {
    const id = nextId;
    nextId += 1;
    const payload = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for MCP response to ${method} (id=${id})`));
      }, 10000);
      pending.set(id, {
        resolve(msg) {
          clearTimeout(timer);
          resolve(msg);
        },
        reject(err) {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  function sendNotification(method, params = undefined) {
    const payload = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    };
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async function callTool(name, args = {}) {
    const resp = await sendRequest("tools/call", { name, arguments: args });
    assert.equal(resp.jsonrpc, "2.0");
    assert.equal(resp.error, undefined, `JSON-RPC error calling ${name}: ${JSON.stringify(resp.error)}`);
    const result = resp.result;
    assert.ok(result, `Missing result for tool ${name}`);
    const parsed =
      result.structuredContent ??
      (result.content?.[0]?.text ? JSON.parse(result.content[0].text) : null);
    return { result, parsed };
  }

  async function close() {
    if (!child.killed && child.exitCode === null) {
      child.stdin.end();
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  return {
    sendRequest,
    sendNotification,
    callTool,
    close,
    getRawStdoutLines() {
      return [...rawStdoutLines];
    },
    getStderr() {
      return stderrChunks.join("");
    },
  };
}

test("CLI --version and --setup claude-code flags work cleanly", async () => {
  const versionRes = await runCli(["--version"]);
  assert.equal(versionRes.exitCode, 0);
  assert.match(versionRes.stdout.trim(), /^shopfoil-mcp \d+\.\d+\.\d+$/);

  const setupRes = await runCli(["--setup", "claude-code"]);
  assert.equal(setupRes.exitCode, 0);
  assert.match(setupRes.stdout, /== Claude Code ==/);
  assert.match(setupRes.stdout, /claude mcp add shopfoil/);
  assert.match(setupRes.stdout, /"mcpServers"/);
  assert.match(setupRes.stdout, /No files were modified/);
});

test("real stdio MCP server --demo executes full plan-first lifecycle with zero stdout noise", async () => {
  const client = createStdioMcpClient(["--demo"]);

  try {
    // 1. initialize -> notifications/initialized -> ping
    const initResp = await client.sendRequest("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "shopfoil-test-client", version: "1.0.0" },
    });
    assert.equal(initResp.jsonrpc, "2.0");
    assert.equal(initResp.error, undefined);
    assert.equal(initResp.result.serverInfo.name, "shopfoil-mcp");
    assert.ok(initResp.result.capabilities?.tools);

    client.sendNotification("notifications/initialized");

    const pingResp = await client.sendRequest("ping");
    assert.equal(pingResp.error, undefined);
    assert.deepEqual(pingResp.result, {});

    // 2. tools/list asserts all 9 tools
    const listResp = await client.sendRequest("tools/list");
    assert.equal(listResp.error, undefined);
    const toolNames = listResp.result.tools.map((t) => t.name);
    assert.equal(toolNames.length, 9);
    assert.deepEqual(toolNames, EXPECTED_TOOLS);

    // 3. shopfoil_get_policy
    const policyCall = await client.callTool("shopfoil_get_policy", {});
    assert.equal(policyCall.result.isError, false);
    assert.equal(policyCall.parsed.policy.maxPriceDropPct, 20);
    assert.equal(policyCall.parsed.policy.minPriceCents, 100);

    // 4. shopfoil_preview_price_update for -45% DENY (9800 -> 5390 cents)
    const denyPreview = await client.callTool("shopfoil_preview_price_update", {
      updates: [
        {
          variant_id: "gid://shopify/ProductVariant/10011",
          price_cents: 5390,
        },
      ],
      reason: "Test -45% drop blocked by guardrail",
    });
    assert.equal(
      denyPreview.result.isError,
      false,
      `Preview failed: ${JSON.stringify(denyPreview.parsed)}`
    );
    assert.equal(denyPreview.parsed.decision, "DENY");
    assert.equal(denyPreview.parsed.status, "DENIED");
    assert.ok(denyPreview.parsed.plan_id);

    // 5. shopfoil_commit_plan refuses DENIED plan with 0 writes
    const denyCommit = await client.callTool("shopfoil_commit_plan", {
      plan_id: denyPreview.parsed.plan_id,
    });
    assert.equal(denyCommit.result.isError, false);
    assert.equal(denyCommit.parsed.committed, false);
    assert.equal(denyCommit.parsed.status, "DENIED");
    assert.equal(denyCommit.parsed.graphql_writes_executed, 0);

    // 6. shopfoil_preview_price_update for safe +5% ALLOW (9800 -> 10290 cents)
    const allowPreview = await client.callTool("shopfoil_preview_price_update", {
      updates: [
        {
          variant_id: "gid://shopify/ProductVariant/10011",
          price_cents: 10290,
        },
      ],
      reason: "Safe +5% price adjustment",
    });
    assert.equal(
      allowPreview.result.isError,
      false,
      `Allow preview failed: ${JSON.stringify(allowPreview.parsed)}`
    );
    assert.equal(allowPreview.parsed.decision, "ALLOW");
    assert.equal(allowPreview.parsed.status, "PLANNED");
    assert.ok(allowPreview.parsed.plan_id);

    // 7. shopfoil_commit_plan commits allowed plan and verifies read-back
    const allowCommit = await client.callTool("shopfoil_commit_plan", {
      plan_id: allowPreview.parsed.plan_id,
    });
    assert.equal(allowCommit.result.isError, false);
    assert.equal(allowCommit.parsed.committed, true);
    assert.equal(allowCommit.parsed.verified, true);
    assert.ok(allowCommit.parsed.snapshot_id);
    assert.ok(allowCommit.parsed.receipt_id);
    assert.ok(allowCommit.parsed.receipt);

    // 8. shopfoil_verify_receipt validates signed Ed25519 receipt
    const verifyCall = await client.callTool("shopfoil_verify_receipt", {
      receipt: allowCommit.parsed.receipt,
    });
    assert.equal(verifyCall.result.isError, false);
    assert.equal(verifyCall.parsed.valid, true);
    assert.equal(verifyCall.parsed.signature_valid, true);
    assert.equal(verifyCall.parsed.payload_hash_matches, true);

    // 9. shopfoil_rollback_snapshot restores original price and verifies
    const rollbackCall = await client.callTool("shopfoil_rollback_snapshot", {
      snapshot_id: allowCommit.parsed.snapshot_id,
    });
    assert.equal(
      rollbackCall.result.isError,
      false,
      `Rollback failed: ${JSON.stringify(rollbackCall.parsed)}`
    );
    assert.equal(rollbackCall.parsed.rolled_back, true);
    assert.equal(rollbackCall.parsed.verified, true);
    assert.ok(rollbackCall.parsed.receipt_id);

    // 10. shopfoil_list_audit_trail shows plans, snapshot, and both receipts
    const auditCall = await client.callTool("shopfoil_list_audit_trail", {
      kind: "all",
      limit: 20,
    });
    assert.equal(auditCall.result.isError, false);
    assert.equal(auditCall.parsed.counts.plans, 2);
    assert.equal(auditCall.parsed.counts.snapshots, 1);
    assert.equal(auditCall.parsed.counts.receipts, 2);

    // 11. Assert ZERO non-JSON noise ever appeared on stdout
    const stdoutLines = client.getRawStdoutLines();
    assert.ok(stdoutLines.length >= 10, "Expected JSON-RPC responses on stdout");
    for (const line of stdoutLines) {
      const obj = JSON.parse(line);
      assert.equal(obj.jsonrpc, "2.0", `Non-JSON-RPC stdout line: ${line}`);
    }
  } finally {
    await client.close();
  }
});
