// Bundles the editor server and the MCP server into one file each and puts the built page (apps/editor/dist) next to them:
// bundle/server.mjs, bundle/mcp.mjs and bundle/dist. server.mjs serves dist, and finds mcp.mjs, in its own directory. Run `npm run build` at the repo root first.
import { build } from 'esbuild';
import { access, cp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

const editor = path.resolve(import.meta.dirname, '../editor');
const mcp = path.resolve(import.meta.dirname, '../mcp');
const out = path.resolve(import.meta.dirname, 'bundle');
const desktopPkg = JSON.parse(await readFile(new URL('package.json', import.meta.url), 'utf8'));
const bundledVersion = typeof desktopPkg?.version === 'string' && desktopPkg.version.trim() ? desktopPkg.version.trim() : '0.0.0-dev';

await access(path.join(editor, 'dist', 'index.html')).catch(() => { throw new Error('apps/editor/dist is missing. Run `npm run build` at the repo root first.'); });
await rm(out, { recursive: true, force: true });
for (const [entry, name] of [[path.join(editor, 'server.mjs'), 'server.mjs'], [path.join(mcp, 'src', 'server.ts'), 'mcp.mjs']]) {
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    define: {
      __BRAGI_BUNDLED_VERSION__: JSON.stringify(bundledVersion),
    },
    banner: { js: "import { createRequire as __bragiRequire } from 'node:module'; const require = __bragiRequire(import.meta.url);" },
    outfile: path.join(out, name),
  });
}
// Main needs the same executable search path before it forks the embedded server.
await build({
  entryPoints: [path.resolve(import.meta.dirname, '../../packages/core/src/cli-path.ts')],
  bundle: true, platform: 'node', format: 'cjs', target: 'node22',
  outfile: path.join(out, 'cli-path.cjs'),
});
await cp(path.join(editor, 'dist'), path.join(out, 'dist'), { recursive: true });
