import { readFile } from 'node:fs/promises';
import { buildConfig } from './build-config.mjs';

const pkg = JSON.parse(await readFile(new URL('package.json', import.meta.url), 'utf8'));

export default () => buildConfig(pkg.build, { packageVersion: pkg.version });
