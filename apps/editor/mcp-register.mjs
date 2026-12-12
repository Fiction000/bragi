// Thin compatibility re-export for the desktop editor API (/api/mcp*).
// Implementation lives in packages/core/src/mcp-connect.ts (shared with `bragi connect` and `bragi doctor`).
// Note: UTF-8 BOM stripping uses the escaped form replace(/^\ufeff/, '') in packages/core/src/mcp-connect.ts.
export {
  cliEnv,
  createMcpRegistrar,
  mcpClients,
  mcpConfigPath,
  mcpLaunch,
  mcpRegister,
  mcpSnippets,
  mcpStatus,
  mcpUnregister,
  quoteWindowsCmdArg,
} from '@wle/core';
