import type { CopyPlaceholder, CopyPlaceholderType, LocaleCode } from './catalog.ts';
import { scanPlaceholders, type PlaceholderSpan } from './placeholders.ts';

/** Default visual sample lengths per design §6.4 when no explicit `sample` is provided. */
export const DEFAULT_PLACEHOLDER_LENGTH: Readonly<Record<CopyPlaceholderType, number>> = {
  int: 3,
  float: 4,
  object: 6,
  cstring: 6,
  percent_literal: 1,
  char: 1,
  pointer: 6,
  name: 6,
};

export interface CopyCharCountResult {
  count: number;
  literalCount: number;
  placeholderCount: number;
  substitutedLength: number;
}

const segmenters = new Map<string, Intl.Segmenter>();

function getSegmenter(locale: LocaleCode): Intl.Segmenter {
  let seg = segmenters.get(locale);
  if (!seg) {
    try {
      seg = new Intl.Segmenter(locale, { granularity: 'grapheme' });
    } catch {
      seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
    }
    segmenters.set(locale, seg);
  }
  return seg;
}

/** Counts grapheme clusters using Intl.Segmenter(locale, { granularity: 'grapheme' }). */
export function countGraphemes(text: string, locale: LocaleCode = 'ja'): number {
  if (text.length === 0) return 0;
  let count = 0;
  for (const _ of getSegmenter(locale).segment(text)) count++;
  return count;
}

function findSample(
  ph: CopyPlaceholder,
  samples: readonly CopyPlaceholder[] | undefined,
): string | undefined {
  if (ph.sample !== undefined) return ph.sample;
  if (!samples || samples.length === 0) return undefined;
  const exact = samples.find(s => s.token === ph.token && s.sample !== undefined);
  if (exact?.sample !== undefined) return exact.sample;
  if (ph.syntax === 'printf' && ph.type !== 'percent_literal' && ph.position > 0) {
    const byPos = samples.find(
      s => s.syntax === 'printf' && s.position === ph.position && s.type === ph.type && s.sample !== undefined,
    );
    if (byPos?.sample !== undefined) return byPos.sample;
  }
  return undefined;
}

export function countCopyCharsWithSpans(
  text: string,
  locale: LocaleCode,
  spans: readonly PlaceholderSpan[],
  samples?: readonly CopyPlaceholder[],
): CopyCharCountResult {
  let literalCount = 0;
  let substitutedLength = 0;
  let cursor = 0;

  for (const span of spans) {
    if (span.start > cursor) {
      literalCount += countGraphemes(text.slice(cursor, span.start), locale);
    }
    const sample = findSample(span.placeholder, samples);
    substitutedLength += sample !== undefined
      ? countGraphemes(sample, locale)
      : DEFAULT_PLACEHOLDER_LENGTH[span.placeholder.type];
    cursor = span.end;
  }
  if (cursor < text.length) {
    literalCount += countGraphemes(text.slice(cursor), locale);
  }
  return {
    count: literalCount + substitutedLength,
    literalCount,
    placeholderCount: spans.length,
    substitutedLength,
  };
}

/**
 * Counts user-visible characters in `text`: grapheme clusters for literal segments plus
 * substituted sample lengths for placeholders (preferring explicit `sample` over §6.4 defaults).
 */
export function countCopyChars(
  text: string,
  locale: LocaleCode = 'ja',
  placeholders?: readonly CopyPlaceholder[],
): CopyCharCountResult {
  const { spans } = scanPlaceholders(text);
  return countCopyCharsWithSpans(text, locale, spans, placeholders);
}
