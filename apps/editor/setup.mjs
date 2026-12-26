// First launch of the desktop app: the writer picks a folder and an agent on screen, and this writes the settings file
// the server then runs from. Nothing here is needed when the server is started with flags or environment (cms mode).
import { promises as fs, constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_HYGIENE, isValidHygieneDays, loadSettings } from '@wle/core';
import { atomicWrite, atomicWriteOnce } from './atomic.mjs';
import { checkScope, folderTree, hasObsidian, listScoped, NARROW_FROM, obsidianFolders, suggestedFolders } from './scope.mjs';
import { detectGit, excludeBragi } from './git.mjs';
import { defaultSecrets, KEY_SHAPE } from './secrets.mjs';
import { DESCRIPTORS, descriptorFor } from './providers/descriptors.mjs';
import { asProviderError, failureFields } from './providers/errors.mjs';
import { codexDefaultModel, validCodexModel } from './providers/adapters/codex-cli.mjs';
import { findCli, registry } from './providers/registry.mjs';
import { listMarkdown, STATE_DIR, titleFor } from './plain.mjs';
import { publicWorkspace, recentWorkspaces, rememberWorkspace } from './workspaces.mjs';
import { normalizeAgentEnv, resolveProviderSettings } from './providers/settings.mjs';

// The providers the screens offer, in the registry's order: one found on this machine (a CLI) or one a key opens (an API).
// The runs server is chosen through the environment only. The short name is what the settings file has always said (§4.7).
const PICKABLE = DESCRIPTORS.filter(d => d.detect || d.key);
export const AGENTS = PICKABLE.map(d => d.name);
export const NO_AGENT = 'none';
const pickable = agent => PICKABLE.find(d => d.name === agent) ?? null;
const LAYOUT = { drafts: `${STATE_DIR}/runs`, ledger: `${STATE_DIR}/ledger`, proposals: `${STATE_DIR}/proposals` };

/** Claude Code on PATH or in the usual install places a Finder-launched app does not have on PATH, or null. */
export const findClaude = options => findCli(descriptorFor('claude-cli'), options);

// Whether a provider's key is there: chosen in this process, in the environment, or in the store. Never what it is.
const hasKey = async (descriptor, env, secrets) => Boolean(secrets.chosen(descriptor.key.keychainAccount) || env[descriptor.key.envVar] || (await secrets.get(descriptor.key.keychainAccount)));
const hasAnthropicKey = (env, secrets) => hasKey(descriptorFor('anthropic'), env, secrets);

/**
 * The cards both screens draw, in the registry's order. Facts only: whether a CLI was found (and, for the setup screen
 * that shows it, where), whether a key is there and what keys look like. Never a key.
 */
export async function agentOptions({ env = process.env, secrets = defaultSecrets(), lookup = {} } = {}) {
  const found = await registry.detect({ env, ...lookup, keychain: () => null });
  return Promise.all(PICKABLE.map(async d => {
    const base = { id: d.id, agent: d.name, kind: d.detect ? 'cli' : 'apiKey', label: d.label };
    if (d.key) return { ...base, detected: true, keyConfigured: await hasKey(d, env, secrets), keyPrefixes: [...d.key.prefixes] };
    const at = found.find(f => f.id === d.id)?.path;
    const home = lookup.home ?? env.HOME ?? os.homedir();
    const bin = at?.startsWith(home + path.sep) ? '~' + at.slice(home.length) : at;
    const defaultModel = d.name === 'codex' && at ? await codexDefaultModel(env, home) : null;
    const model = d.name === 'codex' && env.BRAGI_AGENT === 'codex' && validCodexModel(env.BRAGI_AGENT_MODEL) ? env.BRAGI_AGENT_MODEL : null;
    return { ...base, detected: Boolean(at), ...(bin ? { bin } : {}), ...(defaultModel ? { defaultModel } : {}), ...(model ? { model } : {}), ...(d.installUrl ? { installUrl: d.installUrl } : {}) };
  }));
}

