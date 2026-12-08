// The activation log: one local JSONL file with the time of each step a writer takes. Nothing here sends anything.
// What can be written is the table below and nothing else. A field that is not listed, or a value its rule does not
// accept, is dropped, so a path, a title, article text, an agent's words or a key cannot reach the file.
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { KINDS, SCOPES } from '@wle/core';
import { DESCRIPTORS } from './providers/descriptors.mjs';

const flag = value => typeof value === 'boolean';
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;
const oneOf = (...values) => value => values.includes(value);
const decision = { scope: oneOf(...SCOPES), kind: oneOf(...KINDS), from: oneOf('finish', 'proposals') };

export const EVENTS = Object.freeze({
  app_start: { first_run: flag },
  setup_done: { kind: oneOf('obsidian', 'github', 'folder', 'sample'), agent: oneOf(...DESCRIPTORS.map(d => d.name)), sample: flag },
  review_start: {},
  review_ready: { findings: count },
  inline_start: { kind: oneOf('image') },
  image_brief: {},
  finish: {},
  judgments_ready: { candidates: count, recurrence: count, pairs: count },
  candidate_adopt: decision,
  candidate_reject: decision,
  finding_apply: {},
  finding_discard: {},
  judgment_applied: { count: positive, via: oneOf('review', 'inline') },
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const readText = file => { try { return readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; } };

// A random id kept next to the log. It is made from nothing about the machine or the person.
function installId(dir) {
  const file = path.join(dir, 'activation.install-id');
  const saved = readText(file).trim();
  if (UUID.test(saved)) return saved;
  const id = randomUUID();
  writeFileSync(file, `${id}\n`, { mode: 0o600 });
  return id;
}

function lastSeq(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    try { const { seq } = JSON.parse(lines[i]); if (positive(seq)) return seq; } catch { /* a blank or cut-off line */ }
  }
  return 0;
}

/**
 * The log at `file`, or null when there is no path (logging off). `record` never throws: measuring must not be able to
 * fail a save, a review, a finish or an adoption. Writes are synchronous so lines keep the order of the calls.
 */
export function createActivityLog(file, { now = () => new Date() } = {}) {
  if (!file) return null;
  let state = null, complained = false;
  const open = () => {
    mkdirSync(path.dirname(file), { recursive: true });
    const text = readText(file);
    // A line cut off by a crash is closed first, so the next one stays readable.
    if (text && !text.endsWith('\n')) appendFileSync(file, '\n');
    return { id: installId(path.dirname(file)), seq: lastSeq(text) };
  };
  return {
    file,
    record(event, fields = {}) {
      try {
        if (!Object.hasOwn(EVENTS, event)) return false;
        const allowed = Object.entries(EVENTS[event]).filter(([name, accepts]) => Object.hasOwn(fields, name) && accepts(fields[name])).map(([name]) => [name, fields[name]]);
        state ??= open();
        const row = { v: 1, install_id: state.id, seq: state.seq + 1, ts: now().toISOString(), event, ...Object.fromEntries(allowed) };
        appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
        state.seq = row.seq;
        return true;
      } catch (error) {
        // Once is enough: a full disk would otherwise repeat this on every step.
        if (!complained) console.error(`activity log: could not write (${error?.code ?? error?.name ?? 'error'})`);
        complained = true;
        return false;
      }
    },
    info() {
      let eventCount = 0;
      try { eventCount = readText(file).split('\n').filter(Boolean).length; } catch { /* unreadable: the path is still worth showing */ }
      return { path: file, eventCount };
    },
  };
}
