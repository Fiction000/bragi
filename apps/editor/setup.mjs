// First launch of the desktop app: the writer picks a folder and an agent on screen, and this writes the settings file
// the server then runs from. Nothing here is needed when the server is started with flags or environment (cms mode).
import { promises as fs, constants } from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite, atomicWriteOnce } from './atomic.mjs';
import { checkScope, folderTree, hasObsidian, listScoped, MAX_FILES, obsidianFolders, suggestedFolders } from './scope.mjs';
import { detectGit, excludeBragi } from './git.mjs';
import { claudeCliAgent } from './judgments.mjs';
import { anthropicComplete, keychainAnthropicKey, KEYCHAIN_ACCOUNT, KEYCHAIN_SERVICE } from './agent.mjs';
import { listMarkdown, STATE_DIR, titleFor } from './plain.mjs';

export const AGENTS = ['claude', 'anthropic'];
const LAYOUT = { drafts: `${STATE_DIR}/runs`, ledger: `${STATE_DIR}/ledger`, proposals: `${STATE_DIR}/proposals` };

// A Finder-launched app gets a bare PATH, so the usual install places are tried as well.
const SYSTEM_DIRS = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin'];
export async function findClaude({ env = process.env, home = os.homedir(), systemDirs = SYSTEM_DIRS } = {}) {
  const dirs = [...(env.PATH ?? '').split(path.delimiter).filter(Boolean), path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), ...systemDirs];
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
  for (const dir of dirs) for (const name of names) {
    const file = path.join(dir, name);
    try { await fs.access(file, constants.X_OK); if ((await fs.stat(file)).isFile()) return file; } catch { /* next */ }
  }
  return null;
}

export async function setupFacts({ env = process.env } = {}) {
  return { home: os.homedir(), claude: await findClaude({ env }), keychain: process.platform === 'darwin', hasKey: Boolean(env.BRAGI_ANTHROPIC_API_KEY || keychainAnthropicKey()) };
}

const fail = (message, status = 400, code = undefined) => Object.assign(new Error(message), { status, code });

// The key goes to Keychain through `security -i` on stdin, so it never appears in a process's arguments.
function storeKey(key) {
  if (!/^[A-Za-z0-9_-]{20,300}$/.test(key)) return Promise.reject(fail('That does not look like an Anthropic API key', 400, 'badKey'));
  if (process.platform !== 'darwin') return Promise.resolve(false);
  return new Promise((resolve, reject) => {
    const child = execFile('security', ['-i'], { timeout: 10_000 }, error => (error ? reject(fail('Could not save the key to Keychain', 500, 'keychain')) : resolve(true)));
    // If security exits early, the write fails with EPIPE; the exit callback already reports it.
    child.stdin.on('error', () => {});
    child.stdin.end(`add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -w ${key}\n`);
  });
}

const SAMPLE = {
  ja: { name: 'Bragi へようこそ.md', text: '# Bragi へようこそ\n\nこれはサンプルの記事です。好きに書き換えてください。\n\n## 書いて、エージェントに見てもらう\n\n節の見出しの横にある「この節をレビュー」を押すと、エージェントが直しを提案します。採るか捨てるかは、あなたが決めます。\n\n## 確定すると、判断が残る\n\n書き終えたら「直し終えた」を押します。この記事での直しから、次の記事でも守りたい判断の候補が出ます。採用した判断は、次の記事からエージェントに渡ります。\n' },
  en: { name: 'Welcome to Bragi.md', text: '# Welcome to Bragi\n\nThis is a sample article. Change anything you like.\n\n## Write, then ask the agent\n\nPress "Review this section" next to a heading and the agent suggests edits. You decide which to keep.\n\n## Finish, and your decisions stay\n\nWhen you are done, press "Finish editing". Your edits turn into candidate decisions for the next article. The ones you adopt go to the agent from then on.\n' },
};

