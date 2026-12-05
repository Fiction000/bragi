// A small MCP stdio client: starts a server exactly as a registered entry describes it, speaks JSON-RPC, and stops it.
import { spawn } from 'node:child_process';

export async function callMcp({ command, args = [], env = {} }, calls, { baseEnv = process.env, timeoutMs = 30_000 } = {}) {
  const child = spawn(command, args, { env: { ...baseEnv, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '', errors = '', nextId = 0;
  const waiting = new Map();
  const failAll = error => { for (const { reject } of waiting.values()) reject(error); waiting.clear(); };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      // stdout belongs to the protocol: anything that is not a JSON-RPC message fails the call.
      let message;
      try { message = JSON.parse(line); } catch { failAll(new Error(`not JSON on stdout: ${line}`)); continue; }
      waiting.get(message.id)?.resolve(message);
      waiting.delete(message.id);
    }
  });
  child.stderr.on('data', chunk => { errors += chunk; });
  child.stdin.on('error', () => {});
  child.on('error', failAll);
  const exited = new Promise(resolve => child.on('close', resolve));
  child.on('close', code => failAll(new Error(`the MCP server exited with code ${code}: ${errors}`)));
  const timer = setTimeout(() => { failAll(new Error(`no answer within ${timeoutMs} ms: ${errors}`)); child.kill(); }, timeoutMs);
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    waiting.set(id, { resolve: m => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)), reject });
    send({ id, method, params });
  });
  try {
    const initialized = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bragi-smoke', version: '0' } });
    send({ method: 'notifications/initialized' });
    const results = [];
    for (const [method, params] of calls) results.push(await request(method, params));
    return { initialized, results };
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill();
    await exited;
  }
}
