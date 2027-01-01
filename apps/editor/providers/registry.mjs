// The one factory for agents. The settings file and the environment name a provider (settings.mjs); this turns that
// choice into the runs every feature calls (⌘K, 尋ねる, the section review and the finish-time distillation alike).
import { resolveAgentCli } from '@wle/core';
import os from 'node:os';
import { codexCliAgent, codexCliProvider } from './adapters/codex-cli.mjs';
import { DESCRIPTORS, descriptorFor } from './descriptors.mjs';
import { resolveProviderSettings } from './settings.mjs';
import { oneShotProvider } from './runs.mjs';
import { claudeCliAgent, claudeCliProvider } from './adapters/claude-cli.mjs';
import { anthropicComplete, anthropicProvider } from './adapters/anthropic-messages.mjs';
import { hermesAgentProvider, hermesApiConfig, hermesProvider } from './adapters/hermes-runs.mjs';
import { ACCOUNTS, defaultSecrets } from '../secrets.mjs';
import { ProviderError } from './errors.mjs';

const fail = (message, status) => Object.assign(new Error(message), { status });

// What each dialect needs from the choice, and how to call it. A new dialect is one entry.
const ADAPTERS = {
  'claude-cli': {
    key: c => [c.bin, c.model, c.env.HOME, c.env.PATH],
    // The CLI's environment is filtered from the one the choice was made with (child-env.mjs), not always this process's.
    runs: c => oneShotProvider('claude', claudeCliAgent({ command: c.bin, fallback: true, model: c.model, env: c.env }), { vision: true }),
    provider: c => claudeCliProvider({ command: c.bin, fallback: true, model: c.model, env: c.env }),
  },
  'codex-cli': {
    key: c => [c.bin, c.model, c.env.HOME, c.env.CODEX_HOME, c.env.PATH],
    runs: c => oneShotProvider('codex', codexCliAgent({ command: c.bin, fallback: true, model: c.model, env: c.env })),
    provider: c => codexCliProvider({ command: c.bin, fallback: true, model: c.model, env: c.env }),
  },
  'anthropic-messages': {
    key: c => [c.baseUrl, c.model, c.apiKey],
    runs: c => oneShotProvider('anthropic', anthropicComplete({ apiKey: c.apiKey, model: c.model, baseUrl: c.baseUrl }), { vision: true, streaming: true }),
    provider: c => anthropicProvider({ apiKey: c.apiKey, model: c.model, baseUrl: c.baseUrl }),
  },
  'hermes-runs': {
    // Each call reaches the server, which holds the runs: nothing here to keep between calls.
    runs: c => hermesProvider(c.hermes),
    provider: c => hermesAgentProvider(c.hermes),
  },
};

const cache = new Map();
const cached = (key, make) => { if (!cache.has(key)) cache.set(key, make()); return cache.get(key); };

/** What the store holds for Anthropic: memory, else the Keychain on macOS (a synchronous child process). */
const storedAnthropicKey = () => defaultSecrets().peek(ACCOUNTS.anthropic);

/**
 * The Anthropic key: one chosen in this process (settings screen), else the environment's, else the stored one. The store
 * keeps what it has read in memory, so asking it each time costs nothing and follows a removed key or a replaced store.
 */
function anthropicKey(env, keychain) {
  return defaultSecrets().chosen(ACCOUNTS.anthropic) || env.BRAGI_ANTHROPIC_API_KEY || keychain();
}

/**
 * Everything one call needs, from the choice: the program, the model, the address, the key. Throws (status 503) when a
 * provider is chosen but cannot run here. The finish-time distillation keeps its own model and override:
 * BRAGI_DISTILL can select either CLI independently. Only BRAGI_DISTILL_MODEL follows an override to a different CLI.
 */
