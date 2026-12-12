import { isDeepStrictEqual } from 'node:util';
import { sha256Hex } from '../model.ts';
import { SourceError } from '../source-adapter.ts';
import {
  COPY_CATALOG_SCHEMA,
  deriveCatalogId,
  deriveEntryId,
  toJsonPointer,
  type CopyCatalog,
  type CopyCatalogId,
  type CopyEdit,
  type CopyEntry,
  type CopyGroup,
  type CopyWritePlan,
  type CopyWritePlanPatch,
  type JsonFileMeta,
  type LocaleCode,
} from './catalog.ts';
import {
  applyBytePatches,
  encodeXcodeJsonString,
  lookupCstPath,
  parseJsonCst,
  utf8BytesOf,
  verifyUntouchedBytes,
  type BytePatch,
  type JsonCstNode,
  type JsonCstString,
} from './json-cst.ts';
import { extractPlaceholders } from './placeholders.ts';

const utf8Decoder = new TextDecoder('utf-8');
const FORBIDDEN_LOCALE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertSafeLocaleKey(loc: string): void {
  if (FORBIDDEN_LOCALE_KEYS.has(loc)) {
    throw new SourceError('DIALECT_VIOLATION', `Forbidden locale key "${loc}"`);
  }
}

export interface ParseJsonCopyOptions {
  catalogId?: CopyCatalogId;
  sourceId?: string;
  file: string;
  label: string;
  locale?: LocaleCode;
  gitSha?: string | null;
  branch?: string | null;
}

function detectEol(bytes: Uint8Array): 'lf' | 'crlf' {
  for (let i = 0; i + 1 < bytes.length; i++) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) return 'crlf';
  }
  return 'lf';
}

function detectIndent(root: JsonCstNode): string {
  const queue: JsonCstNode[] = [root];
  while (queue.length > 0) {
    const node = queue.shift()!;
    if (node.kind === 'object') {
      for (const m of node.members) {
        if (m.startsOwnLine && m.indent.length > node.lineIndent.length) {
          return m.indent.slice(node.lineIndent.length);
        }
        queue.push(m.value);
      }
    } else if (node.kind === 'array') {
      for (const el of node.elements) {
        if (el.kind === 'object') {
          for (const m of el.members) {
            if (m.startsOwnLine && m.indent.length > el.lineIndent.length) {
              return m.indent.slice(el.lineIndent.length);
            }
          }
        }
        queue.push(el);
      }
    }
  }
  return '';
}

function detectShape(root: JsonCstNode): JsonFileMeta['shape'] {
  if (root.kind === 'array') return 'array_of_objects';
  if (root.kind === 'object') {
    const allStrings = root.members.length > 0 && root.members.every(m => m.value.kind === 'string');
    return allStrings ? 'flat' : 'nested';
  }
  throw new SourceError('DIALECT_VIOLATION', 'JSON copy root must be an object or array');
}

interface StringLeaf {
  path: (string | number)[];
  node: JsonCstString;
}

function collectStringLeaves(node: JsonCstNode, path: (string | number)[], out: StringLeaf[]): void {
  if (node.kind === 'string') {
    out.push({ path, node });
    return;
  }
  if (node.kind === 'object') {
    for (const member of node.members) {
      collectStringLeaves(member.value, [...path, member.key], out);
    }
    return;
  }
  if (node.kind === 'array') {
    for (let i = 0; i < node.elements.length; i++) {
      collectStringLeaves(node.elements[i], [...path, i], out);
    }
  }
}

function setAtPath(root: unknown, path: readonly (string | number)[], value: string): void {
  let curr: unknown = root;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    if (Array.isArray(curr) && typeof seg === 'number') {
      curr = curr[seg];
    } else if (curr && typeof curr === 'object' && typeof seg === 'string') {
      curr = (curr as Record<string, unknown>)[seg];
    } else {
      throw new SourceError('DIALECT_VIOLATION', `Cannot navigate JSON path ${toJsonPointer(path)}`);
    }
  }
  const last = path[path.length - 1];
  if (Array.isArray(curr) && typeof last === 'number') {
    curr[last] = value;
  } else if (curr && typeof curr === 'object' && typeof last === 'string') {
    Object.defineProperty(curr, last, { value, enumerable: true, writable: true, configurable: true });
  } else {
    throw new SourceError('DIALECT_VIOLATION', `Cannot set JSON path ${toJsonPointer(path)}`);
  }
}

