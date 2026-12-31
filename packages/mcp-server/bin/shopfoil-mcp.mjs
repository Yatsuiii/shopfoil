#!/usr/bin/env node
import {
  SERVER_INFO,
  createMcpHandler,
  startStdioServer
} from "../src/protocol.mjs";
import {
  VALID_TARGETS,
  formatSetupOutput,
  writeClientConfig
} from "../src/setup.mjs";
import {
  createLocalBackend,
  createRemoteBackend
} from "../src/tools.mjs";

function printHelp() {
  const text = [
    "shopfoil-mcp - Plan-first Shopify Admin MCP server",
    "",
    "Usage:",
    "  shopfoil-mcp [options]",
    "  shopfoil-mcp --demo [--shop <domain>] [--fault <mode>] [--persist <file>]",
    "  shopfoil-mcp --setup [claude-code|cursor|claude-desktop|all] [--demo] [--write]",
    "",
    "Options:",
    "  --demo                    Run in-process with the Shopify 2026-10 mock simulator (18 SKUs).",
    "  --shop <domain>           Override the default Shopify store domain.",
    "  --fault <mode>            Demo simulator fault mode (silent_price_drift, partial_user_error, throttle_once).",
    "  --persist <path>          Persist local demo store state to a JSON file.",
    "  --url <url>               ShopFoil Admin backend base URL (or set SHOPFOIL_URL).",
    "  --token <token>           ShopFoil API bearer token (or set SHOPFOIL_TOKEN).",
    "  --setup [target]          Print copy-paste MCP client config snippets without editing files.",
    "  --write                   With --setup <target>, explicitly write the MCP config JSON file.",
    "  --config-path <path>      Override target file path when using --setup --write.",
    "  -v, --version             Print version and exit.",
    "  -h, --help                Print this help text and exit.",
    "",
    "Environment:",
    "  SHOPFOIL_URL              Remote ShopFoil backend URL (https:// required except localhost).",
    "  SHOPFOIL_TOKEN            Bearer API token created in ShopFoil Admin.",
    "  SHOPFOIL_SHOP             Optional default Shopify store domain.",
    "  SHOPFOIL_TIMEOUT_MS       Remote API request timeout in ms (default 30000).",
    "  SHOPFOIL_ALLOW_INSECURE_HTTP  Set to true to allow non-localhost http:// in dev only."
  ].join("\n");

  process.stdout.write(`${text}\n`);
}

function parseArgs(argv) {
  const parsed = {
    demo: false,
    setup: false,
    setupTarget: "all",
    write: false,
    configPath: undefined,
    shop: process.env.SHOPFOIL_SHOP || undefined,
    fault: undefined,
    persist: undefined,
    url: process.env.SHOPFOIL_URL || undefined,
    token: process.env.SHOPFOIL_TOKEN || undefined,
    version: false,
    help: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--demo") {
      parsed.demo = true;
    } else if (arg === "--write") {
      parsed.write = true;
    } else if (arg === "--version" || arg === "-v") {
      parsed.version = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--setup") {
      parsed.setup = true;
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        parsed.setupTarget = next;
        i += 1;
      }
    } else if (arg.startsWith("--setup=")) {
      parsed.setup = true;
      parsed.setupTarget = arg.slice("--setup=".length) || "all";
    } else if (arg === "--config-path") {
      parsed.configPath = argv[++i];
    } else if (arg.startsWith("--config-path=")) {
      parsed.configPath = arg.slice("--config-path=".length);
    } else if (arg === "--shop") {
      parsed.shop = argv[++i];
    } else if (arg.startsWith("--shop=")) {
      parsed.shop = arg.slice("--shop=".length);
    } else if (arg === "--fault") {
      parsed.fault = argv[++i];
    } else if (arg.startsWith("--fault=")) {
      parsed.fault = arg.slice("--fault=".length);
    } else if (arg === "--persist") {
      parsed.persist = argv[++i];
    } else if (arg.startsWith("--persist=")) {
      parsed.persist = arg.slice("--persist=".length);
    } else if (arg === "--url") {
      parsed.url = argv[++i];
    } else if (arg.startsWith("--url=")) {
      parsed.url = arg.slice("--url=".length);
    } else if (arg === "--token") {
      parsed.token = argv[++i];
    } else if (arg.startsWith("--token=")) {
      parsed.token = arg.slice("--token=".length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return parsed;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[shopfoil-mcp] ${err.message}\n`);
    process.stderr.write("Run `shopfoil-mcp --help` for usage.\n");
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.version) {
    process.stdout.write(`${SERVER_INFO.name} ${SERVER_INFO.version}\n`);
    return;
  }

  if (opts.setup) {
    if (!VALID_TARGETS.includes(opts.setupTarget)) {
      process.stderr.write(
        `[shopfoil-mcp] Invalid setup target "${opts.setupTarget}". Valid targets: ${VALID_TARGETS.join(", ")}.\n`
      );
      process.exitCode = 1;
      return;
    }

    if (opts.write) {
      try {
        const result = writeClientConfig({
          target: opts.setupTarget,
          demo: opts.demo,
          url: opts.url,
          token: opts.token,
          configPath: opts.configPath
        });
        process.stdout.write(
          `Wrote ShopFoil MCP config for ${result.target} to ${result.filePath}\n`
        );
      } catch (err) {
        process.stderr.write(`[shopfoil-mcp] ${err.message}\n`);
        process.exitCode = 1;
      }
      return;
    }

    const snippet = formatSetupOutput({
      target: opts.setupTarget,
      demo: opts.demo,
      url: opts.url,
      token: opts.token
    });
    process.stdout.write(snippet);
    return;
  }

  const logStderr = (msg) => {
    process.stderr.write(`[shopfoil-mcp] ${msg}\n`);
  };

  let backend;
  if (opts.demo) {
    backend = createLocalBackend({
      shopDomain: opts.shop,
      faultMode: opts.fault ?? null,
      persistPath: opts.persist
    });
    logStderr(
      `Starting stdio MCP server in --demo mode (shop=${backend.defaultShop}, fault=${opts.fault ?? "none"}).`
    );
  } else {
    if (!opts.url) {
      process.stderr.write(
        "[shopfoil-mcp] Missing SHOPFOIL_URL. Set SHOPFOIL_URL and SHOPFOIL_TOKEN, run `shopfoil-mcp --setup`, or use `shopfoil-mcp --demo` for zero-config local testing.\n"
      );
      process.exitCode = 1;
      return;
    }
    try {
      backend = createRemoteBackend({
        baseUrl: opts.url,
        token: opts.token,
        shopDomain: opts.shop
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[shopfoil-mcp] ${message}\n`);
      process.exitCode = 1;
      return;
    }
    logStderr(`Starting stdio MCP server connected to ${backend.baseUrl}.`);
  }

  const handler = createMcpHandler({
    backend,
    logger: logStderr
  });

  const server = startStdioServer({
    handler,
    input: process.stdin,
    output: process.stdout,
    error: process.stderr
  });

  await server.done;
}

main().catch((err) => {
  const message = err instanceof Error ? err.stack || err.message : String(err);
  process.stderr.write(`[shopfoil-mcp] fatal error: ${message}\n`);
  process.exitCode = 1;
});
