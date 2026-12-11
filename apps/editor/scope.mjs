// The range of articles in a plain folder: which of its .md files the list shows and Bragi copies into .bragi/runs.
// A scope is { kind, folders, frontmatter? }. `folders` are relative to the folder ('' is the folder itself) and each one
// contributes the .md files directly inside it. No scope (null) is the original behaviour: every .md, up to three folders deep.
import { promises as fs } from 'node:fs';
import path from 'node:path';

// A guard against walking / or an endless tree, far above any real writing folder (the list itself is served from the index).
export const MAX_FILES = 100_000;
// Above this many files the first-launch screen asks the writer to narrow the range: a suggestion, never a cut.
export const NARROW_FROM = 500;
export const MAX_DEPTH = 3;
export const TREE_CAP = 5000;
const FRONT_HEAD_BYTES = 16 * 1024;
const SKIP = new Set(['node_modules']);

export const KINDS = ['obsidian', 'github', 'folder', 'sample'];
const isMd = name => /\.md$/i.test(name);
const byName = (a, b) => a.localeCompare(b);
export function inside(parent, child, pathImpl = path) {
  const rel = pathImpl.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel));
}
const fail = (message, code, status = 400) => Object.assign(new Error(message), { status, code });
const toPosix = rel => rel.split(path.sep).join('/');

async function entriesOf(dir) {
  try { return (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => byName(a.name, b.name)); } catch { return []; }
}

// A folder deeper than the limit counts as a loss only when it holds a .md; the search is bounded so a huge tree stays cheap.
async function hasMarkdown(dir, budget = { left: 2000 }) {
  for (const entry of await entriesOf(dir)) {
    if (budget.left-- <= 0) return true;
    if (entry.name.startsWith('.')) continue;
    if (entry.isFile() && isMd(entry.name)) return true;
    if (entry.isDirectory() && !SKIP.has(entry.name) && await hasMarkdown(path.join(dir, entry.name), budget)) return true;
  }
  return false;
}

async function walkAll(root, maxFiles = MAX_FILES) {
  const files = [], limits = { files: false, deeper: false };
  const walk = async (dir, depth) => {
    for (const entry of await entriesOf(dir)) {
      if (limits.files || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && !SKIP.has(entry.name)) {
        if (depth < MAX_DEPTH) await walk(full, depth + 1);
        else if (!limits.deeper && await hasMarkdown(full)) limits.deeper = true;
      } else if (entry.isFile() && isMd(entry.name)) {
        if (files.length >= maxFiles) limits.files = true; else files.push(toPosix(path.relative(root, full)));
      }
    }
  };
  await walk(root, 1);
  return { files, limits };
}

