// Proves the built bundle can register itself and answer: starts bundle/server.mjs the way the desktop app does, in a
// temporary home, makes the one registration call, then starts exactly what was written to .claude.json and asks it for
// get_context over MCP; then opens another place as Settings does and asks the same entries again. Nothing outside the
// temporary home is read or written.
//
//   node apps/desktop/smoke-mcp.mjs                                  the bundle, under this Node
//   node apps/desktop/smoke-mcp.mjs --app <Bragi.app/Contents/MacOS/Bragi>   the packaged app, as its own Node
//   --keep <empty dir>                                               use this as the home and leave it there
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { callMcp } from '../editor/test/fixtures/mcp-call.mjs';
import { stopServer } from '../editor/test/fixtures/stop-server.mjs';

const option = name => { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1]; };
const app = option('--app') && path.resolve(option('--app'));
const bundle = app ? path.resolve(path.dirname(app), '../Resources/server') : path.resolve(import.meta.dirname, 'bundle');
for (const file of ['server.mjs', 'mcp.mjs', 'dist/index.html']) await access(path.join(bundle, file));

const keep = option('--keep');
if (keep) await mkdir(keep, { recursive: true });
const home = await realpath(keep ?? await mkdtemp(path.join(os.tmpdir(), 'bragi-mcp-smoke-')));
const vault = path.join(home, 'notes');
await mkdir(path.join(vault, '.bragi', 'ledger'), { recursive: true });
await writeFile(path.join(vault, 'article.md'), '# Smoke article\n\nText.\n');
await writeFile(path.join(vault, '.bragi', 'ledger', 'D-2026-12-05-smoke.md'), '---\nid: D-2026-12-05-smoke\nscope: global\nkind: fact-policy\nstatus: active\ndecided_by: Sam\ndecided_at: 2026-12-05\nsource: written by hand\n---\n\nSMOKE-DECISION: state only the feelings the source gives.\n');
const configFile = path.join(home, 'app data', 'bragi.config.json');
await mkdir(path.dirname(configFile), { recursive: true });
await writeFile(configFile, JSON.stringify({ layout: 'plain', vault, drafts: '.bragi/runs', ledger: '.bragi/ledger', proposals: '.bragi/proposals' }));

// Nobody opens an article here: list_drafts and get_context read never-opened files from the index the editor keeps, and
// make no run for them. The list is read once first only so the index has finished its first fill.
const listedOnce = async origin => assert.equal((await fetch(`${origin}/api/dashboard`)).status, 200);
const noRuns = async folder => assert.deepEqual((await readdir(path.join(folder, '.bragi', 'runs')).catch(() => [])).filter(n => !n.startsWith('.')), [], `no run in ${folder}`);

