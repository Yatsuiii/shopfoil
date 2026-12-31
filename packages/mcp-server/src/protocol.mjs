import readline from "node:readline";
import { TOOL_DEFINITIONS, executeTool } from "./tools.mjs";

export const JSONRPC_VERSION = "2.0";

export const JSONRPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603
};

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2024-11-05"];

export const SERVER_INFO = {
  name: "shopfoil-mcp",
  version: "0.1.0"
};

const SERVER_INSTRUCTIONS =
  "ShopFoil enforces plan-first Shopify Admin writes. Always preview changes with a shopfoil_preview_* tool before calling shopfoil_commit_plan. Use shopfoil_rollback_snapshot to restore pre-write state.";

function makeResult(id, result) {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    result
  };
}

function makeError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) {
    error.data = data;
  }
  return {
    jsonrpc: JSONRPC_VERSION,
    id: id === undefined ? null : id,
    error
  };
}

function negotiateProtocolVersion(requestedVersion) {
  if (typeof requestedVersion === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)) {
    return requestedVersion;
  }
  return SUPPORTED_PROTOCOL_VERSIONS[0];
}

export function createMcpHandler(options) {
  const isBareBackend = options && typeof options.getPolicy === "function";
  const backend = isBareBackend ? options : options?.backend;
  const tools = isBareBackend ? TOOL_DEFINITIONS : (options?.tools ?? TOOL_DEFINITIONS);
  const logger = isBareBackend ? null : (options?.logger ?? null);

  if (!backend) {
    throw new Error("createMcpHandler requires a backend.");
  }

  const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
  const state = {
    initialized: false,
    protocolVersion: null,
    clientInfo: null
  };

  function logDiagnostic(message) {
    if (typeof logger === "function") {
      logger(message);
    }
  }

  async function handleSingleMessage(message, ctx = {}) {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return makeError(null, JSONRPC_ERRORS.INVALID_REQUEST, "Invalid Request: expected JSON object.");
    }

    const { jsonrpc, id, method, params } = message;
    const isNotification = id === undefined;

    if (jsonrpc !== JSONRPC_VERSION || typeof method !== "string" || method.length === 0) {
      if (isNotification) {
        return null;
      }
      return makeError(id, JSONRPC_ERRORS.INVALID_REQUEST, "Invalid Request: missing jsonrpc 2.0 or method.");
    }

    try {
      switch (method) {
        case "initialize": {
          const requestedVersion = params?.protocolVersion;
          const negotiated = negotiateProtocolVersion(requestedVersion);
          state.protocolVersion = negotiated;
          state.clientInfo = params?.clientInfo ?? null;
          logDiagnostic(`initialize negotiated protocolVersion=${negotiated}`);
          return makeResult(id, {
            protocolVersion: negotiated,
            capabilities: {
              tools: {}
            },
            serverInfo: SERVER_INFO,
            instructions: SERVER_INSTRUCTIONS
          });
        }

        case "notifications/initialized":
        case "initialized": {
          state.initialized = true;
          logDiagnostic("client confirmed notifications/initialized");
          return isNotification ? null : makeResult(id, {});
        }

        case "notifications/cancelled": {
          logDiagnostic(`received cancellation for requestId=${params?.requestId ?? "unknown"}`);
          return isNotification ? null : makeResult(id, {});
        }

        case "ping": {
          return isNotification ? null : makeResult(id, {});
        }

        case "tools/list": {
          return makeResult(id, { tools });
        }

        case "tools/call": {
          if (!params || typeof params !== "object" || Array.isArray(params)) {
            return makeError(id, JSONRPC_ERRORS.INVALID_PARAMS, "Invalid params: expected object.");
          }
          const toolName = params.name;
          if (typeof toolName !== "string" || toolName.length === 0) {
            return makeError(id, JSONRPC_ERRORS.INVALID_PARAMS, "Invalid params: tool name is required.");
          }
          if (!toolMap.has(toolName)) {
            return makeError(id, JSONRPC_ERRORS.INVALID_PARAMS, `Unknown tool: ${toolName}`);
          }
          const args = params.arguments === undefined ? {} : params.arguments;
          if (!args || typeof args !== "object" || Array.isArray(args)) {
            return makeError(id, JSONRPC_ERRORS.INVALID_PARAMS, "Invalid params: arguments must be an object.");
          }

          try {
            const toolResult = await executeTool(backend, toolName, args, { signal: ctx?.signal });
            return makeResult(id, toolResult);
          } catch (err) {
            if (err && err.code === JSONRPC_ERRORS.INVALID_PARAMS) {
              return makeError(id, JSONRPC_ERRORS.INVALID_PARAMS, err.message);
            }
            const errMessage = err instanceof Error ? err.message : String(err);
            logDiagnostic(`tool ${toolName} failed: ${errMessage}`);
            const errPayload = { error: errMessage };
            if (err && typeof err === "object") {
              if (err.status !== undefined) {
                errPayload.status = err.status;
              }
              const body = err.body && typeof err.body === "object" ? err.body : null;
              const code = body?.code ?? (typeof err.code === "string" ? err.code : undefined);
              if (code !== undefined) {
                errPayload.code = code;
              }
              const pricingUrl = body?.pricingUrl ?? body?.pricing_url ?? err.pricingUrl;
              if (pricingUrl !== undefined) {
                errPayload.pricingUrl = pricingUrl;
              }
              const mismatches = body?.mismatches ?? err.mismatches;
              if (mismatches !== undefined) {
                errPayload.mismatches = mismatches;
              }
              const snapshotId = body?.snapshotId ?? body?.snapshot_id ?? err.snapshotId;
              if (snapshotId !== undefined) {
                errPayload.snapshotId = snapshotId;
              }
              const receiptId = body?.receiptId ?? body?.receipt_id ?? err.receiptId;
              if (receiptId !== undefined) {
                errPayload.receiptId = receiptId;
              }
            }
            return makeResult(id, {
              content: [{ type: "text", text: JSON.stringify(errPayload, null, 2) }],
              structuredContent: errPayload,
              isError: true
            });
          }
        }

        default: {
          if (isNotification) {
            return null;
          }
          return makeError(id, JSONRPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
        }
      }
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : String(err);
      logDiagnostic(`internal error handling ${method}: ${errMessage}`);
      if (isNotification) {
        return null;
      }
      return makeError(id, JSONRPC_ERRORS.INTERNAL_ERROR, errMessage);
    }
  }

  async function handleMessage(payload, ctx = {}) {
    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return makeError(null, JSONRPC_ERRORS.INVALID_REQUEST, "Invalid Request: empty batch.");
      }
      const results = [];
      for (const item of payload) {
        const res = await handleSingleMessage(item, ctx);
        if (res !== null) {
          results.push(res);
        }
      }
      return results.length > 0 ? results : null;
    }
    return handleSingleMessage(payload, ctx);
  }

  async function handleRawLine(rawLine, ctx = {}) {
    const trimmed = String(rawLine ?? "").trim();
    if (trimmed.length === 0) {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return makeError(null, JSONRPC_ERRORS.PARSE_ERROR, `Parse error: ${reason}`);
    }
    return handleMessage(parsed, ctx);
  }

  return {
    handleMessage,
    handleRawLine,
    getState() {
      return { ...state };
    }
  };
}

