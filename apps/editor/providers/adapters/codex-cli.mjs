import { createReadStream, rmSync, promises as fs } from 'node:fs';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { codexConfigPath } from '@wle/core';
import { cliEnv } from '../child-env.mjs';
import { descriptorFor } from '../descriptors.mjs';
import { ProviderError, kindFromText } from '../errors.mjs';
import { runCli } from '../run-cli.mjs';

const CODEX = 'codex-cli';
export const validCodexModel = value => typeof value === 'string' && /^(?!-)[A-Za-z0-9._:/-]{1,128}$/.test(value);

// Never deserialize the config or return any other field. Stop at tables and ambiguous multiline values.
export async function codexDefaultModel(env, home = env.HOME || os.homedir()) {
  const stream = createReadStream(codexConfigPath({ env, home }), { encoding: 'utf8', end: 65535 });
  stream.on('error', () => stream.destroy());
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      const text = line.trim();
      if (!text || text.startsWith('#')) continue;
      if (text.startsWith('[') || /"""|'''/.test(text)) break;
      const match = text.match(/^model\s*=\s*(["'])([^"']+)\1\s*(?:#.*)?$/);
      if (match && validCodexModel(match[2])) return match[2];
    }
  } catch { /* Codex can choose its own default without a readable config. */ }
  finally { stream.destroy(); }
  return null;
}

export function codexCliAgent({ command = 'codex', fallback = false, env = process.env, model = '', timeoutMs = 300_000 } = {}) {
  if (model !== '' && !validCodexModel(model)) throw new ProviderError('invalid_model', CODEX, { status: 400 });
  const complete = async (prompt, { signal } = {}) => {
    // Keep user MCP servers, hooks and project instructions out of editing calls. Only inherit the model.
    const inherited = model ? null : await codexDefaultModel(env);
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--ignore-user-config',
      '--no-subagents', '--ignore-rules',
      ...['shell_tool', 'unified_exec', 'code_mode_host', 'apps', 'browser_use', 'computer_use', 'in_app_browser',
        'view_image', 'image_generation', 'multi_agent', 'plugins', 'memories', 'hooks', 'goals'].flatMap(tool => ['--disable', tool]),
      '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
      '--color', 'never', '--json', ...(model ? ['-m', model] : inherited ? ['-c', 'model=' + JSON.stringify(inherited)] : []), '-'];
    const cwd = await fs.mkdtemp(path.join(env.TMPDIR || os.tmpdir(), 'bragi-codex-'));
    try {
      const { code, stdout, stderr } = await runCli(command, args, {
        onParentExit: () => rmSync(cwd, { recursive: true, force: true }),
        input: prompt, fallback, env: cliEnv(env, ['CODEX_HOME']), signal, timeoutMs, cwd, provider: CODEX,
      });
      // stdout can contain the draft or answer. Classify only diagnostics, never that prose.
      let answer, failed = false;
      const diagnostics = [stderr];
      for (const line of stdout.split('\n')) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event?.type === 'error' || event?.type === 'turn.failed') {
          if (event.type === 'turn.failed') failed = true;
          const message = event.error?.message ?? event.message ?? event.error;
          if (typeof message === 'string') diagnostics.push(message);
        }
        if (event?.type === 'item.completed' && event.item?.type === 'agent_message') answer = event.item.text;
      }
      if (code !== 0 || failed || (!answer && diagnostics.length > 1)) {
        const detail = diagnostics.join('\n');
        throw new ProviderError(/not logged in|sign in|codex login|401 Unauthorized/i.test(detail) ? 'not_logged_in' : kindFromText(detail), CODEX);
      }
      if (typeof answer !== 'string' || !answer.trim()) throw new ProviderError('parse', CODEX);
      return answer;
    } finally {
      // A process being terminated may still hold its directory on Windows.
      try { await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best effort */ }
    }
  };
  complete.provider = CODEX;
  return complete;
}

export function codexCliProvider({ command = 'codex', fallback = false, env = process.env, model } = {}) {
  const complete = codexCliAgent({ command, fallback, env, model });
  return {
    descriptor: descriptorFor(CODEX),
    complete: async ({ prompt, signal }) => ({ text: await complete(prompt, { signal }) }),
    async probe() {
      const { code } = await runCli(command, ['login', 'status'], { provider: CODEX, fallback, env: cliEnv(env, ['CODEX_HOME']), timeoutMs: 15_000 });
      if (code !== 0) throw new ProviderError('not_logged_in', CODEX);
      return { ok: true, provider: CODEX };
    },
  };
}
