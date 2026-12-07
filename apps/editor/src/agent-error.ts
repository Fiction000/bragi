import { agentUnreachable } from './agent-unreachable.mjs';
import { t } from './i18n.ts';

/** What the writer reads when an agent call fails: a raw network error becomes a calm hint, anything else stays as said. */
export const agentErrorText = (message: string | undefined, fallback: string, code?: string) => code === 'agent_unreachable' || agentUnreachable(message) ? t('agent.unreachable') : message || fallback;
