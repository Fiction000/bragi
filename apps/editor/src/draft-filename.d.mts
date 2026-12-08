export function normalizeFilenameKey(name: string): string;
export function stemOfFilename(filename: string): string;
export function filenameFromTitle(title: string): string;
export function validateExplicitFilename(
  rawName: unknown,
): { ok: true; stem: string; filename: string } | { ok: false; code: 'invalidFilename'; message: string };
