import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VALID_TARGETS = ["claude-code", "cursor", "claude-desktop", "all"];

const PLACEHOLDER_URL = "https://your-shopfoil-host.example.com";
const PLACEHOLDER_TOKEN = "sfoil_replace_with_your_token";

export function buildServerConfig({
  demo = false,
  url = process.env.SHOPFOIL_URL || PLACEHOLDER_URL,
  token = process.env.SHOPFOIL_TOKEN || PLACEHOLDER_TOKEN
} = {}) {
  if (demo) {
    return {
      command: "npx",
      args: ["-y", "@shopfoil/mcp-server", "--demo"]
    };
  }

  return {
    command: "npx",
    args: ["-y", "@shopfoil/mcp-server"],
    env: {
      SHOPFOIL_URL: url,
      SHOPFOIL_TOKEN: token
    }
  };
}

export function resolveDefaultConfigPath(target, cwd = process.cwd()) {
  if (target === "claude-code") {
    return path.join(cwd, ".mcp.json");
  }
  if (target === "cursor") {
    return path.join(cwd, ".cursor", "mcp.json");
  }
  if (target === "claude-desktop") {
    if (process.platform === "darwin") {
      return path.join(
        os.homedir(),
        "Library",
        "Application Support",
        "Claude",
        "claude_desktop_config.json"
      );
    }
    if (process.platform === "win32") {
      const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
      return path.join(appData, "Claude", "claude_desktop_config.json");
    }
    return path.join(os.homedir(), ".config", "Claude", "claude_desktop_config.json");
  }
  throw new Error(`Cannot resolve single config file path for target: ${target}`);
}

function formatJsonBlock(serverConfig) {
  return JSON.stringify(
    {
      mcpServers: {
        shopfoil: serverConfig
      }
    },
    null,
    2
  );
}

function formatClaudeCodeSection(remoteConfig, demoConfig, demoOnly) {
  const lines = ["== Claude Code =="];
  if (!demoOnly) {
    lines.push(
      "CLI command (remote ShopFoil backend):",
      `  claude mcp add shopfoil -e SHOPFOIL_URL=${remoteConfig.env.SHOPFOIL_URL} -e SHOPFOIL_TOKEN=${remoteConfig.env.SHOPFOIL_TOKEN} -- npx -y @shopfoil/mcp-server`,
      "",
      "Or add to project .mcp.json:",
      formatJsonBlock(remoteConfig),
      ""
    );
  }
  lines.push(
    "Zero-config local demo mode (in-process Shopify 2026-01 mock, 18 SKUs):",
    "  claude mcp add shopfoil-demo -- npx -y @shopfoil/mcp-server --demo",
    "",
    "Or add demo mode to .mcp.json:",
    formatJsonBlock(demoConfig)
  );
  return lines.join("\n");
}

function formatCursorSection(remoteConfig, demoConfig, demoOnly) {
  const lines = ["== Cursor =="];
  if (!demoOnly) {
    lines.push(
      "Add to .cursor/mcp.json (or ~/.cursor/mcp.json):",
      formatJsonBlock(remoteConfig),
      ""
    );
  }
  lines.push(
    "Zero-config local demo mode (.cursor/mcp.json):",
    formatJsonBlock(demoConfig)
  );
  return lines.join("\n");
}

function formatClaudeDesktopSection(remoteConfig, demoConfig, demoOnly) {
  const lines = [
    "== Claude Desktop ==",
    "Config file location:",
    "  macOS:   ~/Library/Application Support/Claude/claude_desktop_config.json",
    "  Windows: %APPDATA%\\Claude\\claude_desktop_config.json",
    ""
  ];
  if (!demoOnly) {
    lines.push("Remote ShopFoil backend:", formatJsonBlock(remoteConfig), "");
  }
  lines.push("Zero-config local demo mode:", formatJsonBlock(demoConfig));
  return lines.join("\n");
}

export function formatSetupOutput({
  target = "all",
  demo = false,
  url,
  token
} = {}) {
  const normalizedTarget = target || "all";
  if (!VALID_TARGETS.includes(normalizedTarget)) {
    throw new Error(
      `Unsupported setup target "${normalizedTarget}". Valid targets: ${VALID_TARGETS.join(", ")}.`
    );
  }

  const remoteConfig = buildServerConfig({ demo: false, url, token });
  const demoConfig = buildServerConfig({ demo: true });
  const sections = [];

  if (normalizedTarget === "claude-code" || normalizedTarget === "all") {
    sections.push(formatClaudeCodeSection(remoteConfig, demoConfig, demo));
  }
  if (normalizedTarget === "cursor" || normalizedTarget === "all") {
    sections.push(formatCursorSection(remoteConfig, demoConfig, demo));
  }
  if (normalizedTarget === "claude-desktop" || normalizedTarget === "all") {
    sections.push(formatClaudeDesktopSection(remoteConfig, demoConfig, demo));
  }

  const footer =
    "No files were modified. Pass --write with a specific target (claude-code, cursor, or claude-desktop) to write the config file.";

  return `${sections.join("\n\n")}\n\n${footer}\n`;
}

export function writeClientConfig({
  target,
  demo = false,
  url,
  token,
  configPath,
  cwd = process.cwd()
} = {}) {
  if (!target || target === "all" || !VALID_TARGETS.includes(target)) {
    throw new Error(
      "Writing config with --write requires a specific target: claude-code, cursor, or claude-desktop."
    );
  }

  const filePath = configPath ? path.resolve(configPath) : resolveDefaultConfigPath(target, cwd);
  const serverConfig = buildServerConfig({ demo, url, token });

  let existing = {};
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (raw.length > 0) {
      try {
        existing = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Existing config file is not valid JSON (${filePath}): ${err.message}`);
      }
      if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
        throw new Error(`Existing config file must contain a JSON object (${filePath}).`);
      }
    }
  }

  const merged = {
    ...existing,
    mcpServers: {
      ...(existing.mcpServers && typeof existing.mcpServers === "object" ? existing.mcpServers : {}),
      shopfoil: serverConfig
    }
  };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");

  return {
    target,
    filePath,
    serverConfig
  };
}
