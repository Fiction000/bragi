// The adopted judgments that apply to one article, as a short block for the in-editor agent's prompt. An agent with
// the MCP tools can read them itself; the Claude Code CLI and API-key agents only see what the prompt carries, so this
// is how a decision made on one article reaches the next.
import { decisionsFor, loadLedger } from '@wle/core';

const MAX_DECISIONS = 30;
const MAX_BODY = 600;

export async function judgmentBrief(ledgerDir, { draft, medium }) {
  if (!ledgerDir) return { count: 0, text: '', items: [] };
  const { decisions } = await loadLedger(ledgerDir);
  const g = decisionsFor(decisions, { draft, medium: medium ?? null });
  const list = [...g.draft, ...g.medium, ...g.global].slice(0, MAX_DECISIONS);
  if (list.length === 0) return { count: 0, text: '', items: [] };
  const lines = list.map(d => `- ${d.meta.id}: ${d.body.replace(/\s+/g, ' ').trim().slice(0, MAX_BODY)}`);
  // `items` is what the editor's margin shows: the same decisions, one short line each (the prompt gets the longer text).
  const items = list.map(d => ({ id: d.meta.id, scope: d.meta.scope, statement: d.body.replace(/[*`]/g, '').replace(/\s+/g, ' ').trim().replace(/[\u3002.]$/, '').slice(0, 120) }));
  return { count: list.length, items, text: `Decisions the writer adopted for this kind of text. Follow them; flag a change that would break one.\n${lines.join('\n')}` };
}

export const withJudgments = (instruction, brief) => (brief.text ? `${instruction}\n\n${brief.text}` : instruction);