/**
 * Parses a generic Web copy JSON file (nested object, flat dot-key dictionary, or array of objects)
 * into a lossless `CopyCatalog` projection while recording indent, EOL, trailing newline, and shape.
 */
export function parseJsonCopy(bytes: Uint8Array, opts: ParseJsonCopyOptions): CopyCatalog {
  const root = parseJsonCst(bytes);
  const shape = detectShape(root);
  const locale = opts.locale ?? 'ja';
  assertSafeLocaleKey(locale);
  const catalogId = opts.catalogId ?? deriveCatalogId(opts.sourceId ?? opts.label, opts.file);

  const leaves: StringLeaf[] = [];
  collectStringLeaves(root, [], leaves);

  const groupMap = new Map<string, CopyGroup>();
  const ensureGroup = (id: string): string => {
    if (!groupMap.has(id)) {
      groupMap.set(id, { id, label: id === 'ungrouped' ? '未分類' : id, order: groupMap.size });
    }
    return id;
  };

  const entries: CopyEntry[] = [];
  for (const leaf of leaves) {
    const pointer = toJsonPointer(leaf.path);
    const label = leaf.path.map(String).join('.');
    const groupId = leaf.path.length >= 2 && typeof leaf.path[0] === 'string'
      ? ensureGroup(leaf.path[0])
      : ensureGroup('ungrouped');

    const entryLocales: Partial<Record<LocaleCode, { unit: { value: string; state: null; pointer: string }; pointer: string }>> = {};
    Object.defineProperty(entryLocales, locale, {
      value: {
        unit: { value: leaf.node.value, state: null, pointer },
        pointer,
      },
      enumerable: true,
      writable: true,
      configurable: true,
    });

    entries.push({
      id: deriveEntryId(catalogId, leaf.path),
      group: groupId,
      label,
      locales: entryLocales,
      placeholders: extractPlaceholders(leaf.node.value),
      sourceRef: {
        kind: 'json',
        file: opts.file,
        path: leaf.path,
        pointer,
        line: leaf.node.line,
      },
      entry_hash: sha256Hex(bytes.subarray(leaf.node.byteStart, leaf.node.byteEnd)),
    });
  }

  if (groupMap.size === 0) ensureGroup('ungrouped');

  const fileMeta: JsonFileMeta = {
    indent: detectIndent(root),
    eol: detectEol(bytes),
    trailing_newline: bytes.length > 0 && bytes[bytes.length - 1] === 0x0a,
    shape,
  };

  return {
    schema: COPY_CATALOG_SCHEMA,
    catalog_id: catalogId,
    label: opts.label,
    adapter: 'json',
    source_language: locale,
    locales: [locale],
    base: {
      kind: 'file',
      content_hash: sha256Hex(bytes),
      git_sha: opts.gitSha ?? null,
      branch: opts.branch ?? null,
    },
    groups: [...groupMap.values()],
    entries,
    file_meta: fileMeta,
  };
}

/**
 * Plans minimal leaf byte patches for generic Web copy JSON files, preserving indentation,
 * CRLF/LF line endings, trailing newline, key order, literal dots in keys, and non-string fields.
 */
