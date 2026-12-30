import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const MCP_PKG_DIR = path.join(REPO_ROOT, "packages", "mcp-server");

function runCommand(cmd, args, options = {}) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options
  });
}

function createStandaloneStdioClient(binPath, cwd) {
  const child = spawn(process.execPath, [binPath, "--demo"], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"]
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
          `Standalone MCP child exited early with code ${code}. stderr: ${stderrChunks.join("")}`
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
      ...(params !== undefined ? { params } : {})
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (id=${id})`));
      }, 15000);
      pending.set(id, {
        resolve(msg) {
          clearTimeout(timer);
          resolve(msg);
        },
        reject(err) {
          clearTimeout(timer);
          reject(err);
        }
      });
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  function sendNotification(method, params = undefined) {
    const payload = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {})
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
    }
  };
}

test("server.json and packages/mcp-server/package.json satisfy 2025-12-11 registry invariants", () => {
  const serverJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "server.json"), "utf8"));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(MCP_PKG_DIR, "package.json"), "utf8"));

  assert.equal(
    serverJson.$schema,
    "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"
  );
  assert.equal(serverJson.name, "io.github.Yatsuiii/shopfoil-mcp");
  assert.equal(pkgJson.mcpName, serverJson.name);
  assert.equal(pkgJson.name, "shopfoil-mcp");
  assert.ok(
    serverJson.description.length >= 1 && serverJson.description.length <= 100,
    `server.json description must be <= 100 chars, got ${serverJson.description.length}`
  );
  assert.equal(serverJson.title, "ShopFoil");
  assert.equal(serverJson.version, pkgJson.version);

  const npmPkg = serverJson.packages[0];
  assert.equal(npmPkg.registryType, "npm");
  assert.equal(npmPkg.registryBaseUrl, "https://registry.npmjs.org");
  assert.equal(npmPkg.identifier, pkgJson.name);
  assert.equal(npmPkg.version, pkgJson.version);
  assert.equal(npmPkg.runtimeHint, "npx");
  assert.equal(npmPkg.transport.type, "stdio");
});

test("packed npm tarball runs standalone outside the monorepo in --demo mode", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shopfoil-mcp-pack-"));
  const extractDir = path.join(tmpDir, "unpacked");
  fs.mkdirSync(extractDir, { recursive: true });

  try {
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    const packOutput = runCommand(
      npmBin,
      ["pack", "--pack-destination", tmpDir, "--json"],
      {
        cwd: MCP_PKG_DIR,
        shell: process.platform === "win32"
      }
    );

    const packInfo = JSON.parse(packOutput);
    assert.ok(Array.isArray(packInfo) && packInfo.length === 1, "Expected npm pack JSON entry");
    const tarballName = packInfo[0].filename;
    const tarballPath = path.join(tmpDir, tarballName);
    assert.ok(fs.existsSync(tarballPath), `Missing tarball at ${tarballPath}`);

    const packedPaths = new Set(packInfo[0].files.map((entry) => entry.path));
    assert.ok(packedPaths.has("bin/shopfoil-mcp.mjs"), "Tarball missing bin/shopfoil-mcp.mjs");
    assert.ok(packedPaths.has("vendor/core/index.mjs"), "Tarball missing vendor/core/index.mjs");
    assert.ok(
      packedPaths.has("vendor/shopify-graphql/index.mjs"),
      "Tarball missing vendor/shopify-graphql/index.mjs"
    );
    assert.ok(packedPaths.has("LICENSE"), "Tarball missing LICENSE");

    // Verify postpack cleaned up staged vendor/ and LICENSE in the monorepo
    assert.equal(
      fs.existsSync(path.join(MCP_PKG_DIR, "vendor")),
      false,
      "Expected postpack to remove packages/mcp-server/vendor"
    );
    assert.equal(
      fs.existsSync(path.join(MCP_PKG_DIR, "LICENSE")),
      false,
      "Expected postpack to remove staged packages/mcp-server/LICENSE"
    );

    // Extract tarball outside the monorepo
    runCommand("tar", ["-xzf", tarballPath, "-C", extractDir]);

    const extractedPkgDir = path.join(extractDir, "package");
    const extractedBin = path.join(extractedPkgDir, "bin", "shopfoil-mcp.mjs");
    assert.ok(fs.existsSync(extractedBin), `Missing extracted bin at ${extractedBin}`);

    const client = createStandaloneStdioClient(extractedBin, extractDir);
    try {
      const initResp = await client.sendRequest("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "standalone-pack-test", version: "1.0.0" }
      });
      assert.equal(initResp.error, undefined);
      assert.equal(initResp.result.serverInfo.name, "shopfoil-mcp");

      client.sendNotification("notifications/initialized");

      const listResp = await client.sendRequest("tools/list");
      assert.equal(listResp.error, undefined);
      assert.equal(listResp.result.tools.length, 9);

      const policyCall = await client.callTool("shopfoil_get_policy", {});
      assert.equal(
        policyCall.result.isError,
        false,
        `shopfoil_get_policy failed: ${JSON.stringify(policyCall.parsed)}`
      );
      assert.equal(policyCall.parsed.policy.maxPriceDropPct, 20);
      assert.equal(policyCall.parsed.policy.minPriceCents, 100);

      const previewCall = await client.callTool("shopfoil_preview_price_update", {
        updates: [
          {
            variant_id: "gid://shopify/ProductVariant/10011",
            price_cents: 10290
          }
        ],
        reason: "Standalone tarball smoke test (+5% price update)"
      });
      assert.equal(
        previewCall.result.isError,
        false,
        `shopfoil_preview_price_update failed: ${JSON.stringify(previewCall.parsed)}`
      );
      assert.equal(previewCall.parsed.decision, "ALLOW");
      assert.ok(previewCall.parsed.plan_id);

      const commitCall = await client.callTool("shopfoil_commit_plan", {
        plan_id: previewCall.parsed.plan_id
      });
      assert.equal(
        commitCall.result.isError,
        false,
        `shopfoil_commit_plan failed: ${JSON.stringify(commitCall.parsed)}`
      );
      assert.equal(commitCall.parsed.committed, true);
      assert.equal(commitCall.parsed.verified, true);
      assert.ok(commitCall.parsed.snapshot_id);
      assert.ok(commitCall.parsed.receipt_id);

      const stderrText = client.getStderr();
      assert.doesNotMatch(stderrText, /ERR_MODULE_NOT_FOUND/);

      for (const line of client.getRawStdoutLines()) {
        const parsedLine = JSON.parse(line);
        assert.equal(parsedLine.jsonrpc, "2.0");
      }
    } finally {
      await client.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
