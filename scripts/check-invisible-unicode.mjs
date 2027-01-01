// Runs before npm ci. Keep this file independent of workspace code and npm packages.
import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';

const selectors = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
const bidi = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/u;
const tags = /[\u{e0000}-\u{e007f}]/u;
const zeroWidth = /[\u200b-\u200d\u2060\ufeff]/u;
const suspect = new RegExp(`${selectors.source}+|${bidi.source}|${tags.source}|${zeroWidth.source}`, 'u');
const matches = new RegExp(suspect, 'gu');

function displayPath(file) {
  // Filenames in an untrusted checkout can also contain controls or line breaks.
  return file.replace(/[\p{C}\p{M}\p{Zl}\p{Zp}]/gu, c => `\\u{${c.codePointAt(0).toString(16)}}`);
}

function scan(file, text) {
  if (!suspect.test(text)) return;
  const document = /\.(md|mdx|txt)$/i.test(file);
  const lines = text.split(/\r\n|[\r\n\u2028\u2029]/u);
  for (const [row, line] of lines.entries()) {
    let column = 1;
    let offset = 0;
    for (const { 0: value, index } of line.matchAll(matches)) {
      // Regex offsets count UTF-16 units. Report one-based Unicode code point columns.
      column += [...line.slice(offset, index)].length;
      offset = index;
      const report = rule => {
        console.error(`${displayPath(file)}:${row + 1}:${column}: ${rule}`);
        process.exitCode = 1;
      };

      if (selectors.test(value)) {
        const before = line.slice(0, index);
        const [first] = value;
        if (value !== first) {
          report('invisible-vs-run');
          continue;
        }
        const supplementary = value.codePointAt(0) >= 0xe0100;
        const pictograph = (value === '\ufe0e' || value === '\ufe0f') && /\p{Extended_Pictographic}$/u.test(before);
        const keycap = value === '\ufe0f' && /[0-9#*]$/.test(before) && line[index + 1] === '\u20e3';
        const anchored = supplementary ? /\p{Unified_Ideograph}$/u.test(before) : pictograph || keycap;
        if (!document && !anchored) {
          report('invisible-vs-unanchored');
        }
        if (supplementary && !(document && anchored)) {
          report('invisible-vs-supp-in-code');
        }
      } else if (bidi.test(value)) {
        report('trojan-source-bidi');
      } else if (tags.test(value)) {
        report('unicode-tag-chars');
      } else if (!document) {
        if (value === '\ufeff' && row === 0 && index === 0) continue;
        if (value === '\u200d' && /\p{Extended_Pictographic}\ufe0f?\p{Emoji_Modifier}?$/u.test(line.slice(0, index))
            && /^\p{Extended_Pictographic}/u.test(line.slice(index + 1))) continue;
        report('zero-width-non-emoji');
      }
    }
  }
}

const paths = process.argv.slice(2);
const files = paths.length ? paths : execFileSync('git', ['ls-files', '-z'], {
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
}).split('\0').filter(Boolean);
for (const file of files) {
  try {
    if (!lstatSync(file).isFile()) continue; // Never follow tracked symlinks out of the checkout.
    const bytes = readFileSync(file);
    // Skip binary assets, but still inspect source containing NUL or malformed UTF-8.
    if (/\.(png|jpe?g|gif|webp|icns)$/i.test(file) && !isUtf8(bytes)) continue;
    scan(file, bytes.toString('utf8'));
  } catch (error) {
    console.error(`${displayPath(file)}: ${error.code ?? 'scan failed'}`);
    process.exitCode = 1;
  }
}
