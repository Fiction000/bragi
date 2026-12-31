import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAGI_MCP_TOOLS, buildAgentInstructionsPrompt } from '../src/agent-prompt.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const registeredTools = ['server.ts', 'tools.ts', 'submit-tool.ts']
  .flatMap(file => [...readFileSync(path.resolve(here, '../../mcp/src', file), 'utf8').matchAll(/server\.registerTool\(\s*'([^']+)'/g)].map(m => m[1]));
const JAPANESE = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;

test('BRAGI_MCP_TOOLS matches the 18 tools apps/mcp registers (server.ts, submit-tool.ts and tools.ts) 100%', () => {
  assert.equal(registeredTools.length, 18, 'apps/mcp registers 18 tools');
  assert.equal(new Set(registeredTools).size, 18);
  assert.ok(BRAGI_MCP_TOOLS.includes('propose_decision_v2'));
  assert.ok(BRAGI_MCP_TOOLS.includes('submit_copy_snapshot'));
  assert.ok(BRAGI_MCP_TOOLS.includes('submit_draft'));
  assert.equal(BRAGI_MCP_TOOLS.length, 18);
  assert.deepEqual([...BRAGI_MCP_TOOLS].sort(), [...registeredTools].sort());
});

for (const lang of ['ja', 'en']) {
  test(`agent instructions prompt (${lang}) names only real MCP tools and leaks no paths or secrets`, () => {
    const prompt = buildAgentInstructionsPrompt(lang);
    assert.ok(prompt.length > 100);
    assert.match(prompt, /register[^]*Golden Example[^]*global/);

    // Every registered MCP tool is documented.
    for (const tool of registeredTools) {
      assert.ok(prompt.includes(`\`${tool}\``), `${lang} prompt must mention \`${tool}\``);
    }

    // Every snake_case token in backticks must be a real registered MCP tool (no invented tool names).
    const backtickSnake = [...prompt.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)].map(m => m[1]);
    assert.ok(backtickSnake.length >= registeredTools.length);
    for (const token of backtickSnake) {
      assert.ok(registeredTools.includes(token), `${lang} prompt mentions unknown MCP tool \`${token}\``);
    }

    // Never leak absolute paths, home paths, usernames, API keys, or tokens.
    const forbiddenPatterns = [
      /\/(?:Users|home|private|tmp|var|opt|etc)\//i,
      /[A-Z]:\\/,
      /~\//,
      /\bsk-[a-z0-9_-]{6,}/i,
      /\bgh[pousr]_[a-z0-9_]{6,}/i,
      /\bBearer\s+\S+/i,
      /ANTHROPIC_API_KEY|BRAGI_ANTHROPIC_API_KEY|BRAGI_DESKTOP_TOKEN/,
    ];
    for (const re of forbiddenPatterns) {
      assert.doesNotMatch(prompt, re, `${lang} prompt matched forbidden pattern ${re}`);
    }
    const username = os.userInfo().username;
    if (username && username.length >= 3) {
      assert.equal(prompt.includes(username), false, `${lang} prompt must not contain OS username`);
    }

    if (lang === 'ja') {
      assert.match(prompt, JAPANESE);
    } else {
      assert.doesNotMatch(prompt, JAPANESE);
    }
  });
}
