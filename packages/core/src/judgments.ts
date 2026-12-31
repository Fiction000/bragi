// Judgments distilled at finish (T0 of the growth loop). When the writer finishes an article, the blocks they changed
// are paired (before → after) and an agent is asked which of those edits show a judgment the next draft should keep.
// This module is pure: it builds the pairs, the prompt and checks the agent's answer. Calling the agent and writing
// proposals is the editor's job; nothing here touches the ledger. Only a person adopts a judgment.
import { REGISTERS, registerField, registerKey, registerLabel, type RegisterField } from './register.ts';
import {
  DATE,
  KINDS,
  LAYERS,
  isValidObservedAudienceEvidence,
  resolveDecisionLayer,
  type AudienceEvidenceStatus,
  type Layer,
} from './ledger.ts';

export type EditPair = { id: string; before: string; after: string };
/**
 * One review proposal the writer decided on: taken (as it was, or with `written`, their own edit of it), or set aside
 * (with the writer's own reason when they gave one).
 */
export type ReviewFeedback = { id: string; status: 'applied' | 'dismissed'; quote: string; proposal: string; written?: string; rationale: string; reason?: string };
export type KnownJudgment = { id: string; status: string; scope: string; medium?: string | null; register?: RegisterField; body: string };
export type DistilledCandidate = {
  scope: 'medium' | 'global';
  register?: RegisterField;
  kind: (typeof KINDS)[number];
  layer: Layer;
  rule: string;
  why: string;
  evidence: string[];
  evidence_status?: AudienceEvidenceStatus;
  evidence_source?: string;
  evidence_date?: string;
};
export type DistilledRecurrence = { id: string; evidence: string[] };
export type Distilled = { candidates: DistilledCandidate[]; recurrence: DistilledRecurrence[] };

export const MAX_CANDIDATES = 3;

const blocks = (text: string) => text.replace(/\r\n?/g, '\n').split(/\n{2,}/).map(b => b.trim()).filter(Boolean);

/** Changed blocks between the agent's draft and the writer's final text. Adjacent changed blocks form one pair. */
export function editPairs(source: string, final: string): EditPair[] {
  const a = blocks(source), b = blocks(final);
  // Longest common subsequence over whole blocks; drafts are a few hundred blocks at most.
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const pairs: EditPair[] = [];
  let del: string[] = [], ins: string[] = [];
  const flush = () => {
    if (del.length || ins.length) pairs.push({ id: `E${String(pairs.length).padStart(2, '0')}`, before: del.join('\n\n'), after: ins.join('\n\n') });
    del = []; ins = [];
  };
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { flush(); i++; j++; }
    else if (j < b.length && (i >= a.length || lcs[i][j + 1] >= lcs[i + 1][j])) ins.push(b[j++]);
    else del.push(a[i++]);
  }
  flush();
  return pairs;
}