// `key: value`, `key: "value"`, `key: [a, b]` and a block list under `key:`; the file's first front matter block only.
export function frontMatches(head, { key, value }) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(head);
  if (!block) return false;
  const unquote = text => text.trim().replace(/^(["'])(.*)\1$/, '$2');
  const lines = block[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(lines[i]);
    if (!m || m[1] !== key) continue;
    const rest = m[2].trim();
    if (rest.startsWith('[') && rest.endsWith(']')) return rest.slice(1, -1).split(',').some(item => unquote(item) === value);
    if (rest !== '') return unquote(rest) === value;
    for (let j = i + 1; j < lines.length; j++) {
      const item = /^[ \t]*-[ \t]+(.*)$/.exec(lines[j]);
      if (!item) break;
      if (unquote(item[1]) === value) return true;
    }
    return false;
  }
  return false;
}

async function frontOf(file) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(FRONT_HEAD_BYTES), 0, FRONT_HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch { return ''; }
  finally { await handle?.close(); }
}

const safeFolderText = folder => typeof folder === 'string' && !folder.includes('\0') && !folder.includes('\\') && !path.isAbsolute(folder) && (folder === '' || folder.split('/').every(part => part !== '' && part !== '.' && part !== '..' && !part.startsWith('.')));

async function hasDeeper(dir, depth, budget = { left: 2000 }) {
  for (const entry of await entriesOf(dir)) {
    if (budget.left <= 0) return true;
    if (entry.name.startsWith('.') || !entry.isDirectory() || SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (depth >= MAX_DEPTH) {
      if (await hasMarkdown(full, budget)) return true;
    } else if (await hasDeeper(full, depth + 1, budget)) return true;
  }
  return false;
}

/** The scope's files as forward-slash paths relative to the root, sorted, with whether a limit cut the list. */
export async function listScoped(rootInput, scope, { maxFiles = MAX_FILES } = {}) {
  if (!scope || scope.folders == null) {
    const walked = await walkAll(rootInput, maxFiles);
    if (!scope?.frontmatter) return walked;
    const root = await fs.realpath(rootInput);
    const files = [];
    for (const rel of walked.files) {
      if (!frontMatches(await frontOf(path.join(root, rel)), scope.frontmatter)) continue;
      if (files.length >= maxFiles) { walked.limits.files = true; break; }
      files.push(rel);
    }
    return { files, limits: walked.limits };
  }
  const root = await fs.realpath(rootInput);
  const candidates = [], limits = { files: false, deeper: false }, checked = [], budget = { left: 2000 };
  for (const folder of [...new Set(scope.folders)].filter(safeFolderText).sort(byName)) {
    const dir = path.join(root, ...(folder === '' ? [] : folder.split('/')));
    // A link that now leads out of the folder is not followed, however the setting came to name it.
    let real;
    try { real = await fs.realpath(dir); if (!inside(root, real)) continue; } catch { continue; }
    for (const entry of await entriesOf(dir)) if (entry.isFile() && isMd(entry.name) && !entry.name.startsWith('.')) candidates.push(folder === '' ? entry.name : `${folder}/${entry.name}`);
    const depth = folder === '' ? 1 : folder.split('/').length + 1;
    if (!limits.deeper && (depth >= MAX_DEPTH || scope.kind === 'folder') && !checked.some(p => p === '' || folder.startsWith(`${p}/`))) {
      checked.push(folder);
      if (await hasDeeper(real, depth, budget)) limits.deeper = true;
    }
  }
  candidates.sort(byName);
  const files = [];
  for (const rel of candidates) {
    if (scope.frontmatter && !frontMatches(await frontOf(path.join(root, rel)), scope.frontmatter)) continue;
    if (files.length >= maxFiles) { limits.files = true; break; }
    files.push(rel);
  }
  return { files, limits };
}

const readJson = async file => { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; } };
const folderName = value => {
  if (typeof value !== 'string') return null;
  const clean = value.trim().replace(/^\.?\/+/, '').replace(/\/+$/, '');
  return clean !== '' && safeFolderText(clean) ? clean : null;
};

/** The folders Obsidian itself names for templates and daily notes (.obsidian/templates.json, daily-notes.json). */
export async function obsidianFolders(root) {
  const [template, daily] = await Promise.all([readJson(path.join(root, '.obsidian', 'templates.json')), readJson(path.join(root, '.obsidian', 'daily-notes.json'))]);
  return { template: folderName(template?.folder), daily: folderName(daily?.folder) };
}

export const hasObsidian = async root => fs.stat(path.join(root, '.obsidian')).then(s => s.isDirectory(), () => false);

/** Every folder (to three deep) that holds .md files below it, with its own .md count. Reads names only. */
export async function folderTree(rootInput) {
  const root = await fs.realpath(rootInput);
  const tags = await obsidianFolders(root);
  const state = { seen: 0, capped: false, deeper: false };
  const walk = async (dir, rel, depth) => {
    const node = { path: rel, count: 0, sub: 0, children: [] };
    for (const entry of await entriesOf(dir)) {
      if (entry.name.startsWith('.')) continue;
      if (state.seen >= TREE_CAP) { state.capped = true; break; }
      if (entry.isFile() && isMd(entry.name)) { node.count++; state.seen++; }
      else if (entry.isDirectory() && !SKIP.has(entry.name)) {
        const childPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
        if (depth < MAX_DEPTH) node.children.push(await walk(path.join(dir, entry.name), childPath, depth + 1));
        else if (!state.deeper && await hasMarkdown(path.join(dir, entry.name))) state.deeper = true;
      }
    }
    node.sub = node.count + node.children.reduce((n, c) => n + c.sub, 0);
    return node;
  };
  const top = await walk(root, '', 1);
  const tagOf = p => (tags.template && (p === tags.template || p.startsWith(tags.template + '/')) ? 'template' : tags.daily && (p === tags.daily || p.startsWith(tags.daily + '/')) ? 'daily' : null);
  const folders = [];
  const flatten = node => {
    if (node.sub === 0) return;
    if (node.path !== '' || node.count > 0) folders.push({ path: node.path, count: node.count, tag: tagOf(node.path) });
    node.children.forEach(flatten);
  };
  flatten(top);
  return { folders, top: top.children.filter(c => c.sub > 0).map(c => ({ path: c.path, sub: c.sub })), total: top.sub, capped: state.capped, deeper: state.deeper };
}

/** The folders a writer most likely wants for this kind of place, so that the usual choice is one click. */
export function suggestedFolders(kind, tree) {
  const withFiles = tree.folders.filter(f => f.count > 0);
  if (kind === 'github') {
    const biggest = withFiles.filter(f => f.path !== '').reduce((best, f) => (best && best.count >= f.count ? best : f), null) ?? withFiles[0];
    return biggest ? [biggest.path] : [];
  }
  if (kind === 'obsidian') {
    const articles = withFiles.filter(f => !f.tag && f.path !== '');
    // A vault that keeps every note at its top still starts with something chosen.
    return (articles.length ? articles : withFiles.filter(f => !f.tag)).map(f => f.path);
  }
  return withFiles.map(f => f.path);
}

/** Validates a scope from the screen or the settings file against the real folder and returns it in its canonical form. */
export async function checkScope(rootInput, raw, { allowEmpty = false } = {}) {
  if (!raw || typeof raw !== 'object' || !KINDS.includes(raw.kind) || !Array.isArray(raw.folders) || raw.folders.length > TREE_CAP) throw fail('That range is not valid', 'scope');
  if (raw.kind === 'github' && raw.folders.length > 1) throw fail('Choose one folder for the articles', 'scope');
  const root = await fs.realpath(rootInput);
  const folders = [];
  for (const folder of raw.folders) {
    if (!safeFolderText(folder)) throw fail('That folder is not inside the chosen folder', 'scopeFolder');
    let real;
    try { real = await fs.realpath(path.join(root, ...(folder === '' ? [] : folder.split('/')))); } catch { throw fail('A chosen folder does not exist', 'scopeFolder'); }
    if (!inside(root, real) || !(await fs.stat(real)).isDirectory()) throw fail('That folder is not inside the chosen folder', 'scopeFolder');
    if (!folders.includes(folder)) folders.push(folder);
  }
  folders.sort(byName);
  const scope = { kind: raw.kind, folders };
  const front = raw.frontmatter;
  if (front !== undefined && front !== null) {
    if (typeof front !== 'object' || typeof front.key !== 'string' || typeof front.value !== 'string' || front.value.length > 200 || (front.key !== '' && !/^[A-Za-z0-9_-]{1,40}$/.test(front.key))) throw fail('That condition is not valid', 'scope');
    if (front.key !== '') scope.frontmatter = { key: front.key, value: front.value };
  }
  // A range with more folders than the tree reads (TREE_CAP) is refused above; more than MAX_FILES files in range is not refused: the list shows the first MAX_FILES and says that it was cut.
  const { files } = await listScoped(root, scope);
  if (files.length === 0 && !allowEmpty) throw fail('No .md files in that range', 'emptyScope');
  return scope;
}
