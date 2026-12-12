import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { connectClients, copySourceSchema, deriveCatalogId, runDoctor, editPairs } from '@wle/core';
import { atomicWrite } from './atomic.mjs';
import { resolveFolder } from './setup.mjs';
import { folderTree, suggestedFolders } from './scope.mjs';
import { workspaceId } from './workspaces.mjs';
import { detectGit, excludeBragi } from './git.mjs';

const clients = ['claude-code', 'antigravity', 'codex', 'cursor', 'orca'];
const reject = code => { throw Object.assign(new Error(code), { code, status: 400 }); };

export async function agents(options, action, client) {
  if (action === 'connect') {
    if (!clients.includes(client)) reject('client');
    await connectClients({ ...options, clients: [client] });
  }
  const report = await connectClients({ ...options, clients, dryRun: true });
  const detectedIds = new Set(report.clients.filter(c => c.detected).map(c => c.id));
  const rows = report.clients.map(({ id, name, detected, mcp, skill }) => ({
    id, name, detected, mcp: mcp.state, delegates: mcp.delegated_clients?.filter(d => detectedIds.has(d.id)), skill: skill.state,
  }));
  const checks = action === 'doctor' ? (await runDoctor(options)).checks.map(({ id, status }) => ({ id, status })) : undefined;
  return { rows, checks };
}

const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const save = (file, value) => atomicWrite(file, JSON.stringify(value, null, 2) + '\n');
const rowsOf = settings => settings.writingChannels ?? [];
const current = (settings, root, ledger) => ({
  ...rowsOf(settings).find(c => c.root === root),
  root, ledger, scope: settings.scope ?? null, commit: Boolean(settings.git?.commit),
});
const group = (settings, ledger) => rowsOf(settings).filter(c => c.ledger === ledger);

export async function channelList({ configFile, root, ledger, env }) {
  const settings = await read(configFile);
  const channels = [current(settings, root, ledger), ...group(settings, ledger).filter(c => c.root !== root)];
  const git = await detectGit(root, { env });
  return {
    channels: channels.map(c => ({ id: workspaceId(c.root), label: c.label ?? path.basename(c.root), kind: c.kind ?? 'home', active: c.root === root })),
    copies: (settings.copySources ?? []).map(({ id, label, adapter, files }) => ({
      id, label, adapter, catalog: files?.length ? deriveCatalogId(id, files[0]) : null,
    })),
    branch: git.branch, commit: channels[0].commit,
  };
}

export async function changeChannel({ configFile, root, ledger, env, home }, body) {
  const settings = await read(configFile);
  const channels = rowsOf(settings);
  const active = current(settings, root, ledger);
  const others = channels.filter(c => c.root !== root);
  const found = group(settings, ledger).find(c => workspaceId(c.root) === body.id && c.root !== root);
  if (body.action === 'open') {
    if (!found) reject('missing');
    if (await resolveFolder(found.root, { home }) !== found.root) reject('missing');
    return found;
  }
  if (body.action === 'remove') {
    if (!found?.kind) reject('missing');
    settings.writingChannels = channels.filter(c => c !== found);
  } else if (body.action === 'removeCopy') {
    const copies = settings.copySources ?? [];
    if (!copies.some(c => c.id === body.id)) reject('missing');
    settings.copySources = copies.filter(c => c.id !== body.id);
  } else if (body.action === 'return' || body.action === 'test') {
    if (typeof body.commit !== 'boolean') reject('invalid');
    await fs.access(root, constants.W_OK);
    if (body.commit && !(await detectGit(root, { env })).branch) reject('notRepo');
    if (body.action === 'test') return;
    if (body.commit) await excludeBragi(root, { env });
    settings.git = { commit: body.commit };
    settings.writingChannels = [{ ...active, commit: body.commit }, ...others];
  } else if (body.action === 'add') {
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    if (!label || label.length > 80 || /[\x00-\x1f/\\]/.test(label) || ['.', '..'].includes(label)) reject('invalid');
    if ([active, ...group(settings, ledger)].some(c => (c.label ?? path.basename(c.root)) === label)
      || settings.copySources?.some(c => c.label === label)) reject('duplicate');
    let folder = body.folder;
    if (!folder && body.kind === 'notes') {
      folder = path.join(root, label);
      if (label.startsWith('.') || path.dirname(folder) !== root) reject('invalid');
      await fs.mkdir(folder).catch(error => { if (error.code !== 'EEXIST') throw error; });
      if ((await fs.lstat(folder)).isSymbolicLink()) reject('invalid');
    }
    const repo = await resolveFolder(folder, { home });
    if (body.kind === 'json' || body.kind === 'xcstrings') {
      const source = copySourceSchema.safeParse({ id: randomUUID(), label, repo, adapter: body.kind, files: [body.file] });
      if (!source.success || !body.file.endsWith('.' + body.kind)) reject('copyFile');
      const file = path.join(repo, body.file);
      if (await fs.realpath(file).catch(() => null) !== file || !(await fs.stat(file)).isFile()) reject('copyFile');
      settings.copySources = [...(settings.copySources ?? []), source.data];
    } else {
      if (!['blog', 'notes'].includes(body.kind)) reject('invalid');
      if (root === repo || channels.some(c => c.root === repo)) reject('duplicate');
      await fs.access(repo, constants.W_OK);
      let scope = null;
      if (body.kind === 'blog') {
        if (!(await detectGit(repo, { env })).repo) reject('notRepo');
        const folders = suggestedFolders('github', await folderTree(repo));
        scope = { kind: 'github', folders: folders.length ? folders : [''] };
      }
      settings.writingChannels = [active, ...others, { root: repo, label, ledger, kind: body.kind, scope, commit: false }];
    }
  } else reject('invalid');
  await save(configFile, settings);
  return settings.git ?? null;
}

export const lessons = {
  ja: {
    title: 'お知らせの一文を直す',
    body: '明日の読書会は、午後三時より開始いたします。\n\n## 試してみる\n\n「開始いたします」を「始めます」に直して、「直し終えた」を押してください。次のお知らせにも使いたい書き方なら、確定後に「採る」を押すと台帳に残ります。\n',
    before: '開始いたします', after: '始めます', rule: '読書会のお知らせでは、「開始いたします」を「始めます」にする。',
  },
  en: {
    title: 'Edit a reading group notice',
    body: 'Tomorrow’s reading group will commence at three.\n\n## Try it\n\nReplace “commence” with “start” and choose “Finish editing”. After confirming, adopt the suggestion if you want to keep it for future notices.\n',
    before: 'commence', after: 'start', rule: 'Use “start” instead of “commence” in reading group notices.',
  },
};

// Only the built-in exercise has a local answer. The usual proposal and human adoption flow still owns the ledger.
export function lessonAgent(source, final) {
  const lesson = Object.values(lessons).find(l => source.trim() === ('# ' + l.title + '\n\n' + l.body).trim());
  if (!lesson) return null;
  const sentence = lesson.body.split('\n')[0];
  const pair = editPairs(source, final).find(p => p.before.includes(sentence) && p.after.includes(sentence.replace(lesson.before, lesson.after)));
  return async () => JSON.stringify({ candidates: pair ? [{ scope: 'global', kind: 'phrasing', rule: lesson.rule, why: lesson.before + ' → ' + lesson.after, evidence: [pair.id] }] : [], recurrence: [] });
}