/** `keychain`: a key entered here is kept across restarts (the Keychain, or safeStorage on Windows and Linux). */
export async function setupFacts({ env = process.env, secrets = defaultSecrets(), lookup = {} } = {}) {
  return { home: os.homedir(), keychain: await secrets.canPersist(), agents: await agentOptions({ env, secrets, lookup }) };
}

const GONE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);
/**
 * Why a saved writing folder can no longer be used, or null when it can. Only the folder's own name goes out, so the page
 * never sees where on the disk it was. Never throws: it is asked while something else has already gone wrong.
 */
export async function savedFolderProblem(folder) {
  const problem = reason => ({ name: path.basename(folder), reason });
  let info;
  try { info = await fs.stat(folder); } catch (error) { return problem(GONE.has(error.code) ? 'not_found' : 'unreadable'); }
  if (!info.isDirectory()) return problem('not_directory');
  try { await fs.readdir(folder); } catch { return problem('unreadable'); }
  return null;
}

// Where the writer writes. Opening another place rewrites these and nothing else.
const LOCATION = ['layout', 'vault', 'drafts', 'ledger', 'proposals', 'taskNotes', 'scope', 'git'];
// What the setup screen chooses again. Every other saved preference (language, author, labels) survives a new folder.
const CHOSEN = [...LOCATION, 'agent', 'claudeBin', 'provider'];
async function savedSettings(configFile) {
  let saved;
  try { saved = JSON.parse(await fs.readFile(configFile, 'utf8')); } catch { return {}; }
  return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
}

const fail = (message, status = 400, code = undefined) => Object.assign(new Error(message), { status, code });

const checkKey = key => { if (typeof key !== 'string' || !KEY_SHAPE.test(key)) throw fail('That does not look like an Anthropic API key', 400, 'badKey'); };

/**
 * The agent half of setup and settings, read only: which provider, its program on this machine or the key just entered,
 * and (with `probe`) a connection check of exactly that, before anything is written. A key already kept is not checked
 * again: nothing new was entered. A failed check is refused with its kind (§4.5); the answer never carries the key.
 */
async function checkAgent({ agent, model = '', apiKey, env, lookup, secrets, probe }) {
  const descriptor = pickable(agent);
  if (!descriptor) throw fail('Choose an agent', 400, 'agent');
  if (agent === 'codex' && model !== '' && !validCodexModel(model)) {
    throw Object.assign(fail('Invalid Codex model', 400, 'probe'), { failure: { errorCode: 'invalid_model', provider: descriptor.id } });
  }
  let bin = null, key = null;
  if (descriptor.detect) {
    bin = await findCli(descriptor, { env, ...lookup });
    if (!bin && agent === 'codex') throw Object.assign(fail('Codex was not found', 400, 'probe'), { failure: { errorCode: 'not_installed', provider: descriptor.id } });
    if (!bin) throw fail('Claude Code was not found. Install it, or choose an API key.', 400, 'noClaude');
  } else if (apiKey !== undefined && apiKey !== null && apiKey !== '') {
    key = String(apiKey);
    checkKey(key);
  } else if (!(await hasKey(descriptor, env, secrets))) throw fail('Enter an API key', 400, 'noKey');
  if (probe && (bin || key)) {
    try { await probe({ id: descriptor.id, ...(bin ? { bin } : {}), ...(key ? { apiKey: key } : {}) }, env); }
    catch (error) {
      const { errorCode, provider, retryAfterMs } = failureFields(asProviderError(error, descriptor.id));
      throw Object.assign(fail('The agent did not answer the connection check', 400, 'probe'), { failure: { errorCode, ...(provider ? { provider } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) } });
    }
  }
  const choice = agent === 'codex'
    ? { agent, provider: { id: descriptor.id, bin, ...(model ? { model } : {}) } }
    : { agent, ...(bin ? { claudeBin: bin } : {}) };
  return { descriptor, choice, key };
}

/** Validates an agent choice read-only (including connection probe) before onboarding finishes; writes nothing. */
export async function validateSetupAgent({ agent, model = '', apiKey, env = process.env, lookup = {}, secrets = defaultSecrets(), probe = null }) {
  const noAgent = agent === null || agent === NO_AGENT;
  if (noAgent) return { ok: true };
  await checkAgent({ agent, model, apiKey, env, lookup, secrets, probe });
  return { ok: true };
}

