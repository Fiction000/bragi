// The shapes behind every agent Bragi can call, for JSDoc in the .mjs modules next to this file.
// A provider is one ProviderDescriptor (data) plus one adapter (code per dialect). The registry is the only factory.

export type ProviderId = 'claude-cli' | 'codex-cli' | 'agy-cli' | 'hermes-runs' | 'hermes-cli'
  | 'anthropic' | 'openai' | 'gemini' | 'xai' | 'openai-compatible';
export type AdapterId = 'claude-cli' | 'codex-cli' | 'agy-cli' | 'hermes-cli' | 'hermes-runs'
  | 'anthropic-messages' | 'openai-chat' | 'gemini';
export type ErrorKind = 'invalid_model' | 'not_installed' | 'not_logged_in' | 'auth' | 'rate_limit' | 'network'
  | 'timeout' | 'cancelled' | 'refused' | 'truncated' | 'parse' | 'unsupported' | 'unknown';
export type AuthType = 'cli' | 'apiKey' | 'customUrl' | 'loopbackToken';

export interface ProviderCapabilities {
  text: true;
  /** native: the contract's JSON Schema can be handed to the API or CLI. The parsers check the answer either way (I8). */
  structuredJson: 'native' | 'prompt';
  vision: boolean;
  streaming: boolean;
  /** A run can be stopped through an AbortSignal (or the runs server's own stop). */
  abort: boolean;
  /** none: the model has no tools. sandboxed: tools, held read-only. unverified: Bragi cannot see what the other side runs. */
  toolIsolation: 'none' | 'sandboxed' | 'unverified';
  authType: AuthType;
}

export interface ProviderDescriptor {
  id: ProviderId;
  adapter: AdapterId;
  /** The short name BRAGI_AGENT, the old `agent` setting and /api/*\/enabled use. */
  name: string;
  label: { ja: string; en: string };
  /** CLI: the program names to look for on PATH and in the install places a Finder-launched app does not have on PATH. */
  detect?: { names: string[] };
  /** API: where the key comes from. Never written to the settings file. */
  key?: { keychainService: string; keychainAccount: string; envVar: string; prefixes: string[] };
  /** CLI: where the screens send a writer who does not have it yet. */
  installUrl?: string;
  baseUrl?: string;
  defaultModel?: string;
  capabilities: ProviderCapabilities;
}

export interface AgentImage { mediaType: string; data: string }

export interface AgentRequest {
  prompt: string;
  /** base64. Only handed over when the provider's capabilities say vision. */
  images?: AgentImage[];
  /** The contract's JSON Schema. Only a `native` adapter uses it. */
  schema?: object;
  /** Cancels the call. The time limit is the adapter's own. */
  signal?: AbortSignal;
  /** Optional streaming token callback when the provider supports streaming. */
  onChunk?: (delta: string) => void;
}
export interface AgentResponse { text: string; usage?: { inputTokens?: number; outputTokens?: number } }

export interface ProbeResult { ok: true; provider: ProviderId; version?: string }

export interface AgentProvider {
  descriptor: ProviderDescriptor;
  /** Fails only with a ProviderError. */
  complete(request: AgentRequest): Promise<AgentResponse>;
  /** A connection check that spends no tokens. Fails only with a ProviderError. */
  probe(): Promise<ProbeResult>;
}

export type RunStatus = 'queued' | 'running' | 'completed' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'stopping';
export interface RunState {
  run_id: string;
  status: RunStatus;
  output?: string;
  error?: string;
  errorCode?: ErrorKind;
  provider?: ProviderId;
  retryAfterMs?: number;
}
export interface StartRequest {
  input: string;
  images?: AgentImage[];
  idempotencyKey: string;
  conversationKey: string;
}

export type RunStreamEvent =
  | { type: 'chunk'; delta: string; text: string }
  | { type: 'done'; state: RunState };

/** What the features call: background runs, polled or streamed. Every provider is run through this shape. */
export interface Runs {
  name: string;
  provider: ProviderId;
  vision: boolean;
  streaming?: boolean;
  start(request: StartRequest): Promise<{ runId: string; status: RunStatus }>;
  get(runId: string): Promise<RunState>;
  /** Stops a run: its CLI process tree is ended, its HTTP request aborted. A run already over is left as it is. */
  cancel(runId: string): Promise<RunState>;
  /** Subscribes to live token chunks and terminal state when the provider streams in-process. */
  subscribe?(runId: string, listener: (event: RunStreamEvent) => void): () => void;
  /** A live stream, where the provider has one; without it the client polls get(). */
  events?(runId: string, lastEventId: string | undefined, res: import('node:http').ServerResponse): Promise<{ status: number }>;
}

export type Role = 'agent' | 'distill';

export interface ProviderRegistry {
  list(): ProviderDescriptor[];
  /** A connection check of a choice not yet saved: the program found, or the key just entered. */
  probe(choice: { id: ProviderId; bin?: string; apiKey?: string }, env?: NodeJS.ProcessEnv): Promise<ProbeResult>;
  detect(options?: { env?: NodeJS.ProcessEnv; home?: string; systemDirs?: string[] }): Promise<{ id: ProviderId; found: boolean; path?: string; keyConfigured?: boolean }[]>;
  /** The one factory: the runs for the chosen provider, or null when none is chosen. Throws (status 503) when one is chosen but cannot run. */
  resolve(settings: object | null, env: NodeJS.ProcessEnv, options?: { role?: Role; keychain?: () => string | null }): Runs | null;
  /** The adapter behind a provider, for probe() and complete(). */
  provider(settings: object | null, env: NodeJS.ProcessEnv, options?: { keychain?: () => string | null }): AgentProvider | null;
}
