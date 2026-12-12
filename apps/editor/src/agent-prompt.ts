// Builds the portable agent instructions prompt for external MCP clients (Claude Code, Codex, Cursor, etc.).
// Never includes machine paths, usernames, API keys, or secrets; tool names match the tools apps/mcp registers (src/server.ts and src/tools.ts) strictly.
import type { Lang } from './i18n.ts';
import ja from './locales/ja.ts';
import en from './locales/en.ts';

export const BRAGI_MCP_TOOLS = [
  'list_drafts',
  'get_draft',
  'get_context',
  'get_candidates',
  'get_recurrence',
  'propose_decision',
  'list_docs',
  'read_doc_ast',
  'propose_patch',
  'propose_decision_v2',
  'get_user_edits_since',
  'record_review_result',
  'list_copy_catalogs',
  'read_copy_catalog',
  'submit_copy_snapshot',
  'get_copy_changes',
  'report_copy_writeback',
  'submit_draft',
] as const;

export type BragiMcpTool = (typeof BRAGI_MCP_TOOLS)[number];

export function buildAgentInstructionsPrompt(lang: Lang): string {
  const dict = lang === 'en' ? en : ja;
  const body = dict['settings.mcp.promptBody'];
  return typeof body === 'string' ? body : body.other;
}