function configure(settings, env, { role = 'agent', keychain = storedAnthropicKey } = {}) {
  const distill = role === 'distill';
  const editor = resolveProviderSettings(settings ?? {}, env);
  const override = distill && (env.BRAGI_DISTILL === 'claude' || env.BRAGI_DISTILL === 'codex') ? env.BRAGI_DISTILL : null;
  const chosen = override && override !== editor.agent
    ? resolveProviderSettings(settings ?? {}, { BRAGI_AGENT: override, BRAGI_CLAUDE_BIN: env.BRAGI_CLAUDE_BIN, BRAGI_CODEX_BIN: env.BRAGI_CODEX_BIN })
    : editor;
  const descriptor = chosen.id ? descriptorFor(chosen.id) : null;
  if (!descriptor) {
    // A file's choice this version cannot run counts as none; the environment's is refused, as it always was.
    if (chosen.source === 'env') throw fail(`BRAGI_AGENT must be hermes, claude, codex or anthropic (got ${chosen.id ?? String(chosen.unknownId).trim().toLowerCase()})`, 503);
    return null;
  }
  const config = { descriptor };
  if (descriptor.adapter === 'hermes-runs') {
    config.hermes = hermesApiConfig(env);
    if (!config.hermes) throw fail('BRAGI_AGENT=hermes needs BRAGI_HERMES_API_URL and BRAGI_HERMES_API_KEY', 503);
  } else if (descriptor.adapter === 'codex-cli') {
    config.bin = chosen.bin || 'codex';
    config.env = env;
    config.model = (distill && env.BRAGI_DISTILL_MODEL) || chosen.model || '';
  } else if (descriptor.adapter === 'claude-cli') {
    config.bin = chosen.bin || 'claude';
    config.env = env;
    // The distiller never took the chosen agent's model for Claude Code: only its own.
    config.model = (distill ? env.BRAGI_DISTILL_MODEL : chosen.model) || '';
  } else if (descriptor.adapter === 'anthropic-messages') {
    const key = anthropicKey(env, keychain);
    if (!key) throw fail('BRAGI_AGENT=anthropic needs an API key (BRAGI_ANTHROPIC_API_KEY, or one saved on the settings screen)', 503);
    config.apiKey = key;
    config.model = (distill && env.BRAGI_DISTILL_MODEL) || chosen.model || descriptor.defaultModel;
    config.baseUrl = chosen.baseUrl || descriptor.baseUrl;
  }
  return config;
}

/** @type {import('./types.d.ts').ProviderRegistry} */
export const registry = {
  list: () => [...DESCRIPTORS],

  /**
   * The runs for the chosen provider, or null when none is chosen. Throws (status 503) when one is chosen but cannot run.
   * The same choice gives back the same runs, so a poll after a start reaches the run it started.
   */
  resolve(settings, env = process.env, options = {}) {
    const config = configure(settings, env, options);
    if (!config) return null;
    const adapter = ADAPTERS[config.descriptor.adapter];
    if (!adapter.key) return adapter.runs(config);
    return cached([config.descriptor.id, ...adapter.key(config)].join('\0'), () => adapter.runs(config));
  },

  /** The adapter itself (complete and probe), for a connection check before anything is saved. */
  provider(settings, env = process.env, options = {}) {
    const config = configure(settings, env, options);
    return config ? ADAPTERS[config.descriptor.adapter].provider(config) : null;
  },

  /**
   * A connection check of a choice not yet saved: the program found on this machine, or the key just entered. Fails only
   * with a ProviderError; a provider the screens do not offer is `unsupported`.
   */
  async probe({ id, bin, apiKey }, env = process.env) {
    const descriptor = descriptorFor(id);
    if (!descriptor || !(descriptor.detect || descriptor.key)) throw new ProviderError('unsupported', descriptor?.id);
    // The address and the like come from the environment as they would for a run; the program and key are the candidate's.
    const chosen = resolveProviderSettings({}, { ...env, BRAGI_AGENT: id });
    const config = { descriptor, bin: bin || chosen.bin || descriptor.detect?.names[0], env, model: '', apiKey, baseUrl: chosen.baseUrl || descriptor.baseUrl };
    return ADAPTERS[descriptor.adapter].provider(config).probe();
  },

  /** Which CLIs are on this machine and whether a key is set. Says whether a key is there; never what it is. */
  async detect({ env = process.env, home = env.HOME || os.homedir(), systemDirs, keychain = storedAnthropicKey } = {}) {
    return Promise.all(DESCRIPTORS.map(async d => {
      if (d.detect) { const found = await findCli(d, { env, home, systemDirs }); return { id: d.id, found: Boolean(found), ...(found ? { path: found } : {}) }; }
      if (d.key) return { id: d.id, found: true, keyConfigured: Boolean(env[d.key.envVar] || keychain()) };
      return { id: d.id, found: Boolean(hermesApiConfigSafe(env)) };
    }));
  },
};

const hermesApiConfigSafe = env => { try { return hermesApiConfig(env); } catch { return null; } };

/** The agent for ⌘K, 尋ねる and the section review, from this process's environment. */
export const resolveAgent = (env = process.env, options) => registry.resolve(null, env, options);

/**
 * The agent for the finish-time distillation: the chosen one (BRAGI_DISTILL can select Claude Code or Codex), or null when none
 * can run.
 */
export function resolveDistill(env = process.env, options) {
  try { return registry.resolve(null, env, { ...options, role: 'distill' }); } catch { return null; }
}

export async function findCli(descriptor, { env = process.env, home, systemDirs } = {}) {
  const bin = descriptor.id === 'codex-cli' ? env.BRAGI_CODEX_BIN : env.BRAGI_CLAUDE_BIN;
  const options = { env, home, systemDirs };
  const name = descriptor.detect.names[0];
  return (await resolveAgentCli(bin || name, name, options))?.file ?? null;
}
