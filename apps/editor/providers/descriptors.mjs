// Every provider this version can run, as data. A new provider of a dialect Bragi already speaks is one more entry here;
// a new dialect is one more file in adapters/ and its name in ADAPTERS (registry.mjs).

/** @typedef {import('./types.d.ts').ProviderDescriptor} ProviderDescriptor */

/** @type {readonly ProviderDescriptor[]} */
export const DESCRIPTORS = Object.freeze([
  {
    id: 'claude-cli',
    adapter: 'claude-cli',
    name: 'claude',
    label: { ja: 'Claude Code', en: 'Claude Code' },
    detect: { names: ['claude'] },
    installUrl: 'https://docs.claude.com/en/docs/claude-code/setup',
    // The tools, settings, MCP servers and slash commands are all switched off (claudeArgs).
    capabilities: { text: true, structuredJson: 'prompt', vision: true, streaming: false, abort: true, toolIsolation: 'none', authType: 'cli' },
  },
  {
    id: 'codex-cli',
    adapter: 'codex-cli',
    name: 'codex',
    label: { ja: 'Codex', en: 'Codex' },
    detect: { names: ['codex'] },
    installUrl: 'https://developers.openai.com/codex/cli/',
    capabilities: { text: true, structuredJson: 'prompt', vision: false, streaming: false, abort: true, toolIsolation: 'sandboxed', authType: 'cli' },
  },
  {
    id: 'anthropic',
    adapter: 'anthropic-messages',
    name: 'anthropic',
    label: { ja: 'Anthropic API', en: 'Anthropic API' },
    key: { keychainService: 'bragi', keychainAccount: 'anthropic-api-key', envVar: 'BRAGI_ANTHROPIC_API_KEY', prefixes: ['sk-ant-'] },
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-opus-5-5',
    capabilities: { text: true, structuredJson: 'prompt', vision: true, streaming: false, abort: true, toolIsolation: 'none', authType: 'apiKey' },
  },
  {
    id: 'hermes-runs',
    adapter: 'hermes-runs',
    name: 'hermes',
    label: { ja: 'runs サーバー', en: 'runs server' },
    // The writer's own agent server on loopback, chosen through the environment only: what tools it runs is its own setting.
    capabilities: { text: true, structuredJson: 'prompt', vision: false, streaming: false, abort: true, toolIsolation: 'unverified', authType: 'loopbackToken' },
  },
]);

export const descriptorFor = id => DESCRIPTORS.find(d => d.id === id) ?? null;