// This machine's environment without anything that could point at the real home or settings.
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('BRAGI_') && k !== 'CLAUDE_CONFIG_DIR' && k !== 'CODEX_HOME' && k !== 'ELECTRON_RUN_AS_NODE'));
const isolated = { ...clean, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: path.join(home, '.config') };
const runtime = app ?? process.execPath;
const server = spawn(runtime, [path.join(bundle, 'server.mjs'), '--desktop', '--port', '0'], { env: { ...isolated, BRAGI_CONFIG: configFile, ...(app ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }, stdio: ['ignore', 'pipe', 'pipe'] });
let errors = '';
server.stderr.on('data', chunk => { errors += chunk; });
try {
  const origin = await new Promise((resolve, reject) => {
    server.stdout.on('data', chunk => { const m = /listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(String(chunk)); if (m) resolve(m[1]); });
    server.on('error', reject);
    server.on('exit', code => reject(new Error(`server exited ${code}: ${errors}`)));
  });
  const before = await (await fetch(`${origin}/api/mcp`)).json();
  assert.deepEqual(before.clients.slice(0, 4).map(c => c.id), ['claude-code', 'claude-desktop', 'cursor', 'codex']);
  assert.ok(before.clients.slice(4).every(c => c.mode === 'ownCli'), `unexpected extra clients: ${JSON.stringify(before.clients)}`);
  for (const client of before.clients) if (client.path !== undefined) assert.ok(client.path.startsWith(home + path.sep), `refusing to write outside the temporary home: ${client.path}`);
  await listedOnce(origin);
  const registered = [];
  for (const client of ['claude-code', 'claude-desktop', 'cursor']) {
    const response = await fetch(`${origin}/api/mcp/register`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ client }) });
    const done = await response.json();
    assert.equal(response.status, 200, JSON.stringify(done));
    assert.equal(done.state, 'current');
    const entry = JSON.parse(await readFile(done.path, 'utf8')).mcpServers.bragi;
    assert.deepEqual(entry.args, [path.join(bundle, 'mcp.mjs')]);
    assert.equal(entry.command, runtime);
    assert.deepEqual(entry.env, { BRAGI_CONFIG: configFile, ...(app ? { ELECTRON_RUN_AS_NODE: '1' } : {}) });
    const listed = await callMcp(entry, [['tools/call', { name: 'list_drafts', arguments: {} }]], { baseEnv: isolated });
    const slug = /"slug": "([^"]+)"/.exec(listed.results[0].content[0].text)[1];
    const { initialized, results: [context] } = await callMcp(entry, [['tools/call', { name: 'get_context', arguments: { slug } }]], { baseEnv: isolated });
    assert.ok(!context.isError, context.content[0].text);
    assert.match(context.content[0].text, /SMOKE-DECISION/);
    registered.push({ client, path: done.path, entry, server: initialized.serverInfo.name, slug });
    await noRuns(vault);
  }
  // Settings → open another place, as the page asks for it: the same registered entries now answer about the new place, and
  // every other saved choice is still in the settings file.
  const other = path.join(home, 'other notes');
  await mkdir(path.join(other, '.bragi', 'ledger'), { recursive: true });
  await writeFile(path.join(other, 'moved.md'), '# Moved article\n\nText.\n');
  // Outside the range picked below (the folder itself only): never listed.
  await mkdir(path.join(other, 'elsewhere'), { recursive: true });
  await writeFile(path.join(other, 'elsewhere', 'outside.md'), '# Outside the range\n');
  await writeFile(path.join(other, '.bragi', 'ledger', 'D-2026-12-08-moved.md'), '---\nid: D-2026-12-08-moved\nscope: global\nkind: fact-policy\nstatus: active\ndecided_by: Sam\ndecided_at: 2026-12-08\nsource: written by hand\n---\n\nSWITCHED-DECISION: name the button first.\n');
  const kept = JSON.parse(await readFile(configFile, 'utf8'));
  const moved = await fetch(`${origin}/api/setup/location`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ folder: other, scope: { kind: 'folder', folders: [''] } }) });
  assert.equal(moved.status, 200, await moved.clone().text());
  const after = JSON.parse(await readFile(configFile, 'utf8'));
  assert.equal(after.vault, other);
  for (const [key, value] of Object.entries(kept)) if (!['vault', 'scope', 'git'].includes(key)) assert.deepEqual(after[key], value, key);
  await listedOnce(origin);
  for (const { entry } of registered) {
    const listed = await callMcp(entry, [['tools/call', { name: 'list_drafts', arguments: {} }]], { baseEnv: isolated });
    const slugs = [...listed.results[0].content[0].text.matchAll(/"slug": "([^"]+)"/g)].map(m => m[1]);
    assert.equal(slugs.length, 1, listed.results[0].content[0].text);
    const { results: [context] } = await callMcp(entry, [['tools/call', { name: 'get_context', arguments: { slug: slugs[0] } }]], { baseEnv: isolated });
    assert.ok(!context.isError, context.content[0].text);
    assert.match(context.content[0].text, /SWITCHED-DECISION/);
    assert.doesNotMatch(context.content[0].text, /SMOKE-DECISION/);
    await noRuns(other);
  }
  console.log(JSON.stringify({ ok: true, runtime, home, registered }, null, 2));
} finally {
  await stopServer(server);
  if (!keep) await rm(home, { recursive: true, force: true });
}