// The folder checks are shared by setup and the read-only inspection, so a folder the screen shows is one setup accepts.
export async function resolveFolder(folder, { home = os.homedir() } = {}) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || folder.includes('\0')) throw fail('Choose a folder', 400, 'folder');
  let root;
  try { root = await fs.realpath(folder); } catch { throw fail('That folder does not exist', 400, 'missing'); }
  if (!(await fs.stat(root)).isDirectory()) throw fail('That is not a folder', 400, 'notFolder');
  if (root === path.parse(root).root || root === (await fs.realpath(home))) throw fail('Choose a folder inside your home folder, not the whole disk or home', 400, 'tooBroad');
  return root;
}

const writable = root => fs.access(root, constants.W_OK).then(() => true, () => false);
const sampleSpot = home => path.join(home, 'Documents', 'Bragi');

async function titlesOf(root, files) {
  const out = [];
  for (const rel of files) {
    let head = '';
    try { const handle = await fs.open(path.join(root, rel), 'r'); try { const { bytesRead, buffer } = await handle.read(Buffer.alloc(8192), 0, 8192, 0); head = buffer.subarray(0, bytesRead).toString('utf8'); } finally { await handle.close(); } } catch { /* the title falls back to the file name */ }
    out.push({ path: rel, title: titleFor(rel, head) });
  }
  return out;
}

/** What the range screens show about a folder. Reads only: nothing is created, not even .bragi. */
export async function inspectFolder(folder, { home = os.homedir(), env = process.env } = {}) {
  const root = await resolveFolder(folder, { home });
  const [obsidian, folders, tree, git, listing, canWrite] = await Promise.all([hasObsidian(root), obsidianFolders(root), folderTree(root), detectGit(root, { env }), listScoped(root, null), writable(root)]);
  return {
    root, name: path.basename(root), obsidian, obsidianFolders: folders, total: tree.total, over: tree.total > MAX_FILES, capped: tree.capped, deeper: tree.deeper,
    folders: tree.folders, top: tree.top, writable: canWrite, git,
    suggested: { obsidian: suggestedFolders('obsidian', tree), github: suggestedFolders('github', tree), folder: suggestedFolders('folder', tree) },
    preview: await titlesOf(root, listing.files.slice(0, 5)),
  };
}

/** How many articles a range would list, and the first three titles, for the line under the range screen. Reads only. */
export async function previewScope(folder, scope, { home = os.homedir() } = {}) {
  const root = await resolveFolder(folder, { home });
  const checked = await checkScope(root, scope, { allowEmpty: true });
  const { files, limits } = await listScoped(root, checked);
  return { count: files.length, titles: (await titlesOf(root, files.slice(0, 3))).map(t => t.title), limits };
}

// A GitHub range needs a clone. "No git program" and "not a clone" are told apart because the writer fixes them differently.
async function checkGit(root, env) {
  const found = await detectGit(root, { env });
  if (!found.available) throw fail('git was not found on this Mac', 400, 'noGit');
  if (!found.repo) throw fail('That folder is not a git repository', 400, 'notRepo');
}

