export {
  JSONRPC_ERRORS,
  JSONRPC_VERSION,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
  createMcpHandler,
  startStdioServer
} from "./src/protocol.mjs";

export {
  TOOL_DEFINITIONS,
  createLocalBackend,
  createRemoteBackend,
  executeTool,
  formatDiffTable
} from "./src/tools.mjs";

export {
  VALID_TARGETS,
  buildServerConfig,
  formatSetupOutput,
  resolveDefaultConfigPath,
  writeClientConfig
} from "./src/setup.mjs";
