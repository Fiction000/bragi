// Builds the self-contained distributable npm package under ./dist/ (or --out-dir).
// Always removes the output directory before compiling so removed source files cannot survive as stale packaged artifacts.
import { build } from 'esbuild';
import { access, chmod, cp, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CJS_SHIM =
  "import { createRequire as __bragiRequire } from 'node:module'; const require = __bragiRequire(import.meta.url);";

export async function buildDist({
  repoRoot = path.resolve(import.meta.dirname, '..'),
  outDir = path.join(repoRoot, 'dist'),
  editorDist = path.join(repoRoot, 'apps', 'editor', 'dist'),
} = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedOut = path.resolve(outDir);
  const resolvedEditorDist = path.resolve(editorDist);
  const contractsSrc = path.join(resolvedRoot, 'packages', 'core', 'contracts');
  const rootPkg = JSON.parse(await readFile(path.join(resolvedRoot, 'package.json'), 'utf8'));
  const bundledVersion = typeof rootPkg?.version === 'string' && rootPkg.version.trim() ? rootPkg.version.trim() : '0.0.0-dev';

  await access(path.join(resolvedEditorDist, 'index.html')).catch(() => {
    throw new Error(`${path.relative(resolvedRoot, path.join(resolvedEditorDist, 'index.html'))} is missing. Run \`npm run build -w @wle/editor\` first.`);
  });

  // Clean output directory before compiling to prevent stale artifacts from surviving into packed tarballs.
  await rm(resolvedOut, { recursive: true, force: true });
  await mkdir(resolvedOut, { recursive: true });

  const targets = [
    {
      entry: path.join(resolvedRoot, 'packages', 'core', 'src', 'bragi.ts'),
      outfile: path.join(resolvedOut, 'bragi.mjs'),
      executable: true,
      addShebang: false, // bragi.ts already starts with #!/usr/bin/env node
    },
    {
      entry: path.join(resolvedRoot, 'apps', 'mcp', 'src', 'server.ts'),
      outfile: path.join(resolvedOut, 'mcp.mjs'),
      executable: true,
      addShebang: false, // server.ts already starts with #!/usr/bin/env node
    },
    {
      entry: path.join(resolvedRoot, 'apps', 'editor', 'server.mjs'),
      outfile: path.join(resolvedOut, 'server.mjs'),
      executable: true,
      addShebang: true,
    },
    {
      entry: path.join(resolvedRoot, 'packages', 'core', 'src', 'index.ts'),
      outfile: path.join(resolvedOut, 'index.mjs'),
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
      define: {
        __BRAGI_BUNDLED_VERSION__: JSON.stringify(bundledVersion),
      },
      banner: {
        js: target.addShebang ? `#!/usr/bin/env node\n${CJS_SHIM}` : CJS_SHIM,
      },
      outfile: target.outfile,
    });

    if (target.executable) {
      const head = (await readFile(target.outfile, 'utf8')).slice(0, 128);
      const lines = head.split(/\r?\n/);
      if (lines[0] !== '#!/usr/bin/env node') {
        throw new Error(`Expected shebang on line 1 of ${path.relative(resolvedRoot, target.outfile)}, got: ${JSON.stringify(lines[0])}`);
      }
      if (lines[1]?.startsWith('#!')) {
        throw new Error(`Duplicate shebang detected in ${path.relative(resolvedRoot, target.outfile)}`);
      }
      if (process.platform !== 'win32') {
        await chmod(target.outfile, 0o755);
      }
    }
  }

  await cp(contractsSrc, path.join(resolvedOut, 'contracts'), { recursive: true });
  await cp(resolvedEditorDist, path.join(resolvedOut, 'dist'), { recursive: true });
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out-dir') opts.outDir = argv[++i];
    else if (arg === '--editor-dist') opts.editorDist = argv[++i];
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildDist(parseCliArgs(process.argv.slice(2)));
}
