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

export default defineConfig({ plugins: [react(), precompress()], build: { outDir: 'dist' } });