export function planJsonCopyEdits(
  bytes: Uint8Array,
  edits: readonly CopyEdit[],
  opts: ParseJsonCopyOptions,
): CopyWritePlan {
  const beforeHash = sha256Hex(bytes);
  const beforeRoot = parseJsonCst(bytes);
  const catalog = parseJsonCopy(bytes, opts);
  const locale = opts.locale ?? 'ja';

  if (edits.length === 0) {
    return {
      bytes: new Uint8Array(bytes),
      before_hash: beforeHash,
      after_hash: beforeHash,
      patches: [],
      untouched_ranges_verified: true,
    };
  }

  const entryById = new Map<string, CopyEntry>();
  for (const e of catalog.entries) entryById.set(e.id, e);

  const expectedJs = JSON.parse(utf8Decoder.decode(bytes)) as unknown;
  const patchRecords: Array<{ entry_id: CopyEdit['entry_id']; patch: BytePatch; line: number; path: (string | number)[]; after: string }> = [];
  const seenTargets = new Set<string>();
  const editedPointers = new Set<string>();

  for (const edit of edits) {
    const entry = entryById.get(edit.entry_id);
    if (!entry || entry.sourceRef.kind !== 'json') {
      throw new SourceError('NOT_FOUND', `JSON copy entry not found: ${edit.entry_id}`);
    }
    if (edit.locale !== locale) {
      throw new SourceError('DIALECT_VIOLATION', `Locale "${edit.locale}" does not match JSON file locale "${locale}"`);
    }
    if (edit.form) {
      throw new SourceError('DIALECT_VIOLATION', 'Plural/device forms are not supported for flat/nested JSON copy');
    }
    if (seenTargets.has(edit.entry_id)) {
      throw new SourceError('DIALECT_VIOLATION', `Duplicate edit target for entry ${edit.entry_id}`);
    }
    seenTargets.add(edit.entry_id);

    const node = lookupCstPath(beforeRoot, entry.sourceRef.path);
    if (!node || node.kind !== 'string') {
      throw new SourceError('DIALECT_VIOLATION', `Target node at ${entry.sourceRef.pointer} is not a JSON string`);
    }
    if (edit.before !== node.value) {
      throw new SourceError('STALE_BASE_HASH', `Value changed at ${entry.sourceRef.pointer}`);
    }

    const encoded = utf8BytesOf(encodeXcodeJsonString(edit.after));
    patchRecords.push({
      entry_id: edit.entry_id,
      patch: { start: node.byteStart, end: node.byteEnd, replacement: encoded },
      line: node.line,
      path: entry.sourceRef.path,
      after: edit.after,
    });
    editedPointers.add(entry.sourceRef.pointer);
    setAtPath(expectedJs, entry.sourceRef.path, edit.after);
  }

  const bytePatches = patchRecords.map(r => r.patch);
  const afterBytes = applyBytePatches(bytes, bytePatches);

  // Triple verification:
  // (a) JSON.parse deep-equal
  const actualJs = JSON.parse(utf8Decoder.decode(afterBytes)) as unknown;
  if (!isDeepStrictEqual(actualJs, expectedJs)) {
    throw new SourceError('DIALECT_VIOLATION', 'Post-patch JSON does not match expected semantic state');
  }

  // (b) Untouched byte invariance
  verifyUntouchedBytes(bytes, afterBytes, bytePatches);

  // (c) Re-parse CST and confirm edited paths + untouched string leaves
  const afterRoot = parseJsonCst(afterBytes);
  for (const r of patchRecords) {
    const node = lookupCstPath(afterRoot, r.path);
    if (!node || node.kind !== 'string' || node.value !== r.after) {
      throw new SourceError('DIALECT_VIOLATION', `Post-patch value mismatch at ${toJsonPointer(r.path)}`);
    }
  }
  const beforeLeaves: StringLeaf[] = [];
  const afterLeaves: StringLeaf[] = [];
  collectStringLeaves(beforeRoot, [], beforeLeaves);
  collectStringLeaves(afterRoot, [], afterLeaves);
  if (beforeLeaves.length !== afterLeaves.length) {
    throw new SourceError('DIALECT_VIOLATION', 'Post-patch leaf count changed unexpectedly');
  }
  for (let i = 0; i < beforeLeaves.length; i++) {
    const ptr = toJsonPointer(beforeLeaves[i].path);
    if (editedPointers.has(ptr)) continue;
    if (beforeLeaves[i].node.value !== afterLeaves[i].node.value) {
      throw new SourceError('DIALECT_VIOLATION', `Unedited JSON leaf changed at ${ptr}`);
    }
  }

  const planPatches: CopyWritePlanPatch[] = [...patchRecords]
    .sort((a, b) => a.patch.start - b.patch.start || a.patch.end - b.patch.end)
    .map(r => ({
      entry_id: r.entry_id,
      start: r.patch.start,
      end: r.patch.end,
      old: utf8Decoder.decode(bytes.subarray(r.patch.start, r.patch.end)),
      new: utf8Decoder.decode(r.patch.replacement),
      line: r.line,
    }));

  return {
    bytes: afterBytes,
    before_hash: beforeHash,
    after_hash: sha256Hex(afterBytes),
    patches: planPatches,
    untouched_ranges_verified: true,
  };
}
