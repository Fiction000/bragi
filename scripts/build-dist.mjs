// Builds the self-contained distributable npm package under ./dist/.
// Always removes ./dist/ before compiling so removed source files cannot survive as stale packaged artifacts.
import { build } from 'esbuild';
import { access, chmod, cp, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const outDir = path.join(repoRoot, 'dist');
const editorDist = path.join(repoRoot, 'apps', 'editor', 'dist');
const contractsSrc = path.join(repoRoot, 'packages', 'core', 'contracts');

await access(path.join(editorDist, 'index.html')).catch(() => {
  throw new Error('apps/editor/dist/index.html is missing. Run `npm run build -w @wle/editor` first.');
});

// Clean dist/ before compiling to prevent stale artifacts from surviving into packed tarballs.
await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const CJS_SHIM =
  "import { createRequire as __bragiRequire } from 'node:module'; const require = __bragiRequire(import.meta.url);";

const targets = [
  {
    entry: path.join(repoRoot, 'packages', 'core', 'src', 'bragi.ts'),
    outfile: path.join(outDir, 'bragi.mjs'),
    executable: true,
    addShebang: false, // bragi.ts already starts with #!/usr/bin/env node
  },
  {
    entry: path.join(repoRoot, 'apps', 'mcp', 'src', 'server.ts'),
    outfile: path.join(outDir, 'mcp.mjs'),
    executable: true,
    addShebang: false, // server.ts already starts with #!/usr/bin/env node
  },
  {
    entry: path.join(repoRoot, 'apps', 'editor', 'server.mjs'),
    outfile: path.join(outDir, 'server.mjs'),
    executable: true,
    addShebang: true,
  },
  {
    entry: path.join(repoRoot, 'packages', 'core', 'src', 'index.ts'),
    outfile: path.join(outDir, 'index.mjs'),
    executable: false,
    addShebang: false,
  },
];

for (const target of targets) {
  await build({
    entryPoints: [target.entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: target.addShebang ? `#!/usr/bin/env node\n${CJS_SHIM}` : CJS_SHIM,
    },
    outfile: target.outfile,
  });

  if (target.executable) {
    const head = (await readFile(target.outfile, 'utf8')).slice(0, 128);
    const lines = head.split(/\r?\n/);
    if (lines[0] !== '#!/usr/bin/env node') {
      throw new Error(`Expected shebang on line 1 of ${path.relative(repoRoot, target.outfile)}, got: ${JSON.stringify(lines[0])}`);
    }
    if (lines[1]?.startsWith('#!')) {
      throw new Error(`Duplicate shebang detected in ${path.relative(repoRoot, target.outfile)}`);
    }
    if (process.platform !== 'win32') {
      await chmod(target.outfile, 0o755);
    }
  }
}

await cp(contractsSrc, path.join(outDir, 'contracts'), { recursive: true });
await cp(editorDist, path.join(outDir, 'dist'), { recursive: true });
