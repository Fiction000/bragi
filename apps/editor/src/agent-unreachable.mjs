/** A network-level failure to reach the agent: Node's fetch says `fetch failed`, and the errno travels in the cause. */
export const agentUnreachable = message => /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN|socket hang up|agent_unreachable/i.test(String(message ?? ''));