/** Validates the choice, prepares the folder and writes the settings file. Returns what the server needs to switch to it. */
export async function applySetup({ configFile, folder, agent, apiKey, lang = 'ja', scope: rawScope = null, sample: wantSample = false, env = process.env, lookup = {}, home = os.homedir() }) {
  if (!configFile) throw fail('No settings file is configured (BRAGI_CONFIG)', 500);
  let root = null;
  if (wantSample) {
    // The sample folder is only looked at here; it is created after the agent is known to work, so a refused setup leaves nothing behind.
    const spot = await fs.stat(sampleSpot(home)).catch(() => null);
    if (spot && !spot.isDirectory()) throw fail('~/Documents/Bragi is a file, not a folder', 400, 'notFolder');
  } else {
    root = await resolveFolder(folder, { home });
    if (!(await writable(root))) throw fail('Bragi cannot write to that folder', 400, 'readOnly');
  }
  let scope = null, git = null;
  if (!wantSample && rawScope) {
    scope = await checkScope(root, rawScope);
    if (scope.kind === 'github') { await checkGit(root, env); git = { commit: true }; }
  }
  if (!AGENTS.includes(agent)) throw fail('Choose an agent', 400, 'agent');
  let claudeBin = null;
  if (agent === 'claude') {
    claudeBin = await findClaude({ env, ...lookup });
    if (!claudeBin) throw fail('Claude Code was not found. Install it, or choose an API key.', 400, 'noClaude');
  } else if (apiKey) {
    await storeKey(String(apiKey));
    // This process uses the new key at once, even when an older one is in the environment.
    env.BRAGI_ANTHROPIC_API_KEY = String(apiKey);
  } else if (!(env.BRAGI_ANTHROPIC_API_KEY || keychainAnthropicKey())) throw fail('Enter an API key', 400, 'noKey');
  const text = SAMPLE[lang === 'en' ? 'en' : 'ja'];
  let sample = null;
  if (wantSample) {
    await fs.mkdir(sampleSpot(home), { recursive: true });
    root = await resolveFolder(sampleSpot(home), { home });
    if (!(await writable(root))) throw fail('Bragi cannot write to that folder', 400, 'readOnly');
    scope = { kind: 'sample', folders: [''] };
    // Written only where no file has that name: a sample the writer already changed is theirs now.
    if (await atomicWriteOnce(path.join(root, text.name), text.text)) sample = text.name;
  }
  for (const dir of Object.values(LAYOUT)) await fs.mkdir(path.join(root, dir), { recursive: true });
  if (git) await excludeBragi(root, { env });
  if ((await listMarkdown(root)).length === 0) {
    await atomicWrite(path.join(root, text.name), text.text);
    sample = text.name;
  }
  const settings = { layout: 'plain', vault: root, ...LAYOUT, agent, ...(claudeBin ? { claudeBin } : {}), ...(lang === 'en' || lang === 'ja' ? { lang } : {}), ...(scope ? { scope } : {}), ...(git ? { git } : {}) };
  await fs.mkdir(path.dirname(configFile), { recursive: true });
  await atomicWrite(configFile, JSON.stringify(settings, null, 2) + '\n');
  applyAgentSettings(settings, env, { override: true });
  return { root, sample, settings, scope, git };
}

/** "Change the range" after setup: re-checks the new range against the folder and rewrites only `scope` (and `git`) in the settings. */
export async function applyScope({ configFile, root, scope: rawScope, env = process.env }) {
  if (!configFile) throw fail('No settings file is configured (BRAGI_CONFIG)', 500);
  const scope = await checkScope(root, rawScope);
  if (scope.kind === 'github') await checkGit(root, env);
  const saved = JSON.parse(await fs.readFile(configFile, 'utf8'));
  const { git: _old, ...rest } = saved;
  const next = { ...rest, scope, ...(scope.kind === 'github' ? { git: { commit: true } } : {}) };
  await atomicWrite(configFile, JSON.stringify(next, null, 2) + '\n');
  if (scope.kind === 'github') await excludeBragi(root, { env });
  return { scope, git: next.git ?? null };
}

/** At startup the environment wins over the saved settings; a choice made on the setup screen wins over both. */
export function applyAgentSettings(settings, env = process.env, { override = false } = {}) {
  if (settings.agent && (override || !env.BRAGI_AGENT)) env.BRAGI_AGENT = settings.agent;
  if (settings.claudeBin && (override || !env.BRAGI_CLAUDE_BIN)) env.BRAGI_CLAUDE_BIN = settings.claudeBin;
}

/** Judgment candidates come from the same agent the writer chose, unless BRAGI_DISTILL says otherwise. */
export function distillForAgent(env = process.env) {
  if (env.BRAGI_DISTILL === 'claude') return claudeCliAgent({ command: env.BRAGI_CLAUDE_BIN || 'claude', model: env.BRAGI_DISTILL_MODEL || '' });
  if (env.BRAGI_AGENT === 'claude') return claudeCliAgent({ command: env.BRAGI_CLAUDE_BIN || 'claude', model: env.BRAGI_DISTILL_MODEL || '' });
  if (env.BRAGI_AGENT === 'anthropic') {
    const apiKey = env.BRAGI_ANTHROPIC_API_KEY || keychainAnthropicKey();
    return apiKey ? anthropicComplete({ apiKey, model: env.BRAGI_DISTILL_MODEL || env.BRAGI_AGENT_MODEL || undefined, baseUrl: env.BRAGI_ANTHROPIC_BASE_URL || undefined }) : null;
  }
  return null;
}
