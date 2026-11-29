export function inlineRequestRange(editor) {
  const { doc, selection } = editor.state;
  const { $from, $to, from, to } = selection;
  if ($from.parent !== $to.parent || $from.parent.type.name !== 'paragraph') return { error: 'この範囲は今は頼めません（段落内の装飾なしの文だけ）' };
  const paragraph = $from.parent;
  let plain = paragraph.childCount > 0;
  paragraph.forEach(node => { if (!node.isText || node.marks.length) plain = false; });
  if (!plain) return { error: 'この範囲は今は頼めません（段落内の装飾なしの文だけ）' };
  const quote = from === to ? paragraph.textContent : doc.textBetween(from, to, '');
  if (!quote || !quote.trim()) return { error: 'この範囲は今は頼めません（段落内の装飾なしの文だけ）' };
  const offsetFrom = from === to ? 0 : $from.parentOffset;
  const offsetTo = from === to ? paragraph.content.size : $to.parentOffset;
  const start = $from.start();
  const rangeFrom = start + offsetFrom;
  const rangeTo = start + offsetTo;
  const context_before = paragraph.textContent.slice(0, offsetFrom).slice(-300);
  const context_after = paragraph.textContent.slice(offsetTo, offsetTo + 300);
  let occurrence = 0;
  let matches = 0;
  doc.descendants((node, position) => {
    if (node.type.name !== 'paragraph') return;
    let isPlain = node.childCount > 0;
    node.forEach(child => { if (!child.isText || child.marks.length) isPlain = false; });
    if (!isPlain) return;
    let offset = -1;
    while ((offset = node.textContent.indexOf(quote, offset + 1)) !== -1) {
      const before = node.textContent.slice(Math.max(0, offset - 300), offset);
      const after = node.textContent.slice(offset + quote.length, offset + quote.length + 300);
      if (before.endsWith(context_before) && after.startsWith(context_after)) {
        matches++;
        if (position + 1 + offset <= rangeFrom) occurrence++;
      }
    }
  });
  if (matches !== 1) return { error: 'この文を一意に特定できないため、依頼を送れません。前後の文脈を加えて選択してください。' };
  return { from: rangeFrom, to: rangeTo, quote, context_before, context_after, occurrence };
}

function contextMatches(text, offset, quoteLength, contextBefore, contextAfter) {
  const actualBefore = text.slice(0, offset);
  const actualAfter = text.slice(offset + quoteLength);
  const beforeMatches = contextBefore.length === 300 ? actualBefore.endsWith(contextBefore) : actualBefore === contextBefore;
  const afterMatches = contextAfter.length === 300 ? actualAfter.startsWith(contextAfter) : actualAfter === contextAfter;
  return beforeMatches && afterMatches;
}

export function locateInlineQuote(doc, quote, occurrence, contextBefore = '', contextAfter = '') {
  let seen = 0;
  let matches = 0;
  let found = null;
  doc.descendants((node, position) => {
    if (node.type.name !== 'paragraph') return;
    let plain = node.childCount > 0;
    node.forEach(child => { if (!child.isText || child.marks.length) plain = false; });
    if (!plain) return;
    const text = node.textContent;
    let offset = -1;
    while ((offset = text.indexOf(quote, offset + 1)) !== -1) {
      if (!contextMatches(text, offset, quote.length, contextBefore, contextAfter)) continue;
      matches++;
      if (++seen === occurrence) found = { from: position + 1 + offset, to: position + 1 + offset + quote.length };
    }
  });
  return matches === 1 ? found : null;
}
