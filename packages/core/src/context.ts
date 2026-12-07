// What the ledger says about one article, as Markdown a brief can paste. Pure: no I/O.
// Rule: active decisions only; global + the article's medium + the article's own (scope=draft, this slug).
import type { Decision } from './ledger.ts';
import { examplesFor, type Example } from './examples.ts';

export type ContextTarget = { draft: string; medium: string | null };

export function decisionsFor(decisions: Decision[], target: ContextTarget): { global: Decision[]; medium: Decision[]; draft: Decision[] } {
  const active = decisions.filter((d) => d.meta.status === 'active');
  return {
    global: active.filter((d) => d.meta.scope === 'global'),
    medium: active.filter((d) => d.meta.scope === 'medium' && target.medium !== null && d.meta.medium === target.medium),
    draft: active.filter((d) => d.meta.scope === 'draft' && d.meta.draft === target.draft),
  };
}

const entry = (d: Decision) => {
  const check = d.meta.check.type === 'regex' ? `\n機械チェック: \`${d.meta.check.pattern}\`${d.meta.check.message ? `（${d.meta.check.message}）` : ''}` : '';
  return `### ${d.meta.id}（${d.meta.kind}）\n\n${d.body}\n\n決めた人・日: ${d.meta.decided_by}、${d.meta.decided_at}　出どころ: ${d.meta.source}${check}\n`;
};

export function renderContext(decisions: Decision[], target: ContextTarget, examples: Example[] = []): string {
  const g = decisionsFor(decisions, target);
  const total = g.global.length + g.medium.length + g.draft.length;
  const lines = [`# 判断台帳：${target.draft} に効く判断`, '', `媒体: ${target.medium ?? '（不明）'}　／　有効な判断 ${total}件（全体 ${g.global.length}・媒体 ${g.medium.length}・この記事 ${g.draft.length}）`, ''];
  if (total === 0) return `${lines.join('\n')}この記事に効く判断はありません。\n${renderExamples(examples, target)}`;
  const section = (title: string, list: Decision[]) => list.length > 0 && lines.push(`## ${title}`, '', ...list.map(entry));
  section('全体', g.global);
  section(`媒体：${target.medium}`, g.medium);
  section(`この記事（${target.draft}）`, g.draft);
  return `${lines.join('\n').trimEnd()}\n${renderExamples(examples, target)}`;
}

export const MAX_CONTEXT_EXAMPLES = 12;
const MAX_SNIPPET = 600;

const snippet = (s: string) => (s.length > MAX_SNIPPET ? `${s.slice(0, MAX_SNIPPET)}…` : s);
const quoted = (s: string) => snippet(s).split('\n').map((l) => `> ${l}`.trimEnd()).join('\n');
const SCOPE_LABEL = { draft: 'この記事', medium: '媒体', global: '全体' } as const;

/** Golden examples as their own section after the decisions; nothing at all when none apply, so the context reads as before. */
function renderExamples(examples: Example[], target: ContextTarget): string {
  const g = examplesFor(examples, target);
  const list = [...g.draft, ...g.medium, ...g.global].slice(0, MAX_CONTEXT_EXAMPLES);
  if (list.length === 0) return '';
  const entries = list.map((e) => [
    `### ${e.meta.id}（${SCOPE_LABEL[e.meta.scope]}${e.meta.scope === 'medium' ? `：${e.meta.medium}` : ''}）${e.meta.source_title ? `　記事: ${e.meta.source_title}` : ''}`,
    '',
    'Before:',
    e.before ? quoted(e.before) : '> （なし・書き足し）',
    '',
    'After:',
    e.after ? quoted(e.after) : '> （削除）',
    ...(e.meta.linked_decision ? ['', `関連する判断: ${e.meta.linked_decision}`] : []),
    ...(e.why ? ['', `Why: ${snippet(e.why.replace(/\s+/g, ' '))}`] : []),
    '',
  ].join('\n'));
  return [
    '', '## 具体的な修正事例集（Golden Examples: Before → After）', '',
    `書き手が自分で直した実例 ${list.length}件（この記事 ${g.draft.length}・媒体 ${g.medium.length}・全体 ${g.global.length}${list.length < g.draft.length + g.medium.length + g.global.length ? `、新しい順に ${MAX_CONTEXT_EXAMPLES}件まで` : ''}）。声・リズム・削り方の手本として読み、文をそのまま写さないこと。`, '',
    ...entries,
  ].join('\n').trimEnd() + '\n';
}