// Two cohesive articles. The first teaches review, finishing and adopting a judgment; the second is an unfinished draft
// written in the habit the first one teaches against, so the judgment adopted there has something to act on. The titles
// sort in this order in the list, so the list's first row is the first article.
export const SAMPLE = {
  ja: [
    { name: 'Bragi へようこそ.md', text: '# Bragi へようこそ\n\nこれはサンプルの原稿です。好きに書き換えてください。\n\n## 書いて、エージェントにレビューを依頼する\n\n節の見出しの横にある「この節をレビュー」を押すと、エージェントが直しを提案します。採用するかどうかは、あなたが決めます。\n\n## 編集を完了すると、ルールが残る\n\n書き終えたら「編集を完了」を押します。この原稿での直しから、次の原稿でも守りたいルールの提案が出ます。追加したスタイルルールは、次の原稿からエージェントに渡ります。\n\n## 直しのくせが、ルールになる\n\n同じ直しを繰り返すと、それがルールの提案になります。たとえば、操作の説明を「押すボタンの名前」から書きはじめる直しを重ねると、次の原稿でも守るルールとして追加できます。追加したら、「次の原稿を編集」から、2 本目の下書きへ進めます。\n' },
    { name: '次の下書き 提案の使い方.md', text: '# 次の下書き：提案の使い方\n\nこの原稿はまだ下書きです。前の原稿で追加したルールを、ここで試してみてください。\n\n## 提案を採用する\n\n提案の横にある「採用」を押すと、本文がその直しに置き換わります。迷ったら、そのまま本文に残しておいても構いません。\n\n## 提案を使わない\n\n「採用」の横にある「使わない」を押すと、その提案は本文に入りません。使わなかった理由は、あとでルールの手がかりになります。\n\n## 保存と書き戻し\n\n書き終えたら「編集を完了」を押します。元のファイルに直した文章が書き戻され、元の原稿は .bragi の中にも残ります。\n' },
  ],
  en: [
    { name: 'Welcome to Bragi.md', text: '# Welcome to Bragi\n\nThis is a sample document. Change anything you like.\n\n## Write, then ask the agent\n\nPress "Review this section" next to a heading and the agent suggests edits. You decide which to keep.\n\n## Finish, and your style rules stay\n\nWhen you are done, press "Finish editing". Your edits turn into suggested rules for the next draft. The ones you add go to the agent from then on.\n\n## Repeated edits become a rule\n\nWhen you make the same kind of edit again and again, it becomes a suggested rule. For example, if you keep rewriting instructions to start with the name of the button to press, you can add that as a rule for the next draft. Once you have, "Edit the next draft" takes you to the second draft.\n' },
    { name: 'Your next draft - using suggestions.md', text: '# Your next draft: using suggestions\n\nThis document is still a draft. Try the rule you added in the last one here.\n\n## Accept a suggestion\n\nOn a suggestion card, the "Accept" button swaps your text for the edit. If you are unsure, you can leave the text as it is.\n\n## Dismiss a suggestion\n\nNext to "Accept" on the card, the "Dismiss" button keeps the suggestion out of your text. Why you dismissed it becomes a clue for later rules.\n\n## Saving and writing back\n\nWhen you are done, press "Finish editing". Your edited text is written back to the file, and the original stays in .bragi too.\n' },
  ],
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
    root, name: path.basename(root), obsidian, obsidianFolders: folders, total: tree.total, over: tree.total > NARROW_FROM, capped: tree.capped, deeper: tree.deeper,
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

// The place half of setup, in two parts so a refusal of anything (the place, or the agent after it) leaves nothing behind:
// `checkPlace` only reads, `preparePlace` writes into the chosen place (never the settings).
async function checkPlace({ folder, scope: rawScope, sample, env, home, allowEmpty = false }) {
  if (sample) {
    // The sample folder is only looked at here; it is created once everything else is known to work.
    const spot = await fs.stat(sampleSpot(home)).catch(() => null);
    if (spot && !spot.isDirectory()) throw fail('~/Documents/Bragi is a file, not a folder', 400, 'notFolder');
    return { root: null, scope: null, git: null };
  }
  const root = await resolveFolder(folder, { home });
  if (!(await writable(root))) throw fail('Bragi cannot write to that folder', 400, 'readOnly');
  if (!rawScope) return { root, scope: null, git: null };
  const scope = await checkScope(root, rawScope, { allowEmpty });
  if (scope.kind === 'github') await checkGit(root, env);
  return { root, scope, git: scope.kind === 'github' ? { commit: true } : null };
}

// `seed: false` is for going back to a place opened before: an empty one is left empty, never given the sample again.
async function preparePlace(checked, { sample: wantSample, lang, env, home, seed = true }) {
  let { root, scope } = checked;
  const articles = SAMPLE[lang === 'en' ? 'en' : 'ja'];
  let sample = null;
  const samples = [];
  if (wantSample) {
    await fs.mkdir(sampleSpot(home), { recursive: true });
    root = await resolveFolder(sampleSpot(home), { home });
    if (!(await writable(root))) throw fail('Bragi cannot write to that folder', 400, 'readOnly');
    scope = { kind: 'sample', folders: [''] };
    // Written only where no file has that name: a sample the writer already changed is theirs now.
    for (const article of articles) if (await atomicWriteOnce(path.join(root, article.name), article.text)) { samples.push(article.name); sample ??= article.name; }
  }
  for (const dir of Object.values(LAYOUT)) await fs.mkdir(path.join(root, dir), { recursive: true });
  // Keep .bragi/ out of git status whenever the chosen folder is inside a local Git repo (no-op for plain non-Git folders).
  if (checked.git || !wantSample) await excludeBragi(root, { env });
  if (seed && (await listMarkdown(root)).length === 0) {
    for (const article of articles) { await atomicWrite(path.join(root, article.name), article.text); samples.push(article.name); sample ??= article.name; }
  }
  // The list puts the newest file first, so each sample written here is dated a second before the one before it: the welcome reads first.
  const at = Date.now();
  for (const [i, name] of samples.entries()) await fs.utimes(path.join(root, name), new Date(at - i * 1000), new Date(at - i * 1000)).catch(() => {});
  return { root, scope, git: checked.git, sample, samples };
}

const placeSettings = ({ root, scope, git }) => ({ layout: 'plain', vault: root, ...LAYOUT, ...(scope ? { scope } : {}), ...(git ? { git } : {}) });

/** Validates the choice, prepares the folder and writes the settings file. Returns what the server needs to switch to it. */
export async function applySetup({ configFile, folder, agent, model = '', apiKey, lang = 'ja', scope: rawScope = null, sample: wantSample = false, env = process.env, lookup = {}, home = os.homedir(), secrets = defaultSecrets(), probe = null }) {
  if (!configFile) throw fail('No settings file is configured (BRAGI_CONFIG)', 500);
  const checked = await checkPlace({ folder, scope: rawScope, sample: wantSample, env, home });
  const noAgent = agent === null || agent === NO_AGENT;
  const { descriptor, choice, key } = noAgent
    ? { descriptor: null, choice: {}, key: null }
    : await checkAgent({ agent, model, apiKey, env, lookup, secrets, probe });
  // Kept by the store, and held in this process's memory so it is used at once, even over an older one in the environment.
  if (key) await secrets.set(descriptor.key.keychainAccount, key);
  const placed = await preparePlace(checked, { sample: wantSample, lang, env, home });
  const previous = await savedSettings(configFile);
  const kept = Object.fromEntries(Object.entries(previous).filter(([key]) => !CHOSEN.includes(key)));
  const settings = { ...kept, ...placeSettings(placed), ...choice, ...(lang === 'en' || lang === 'ja' ? { lang } : {}) };
  settings.recentWorkspaces = rememberWorkspace(previous, settings);
  await fs.mkdir(path.dirname(configFile), { recursive: true });
  await atomicWrite(configFile, JSON.stringify(settings, null, 2) + '\n');
  applyAgentSettings(settings, env, { override: true });
  if (noAgent) delete env.BRAGI_AGENT;
  return { root: placed.root, sample: placed.sample, samples: placed.samples, settings, scope: placed.scope, git: placed.git };
}

/**
 * Settings → open another place: the same checks and preparation as setup, for the place only. The agent, its program, the
 * language and every other saved choice are kept as they are. Nothing is written to the settings until the new place is
 * ready (`beforeSave` is the server's last step of that, such as listing the place), so a refusal at any point keeps the
 * settings file byte for byte. `lang` only picks the sample's language.
 */
export async function applyLocation({ configFile, folder, scope: rawScope = null, sample: wantSample = false, lang = 'ja', env = process.env, home = os.homedir(), seed = true, beforeSave = async () => {}, initial = false, switchingChannel = false }) {
  if (!configFile) throw fail('No settings file is configured (BRAGI_CONFIG)', 500);
  const checked = await checkPlace({ folder, scope: rawScope, sample: wantSample, env, home, allowEmpty: initial || switchingChannel });
  const placed = await preparePlace(checked, { sample: wantSample, lang, env, home, seed });
  await beforeSave(placed);
  // Read strictly: a settings file that cannot be read is refused, never replaced by one without the agent and the rest.
  const saved = await readSaved(configFile).catch(error => {
    if (initial && error.code === 'ENOENT') return {};
    throw error;
  });
  const kept = Object.fromEntries(Object.entries(saved).filter(([key]) => !LOCATION.includes(key)));
  const settings = { ...kept, ...placeSettings(placed) };
  if (initial) {
    settings.lang = lang === 'en' ? 'en' : 'ja';
    await fs.mkdir(path.dirname(configFile), { recursive: true });
  }
  const channels = Array.isArray(saved.writingChannels) ? saved.writingChannels : [];
  const channel = channels.find(c => c?.root === placed.root);
  if (channel) {
    settings.writingChannels = channels.map(c => c.root === saved.vault
      ? { ...c, scope: saved.scope ?? null, commit: Boolean(saved.git?.commit) } : c);
    settings.ledger = channel.ledger;
    if (channel.commit) settings.git = { commit: true };
    else delete settings.git;
    placed.git = settings.git ?? null;
  }
  // Relative copy repositories belong to the place that registered them.
  if (saved.vault && saved.copySources && channels.length) settings.copySources = saved.copySources.map(c => ({ ...c, repo: path.resolve(saved.vault, c.repo) }));
  settings.recentWorkspaces = rememberWorkspace(saved, settings);
  await atomicWrite(configFile, JSON.stringify(settings, null, 2) + '\n');
  return { root: placed.root, sample: placed.sample, settings, scope: placed.scope, git: placed.git };
}

/** "Change the range" after setup: re-checks the new range against the folder and rewrites only `scope` (and `git`) in the settings. */
export async function applyScope({ configFile, root, scope: rawScope, env = process.env }) {
  if (!configFile) throw fail('No settings file is configured (BRAGI_CONFIG)', 500);
  const scope = await checkScope(root, rawScope);
  if (scope.kind === 'github') await checkGit(root, env);
  const saved = JSON.parse(await fs.readFile(configFile, 'utf8'));
  const { git: _old, ...rest } = saved;
  const registered = Array.isArray(saved.writingChannels) && saved.writingChannels.some(c => c.root === root);
  const next = { ...rest, scope, ...(registered ? { git: { commit: Boolean(saved.git?.commit) } } : scope.kind === 'github' ? { git: { commit: true } } : {}) };
  if (Array.isArray(saved.writingChannels)) {
    next.writingChannels = saved.writingChannels.map(c => c.root === root ? { ...c, scope, commit: Boolean(next.git?.commit) } : c);
  }
  next.recentWorkspaces = rememberWorkspace(saved, next);
  await atomicWrite(configFile, JSON.stringify(next, null, 2) + '\n');
  await excludeBragi(root, { env });
  return { scope, git: next.git ?? null };
}

const readSaved = async configFile => JSON.parse(await fs.readFile(configFile, 'utf8'));

/** The recent places for the page: names, kinds and whether each folder can still be read. Reads only, and no path goes out. */
export async function listWorkspaces({ configFile }) {
  const [open, ...others] = recentWorkspaces(await readSaved(configFile));
  if (!open) return [];
  return [publicWorkspace(open, { current: true, available: true }), ...(await Promise.all(others.map(async e => publicWorkspace(e, { current: false, available: !(await savedFolderProblem(e.vault)) }))))];
}

const otherWorkspace = (saved, id) => {
  const list = recentWorkspaces(saved);
  const found = list.find(e => e.id === id);
  if (!found) throw fail('That place is not in the list', 404, 'unknownWorkspace');
  return { list, found, current: found === list[0] };
};

/** One press back to a recent place, with every check opening a new place makes. null when it is already the open one. */
export async function applyWorkspace({ configFile, id, env = process.env, home = os.homedir(), beforeSave }) {
  if (!configFile) throw fail('No settings file is configured (BRAGI_CONFIG)', 500);
  const { found, current } = otherWorkspace(await readSaved(configFile), id);
  if (current) return null;
  const gone = await savedFolderProblem(found.vault);
  if (gone) throw gone.reason === 'unreadable' ? fail('Bragi cannot read that folder', 400, 'readOnly') : fail('That folder does not exist', 400, 'missing');
  return applyLocation({ configFile, folder: found.vault, scope: found.scope, env, home, seed: false, beforeSave });
}

/** Takes a place out of the list. Only the settings file changes: the folder, its files and its .bragi are left as they are. */
export async function removeWorkspace({ configFile, id }) {
  if (!configFile) throw fail('No settings file is configured (BRAGI_CONFIG)', 500);
  const saved = await readSaved(configFile);
  const { list, found, current } = otherWorkspace(saved, id);
  if (current) throw fail('The open place stays in the list', 409, 'currentWorkspace');
  await atomicWrite(configFile, JSON.stringify({ ...saved, recentWorkspaces: list.filter(e => e !== found) }, null, 2) + '\n');
}

/** Which agent is in use and what is on this Mac. Says whether a key is set; never what it is. */
export async function agentStatus({ env = process.env, secrets = defaultSecrets(), lookup = {} } = {}) {
  const agents = await agentOptions({ env, secrets, lookup });
  const mode = AGENTS.includes(env.BRAGI_AGENT) ? env.BRAGI_AGENT : null;
  return { agent: { mode, claudeFound: agents.some(a => a.id === 'claude-cli' && a.detected), keyConfigured: await hasAnthropicKey(env, secrets) }, agents };
}

/** Reads the current hygiene settings (and whether a settings file is available to save changes). */
export function hygieneStatus({ configFile = null, env = process.env } = {}) {
  const effectiveEnv = configFile ? { ...env, BRAGI_CONFIG: configFile } : env;
  try {
    const settings = loadSettings(effectiveEnv);
    return { hygiene: settings.hygiene ?? { ...DEFAULT_HYGIENE }, writable: Boolean(configFile || env.BRAGI_CONFIG) };
  } catch {
    return { hygiene: { ...DEFAULT_HYGIENE }, writable: Boolean(configFile || env.BRAGI_CONFIG) };
  }
}

/** Validates and writes the `hygiene` block into the configured settings file without touching other keys. */
export async function applyHygiene({ configFile, hygiene }) {
  if (!configFile) throw fail('No settings file is configured (BRAGI_CONFIG)', 409, 'noConfigFile');
  if (!hygiene || typeof hygiene !== 'object' || Array.isArray(hygiene)) {
    throw fail('Expected { autoArchiveDoneDays, inactiveDraftDays }', 400, 'invalidHygiene');
  }
  let saved;
  try {
    saved = JSON.parse(await fs.readFile(configFile, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') saved = {};
    else throw fail('Cannot read settings file', 409, 'unreadableConfig');
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    throw fail('Cannot read settings file', 409, 'unreadableConfig');
  }
  const current = hygieneStatus({ configFile }).hygiene;
  const nextAuto = hygiene.autoArchiveDoneDays === undefined ? current.autoArchiveDoneDays : hygiene.autoArchiveDoneDays;
  const nextDraft = hygiene.inactiveDraftDays === undefined ? current.inactiveDraftDays : hygiene.inactiveDraftDays;
  if (!isValidHygieneDays(nextAuto) || !isValidHygieneDays(nextDraft)) {
    throw fail('Hygiene days must be null, 7, 14, or 30', 400, 'invalidHygiene');
  }
  const nextHygiene = { autoArchiveDoneDays: nextAuto, inactiveDraftDays: nextDraft };
  await fs.mkdir(path.dirname(configFile), { recursive: true });
  await atomicWrite(configFile, JSON.stringify({ ...saved, hygiene: nextHygiene }, null, 2) + '\n');
  return { hygiene: nextHygiene, writable: true };
}

/**
 * Settings screen: switch the agent, and replace the key when one is given. Everything is checked before anything is
 * written, so a refusal changes nothing. The key goes to the store (`secrets`), which also holds it in this process's
 * memory: never to the settings file or the environment, and no message made here carries it.
 */
export async function applyAgent({ configFile, agent, model = '', apiKey, env = process.env, lookup = {}, secrets = defaultSecrets(), probe = null }) {
  if (!configFile) throw fail('No settings file is configured (BRAGI_CONFIG)', 500);
  if (agent === NO_AGENT) {
    const saved = JSON.parse(await fs.readFile(configFile, 'utf8'));
    const { claudeBin: _old, provider: _provider, agent: _agent, ...rest } = saved;
    await atomicWrite(configFile, JSON.stringify(rest, null, 2) + '\n');
    applyAgentSettings({}, env, { override: true });
    delete env.BRAGI_AGENT;
    return agentStatus({ env, secrets, lookup });
  }
  const { descriptor, choice, key } = await checkAgent({ agent, model, apiKey, env, lookup, secrets, probe });
  const saved = JSON.parse(await fs.readFile(configFile, 'utf8'));
  // Used at once, even over an older key in the environment.
  if (key) await secrets.set(descriptor.key.keychainAccount, key);
  // A saved `provider` would win over `agent` on the next start, so the choice made here removes it.
  const { claudeBin: _old, provider: _provider, ...rest } = saved;
  await atomicWrite(configFile, JSON.stringify({ ...rest, ...choice }, null, 2) + '\n');
  applyAgentSettings(choice, env, { override: true });
  return agentStatus({ env, secrets, lookup });
}

// The model a settings file put into an environment, so a later choice on screen can take it back out.
const modelFromFile = new WeakMap();

/** At startup the environment wins over the saved settings; a choice made on the setup screen wins over both. */
export function applyAgentSettings(settings, env = process.env, { override = false } = {}) {
  normalizeAgentEnv(env);
  const saved = resolveProviderSettings(settings, {});
  // An explicit model belongs to the provider it was selected for, including an environment override.
  if (override && env.BRAGI_AGENT && env.BRAGI_AGENT !== saved.agent) delete env.BRAGI_AGENT_MODEL;
  if (saved.agent && (override || !env.BRAGI_AGENT)) env.BRAGI_AGENT = saved.agent;
  // The program is kept even when another agent runs: BRAGI_DISTILL=claude uses it.
  const claudeBin = saved.id === 'claude-cli' ? saved.bin : settings.claudeBin;
  if (claudeBin && (override || !env.BRAGI_CLAUDE_BIN)) env.BRAGI_CLAUDE_BIN = claudeBin;
  if (override && !claudeBin) delete env.BRAGI_CLAUDE_BIN;
  if (saved.id === 'codex-cli' && saved.bin && (override || !env.BRAGI_CODEX_BIN)) env.BRAGI_CODEX_BIN = saved.bin;
  else if (override) delete env.BRAGI_CODEX_BIN;
  if (override && modelFromFile.has(env)) {
    if (env.BRAGI_AGENT_MODEL === modelFromFile.get(env)) delete env.BRAGI_AGENT_MODEL;
    modelFromFile.delete(env);
  }
  if (saved.model && !env.BRAGI_AGENT_MODEL && resolveProviderSettings({}, env).id === saved.id) {
    env.BRAGI_AGENT_MODEL = saved.model;
    modelFromFile.set(env, saved.model);
  }
}
