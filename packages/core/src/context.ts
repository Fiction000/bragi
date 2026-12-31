// What the ledger says about one article, as Markdown a brief can paste. Pure: no I/O.
// Rule: active decisions only; global + the article's medium + the article's own (scope=draft, this slug),
// organized into three layers: Voice, Style, and Audience (with explicit observed vs inferred provenance).
import { effectiveAudienceStatus, resolveDecisionLayer, type Decision, type Layer } from './ledger.ts';
import { appliesToRegister, registerLabel } from './register.ts';
import { examplesFor, registerPriority, type Example } from './examples.ts';
import { sameMedium, type MediumAliases } from './medium.ts';

export type ContextTarget = { draft: string | null; medium: string | null; mediumAliases?: MediumAliases; register?: string; preDraft?: boolean };

export function decisionsFor(decisions: Decision[], target: ContextTarget): { global: Decision[]; medium: Decision[]; draft: Decision[] } {
  const active = decisions.filter((d) => d.meta.status === 'active' && appliesToRegister(d.meta.register, target.register));
  return {
    global: active.filter((d) => d.meta.scope === 'global'),
    medium: active.filter((d) => d.meta.scope === 'medium' && sameMedium(d.meta.medium, target.medium, target.mediumAliases)),
    draft: target.draft ? active.filter((d) => d.meta.scope === 'draft' && d.meta.draft === target.draft) : [],
  };
}

/** Active decisions for the article grouped deterministically into Voice / Style / Audience (legacy entries fall back by kind). */
export function decisionsByLayer(decisions: Decision[], target: ContextTarget): Record<Layer, Decision[]> {
  const g = decisionsFor(decisions, target);
  const grouped: Record<Layer, Decision[]> = { voice: [], style: [], audience: [] };
  for (const d of [...g.global, ...g.medium, ...g.draft]) {
    grouped[resolveDecisionLayer(d.meta)].push(d);
  }
  return grouped;
}

const scopeTag = (d: Decision) =>
  d.meta.scope === 'global' ? '共通' : d.meta.scope === 'medium' ? `掲載先：${d.meta.medium}` : `この原稿（${d.meta.draft}）`;

const entry = (d: Decision, layer: Layer) => {
  const check = d.meta.check.type === 'regex' ? `\n機械チェック: \`${d.meta.check.pattern}\`${d.meta.check.message ? `（${d.meta.check.message}）` : ''}` : '';
  if (layer === 'audience') {
    const status = effectiveAudienceStatus(d.meta);
    const badge = status === 'observed' ? '観測事実 / observed' : '推測 / inferred';
    const provenance = status === 'observed'
      ? `区分: 観測事実（observed）　出典: ${d.meta.evidence_source}　観測日: ${d.meta.evidence_date}`
      : `区分: 推測（inferred・未観測の仮説。確定事実として扱わない）　出典: ${d.meta.evidence_source ?? d.meta.source}　日付: ${d.meta.evidence_date ?? d.meta.decided_at}`;
    return `### ${d.meta.id}（${scopeTag(d)}${registerLabel(d.meta.register)}・${d.meta.kind}・${badge}）\n\n${d.body}\n\n${provenance}\n決めた人・日: ${d.meta.decided_by}、${d.meta.decided_at}　出典: ${d.meta.source}${check}\n`;
  }
  return `### ${d.meta.id}（${scopeTag(d)}${registerLabel(d.meta.register)}・${d.meta.kind}）\n\n${d.body}\n\n決めた人・日: ${d.meta.decided_by}、${d.meta.decided_at}　出典: ${d.meta.source}${check}\n`;
};

const AUDIENCE_GUARD_NOTE =
  '> 注意: 観測事実（observed）と推測（inferred）を区別して扱うこと。推測（inferred）は未観測の仮説であり、確定した読者事実として断定・昇格させないこと。';

