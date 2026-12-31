#!/usr/bin/env node
// bragi: read-only CLI over the ledger and the list.
//   bragi context <draft>   Markdown of the decisions that apply to the article
//   bragi list              one line per article. A row that depends on a PR says GitHub未照合 without --github, 照合失敗 when --github fails
//   bragi candidates <slug> the questions in the article's copy-review reports, as candidate decisions (nothing is written)
//   bragi recurrence [slug] how many articles each decision recurs in (with a slug: only decisions that article's findings fall under)
//   bragi edit-volume <dir> how much the author changed each confirmed draft (a run folder, or a folder searched for finished.json). A record only: no comparison, no cause
// Options: --drafts-root <dir> --ledger <dir> --tasknotes <dir> --drafts-index <file> --github (ask GitHub; off by default) --json (candidates, recurrence)
// The agent-protocol commands (submit, connect, doctor, docs, patch, decision, review, webhook, index, mcp, import, copy) live in cli-commands.ts; `bragi submit --help`.
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { defaultDraftsRoot } from './config.ts';
import { createGhGraphql } from './github.ts';
import { getCandidates, getContextWithMedium, getRecurrence, listDraftLines, listDrafts } from './service.ts';
import { getEditVolume, renderEditVolume } from './edit-volume.ts';
import { CLI_GROUPS, commandWords, runCli } from './cli-commands.ts';
import { MAX_SUBMIT_CONTENT_BYTES } from './submit.ts';
import { readPackageVersion } from './version.ts';
import { BragiToolError } from '@wle/store';

function readBragiVersion(): string {
  return readPackageVersion(import.meta.url);
}

function topLevelHelp(version: string): string {
  return [
    `bragi ${version} — local-first editorial CMS and decision ledger CLI`,
    '',
    'usage:',
    '  bragi <command> [options]',
    '  bragi --version | -v',
    '  bragi --help | -h',
    '',
    'agent & workspace commands (pass `<command> --help` for details):',
    '  bragi learn [file|--from-git|--before/--after]  extract style rules from git diffs or file pairs',
    '  bragi submit <file|->        submit a draft and optional review report',
    '  bragi connect                register Bragi MCP server and workflow skill with clients',
    '  bragi doctor                 diagnose config, folders, ledger, MCP server, clients, and editor',
    '  bragi docs <list|read>       list or read workspace documents',
    '  bragi patch <propose|list|apply>  manage text patch proposals',
    '  bragi decision <list|propose>     inspect or propose ledger decisions',
    '  bragi review record          record a structured review result',
    '  bragi webhook <test|replay>  test or replay webhook outbox events',
    '  bragi index <check|rebuild>  inspect or rebuild the workspace SQLite index',
    '  bragi mcp token <show|rotate>     manage the local HTTP MCP bearer token',
    '  bragi import apple-notes     import Apple Notes into a workspace folder',
    '  bragi copy <list|read|snapshot|changes|writeback>  manage UI copy catalogs',
    '',
    'read-only ledger & report commands:',
    '  bragi context <draft> [--register <id>]  print rules and examples for a draft',
    '  bragi context --medium <name> [--register <id>]  get context before drafting',
    '  bragi list                   list drafts and stages',
    '  bragi candidates <draft>     extract candidate decisions from review reports',
    '  bragi recurrence [draft]     count recurring findings per active decision',
    '  bragi edit-volume <dir>      report edit volume for finished drafts',
    '',
  ].join('\n');
}

