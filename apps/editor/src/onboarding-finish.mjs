// Pure helper for deciding whether Step 4 onboarding can transition straight into the editor
// or must pause on an explicit non-silent alert because the opted-in first style rule was not saved.

/**
 * @param {{ sample: boolean; done?: { sampleUrl?: unknown; initialRuleSaved?: unknown } | null }} input
 * @returns {{ kind: 'complete' | 'rule_save_failed'; nextUrl: string | undefined }}
 */
export function resolveFinishOutcome({ sample, done }) {
  const nextUrl = sample && typeof done?.sampleUrl === 'string' ? done.sampleUrl : undefined;
  if (done?.initialRuleSaved === false) {
    return { kind: 'rule_save_failed', nextUrl };
  }
  return { kind: 'complete', nextUrl };
}