const PROMPT = `あなたは書き手の編集エージェントです。書き手が記事を確定しました。下の「直し」は、エージェントが書いた下書き（before）を書き手が自分で直した結果（after）です。

仕事: この直しから、**次の記事でもエージェントが守るべき書き手の判断**を0〜${MAX_CANDIDATES}件だけ取り出してください。

取り出すもの:
- 別の記事にもそのまま効く、言い回し・構成・事実の扱い・表記・読者前提の方針。
- 1つの直しだけからでも、方針がはっきり読み取れるなら取り出してよい。

取り出さないもの:
- 書き手が自分の体験や意見、新しい情報を書き足しただけのもの（それは内容で、方針ではない）。
- この記事の題材にしか当てはまらない事実の修正。
- 誤字、改行、細かい語尾の揺れのように、方針として言えないもの。
- 既にある判断・候補と同じもの。その場合は新しく作らず recurrence に、その id と根拠の直しを入れる。

3 層分類（layer）と原子分割（Atomic Split）:
- 各候補は必ず 3 層（voice / style / audience）のいずれか 1 層だけに分類する:
  - voice: 語彙・文体・リズム・句読点・口癖・トーン（どう書くか）
  - style: 主張・根拠・構成・公開基準・ネタバレ境界・事実規律（何を書くか／書かないか）
  - audience: 読者の前提知識・つまずき・抵抗・期待（誰に書くか）
- **原子分割（1 ルール = 1 層）**: 1 つの直しに voice と style（または audience）が混在している場合は、1 つの候補にまとめず、**必ず 2 つ以上の原子ルール（1 ルール = 1 層）に分割し、同じ evidence（例 ["E00"]）を付けて出すこと**。
- **重複禁止**: 層間で同じルール内容を重複させないこと。

Audience 層の出典・日付と推測ガード:
- layer が audience のときは、evidence_status を "observed"（読者から実際に観測した事実）か "inferred"（直しや文脈からの推測）で明示する。
- 下書きの直しだけから推測した読者像は必ず "inferred" にし、観測事実（"observed"）へ勝手に昇格させないこと。
- "observed" にしてよいのは、読者アンケート・コメント・インタビュー等の明確な観測出典（evidence_source）と観測日（evidence_date, YYYY-MM-DD）がメモ等に明記されている場合だけ。
- layer が voice または style のときは、evidence_status / evidence_source / evidence_date はすべて null にする。

迷ったら出さないでください。0件は正しい答えです。

書き方:
- rule は、次の下書きを書くエージェントへの指示として、1〜2文の日本語で書く。「〜する」「〜しない」で終える。
- why は、書き手が何をどう直していたかを1文で書く。
- scope は global（どの媒体でも）か medium（この媒体だけ）。
- register は文章の目的に応じてルールを限定する任意の項目。該当する ID（${REGISTERS.join(' / ')}）を一つ、複数なら配列で指定する。目的を問わず使えるルールなら null にする。
- 口調や「〜だな〜」「〜んだよね」のような話し言葉の語尾、感情の強さを変えた直しは、必ず register を指定し、global の共通ルールにはしない。目的を特定できなければ、修正例（Golden Example）として残すにとどめ、ルール候補には含めない。
- 既存の判断と適用する register が異なるときは、同じ判断の繰り返しに数えない。
- kind は ${KINDS.join(' / ')} のどれか。表記や言い回しは phrasing、順序や節の立て方は structure、事実の扱いは fact-policy。
- layer は ${LAYERS.join(' / ')} のどれか 1 つ。
- evidence には、根拠にした直しの id を全部入れる。

既にある判断・候補:
{known}

この記事: {slug}（媒体: {medium}）
{notes}{reviews}直し:
{pairs}

JSON だけを返してください。形:
{"candidates":[{"scope":"global|medium","register":null,"kind":"phrasing","layer":"voice","rule":"…","why":"…","evidence":["E00"],"evidence_status":null,"evidence_source":null,"evidence_date":null}],"recurrence":[{"id":"P-…またはD-…","evidence":["E00"]}]}`;

const oneLine = (text: string, max: number) => text.replace(/\s+/g, ' ').trim().slice(0, max);

/** The writer's answers to the section review, told apart so a set-aside proposal is never read as something the writer wanted. */
function reviewBlock(reviews: ReviewFeedback[]): string {
  if (!reviews.length) return '';
  const lines = reviews.map(r => r.status === 'applied' && r.written !== undefined
    ? `[${r.id}] 採った提案（書き手が直してから採った）\n  元の文: ${oneLine(r.quote, 300)}\n  エージェントの提案: ${oneLine(r.proposal, 300)}\n  書き手が入れた文: ${oneLine(r.written, 300)}\n  提案の理由: ${oneLine(r.rationale, 200)}`
    : r.status === 'applied'
    ? `[${r.id}] 採った提案（本文に反映済み）\n  元の文: ${oneLine(r.quote, 300)}\n  提案: ${oneLine(r.proposal, 300)}\n  提案の理由: ${oneLine(r.rationale, 200)}`
    : `[${r.id}] 却下した提案（本文には入っていない。書き手が望んだ案ではない）\n  元の文: ${oneLine(r.quote, 300)}\n  却下された提案: ${oneLine(r.proposal, 300)}\n  提案の理由: ${oneLine(r.rationale, 200)}\n  書き手が見送った理由: ${r.reason ? oneLine(r.reason, 300) : '（書かれていない）'}`);
  return `書き手が節レビューの提案に出した答え:
- 「採った提案」は書き手が選んだ直しで、下の「直し」にも入っています。
- 「書き手が直してから採った」提案は、「書き手が入れた文」が書き手の判断です。エージェントの提案のうち書き手が書き換えた部分は、書き手が選ばなかった言い回しです。それを方針にしてはいけません。
- 「却下した提案」は書き手が選ばなかった案です。その案どおりに書くことを方針にしてはいけません。書き手の理由が書いてあれば、その理由が書き手の判断です。理由がなければ、それだけで方針は決めず、却下されたという事実として扱ってください。
- 根拠にしてよいのは、はっきり読み取れる方針だけです。使うときは evidence に [R00] のような id を入れてください。

${lines.join('\n')}

`;
}

