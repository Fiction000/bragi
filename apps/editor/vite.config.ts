import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const brotli = promisify(brotliCompress), gz = promisify(gzip);

// The server sends these copies to a browser that accepts them, so scripts and styles are not compressed per request.
function precompress(): Plugin {
  let outDir = 'dist';
  return {
    name: 'bragi-precompress',
    apply: 'build',
    configResolved(config) { outDir = path.resolve(config.root, config.build.outDir); },
    async closeBundle() {
      const assets = path.join(outDir, 'assets');
      await Promise.all((await readdir(assets)).filter(name => /\.(js|css|svg)$/.test(name)).map(async name => {
        const file = path.join(assets, name), bytes = await readFile(file);
        await writeFile(`${file}.br`, await brotli(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }));
        await writeFile(`${file}.gz`, await gz(bytes, { level: 9 }));
      }));
    },
  };
}

// Modern browsers and Electron 45+ support WOFF2; drop legacy .woff fallbacks from @fontsource CSS
// so Vite never emits 700+ duplicate .woff files (~21 MB) into the editor bundle and npm tarball.
function dropLegacyWoff(): Plugin {
  return {
    name: 'bragi-drop-legacy-woff',
    enforce: 'pre',
    transform(code, id) {
      const cleanId = id.split('?')[0].replaceAll('\\', '/');
      if (!cleanId.endsWith('.css') || !cleanId.includes('/@fontsource/')) return null;
      const next = code.replace(/,\s*url\([^)]+\.woff\)\s*format\(['"]woff['"]\)/g, '');
      if (next === code) return null;
      return { code: next, map: null };
    },
  };
}

export default defineConfig({ plugins: [dropLegacyWoff(), react(), precompress()], build: { outDir: 'dist' } });
