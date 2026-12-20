import { t, type MessageKey } from './i18n.ts';

/** A failed agent call as the server reports it: `errorCode` is the kind; `error` is Bragi's own text, never the agent's. */
export type AgentFailure = { error?: string; code?: string; errorCode?: string; provider?: string; retryAfterMs?: number };

const KINDS = new Set(['invalid_model', 'not_installed', 'not_logged_in', 'auth', 'rate_limit', 'network', 'timeout', 'cancelled', 'refused', 'truncated', 'parse', 'unsupported', 'unknown']);
// The runs server is set up by hand and has no product name to show: it reads as "the agent".
const NAMES: Record<string, string> = { 'codex-cli': 'Codex', 'claude-cli': 'Claude Code', anthropic: 'Anthropic API' };
const COMMANDS: Record<string, string> = { 'codex-cli': 'codex', 'claude-cli': 'claude' };

export type AgentErrorOptions = { hasSettings?: boolean };

/** The writer's sentence for a failure of a known kind, or null when the answer names none. */
export function agentFailureText(failure: AgentFailure | null | undefined, options?: AgentErrorOptions): string | null {
  const kind = failure?.errorCode;
  const provider = failure?.provider ?? '';
  if (!kind || !KINDS.has(kind)) {
    if (failure?.code === 'agent_unconfigured') return t((options?.hasSettings ?? true) ? 'agent.unconfigured.settings' : 'agent.unconfigured.cli');
    return failure?.code === 'agent_unreachable' ? t('agent.unreachable') : null; // answers from before errorCode
  }
  if (kind === 'network' && !NAMES[provider]) return t('agent.unreachable');
  if (kind === 'rate_limit') return typeof failure.retryAfterMs === 'number' ? t('agent.error.rate_limit', { n: Math.max(1, Math.ceil(failure.retryAfterMs / 1000)) }) : t('agent.error.rate_limit_wait');
  const hasSettings = options?.hasSettings ?? true;
  const key = !hasSettings && (kind === 'not_installed' || kind === 'auth') ? `agent.error.${kind}.cli` : `agent.error.${kind}`;
  return t(key as MessageKey, { name: NAMES[provider] ?? t('agent.name.unknown'), cmd: COMMANDS[provider] ?? 'claude' });
}

/** What the writer reads when an agent call fails: the kind's sentence, else Bragi's own message, else the fallback. */
export const agentErrorText = (failure: AgentFailure | null | undefined, fallback: string, options?: AgentErrorOptions) => agentFailureText(failure, options) ?? (failure?.error || fallback);

/** Reads an `/api/{edits,asks,reviews}/enabled` endpoint: returns explicit boolean, or null on HTTP/network/JSON failure. */
export async function probeAgentEnabled(endpoint: string, signal?: AbortSignal): Promise<boolean | null> {
  try {
    const response = await fetch(endpoint, { signal });
    if (!response.ok) return null;
    const data = await response.json().catch(() => null);
    return typeof data?.enabled === 'boolean' ? data.enabled : null;
  } catch {
    return null;
  }
}