export function renderContext(decisions: Decision[], target: ContextTarget, examples: Example[] = []): string {
  const g = decisionsFor(decisions, target);
  const total = g.global.length + g.medium.length + g.draft.length;
  const isPreDraft = Boolean(target.preDraft || !target.draft);
  const heading = isPreDraft
    ? (target.draft
        ? `# スタイルルール：${target.draft}（未登録原稿・事前コンテキスト）`
        : '# スタイルルール：共通ルール（事前コンテキスト）')
    : `# スタイルルール：${target.draft} に適用されるルール`;
  const mediumLabel = target.medium ?? (isPreDraft ? '（未指定）' : '（不明）');
  const register = target.register ? `・register: ${target.register}` : '';
  const lines = [heading, '', `掲載先: ${mediumLabel}${register}　／　有効なルール ${total}件（共通 ${g.global.length}・掲載先 ${g.medium.length}・この原稿 ${g.draft.length}）`, ''];
  if (total === 0) {
    const emptyMsg = isPreDraft ? '該当するルールはありません。' : 'この原稿に適用されるルールはありません。';
    return `${lines.join('\n')}${emptyMsg}\n${renderExamples(examples, target)}`;
  }
  const layers = decisionsByLayer(decisions, target);
  lines.push(`層別: Voice ${layers.voice.length}・Style ${layers.style.length}・Audience ${layers.audience.length}`, '');
  const section = (title: string, layer: Layer, list: Decision[], note?: string) => {
    if (list.length === 0) return;
    lines.push(`## ${title}`, '');
    if (note) lines.push(note, '');
    lines.push(...list.map((d) => entry(d, layer)));
  };
  section('Voice（語彙・文体・リズム・トーン）', 'voice', layers.voice);
  section('Style（主張・根拠・構成・公開基準・事実規律）', 'style', layers.style);
  section('Audience（読者の前提・つまずき・抵抗・期待）', 'audience', layers.audience, AUDIENCE_GUARD_NOTE);
  return `${lines.join('\n').trimEnd()}\n${renderExamples(examples, target)}`;
}

export const MAX_CONTEXT_EXAMPLES = 12;
export const MAX_GLOBAL_FALLBACK_EXAMPLES = 3;
const MAX_SNIPPET = 600;

const snippet = (s: string) => (s.length > MAX_SNIPPET ? `${s.slice(0, MAX_SNIPPET)}…` : s);
const quoted = (s: string) => snippet(s).split('\n').map((l) => `> ${l}`.trimEnd()).join('\n');
const SCOPE_LABEL = { draft: 'この原稿', medium: '掲載先', global: '共通' } as const;

/** Golden examples as their own section after the decisions; nothing at all when none apply, so the context reads as before. */
function renderExamples(examples: Example[], target: ContextTarget): string {
  const g = examplesFor(examples, target);
  const list = [...g.draft, ...g.medium, ...g.global.slice(0, MAX_GLOBAL_FALLBACK_EXAMPLES)]
    .sort((a, b) => registerPriority(a, b, target.register))
    .slice(0, MAX_CONTEXT_EXAMPLES);
  if (list.length === 0) return '';
  const entries = list.map((e) => [
    `### ${e.meta.id}（${SCOPE_LABEL[e.meta.scope]}${e.meta.scope === 'medium' ? `：${e.meta.medium}` : ''}${registerLabel(e.meta.register)}）${e.meta.source_title ? `　原稿: ${e.meta.source_title}` : ''}`,
    '',
    'Before:',
    e.before ? quoted(e.before) : '> （なし・書き足し）',
    '',
    'After:',
    e.after ? quoted(e.after) : '> （削除）',
    ...(e.meta.linked_decision ? ['', `関連するルール: ${e.meta.linked_decision}`] : []),
    ...(e.why ? ['', `Why: ${snippet(e.why.replace(/\s+/g, ' '))}`] : []),
    '',
  ].join('\n'));
  const totalAvailable = g.draft.length + g.medium.length + g.global.length;
  const hitTotalCap = list.length === MAX_CONTEXT_EXAMPLES && list.length < totalAvailable;
  const hitGlobalCap = g.global.length > MAX_GLOBAL_FALLBACK_EXAMPLES &&
    list.filter(e => e.meta.scope === 'global').length === MAX_GLOBAL_FALLBACK_EXAMPLES;
  const order = target.register ? '指定したレジスターの例を優先して' : '新しい順に';
  const capSuffix = hitTotalCap && hitGlobalCap
    ? `、${order} ${MAX_CONTEXT_EXAMPLES}件まで・共通は ${MAX_GLOBAL_FALLBACK_EXAMPLES}件まで`
    : hitTotalCap
      ? `、${order} ${MAX_CONTEXT_EXAMPLES}件まで`
      : hitGlobalCap
        ? `、共通は${order} ${MAX_GLOBAL_FALLBACK_EXAMPLES}件まで`
        : '';
  return [
    '', '## 具体的な修正例（Golden Examples: Before → After）', '',
    `書き手が自分で直した実例 ${list.length}件（この原稿 ${g.draft.length}・掲載先 ${g.medium.length}・共通 ${g.global.length}${capSuffix}）。声・リズム・削り方の手本として読み、文をそのまま写さないこと。`, '',
    ...entries,
  ].join('\n').trimEnd() + '\n';
}