export function startStdioServer({
  handler,
  input = process.stdin,
  output = process.stdout,
  error = process.stderr
} = {}) {
  if (!handler || typeof handler.handleRawLine !== "function") {
    throw new Error("startStdioServer requires an MCP handler created by createMcpHandler.");
  }

  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity
  });

  const inFlightRequests = new Map();
  const activeTasks = new Set();

  function writeResponse(response) {
    output.write(`${JSON.stringify(response)}\n`);
  }

  function dispatchLine(line) {
    const trimmed = String(line ?? "").trim();
    if (trimmed.length === 0) {
      return;
    }

    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }

    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.method === "notifications/cancelled"
    ) {
      const cancelId = parsed.params?.requestId;
      if (cancelId !== undefined && cancelId !== null) {
        const targetController = inFlightRequests.get(String(cancelId));
        if (targetController) {
          targetController.abort(new Error("Request cancelled by client"));
        }
      }
      const cancelTask = Promise.resolve()
        .then(async () => {
          const response = await handler.handleRawLine(line);
          if (response !== null) {
            writeResponse(response);
          }
        })
        .catch((err) => {
          const message = err instanceof Error ? err.stack || err.message : String(err);
          error.write(`[shopfoil-mcp] unexpected transport error: ${message}\n`);
        });
      activeTasks.add(cancelTask);
      cancelTask.finally(() => activeTasks.delete(cancelTask));
      return;
    }

    const requestKey =
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.id !== undefined &&
      parsed.id !== null
        ? String(parsed.id)
        : null;
    const controller = requestKey !== null ? new AbortController() : null;
    if (requestKey !== null && controller !== null) {
      inFlightRequests.set(requestKey, controller);
    }

    const task = Promise.resolve()
      .then(async () => {
        const response = await handler.handleRawLine(line, {
          signal: controller?.signal
        });
        if (response !== null && !controller?.signal.aborted) {
          writeResponse(response);
        }
      })
      .catch((err) => {
        if (!controller?.signal.aborted) {
          const message = err instanceof Error ? err.stack || err.message : String(err);
          error.write(`[shopfoil-mcp] unexpected transport error: ${message}\n`);
        }
      })
      .finally(() => {
        if (requestKey !== null && inFlightRequests.get(requestKey) === controller) {
          inFlightRequests.delete(requestKey);
        }
      });

    activeTasks.add(task);
    task.finally(() => activeTasks.delete(task));
  }

  rl.on("line", dispatchLine);

  const done = new Promise((resolve) => {
    rl.once("close", () => {
      Promise.allSettled([...activeTasks]).finally(() => resolve());
    });
  });

  return {
    close() {
      rl.close();
    },
    done
  };
}
