// Reads what `codesign -dvv` prints about a signature, for the build and for verify-signed.mjs.
import { must } from './run.mjs';

export const authorityOf = text => /^Authority=(Developer ID Application: .+)$/m.exec(text)?.[1] ?? null;

export function signatureProblems(text, { runtime }) {
  const flags = /^CodeDirectory .*\bflags=0x[0-9a-f]+\(([^)]*)\)/m.exec(text)?.[1].split(',') ?? [];
  const problems = [];
  if (flags.includes('adhoc') || /^Signature=adhoc$/m.test(text)) problems.push('signed ad hoc');
  // codesign lists the signing certificate first.
  if (!/^Authority=Developer ID Application: /.test(/^Authority=.*$/m.exec(text)?.[0] ?? '')) problems.push('not signed with a Developer ID Application certificate');
  if (runtime && !flags.includes('runtime')) problems.push('hardened runtime is off');
  if (!/^Timestamp=\S/m.test(text)) problems.push('no secure timestamp');
  return problems;
}

// Throws unless the signature on `target` is valid and fit for distribution; returns the signing authority.
export async function checkSignature(run, target, { runtime }) {
  await must(run, 'codesign', ['--verify', '--deep', '--strict', '--verbose=2', target]);
  const { stderr } = await must(run, 'codesign', ['-dvv', target]);
  const problems = signatureProblems(stderr, { runtime });
  if (problems.length) throw new Error(`${target}: ${problems.join('; ')}`);
  return authorityOf(stderr);
}
