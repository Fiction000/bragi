// Bundles the editor server and the MCP server into one file each and puts the built page (apps/editor/dist) next to them:
// bundle/server.mjs, bundle/mcp.mjs and bundle/dist. server.mjs serves dist, and finds mcp.mjs, in its own directory. Run `npm run build` at the repo root first.
import { build } from 'esbuild';
import { access, cp, rm } from 'node:fs/promises';
import path from 'node:path';

const editor = path.resolve(import.meta.dirname, '../editor');
const mcp = path.resolve(import.meta.dirname, '../mcp');
const out = path.resolve(import.meta.dirname, 'bundle');

await access(path.join(editor, 'dist', 'index.html')).catch(() => { throw new Error('apps/editor/dist is missing. Run `npm run build` at the repo root first.'); });
await rm(out, { recursive: true, force: true });
for (const [entry, name] of [[path.join(editor, 'server.mjs'), 'server.mjs'], [path.join(mcp, 'src', 'server.ts'), 'mcp.mjs']]) {
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: { js: "import { createRequire as __bragiRequire } from 'node:module'; const require = __bragiRequire(import.meta.url);" },
    outfile: path.join(out, name),
  });
}
await cp(path.join(editor, 'dist'), path.join(out, 'dist'), { recursive: true });