export function buildDistillPrompt(input: { pairs: EditPair[]; known: KnownJudgment[]; slug: string; medium: string | null; notes?: string[]; reviews?: ReviewFeedback[] }): string {
  const known = input.known.length
    ? input.known.map(k => `- ${k.id}（${k.status}・${k.scope}・${k.medium ?? '-'}${registerLabel(k.register)}）${k.body.replace(/\s+/g, ' ').slice(0, 160)}`).join('\n')
    : '（なし）';
  const notes = input.notes?.filter(n => n.trim()).length ? `書き手が直しに付けたメモ:\n${input.notes.filter(n => n.trim()).map(n => `- ${n.trim()}`).join('\n')}\n\n` : '';
  const pairs = input.pairs.length || !input.reviews?.length ? input.pairs.map(p => `[${p.id}]\nbefore: ${p.before || '（なし）'}\nafter: ${p.after || '（削除）'}`).join('\n\n') : '（本文の直しはありません）';
  // One pass with a function: text from the article may hold $& or {pairs}, and must be inserted as it is.
  const values: Record<string, string> = { known, slug: input.slug, medium: input.medium ?? '-', notes, reviews: reviewBlock(input.reviews ?? []), pairs };
  return PROMPT.replace(/\{(known|slug|medium|notes|reviews|pairs)\}/g, (_, key: string) => values[key]);
}

function firstJsonObject(text: string): unknown {
  // Try each opening brace, and for it each closing brace from the end, so prose around the object does not break the parse.
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
      try { const v = JSON.parse(text.slice(start, end + 1)); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch { /* try a shorter span */ }
    }
  }
  throw new Error('the agent did not return JSON');
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const ids = (v: unknown, allowed: Set<string>) => Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'string' && allowed.has(x)) ? [...new Set(v as string[])] : null;

/** Canonical key for cross-layer duplicate detection: width/whitespace/case/trailing-stop normalized. */
export function normalizeRuleKey(rule: string): string {
  return rule.normalize('NFKC').replace(/\s+/g, ' ').trim().replace(/[。.!！]+$/, '').toLowerCase();
}

const LAYER_MARKER = /(?:(?:\[(voice|style|audience)\]|【(voice|style|audience)】)|(?:^|[\n;；/／]\s*)(voice|style|audience)\s*[:：])\s*/gi;

/**
 * Detects a compound rule string that explicitly packs multiple distinct layers into one rule
 * (e.g. "[voice] ... [style] ..." or "voice: ... / style: ...") and splits it into atomic 1-layer rules.
 * Returns null when the rule is already single-layer.
 */
export function splitCompoundLayerRule(rule: string): Array<{ layer: Layer; rule: string }> | null {
  const matches = [...rule.matchAll(LAYER_MARKER)];
  if (matches.length < 2) return null;
  const parts: Array<{ layer: Layer; rule: string }> = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const layer = (m[1] ?? m[2] ?? m[3]).toLowerCase() as Layer;
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? rule.length) : rule.length;
    const cleaned = rule.slice(start, end).trim().replace(/[\s/／;；]+$/, '').trim();
    if (cleaned) parts.push({ layer, rule: cleaned });
  }
  const distinctLayers = new Set(parts.map(p => p.layer));
  return distinctLayers.size >= 2 ? parts : null;
}

