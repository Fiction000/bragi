// A deterministic stand-in for a model, shared by every fake agent in the contract test.
// It reads the same prompt the real agent would get and answers in the JSON shape that prompt asks for.
export function fakeModel(prompt) {
  const latest = prompt.split('Answer the new request below.\n\n').at(-1);
  // An image request: a new description. The `src` in the answer is an attempt to move the file, which must be ignored.
  if (latest.startsWith('Answer the request about one image')) {
    return JSON.stringify({ action: 'update', alt: '夕方の川沿いの道', title: null, src: 'moved/elsewhere.png', rationale: '写っているものを書きました。' });
  }
  // 「尋ねる」: an answer in Markdown, quoting the article. A follow-up (earlier turns replayed above it) says it saw them.
  if (latest.startsWith("Answer the writer's question about their article")) {
    const question = latest.match(/^Question: (.*)$/m)[1];
    const followUp = prompt.includes('<turn 1>');
    return JSON.stringify({ answer: `## 答え\n\n${followUp ? '前の答えに続けて: ' : ''}「${question}」について、本文の「夕方」が手がかりです。\n\n- 確かめられること\n- 確かめられないこと` });
  }
  // ⌘K over several paragraphs: each span kept, the first one shortened.
  if (latest.startsWith('Rewrite each Markdown span')) {
    const spans = [...latest.matchAll(/^Span \d+: (.*)$/gm)].map(m => JSON.parse(m[1]));
    return JSON.stringify({ spans: spans.map((span, i) => (i === 0 ? '夕方、川沿いを歩きました。' : span)), rationale: '最初の段落を短くしました。' });
  }
  // The finish-time distillation: one candidate, citing the first edit pair.
  if (latest.startsWith('あなたは書き手の編集エージェントです')) {
    const pair = latest.match(/^\[(E\d+)\]$/m)[1];
    return JSON.stringify({ candidates: [{ scope: 'global', kind: 'phrasing', rule: '寄り道の説明は一文で済ませる。', why: '書き手が寄り道の説明を短くしていた。', evidence: [pair] }], recurrence: [] });
  }
  if (latest.startsWith('Edit only the exact quoted text')) {
    const quote = latest.match(/^Quoted text: (.*)$/m)[1];
    return JSON.stringify({ quote, replacement: '夕方、川沿いを歩きました。', rationale: '短くしました。' });
  }
  const sectionId = latest.match(/section_id=(s-[a-f0-9]+)/)[1];
  const sectionSha = latest.match(/section_sha=([a-f0-9]{64})/)[1];
  const talk = latest.startsWith('Continue the review conversation');
  // A talk turn reviews the section as it is now: once the writer accepted the first proposal, that sentence reads as the proposal did.
  const original = '夕方、買い物の帰りに川沿いの道へ回りました。';
  const quote = latest.includes(original) ? original : '夕方、買い物の帰りに川沿いを歩きました。';
  return JSON.stringify({ findings: [{ finding_id: talk ? 'f2' : 'f1', section_id: sectionId, base_revision: sectionSha, anchor: { quote, occurrence: 1 }, category: 'auto', rationale: talk ? '前の指摘を受けて、もう一度読みました。' : '文を簡潔にします。', proposal: talk ? '夕方、川沿いを歩いて帰りました。' : '夕方、買い物の帰りに川沿いを歩きました。', decision_required: false, source_refs: [] }] });
}