async function readStdinCapped(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    total += buf.byteLength;
    if (total > MAX_SUBMIT_CONTENT_BYTES) {
      throw new BragiToolError('TOO_LARGE', `stdin exceeds ${MAX_SUBMIT_CONTENT_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

const argv = process.argv.slice(2);
if (CLI_GROUPS.has(commandWords(argv)[0] ?? '')) {
  let rl: ReturnType<typeof createInterface> | null = null;
  const queuedLines: Array<string | null> = [];
  let lineWaiter: ((line: string | null) => void) | null = null;
  let rlClosed = false;
  const readLine = (): Promise<string | null> => {
    if (queuedLines.length > 0) return Promise.resolve(queuedLines.shift()!);
    if (rlClosed) return Promise.resolve(null);
    if (!rl) {
      rl = createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (lineWaiter) {
          const resolve = lineWaiter;
          lineWaiter = null;
          resolve(line);
        } else {
          queuedLines.push(line);
        }
      });
      rl.once('close', () => {
        rlClosed = true;
        if (lineWaiter) {
          const resolve = lineWaiter;
          lineWaiter = null;
          resolve(null);
        }
      });
    }
    return new Promise((resolve) => {
      lineWaiter = resolve;
    });
  };
  const closeRl = () => { rl?.close(); };
  try {
    process.exitCode = await runCli(argv, {
      stdout: process.stdout, stderr: process.stderr, env: process.env, isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      readLine,
      readStdin: readStdinCapped,
    });
  } finally {
    closeRl();
  }
} else if (argv.length === 0) {
  process.stderr.write(topLevelHelp(readBragiVersion()));
  process.exitCode = 2;
} else if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v' || argv[0] === '-V')) {
  process.stdout.write(`bragi ${readBragiVersion()}\n`);
} else if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
  process.stdout.write(topLevelHelp(readBragiVersion()));
} else await legacy();

async function legacy() {

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    medium: { type: 'string' }, register: { type: 'string' },
    'drafts-root': { type: 'string' }, ledger: { type: 'string' }, tasknotes: { type: 'string' }, 'drafts-index': { type: 'string' },
    github: { type: 'boolean', default: false }, archived: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' },
  },
});
const options = { draftsRoot: values['drafts-root'], ledgerDir: values.ledger, taskNotesDir: values.tasknotes, draftsIndex: values['drafts-index'], github: values.github ? createGhGraphql() : null };
const [command, arg] = positionals;

try {
  if (command === 'context' && (arg || values.medium?.trim())) {
    const r = await getContextWithMedium(options, arg, {
      medium: values.medium, register: values.register, allowUnknownDraft: !arg,
    });
    process.stdout.write(r.text);
    // stderr only: stdout stays the Markdown a machine reads.
    if (r.medium === null) process.stderr.write(`bragi: medium is unknown for ${arg}: add \`medium:\` to article.yaml\n`);
  }
  else if (command === 'list') {
    const target = options.draftsRoot ?? defaultDraftsRoot();
    try {
      if (values.json) {
        const r = await listDrafts(options);
        process.stdout.write(`${JSON.stringify(r.drafts, null, 2)}\n`);
      } else {
        const r = await listDraftLines({ ...options, includeArchived: values.archived });
        for (const line of r.lines) process.stdout.write(`${line}\n`);
        // stderr only: stdout stays the lines a machine reads.
        for (const note of r.notes) process.stderr.write(`bragi: ${note}\n`);
        if (r.lines.length === 0) {
          process.stderr.write(
            `bragi: no drafts found in ${target}. Submit a draft with \`bragi submit <file.md>\` or create an article folder there.\n`,
          );
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT' && !existsSync(target)) {
        if (values.json) {
          process.stdout.write('[]\n');
        } else {
          process.stderr.write(
            `bragi: drafts directory does not exist yet: ${target}\n` +
            `Create it (\`mkdir -p "${target}"\`) or submit your first draft with \`bragi submit <file.md>\`.\n`,
          );
        }
        return;
      }
      throw e;
    }
  } else if (command === 'candidates' && arg) {
    const r = await getCandidates(options, arg);
    process.stdout.write(values.json ? `${JSON.stringify(r, null, 2)}\n` : r.text);
  } else if (command === 'recurrence') {
    const r = await getRecurrence(options, arg);
    process.stdout.write(values.json ? `${JSON.stringify(r, null, 2)}\n` : r.text);
  } else if (command === 'edit-volume' && arg) {
    const r = await getEditVolume(arg);
    process.stdout.write(values.json ? `${JSON.stringify(r, null, 2)}\n` : renderEditVolume(r));
  } else {
    process.stderr.write(
      'usage: bragi context <draft> | bragi list | bragi candidates <draft> | bragi recurrence [draft] | bragi edit-volume <run-or-folder>  [--drafts-root dir] [--ledger dir] [--tasknotes dir] [--drafts-index file] [--github] [--archived] [--json]\n' +
      '       bragi context (<draft> | --medium <name>) [--register <id>]\n' +
      '       bragi learn [file|--from-git|--before/--after] | bragi submit <file|-> | bragi connect | bragi doctor | bragi --help\n',
    );
    process.exitCode = command ? 2 : values.help ? 0 : 2;
  }
} catch (e) {
  process.stderr.write(`bragi: ${(e as Error).message}\n`);
  process.exitCode = 1;
}
}
