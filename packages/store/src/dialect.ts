// Dialect profiles: the rules a Local FS source follows so Obsidian and Thymer Mirror can keep reading what Bragi writes.
// All checks are pure functions over names, text or bytes; only detectDialectProfile() reads the disk.
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { decodeStrict, splitFrontmatterBytes } from './encoding.ts';
import type { AstNode, DialectProfile } from './model.ts';
import { SourceError } from './source-adapter.ts';

export type ProtectedReason = NonNullable<AstNode['protected_reason']>;

const violation = (message: string, detail: Record<string, unknown> = {}) => new SourceError('DIALECT_VIOLATION', message, detail);
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const lenientText = (bytes: Uint8Array) => new TextDecoder('utf-8').decode(bytes);

/** Folders a Thymer Mirror keeps notes in; anything else at the top is left out unless a scope names it. */
export const THYMER_FOLDERS = ['Journal', 'Notes', 'Tasks', 'Reports'] as const;
const THYMER_MARKERS = ['Journal', 'Notes', 'Tasks'] as const;
const THYMER_KEY = /^(?:Collection|guid):/;

function headOf(file: string, max = 4096): Uint8Array {
  const fd = openSync(file, 'r');
  try {
    const buf = new Uint8Array(max);
    return buf.subarray(0, readSync(fd, buf, 0, max, 0));
  } finally { closeSync(fd); }
}

/** The frontmatter's lines between the two `---` delimiters. Lines keep their `\r`, so comparing them compares bytes. */
export function frontmatterLines(bytes: Uint8Array): string[] | null {
  const { frontmatter } = splitFrontmatterBytes(bytes);
  if (!frontmatter) return null;
  const lines = lenientText(frontmatter).split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.slice(1, -1);
}
const frontLines = frontmatterLines;

/** A suggestion for a new source; the author confirms it on the setup screen. */
export function detectDialectProfile(rootRealpath: string): DialectProfile {
  if (isDir(path.join(rootRealpath, '.obsidian'))) return 'obsidian';
  if (!THYMER_MARKERS.every(d => isDir(path.join(rootRealpath, d)))) return 'plain';
  for (const folder of THYMER_MARKERS) {
    const dir = path.join(rootRealpath, folder);
    const notes = readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith('.md')).slice(0, 20);
    for (const note of notes) {
      let head: Uint8Array;
      try { head = headOf(path.join(dir, note.name)); } catch { continue; }
      if (frontLines(head)?.some(line => THYMER_KEY.test(line))) return 'thymer';
    }
  }
  return 'plain';
}

