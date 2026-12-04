// Bundles the editor server into one file and puts the built page (apps/editor/dist) next to it: bundle/server.mjs and bundle/dist.
// server.mjs serves dist from its own directory. Run `npm run build` at the repo root first.
import { build } from 'esbuild';
import { access, cp, rm } from 'node:fs/promises';
import path from 'node:path';

const editor = path.resolve(import.meta.dirname, '../editor');
const out = path.resolve(import.meta.dirname, 'bundle');

await access(path.join(editor, 'dist', 'index.html')).catch(() => { throw new Error('apps/editor/dist is missing. Run `npm run build` at the repo root first.'); });
await rm(out, { recursive: true, force: true });
await build({
  entryPoints: [path.join(editor, 'server.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: { js: "import { createRequire as __bragiRequire } from 'node:module'; const require = __bragiRequire(import.meta.url);" },
  outfile: path.join(out, 'server.mjs'),
});
await cp(path.join(editor, 'dist'), path.join(out, 'dist'), { recursive: true });
