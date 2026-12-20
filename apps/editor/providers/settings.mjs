// Which agent the settings file and the environment name. A file is only ever read here, never rewritten: a file from an
// earlier version (`agent`, `claudeBin`) and one with `provider` come out in the same shape.
import { DESCRIPTORS } from './descriptors.mjs';

const PROVIDER_IDS = ['claude-cli', 'codex-cli', 'agy-cli', 'hermes-runs', 'hermes-cli', 'anthropic', 'openai', 'gemini', 'xai', 'openai-compatible'];
// The short names BRAGI_AGENT and the old `agent` key use.
const ALIASES = { claude: 'claude-cli', codex: 'codex-cli', agy: 'agy-cli', hermes: 'hermes-runs' };
// The providers this version can run, by their short name.
const AGENT_NAMES = Object.fromEntries(DESCRIPTORS.map(d => [d.id, d.name]));
const CLI_IDS = ['claude-cli', 'codex-cli', 'agy-cli', 'hermes-cli'];

const own = (table, key) => (Object.hasOwn(table, key) ? table[key] : null);
const lower = value => String(value ?? '').trim().toLowerCase();
const providerId = value => {
  const name = lower(value), id = own(ALIASES, name) ?? name;
  return PROVIDER_IDS.includes(id) ? id : null;
};

function baseUrlFor(id, env, entry) {
  if (id === 'anthropic') return env.BRAGI_ANTHROPIC_BASE_URL || null;
  if (id === 'hermes-runs') return env.BRAGI_HERMES_API_URL || null;
  if (CLI_IDS.includes(id)) return null;
  // Only the generic endpoint takes an address from the file: a file must not redirect where another service's key goes.
  return env.BRAGI_AGENT_BASE_URL || (id === 'openai-compatible' && entry?.baseUrl) || null;
}

/**
 * The environment wins over the file. `agent` is null when this version cannot run the choice: `id` then names a provider
 * still to come, or is null with `unknownId` saying what was written. A file's unrunnable choice counts as none, so the old
 * `agent` key never stands in for it, and the runs server variables apply as they do with nothing chosen.
 */
export function resolveProviderSettings(saved = {}, env = process.env) {
  const named = String(env.BRAGI_AGENT ?? '').trim();
  const written = saved.provider ? saved.provider.id : saved.agent ?? null;
  const fromFile = saved.provider ? (PROVIDER_IDS.includes(written) ? written : null) : providerId(written);
  let id = fromFile, source = written ? 'file' : null, unknownId = null;
  if (named) {
    id = providerId(named);
    source = 'env';
    if (!id) unknownId = named;
  } else {
    if (written && !fromFile) { unknownId = written; source = null; }
    if (!own(AGENT_NAMES, fromFile) && env.BRAGI_HERMES_API_URL && env.BRAGI_HERMES_API_KEY) { id = 'hermes-runs'; source = 'env'; }
  }
  if (!id) return { id: null, agent: null, bin: null, model: null, baseUrl: null, source, unknownId };
  // A value written for one provider is never handed to another.
  const entry = saved.provider?.id === id ? saved.provider : null;
  const bin = id === 'claude-cli' ? env.BRAGI_CLAUDE_BIN || entry?.bin || saved.claudeBin : id === 'codex-cli' ? env.BRAGI_CODEX_BIN || entry?.bin : CLI_IDS.includes(id) && entry?.bin;
  return { id, agent: own(AGENT_NAMES, id), bin: bin || null, model: env.BRAGI_AGENT_MODEL || entry?.model || null, baseUrl: baseUrlFor(id, env, entry), source, unknownId };
}

/** The screens know the old names only, so a new id in BRAGI_AGENT is put back to the one it means. Any other value stays. */
export function normalizeAgentEnv(env = process.env) {
  const name = lower(env.BRAGI_AGENT), agent = own(AGENT_NAMES, name);
  if (agent && agent !== name) env.BRAGI_AGENT = agent;
}
