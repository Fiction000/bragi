export type OnboardingFinishOutcome =
  | { kind: 'complete'; nextUrl: string | undefined }
  | { kind: 'rule_save_failed'; nextUrl: string | undefined };

export function resolveFinishOutcome(input: {
  sample: boolean;
  done?: { sampleUrl?: unknown; initialRuleSaved?: unknown } | null;
}): OnboardingFinishOutcome;
