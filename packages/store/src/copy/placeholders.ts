import { BragiToolError } from '../errors.ts';
import type {
  CopyEdit,
  CopyEntry,
  CopyPlaceholder,
  CopyPlaceholderType,
  CopyText,
  LocaleCode,
  PluralCategory,
} from './catalog.ts';
import { countCopyCharsWithSpans } from './count.ts';

export type BlockingCode =
  | 'PH_MISSING'
  | 'PH_EXTRA'
  | 'PH_TYPE'
  | 'PH_MIXED'
  | 'ICU_UNBALANCED'
  | 'EMPTY_VALUE'
  | 'READONLY';

export type WarningCode =
  | 'MAX_CHARS'
  | 'STALE_ENTRY'
  | 'UNTRANSLATED'
  | 'NEWLINE_COUNT'
  | 'EDGE_SPACE'
  | 'PH_PLURAL_OMITTED';

export type CopyDiagnosticCode = BlockingCode | WarningCode;

export interface CopyDiagnostic {
  code: CopyDiagnosticCode;
  severity: 'blocking' | 'warning';
  message: string;
  token?: string;
  position?: number;
  detail?: Record<string, unknown>;
}

export interface CopyValidationResult {
  ok: boolean;
  blocking: CopyDiagnostic[];
  warnings: CopyDiagnostic[];
  charCount: number;
  hasPlaceholders: boolean;
}

export interface PlaceholderSpan {
  start: number;
  end: number;
  placeholder: CopyPlaceholder;
  /** Normalized name for named syntaxes (icu, mustache, template_literal, %#@name@). */
  name?: string;
  explicitPosition?: boolean;
}

export interface ScanPlaceholdersResult {
  placeholders: CopyPlaceholder[];
  spans: PlaceholderSpan[];
  mixedPrintf: boolean;
  icuUnbalanced: boolean;
}

