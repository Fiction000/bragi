// The changed middle of a Before/After pair: the shared start and end are left plain, so a one-word fix reads as one word,
// not a struck-out passage. Null when the two share fewer than four characters, where marking a span would mislead.
export function changedSpan(before, after) {
  const a = [...before], b = [...after];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let tail = 0;
  while (tail < a.length - start && tail < b.length - start && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  if (start + tail < 4) return null;
  // Counted in code points above; returned as string offsets.
  const offset = (chars, n) => chars.slice(0, n).join('').length;
  return { start: offset(a, start), beforeEnd: offset(a, a.length - tail), afterEnd: offset(b, b.length - tail) };
}
