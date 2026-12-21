// Structural Overcompletion (構造的 AI 臭) 5-aspect review definitions and prompt builder.
// Checked BEFORE lexical/surface phrasing edits so structural defects are surfaced first.

export const STRUCTURAL_OVERCOMPLETION_KINDS = [
  'unsupported_connective_tissue',
  'epistemic_inflation',
  'argument_self_commentary',
  'performed_voice',
  'over_resolved_endings',
] as const;

export type StructuralOvercompletionKind = (typeof STRUCTURAL_OVERCOMPLETION_KINDS)[number];

export type StructuralOvercompletionCheck = {
  kind: StructuralOvercompletionKind;
  jaLabel: string;
  enLabel: string;
  description: string;
};

export const STRUCTURAL_OVERCOMPLETION_CHECKS: readonly StructuralOvercompletionCheck[] = [
  {
    kind: 'unsupported_connective_tissue',
    jaLabel: '根拠のない因果関係',
    enLabel: 'Unsupported link',
    description:
      '根拠のない因果・接続語（「〜だからこそ」「結果として」「このように」等）で段落や主張を無理やり繋いでいる箇所。',
  },
  {
    kind: 'epistemic_inflation',
    jaLabel: '言い切りすぎ',
    enLabel: 'Overstated certainty',
    description:
      '原典や実測の留保・不確実性・条件を省き、根拠を超えた断定・一般化へ膨らませている箇所。',
  },
  {
    kind: 'argument_self_commentary',
    jaLabel: '不要な前置き',
    enLabel: 'Commentary on the argument',
    description:
      '原典なしでも 100% 検出可能。「ここが重要なポイントです」「次に〜を見ていきましょう」「以上のことから分かるように」「本稿では〜を論じます」等、論証の中身ではなく議論の進行や重要性をメタ実況している文。',
  },
  {
    kind: 'performed_voice',
    jaLabel: '口癖の使いすぎ',
    enLabel: 'Overdone voice',
    description:
      '筆者の文体・口癖・リズム・記号・比喩を機械的に反復・誇張して「らしさ」をわざとらしく演じている箇所。',
  },
  {
    kind: 'over_resolved_endings',
    jaLabel: 'まとめすぎた結末',
    enLabel: 'Ending too neat',
    description:
      '実際の未解決・緊張・余白を潰し、優等生的な教訓・前向きなまとめ・定型の展望で綺麗に締めすぎている結び。',
  },
] as const;

const STRUCTURAL_SET: ReadonlySet<string> = new Set(STRUCTURAL_OVERCOMPLETION_KINDS);

export function isStructuralOvercompletionKind(value: unknown): value is StructuralOvercompletionKind {
  return typeof value === 'string' && STRUCTURAL_SET.has(value);
}

export function replacementInstruction(field: 'proposal' | 'replacement' | 'spans'): string {
  const target = field === 'spans' ? 'Each entry in "spans"' : `"${field}"`;
  return `${target} must contain only verbatim text ready to paste in place of the exact quote, or "" to delete it. Never include commentary, editing instructions or descriptions of changes such as “この文を削除し…”, “〜から節を始める”, “〜に書き換える” or “Delete this sentence”. Explain the edit only in "rationale".`;
}

/**
 * Builds the section review instruction sent to the review agent.
 * Enforces checking the 5 structural overcompletion aspects BEFORE surface/lexical checks.
 */
export function buildReviewInstruction(): string {
  const checks = STRUCTURAL_OVERCOMPLETION_CHECKS.map(
    (c, i) => `${i + 1}. ${c.kind}（${c.jaLabel} / ${c.enLabel}）: ${c.description}`,
  ).join('\n');
  const enumList = [...STRUCTURAL_OVERCOMPLETION_KINDS, 'null'].join('|');
  return [
    'Review this article section only.',
    '',
    'Step 1 — Check Structural Overcompletion (構造的 AI 臭) BEFORE any lexical or surface phrasing checks:',
    checks,
    '',
    'Step 2 — After checking the 5 structural aspects above, check lexical/surface phrasing, clarity, and adopted ledger decisions.',
    '',
    `Return only JSON matching {"findings":[{"finding_id":"f1","section_id":"...","base_revision":"...","anchor":{"quote":"exact unique text","occurrence":1},"category":"auto|decision","structural_kind":"${enumList}","rationale":"...","proposal":"...","decision_required":false,"source_refs":[]}]} .`,
    replacementInstruction('proposal'),
    'For a deletion, include the entire passage to remove in anchor.quote, including its punctuation. Do not repeat the following sentence.',
    'Set structural_kind to one of the 5 structural_kind identifiers when the finding addresses Structural Overcompletion, or null for non-structural findings.',
    'Do not invent facts. Use category decision when meaning or judgment changes. Keep proposals in the same language as the source.',
  ].join('\n');
}