const SUB_REF_RE = /^%#@([A-Za-z0-9_]+)@/;
const PRINTF_RE = /^%(?:(\d+)\$)?[-+ 0#]*(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|q|L|z|t|j)?([@dDiuUxXoOfFeEgGaAcCsSp])/;
const MUSTACHE_RE = /^\{\{\s*([\w.]+)\s*\}\}/;
const TEMPLATE_RE = /^\$\{([^}]+)\}/;
const ICU_HEAD_RE = /^\{([A-Za-z_][\w]*)(?:\s*,\s*([A-Za-z_][\w]*))?/;

function printfSpecToType(spec: string): CopyPlaceholderType {
  if (spec === '@') return 'object';
  if ('diuDUxXoO'.includes(spec)) return 'int';
  if ('fFeEgGaA'.includes(spec)) return 'float';
  if (spec === 'c' || spec === 'C') return 'char';
  if (spec === 's' || spec === 'S') return 'cstring';
  return 'pointer';
}

function checkBraceUnbalanced(text: string): boolean {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    // ICU escaped literal brace: '{' or '}'
    if (ch === "'" && i + 2 < text.length && (text[i + 1] === '{' || text[i + 1] === '}') && text[i + 2] === "'") {
      i += 2;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
}

function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && i + 2 < text.length && (text[i + 1] === '{' || text[i + 1] === '}') && text[i + 2] === "'") {
      i += 2;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Scans all supported placeholder tokens (printf/Apple, %%, %#@name@, ICU, Mustache, JS template literals)
 * with exact character spans, mixed positional detection, and brace balance status.
 */
export function scanPlaceholders(text: string): ScanPlaceholdersResult {
  const spans: PlaceholderSpan[] = [];
  let nonPosIndex = 0;
  let namedIndex = 0;
  let hasPositionalPrintf = false;
  let hasNonPositionalPrintf = false;
  const icuUnbalanced = checkBraceUnbalanced(text);

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    if (ch === '%') {
      const rest = text.slice(i);
      const subMatch = SUB_REF_RE.exec(rest);
      if (subMatch) {
        const token = subMatch[0];
        namedIndex++;
        spans.push({
          start: i,
          end: i + token.length,
          placeholder: { token, position: namedIndex, type: 'name', syntax: 'printf' },
          name: subMatch[1],
        });
        i += token.length;
        continue;
      }
      if (text[i + 1] === '%') {
        spans.push({
          start: i,
          end: i + 2,
          placeholder: { token: '%%', position: 0, type: 'percent_literal', syntax: 'printf' },
        });
        i += 2;
        continue;
      }
      const pfMatch = PRINTF_RE.exec(rest);
      if (pfMatch) {
        const token = pfMatch[0];
        const explicitPos = pfMatch[1] !== undefined ? Number(pfMatch[1]) : undefined;
        let position: number;
        if (explicitPos !== undefined) {
          hasPositionalPrintf = true;
          position = explicitPos;
        } else {
          hasNonPositionalPrintf = true;
          nonPosIndex++;
          position = nonPosIndex;
        }
        spans.push({
          start: i,
          end: i + token.length,
          placeholder: {
            token,
            position,
            type: printfSpecToType(pfMatch[2]),
            syntax: 'printf',
          },
          explicitPosition: explicitPos !== undefined,
        });
        i += token.length;
        continue;
      }
      i++;
      continue;
    }

    if (ch === '$' && text[i + 1] === '{') {
      const tplMatch = TEMPLATE_RE.exec(text.slice(i));
      if (tplMatch) {
        const token = tplMatch[0];
        namedIndex++;
        spans.push({
          start: i,
          end: i + token.length,
          placeholder: { token, position: namedIndex, type: 'name', syntax: 'template_literal' },
          name: tplMatch[1].trim(),
        });
        i += token.length;
        continue;
      }
      i++;
      continue;
    }

    if (ch === '{') {
      if (text[i + 1] === '{') {
        const mMatch = MUSTACHE_RE.exec(text.slice(i));
        if (mMatch) {
          const token = mMatch[0];
          namedIndex++;
          spans.push({
            start: i,
            end: i + token.length,
            placeholder: { token, position: namedIndex, type: 'name', syntax: 'mustache' },
            name: mMatch[1],
          });
          i += token.length;
          continue;
        }
      }
      const icuHead = ICU_HEAD_RE.exec(text.slice(i));
      if (icuHead) {
        const closeIdx = findMatchingBrace(text, i);
        if (closeIdx > i) {
          const token = text.slice(i, closeIdx + 1);
          const inner = token.slice(1, -1);
          const isSimpleVar = /^[A-Za-z_][\w]*$/.test(inner.trim());
          const hasComma = icuHead[2] !== undefined || inner.includes(',');
          if (isSimpleVar || hasComma) {
            namedIndex++;
            spans.push({
              start: i,
              end: closeIdx + 1,
              placeholder: { token, position: namedIndex, type: 'name', syntax: 'icu' },
              name: icuHead[1],
            });
            i = closeIdx + 1;
            continue;
          }
        }
      }
      i++;
      continue;
    }

    i++;
  }

  return {
    placeholders: spans.map(s => s.placeholder),
    spans,
    mixedPrintf: hasPositionalPrintf && hasNonPositionalPrintf,
    icuUnbalanced,
  };
}

export function extractPlaceholders(text: string): CopyPlaceholder[] {
  return scanPlaceholders(text).placeholders;
}

export interface ValidateCopyValueInput {
  baseline: string;
  value: string;
  locale: LocaleCode;
  pluralCategory?: PluralCategory;
  maxChars?: number;
  readonly?: boolean;
  extractionState?: string;
  otherLocales?: Partial<Record<LocaleCode, CopyText>>;
  placeholders?: readonly CopyPlaceholder[];
}

const PLURAL_OMITTABLE: ReadonlySet<PluralCategory> = new Set(['zero', 'one', 'two']);

function countNewlines(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s[i] === '\n') n++;
  return n;
}

function edgeSpaces(s: string): [string, string] {
  const lead = /^[\t \u3000]*/.exec(s)?.[0] ?? '';
  const trail = /[\t \u3000]*$/.exec(s)?.[0] ?? '';
  return [lead, trail];
}

function isOtherLocaleUntranslated(text: CopyText | undefined): boolean {
  if (!text) return false;
  if (text.missing) return true;
  if (text.unit && (text.unit.state === 'new' || text.unit.state === 'needs_review')) return true;
  if (text.plural) {
    for (const unit of Object.values(text.plural)) {
      if (unit && (unit.state === 'new' || unit.state === 'needs_review')) return true;
    }
  }
  return false;
}

interface PrintfSlot {
  types: CopyPlaceholderType[];
  tokens: string[];
}

function groupPrintfSlots(spans: readonly PlaceholderSpan[]): Map<number, PrintfSlot> {
  const map = new Map<number, PrintfSlot>();
  for (const s of spans) {
    if (s.placeholder.syntax !== 'printf' || s.placeholder.type === 'percent_literal' || s.placeholder.type === 'name') {
      continue;
    }
    const pos = s.placeholder.position;
    let slot = map.get(pos);
    if (!slot) {
      slot = { types: [], tokens: [] };
      map.set(pos, slot);
    }
    slot.types.push(s.placeholder.type);
    slot.tokens.push(s.placeholder.token);
  }
  return map;
}

function groupNamedSpans(spans: readonly PlaceholderSpan[]): Map<string, { syntax: string; name: string; count: number; token: string }> {
  const map = new Map<string, { syntax: string; name: string; count: number; token: string }>();
  for (const s of spans) {
    if (s.name === undefined) continue;
    const key = `${s.placeholder.syntax}\0${s.name}`;
    const existing = map.get(key);
    if (existing) existing.count++;
    else map.set(key, { syntax: s.placeholder.syntax, name: s.name, count: 1, token: s.placeholder.token });
  }
  return map;
}

function countPercentLiterals(spans: readonly PlaceholderSpan[]): number {
  let n = 0;
  for (const s of spans) if (s.placeholder.type === 'percent_literal') n++;
  return n;
}

/**
 * Validates a copy value against design §6.1–§6.4:
 * - Blocking (7): PH_MISSING, PH_EXTRA, PH_TYPE, PH_MIXED, ICU_UNBALANCED, EMPTY_VALUE, READONLY
 * - Soft warnings (6): MAX_CHARS, STALE_ENTRY, UNTRANSLATED, NEWLINE_COUNT, EDGE_SPACE, PH_PLURAL_OMITTED
 */
export function validateCopyValue(input: ValidateCopyValueInput): CopyValidationResult {
  const blocking: CopyDiagnostic[] = [];
  const warnings: CopyDiagnostic[] = [];

  const baseScan = scanPlaceholders(input.baseline);
  const valScan = scanPlaceholders(input.value);
  const sampleSource = input.placeholders ?? baseScan.placeholders;
  const counted = countCopyCharsWithSpans(input.value, input.locale, valScan.spans, sampleSource);

  if (input.readonly) {
    blocking.push({
      code: 'READONLY',
      severity: 'blocking',
      message: 'この文言は Xcode で直してください。',
    });
  }

  if (input.baseline.length > 0 && input.value.length === 0) {
    blocking.push({
      code: 'EMPTY_VALUE',
      severity: 'blocking',
      message: '空のままでは確定できません。',
    });
  }

  if (valScan.mixedPrintf) {
    blocking.push({
      code: 'PH_MIXED',
      severity: 'blocking',
      message: '位置指定（%1$@ 等）と非位置指定（%@ 等）を同じ文に混ぜられません。',
    });
  }

  if (!baseScan.icuUnbalanced && valScan.icuUnbalanced) {
    blocking.push({
      code: 'ICU_UNBALANCED',
      severity: 'blocking',
      message: '波かっこの数が合っていません。',
    });
  }

  // Compare printf (position, type) multisets
  const basePrintf = groupPrintfSlots(baseScan.spans);
  const valPrintf = groupPrintfSlots(valScan.spans);
  // First int placeholder position in baseline is the plural-determining numeric arg.
  let pluralIntPosition: number | null = null;
  for (const s of baseScan.spans) {
    if (s.placeholder.syntax === 'printf' && s.placeholder.type === 'int') {
      pluralIntPosition = s.placeholder.position;
      break;
    }
  }
  const canOmitPluralInt = input.pluralCategory !== undefined && PLURAL_OMITTABLE.has(input.pluralCategory);

  for (const [pos, baseSlot] of basePrintf) {
    const valSlot = valPrintf.get(pos);
    if (!valSlot) {
      if (canOmitPluralInt && pos === pluralIntPosition && baseSlot.types.every(t => t === 'int')) {
        warnings.push({
          code: 'PH_PLURAL_OMITTED',
          severity: 'warning',
          token: baseSlot.tokens[0],
          position: pos,
          message: `${input.pluralCategory} のときの文で数の差し込み（${baseSlot.tokens[0]}）を省いています。`,
        });
      } else {
        blocking.push({
          code: 'PH_MISSING',
          severity: 'blocking',
          token: baseSlot.tokens[0],
          position: pos,
          message: `${baseSlot.tokens[0]}（${pos} つ目の差し込み）が抜けています。`,
        });
      }
      continue;
    }

    const baseSorted = [...baseSlot.types].sort();
    const valSorted = [...valSlot.types].sort();
    const minLen = Math.min(baseSorted.length, valSorted.length);
    let typeMismatch = false;
    for (let i = 0; i < minLen; i++) {
      if (baseSorted[i] !== valSorted[i]) {
        typeMismatch = true;
        blocking.push({
          code: 'PH_TYPE',
          severity: 'blocking',
          token: valSlot.tokens[0],
          position: pos,
          message: `${pos} つ目の差し込みの種類が違います（${baseSorted[i]} → ${valSorted[i]}）。`,
          detail: { expected: baseSorted[i], actual: valSorted[i] },
        });
        break;
      }
    }
    if (!typeMismatch && valSorted.length < baseSorted.length) {
      blocking.push({
        code: 'PH_MISSING',
        severity: 'blocking',
        token: baseSlot.tokens[0],
        position: pos,
        message: `${baseSlot.tokens[0]}（${pos} つ目の差し込み）の個数が不足しています。`,
      });
    } else if (!typeMismatch && valSorted.length > baseSorted.length) {
      blocking.push({
        code: 'PH_EXTRA',
        severity: 'blocking',
        token: valSlot.tokens[0],
        position: pos,
        message: `${valSlot.tokens[0]}（${pos} つ目の差し込み）が元の文言より多く含まれています。`,
      });
    }
  }

  for (const [pos, valSlot] of valPrintf) {
    if (!basePrintf.has(pos)) {
      blocking.push({
        code: 'PH_EXTRA',
        severity: 'blocking',
        token: valSlot.tokens[0],
        position: pos,
        message: `${valSlot.tokens[0]} は元の文言にない差し込みです。`,
      });
    }
  }

  // Compare percent literals %%
  const basePct = countPercentLiterals(baseScan.spans);
  const valPct = countPercentLiterals(valScan.spans);
  if (valPct < basePct) {
    blocking.push({
      code: 'PH_MISSING',
      severity: 'blocking',
      token: '%%',
      message: '%%（パーセント記号）が不足しています。',
    });
  } else if (valPct > basePct) {
    blocking.push({
      code: 'PH_EXTRA',
      severity: 'blocking',
      token: '%%',
      message: '%%（パーセント記号）が元の文言より多く含まれています。',
    });
  }

  // Compare named placeholders (ICU, Mustache, JS template literals, %#@name@)
  const baseNamed = groupNamedSpans(baseScan.spans);
  const valNamed = groupNamedSpans(valScan.spans);
  for (const [key, b] of baseNamed) {
    const v = valNamed.get(key);
    if (!v || v.count < b.count) {
      blocking.push({
        code: 'PH_MISSING',
        severity: 'blocking',
        token: b.token,
        message: `${b.token} が抜けています。`,
      });
    } else if (v.count > b.count) {
      blocking.push({
        code: 'PH_EXTRA',
        severity: 'blocking',
        token: v.token,
        message: `${v.token} が元の文言より多く含まれています。`,
      });
    }
  }
  for (const [key, v] of valNamed) {
    if (!baseNamed.has(key)) {
      blocking.push({
        code: 'PH_EXTRA',
        severity: 'blocking',
        token: v.token,
        message: `${v.token} は元の文言にない差し込みです。`,
      });
    }
  }

  // Soft warnings
  if (input.maxChars !== undefined && counted.count > input.maxChars) {
    const over = counted.count - input.maxChars;
    warnings.push({
      code: 'MAX_CHARS',
      severity: 'warning',
      message: `上限 ${input.maxChars} 字を ${over} 字超えています（確定はできます）。`,
      detail: { maxChars: input.maxChars, actual: counted.count, over },
    });
  }

  if (input.extractionState === 'stale') {
    warnings.push({
      code: 'STALE_ENTRY',
      severity: 'warning',
      message: 'コードで未使用（stale）の文言です。',
    });
  }

  if (input.otherLocales) {
    const missingLocales: LocaleCode[] = [];
    for (const [loc, text] of Object.entries(input.otherLocales)) {
      if (loc === input.locale) continue;
      if (isOtherLocaleUntranslated(text)) missingLocales.push(loc);
    }
    if (missingLocales.length > 0) {
      warnings.push({
        code: 'UNTRANSLATED',
        severity: 'warning',
        message: `他ロケール（${missingLocales.join(', ')}）が未訳または要確認です。`,
        detail: { locales: missingLocales },
      });
    }
  }

  const baseNl = countNewlines(input.baseline);
  const valNl = countNewlines(input.value);
  if (baseNl !== valNl) {
    warnings.push({
      code: 'NEWLINE_COUNT',
      severity: 'warning',
      message: `改行の数が元の文言と違います（元 ${baseNl} → 現在 ${valNl}）。`,
      detail: { expected: baseNl, actual: valNl },
    });
  }

  const [baseLead, baseTrail] = edgeSpaces(input.baseline);
  const [valLead, valTrail] = edgeSpaces(input.value);
  if (input.value.length > 0 && (baseLead !== valLead || baseTrail !== valTrail)) {
    warnings.push({
      code: 'EDGE_SPACE',
      severity: 'warning',
      message: '先頭か末尾の空白が変わっています。',
    });
  }

  return {
    ok: blocking.length === 0,
    blocking,
    warnings,
    charCount: counted.count,
    hasPlaceholders: baseScan.spans.length > 0 || valScan.spans.length > 0,
  };
}

/** Convenience wrapper that resolves baseline, metadata, and other locales from a CopyEntry. */
export function validateCopyEdit(
  entry: CopyEntry,
  edit: { locale: LocaleCode; value: string; form?: CopyEdit['form']; sourceLanguage: LocaleCode },
): CopyValidationResult {
  if (typeof edit.sourceLanguage !== 'string' || edit.sourceLanguage.length === 0) {
    throw new BragiToolError('SCHEMA_INVALID', 'sourceLanguage is required to validate copy edits', {
      issues: [{ path: 'sourceLanguage', message: 'required non-empty locale code' }],
    });
  }
  const pluralCategory = edit.form && 'plural' in edit.form ? edit.form.plural : undefined;
  let baseline = entry.label;
  if (entry.sourceRef.kind === 'xcstrings') {
    const srcText = entry.locales[edit.sourceLanguage];
    if (pluralCategory && srcText?.plural?.[pluralCategory]) {
      baseline = srcText.plural[pluralCategory]!.value;
    } else if (srcText?.unit) {
      baseline = srcText.unit.value;
    } else {
      baseline = entry.sourceRef.key;
    }
  } else {
    const firstText =
      entry.locales[edit.sourceLanguage] ??
      entry.locales[edit.locale] ??
      Object.values(entry.locales).find(t => t?.unit || t?.plural);
    if (pluralCategory && firstText?.plural?.[pluralCategory]) {
      baseline = firstText.plural[pluralCategory]!.value;
    } else if (firstText?.unit) {
      baseline = firstText.unit.value;
    }
  }

  const readonly = Boolean(
    entry.meta?.has_substitutions ||
    entry.meta?.shouldTranslate === false ||
    (edit.form && 'device' in edit.form),
  );

  return validateCopyValue({
    baseline,
    value: edit.value,
    locale: edit.locale,
    pluralCategory,
    maxChars: entry.maxChars?.[edit.locale],
    readonly,
    extractionState: entry.meta?.extractionState,
    otherLocales: entry.locales,
    placeholders: entry.placeholders,
  });
}
