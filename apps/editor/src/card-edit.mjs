// Editing an agent's proposal inside its card before taking it: the ⌘K card for several paragraphs and the section review card.
import { parseReplacementContent } from './inline-request.mjs';

/**
 * What a key pressed in a card's edit box asks for. Enter stays a newline; ⌘Enter / Ctrl+Enter takes the text and Escape
 * closes the box. Nothing acts while an IME is converting, so the key that confirms a conversion never takes or closes.
 */
export function cardEditKey(event) {
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) return 'accept';
  if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) return 'close';
  return null;
}

/**
 * The writer's edited rows as replacements for their spans, read the way an agent's answer is: an empty row removes its span,
 * and every other row must be one paragraph of inline Markdown. `invalid` lists the rows that are not.
 */
export function editedReplacements(manager, schema, texts) {
  const content = texts.map(text => (text.trim() === '' ? null : parseReplacementContent(manager, schema, text)));
  const invalid = texts.flatMap((text, index) => (content[index] === null && text.trim() !== '' ? [index] : []));
  return invalid.length ? { invalid } : { content };
}