const FORBIDDEN_CHARS: Record<DialectProfile, RegExp> = {
  plain: /[/\\:]/,
  obsidian: /[/\\:#^[\]|]/,
  // The Mirror drops these and then writes a second file under another name.
  thymer: /[/\\:：／｜]/,
};
const CONTROL = /[\u0000-\u001f\u007f]/;

/** A file name (one segment) or a title the profile can round-trip. */
export function validateFilenameForDialect(nameOrTitle: string, profile: DialectProfile): void {
  if (nameOrTitle === '' || nameOrTitle === '.' || nameOrTitle === '..' || CONTROL.test(nameOrTitle) || FORBIDDEN_CHARS[profile].test(nameOrTitle)) {
    throw violation(`"${nameOrTitle}" cannot be used as a name in a ${profile} source`, { name: nameOrTitle, profile });
  }
}

const unquote = (s: string) => s.replace(/^(["'])(.*)\1$/, '$2');

/** Thymer's guid, read only. Bragi never writes it. */
export function extractExternalId(bytes: Uint8Array, profile: DialectProfile): string | null {
  if (profile !== 'thymer') return null;
  for (const line of frontLines(bytes) ?? []) {
    const m = /^guid:[ \t]*(.*?)[ \t]*\r?$/.exec(line);
    if (m) return unquote(m[1]) || null;
  }
  return null;
}

// GFM: the outer pipes are optional; the rule line needs at least one inner pipe or an outer one.
const TABLE_ROW = /^ {0,3}\S.*\|/;
const TABLE_RULE = /^ {0,3}(?:\|[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?|:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?)[ \t]*\r?$/;
// The same fence rules as splitSections(): a backtick fence's info string has no backticks, a closing fence has no info string.
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*?)\r?$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/;

/** Markdown pipe tables (a `|...|` row followed by a `|---|` rule), not counting fenced code when `skipFences`. */
export function countPipeTables(text: string, { skipFences = true } = {}): number {
  const lines = text.split('\n');
  let fence: string | null = null;
  let tables = 0;
  for (let i = 0; i < lines.length; i++) {
    if (fence) {
      const closing = FENCE_CLOSE.exec(lines[i]);
      if (closing && closing[1][0] === fence[0] && closing[1].length >= fence.length) fence = null;
      continue;
    }
    const marker = skipFences ? FENCE_OPEN.exec(lines[i]) : null;
    if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) { fence = marker[1]; continue; }
    if (TABLE_ROW.test(lines[i]) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])) { tables++; i++; }
  }
  return tables;
}

type Rule = [ProtectedReason, (block: string) => boolean];
const COMMON_RULES: Rule[] = [
  ['footnote', b => /^ {0,3}\[\^[^\]]+\]:/m.test(b)],
  ['callout', b => /^ {0,3}>[ \t]*\[!/m.test(b)],
  ['comment', b => b.includes('<!--')],
  ['details', b => /<details\b/i.test(b)],
  ['html', b => /^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?:\s|\/?>|$)/m.test(b)],
];
const PROFILE_RULES: Record<DialectProfile, Rule[]> = {
  plain: COMMON_RULES,
  obsidian: [...COMMON_RULES,
    ['embed', b => b.includes('![[')],
    ['wikilink', b => /\[\[[^\]\n]*\]\]/.test(b)],
    ['comment', b => /%%[\s\S]*?%%/.test(b)],
    ['dialect', b => /(?:^|\s)\^[A-Za-z0-9-]+[ \t]*\r?$/m.test(b)]],
  // Thymer cannot round-trip a table.
  thymer: [...COMMON_RULES, ['dialect', b => countPipeTables(b, { skipFences: false }) > 0]],
};

/** Why a block must not be patched, or null when it may be. */
export function isBlockProtected(blockText: string, profile: DialectProfile): ProtectedReason | null {
  return PROFILE_RULES[profile].find(([, matches]) => matches(blockText))?.[0] ?? null;
}

const wikilinks = (text: string) => (text.match(/!?\[\[[^\]\n]*\]\]/g) ?? []).sort();

/** Thymer's Collection and guid lines with their position in the frontmatter. */
const thymerKeys = (bytes: Uint8Array) => (frontLines(bytes) ?? []).flatMap((line, i) => (THYMER_KEY.test(line) ? [`${i}\0${line}`] : []));

/** Checks the final bytes of a write against the profile's rules. `beforeBytes` is null when the file is new. */
export function validateWriteForDialect({ beforeBytes, afterBytes, profile, relativePath }: { beforeBytes: Uint8Array | null; afterBytes: Uint8Array; profile: DialectProfile; relativePath: string }): void {
  const detail = { relative_path: relativePath, profile };
  if (profile === 'obsidian' && beforeBytes) {
    const before = wikilinks(decodeStrict(beforeBytes));
    const after = wikilinks(decodeStrict(afterBytes));
    if (before.length !== after.length || before.some((link, i) => link !== after[i])) throw violation('Links and embeds must stay as they were', detail);
  }
  if (profile !== 'thymer') return;
  const after = decodeStrict(afterBytes);
  if (beforeBytes) {
    const keys = thymerKeys(beforeBytes);
    if (keys.length === 0) throw violation('A Thymer note without Collection or guid is read-only', detail);
    const kept = thymerKeys(afterBytes);
    if (keys.length !== kept.length || keys.some((k, i) => k !== kept[i])) throw violation('Collection and guid must stay byte for byte', detail);
  }
  const tablesBefore = beforeBytes ? countPipeTables(decodeStrict(beforeBytes)) : 0;
  if (countPipeTables(after) > tablesBefore) throw violation('Thymer cannot keep a new table; use a list instead', detail);
}
