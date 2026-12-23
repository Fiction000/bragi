// Match directions addressed to an editor, not mentions of deletion in the article.
// Never infer a deletion: the quote may cover only part of the sentence.
const instructions = [
  /^(?:削除|省略)(?:する|します|してください)?[。！!]?$/u,
  /^(?:この|その|該当の?|対象の?|冒頭の?|元の)?(?:一?文|文章|段落|箇所|部分|一節|一行|フレーズ)[をは](?:削除|省略)(?:(?:する|します|してください)?(?:[。！!]|$)|し(?:て)?[、,「])/u,
  /^(?:この(?:一?文|文章|段落)を)?「[^」]+」(?:から(?:この)?(?:節|段落|章|本文)を始める|に(?:書き換える|置き換える|変更する))。?$/u,
  /^(?:please\s+)?(?:delete|remove|omit|cut)\s+(?:this|the|that)\s+(?:opening\s+|first\s+)?(?:sentence|paragraph|phrase|passage)(?:[.!]|$|[,;:]?\s+(?:and|then|instead)\b)/i,
  /^(?:please\s+)?(?:(?:rewrite|replace|rephrase) (?:this|the) (?:sentence|paragraph|phrase|passage) (?:as|with|to)\b|(?:start|begin) (?:this|the) (?:section|paragraph) with\b)/i,
];

export function isEditInstruction(text) {
  if (typeof text !== 'string') return false;
  const candidate = text.trim();
  return instructions.some(pattern => pattern.test(candidate));
}