function kindForSplitLayer(baseKind: (typeof KINDS)[number], layer: Layer): (typeof KINDS)[number] {
  if (layer === 'voice') return 'phrasing';
  if (layer === 'style') return baseKind === 'phrasing' ? 'structure' : baseKind;
  return baseKind;
}

/**
 * Keep only what can be trusted: real evidence ids, known recurrence targets, allowed scope,
 * atomic 1-layer rules with no cross-layer duplication, audience observation/inference guard, at most MAX_CANDIDATES.
 */
export function parseDistillOutput(text: string, ctx: { pairIds: string[]; knownIds: string[] }): Distilled {
  const raw = firstJsonObject(text) as { candidates?: unknown; recurrence?: unknown };
  const pairIds = new Set(ctx.pairIds), knownIds = new Set(ctx.knownIds);
  const candidates: DistilledCandidate[] = [];
  const seenRules = new Set<string>();
  for (const c of Array.isArray(raw?.candidates) ? raw.candidates : []) {
    const rule = str(c?.rule), evidence = ids(c?.evidence, pairIds);
    if (!rule || !evidence || !['medium', 'global'].includes(c?.scope)) continue;
    const register = registerField.safeParse(c.register);
    if (!register.success) continue; // Never turn a malformed restriction into an unrestricted rule.
    const kind: (typeof KINDS)[number] = (KINDS as readonly string[]).includes(c?.kind) ? c.kind : 'phrasing';
    let baseLayer: Layer;
    if (c?.layer === undefined || c?.layer === null) {
      baseLayer = resolveDecisionLayer({ kind });
    } else if (typeof c.layer === 'string' && (LAYERS as readonly string[]).includes(c.layer)) {
      baseLayer = c.layer as Layer;
    } else {
      // Explicit non-atomic or unknown layer (e.g. "voice+style", ["voice", "style"]) is rejected.
      continue;
    }
    const split = splitCompoundLayerRule(rule);
    const items = split
      ? split.map(part => ({ layer: part.layer, rule: part.rule, kind: kindForSplitLayer(kind, part.layer) }))
      : [{ layer: baseLayer, rule, kind }];
    for (const item of items) {
      const normalized = normalizeRuleKey(item.rule);
      if (!normalized) continue;
      const ruleKey = JSON.stringify([normalized, registerKey(register.data)]);
      if (seenRules.has(ruleKey)) continue;
      seenRules.add(ruleKey);
      const candidate: DistilledCandidate = {
        scope: c.scope,
        ...(register.data?.length ? { register: register.data } : {}),
        kind: item.kind,
        layer: item.layer,
        rule: item.rule,
        why: str(c?.why),
        evidence,
      };
      if (item.layer === 'audience') {
        const rawSource = str(c?.evidence_source);
        const rawDate = str(c?.evidence_date);
        const validDate = DATE.safeParse(rawDate).success ? rawDate : '';
        const isObserved = c?.evidence_status === 'observed' && isValidObservedAudienceEvidence(rawSource, validDate);
        candidate.evidence_status = isObserved ? 'observed' : 'inferred';
        if (rawSource) candidate.evidence_source = rawSource;
        if (validDate) candidate.evidence_date = validDate;
      }
      candidates.push(candidate);
      if (candidates.length === MAX_CANDIDATES) break;
    }
    if (candidates.length === MAX_CANDIDATES) break;
  }
  const recurrence: DistilledRecurrence[] = [];
  for (const r of Array.isArray(raw?.recurrence) ? raw.recurrence : []) {
    const evidence = ids(r?.evidence, pairIds);
    if (typeof r?.id === 'string' && knownIds.has(r.id) && evidence && !recurrence.some(x => x.id === r.id)) recurrence.push({ id: r.id, evidence });
  }
  return { candidates, recurrence };
}
