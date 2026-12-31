// Golden examples: concrete Before → After edits the writer made, kept so the next draft can learn the writer's voice from them.
// One example = one Markdown file with YAML frontmatter in <ledger>/examples/. The ledger reads only its own top-level files,
// so this folder never changes what the ledger says. Writes are narrow, like the ledger's: create never overwrites,
// retire and restore edit the status lines and nothing else.
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { DATE, ID as DECISION_ID, SCOPES, VAULT_KEYS, summarizeError, vaultMetaSchema } from './ledger.ts';
import { appliesToRegister, registerField, registerKey, type RegisterField } from './register.ts';
import { sameMedium, type MediumAliases } from './medium.ts';

export const EXAMPLE_ID = /^E-\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]{0,80}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,80}$/;

export const examplesDirFor = (ledgerDir: string) => path.join(ledgerDir, 'examples');

export const exampleMetaSchema = z
  .object({
    id: z.string().regex(EXAMPLE_ID, 'id is E-YYYY-MM-DD-<slug>'),
    scope: z.enum(SCOPES),
    register: registerField,
    medium: z.string().min(1).nullable().default(null),
    draft: z.string().min(1).nullable().default(null),
    status: z.enum(['active', 'retired']),
    decided_by: z.string().min(1),
    decided_at: DATE,
    source: z.string().min(1),
    source_title: z.string().min(1).nullable().default(null),
    linked_decision: z.string().regex(DECISION_ID, 'linked_decision is a D-YYYY-MM-DD-<slug> id').nullable().default(null),
    retired_at: DATE.optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.scope === 'medium' && !d.medium) ctx.addIssue({ code: 'custom', path: ['medium'], message: 'scope=medium needs medium' });
    if (d.scope === 'draft' && !d.draft) ctx.addIssue({ code: 'custom', path: ['draft'], message: 'scope=draft needs draft (the run slug)' });
    if (d.scope !== 'medium' && d.medium) ctx.addIssue({ code: 'custom', path: ['medium'], message: 'medium only goes with scope=medium' });
    if (d.scope !== 'draft' && d.draft) ctx.addIssue({ code: 'custom', path: ['draft'], message: 'draft only goes with scope=draft' });
    if (d.status === 'retired' && !d.retired_at) ctx.addIssue({ code: 'custom', path: ['retired_at'], message: 'a retired example needs retired_at' });
    if (d.status === 'active' && d.retired_at) ctx.addIssue({ code: 'custom', path: ['retired_at'], message: 'an active example has no retired_at' });
  });

export type ExampleMeta = z.output<typeof exampleMetaSchema>;
/** before "" is a passage the writer added; after "" is one they cut. */
export type Example = { meta: ExampleMeta; before: string; after: string; why: string | null; file: string };
export type ExampleInput = z.input<typeof exampleMetaSchema> & { before: string; after: string; why?: string | null };

/** Line endings unified, blank lines around the text dropped. A leading full-width space (a paragraph indent) stays. */
const text = (s: string) => s.replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '');

const pairSchema = z
  .object({ before: z.string().transform(text), after: z.string().transform(text), why: z.string().nullable().optional().transform((w) => (w ? text(w) || null : null)) })
  .refine((p) => p.before !== '' || p.after !== '', { message: 'before and after are both empty' })
  .refine((p) => p.before !== p.after, { message: 'before and after are the same' });

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/** A fence longer than any run of backticks in the text, so no line of the text can close it (and Obsidian renders it the same). */
function fenced(body: string): string {
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((r) => r.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return body ? `${fence}\n${body}\n${fence}` : `${fence}\n${fence}`;
}

/** Before and After are fenced so headings, blank lines and code in them read back exactly; Why is last, so it needs no fence. */
function serializeBody(p: { before: string; after: string; why: string | null }): string {
  return `### Before\n\n${fenced(p.before)}\n\n### After\n\n${fenced(p.after)}\n${p.why ? `\n### Why\n\n${p.why}\n` : ''}`;
}

function parseBody(body: string): { before: string; after: string; why: string | null } {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  const skipBlank = () => { while (i < lines.length && lines[i].trim() === '') i++; };
  const section = (name: string) => {
    skipBlank();
    if (lines[i]?.trim() !== `### ${name}`) throw new Error(`"### ${name}" not found`);
    i++;
    skipBlank();
    const fence = lines[i];
    if (!fence || !/^`{3,}$/.test(fence)) throw new Error(`the ${name} text is not in a \`\`\` block`);
    const end = lines.indexOf(fence, i + 1);
    if (end < 0) throw new Error(`the ${name} block is not closed`);
    const content = lines.slice(i + 1, end).join('\n');
    i = end + 1;
    return content;
  };
  const before = section('Before');
  const after = section('After');
  skipBlank();
  let why: string | null = null;
  if (i < lines.length) {
    if (lines[i].trim() !== '### Why') throw new Error(`unexpected text after the After block: ${lines[i].slice(0, 40)}`);
    why = text(lines.slice(i + 1).join('\n')) || null;
  }
  return { before, after, why };
}

export function parseExample(raw: string, file: string): Example {
  const m = FRONTMATTER.exec(raw);
  if (!m) throw new Error('frontmatter (--- ... ---) not found');
  const yaml: unknown = parse(m[1]);
  let meta = yaml;
  if (yaml && typeof yaml === 'object' && !Array.isArray(yaml)) {
    const vault: Record<string, unknown> = {};
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(yaml)) ((VAULT_KEYS as readonly string[]).includes(k) ? vault : rest)[k] = v;
    vaultMetaSchema.parse(vault);
    meta = rest;
  }
  const parsedMeta = exampleMetaSchema.parse(meta);
  const pair = pairSchema.parse(parseBody(m[2]));
  if (path.basename(file) !== `${parsedMeta.id}.md`) throw new Error(`file name must be ${parsedMeta.id}.md`);
  return { meta: parsedMeta, ...pair, file };
}

/** Field order is fixed so every file reads the same. */
export function serializeExample(input: ExampleInput): string {
  const { before, after, why, ...fields } = input;
  const m = exampleMetaSchema.parse(fields);
  const pair = pairSchema.parse({ before, after, why });
  const ordered = {
    id: m.id, scope: m.scope, medium: m.medium, draft: m.draft, status: m.status, decided_by: m.decided_by, decided_at: m.decided_at,
    register: m.register, source: m.source, source_title: m.source_title, linked_decision: m.linked_decision, ...(m.retired_at ? { retired_at: m.retired_at } : {}),
  };
  return `---\n${stringify(ordered, { lineWidth: 0 }).trimEnd()}\n---\n\n${serializeBody(pair)}`;
}

export type ExamplesRead = { examples: Example[]; warnings: { file: string; message: string }[] };

/** Every *.md in the folder, newest first. A file that does not parse is a warning, never fatal. A missing folder is no examples. */
export async function loadExamples(dir: string): Promise<ExamplesRead> {
  let names: string[];
  try {
    names = (await fs.readdir(dir)).filter((n) => n.endsWith('.md') && !n.startsWith('.')).sort();
  } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return { examples: [], warnings: [] };
    throw e;
  }
  const examples: Example[] = [];
  const warnings: ExamplesRead['warnings'] = [];
  for (const name of names) {
    try {
      examples.push(parseExample(await fs.readFile(path.join(dir, name), 'utf8'), path.join(dir, name)));
    } catch (e) {
      warnings.push({ file: name, message: summarizeError(e) });
    }
  }
  return { examples: examples.sort(newestFirst), warnings };
}

const newestFirst = (a: Example, b: Example) => b.meta.decided_at.localeCompare(a.meta.decided_at) || b.meta.id.localeCompare(a.meta.id);

const norm = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim();
/** Two examples are the same when scope, target and both texts (width and spacing ignored) agree. */
export const exampleKey = (e: { scope: string; register?: RegisterField; medium?: string | null; draft?: string | null; before: string; after: string }) =>
  JSON.stringify([e.scope, e.medium ?? null, e.draft ?? null, norm(e.before), norm(e.after), ...(e.register?.length ? [registerKey(e.register)] : [])]);

/** What a new example needs: everything but its id and status. `slug` names the file; by default it comes from the texts. */
export type NewExample = Omit<ExampleInput, 'id' | 'status' | 'retired_at'> & { slug?: string };

/** Write `text` to `file` only if no file is there, all at once: a reader never sees half a file. */
async function writeOnce(file: string, contents: string): Promise<boolean> {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  await fs.writeFile(temp, contents, { flag: 'wx' });
  try {
    await fs.link(temp, file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  } finally {
    await fs.rm(temp, { force: true });
  }
}

/**
 * Writes E-<decided_at>-<slug>.md, never overwriting. The same edit already kept (active, same scope and target) is returned
 * as it is, so a second click, or two at once, leaves one file.
 */
export async function createExample(dir: string, input: NewExample): Promise<{ created: boolean; example: Example }> {
  const { slug: wanted, ...fields } = input;
  const pair = pairSchema.parse({ before: fields.before, after: fields.after, why: fields.why });
  const key = exampleKey({ ...fields, ...pair });
  const same = (e: Example) => e.meta.status === 'active' && exampleKey({ ...e.meta, before: e.before, after: e.after }) === key;
  const existing = (await loadExamples(dir)).examples.find(same);
  if (existing) return { created: false, example: existing };
  const slug = z.string().regex(SLUG, 'slug is lower-case letters, digits and hyphens').parse(wanted ?? `ex-${createHash('sha256').update(key).digest('hex').slice(0, 10)}`);
  await fs.mkdir(dir, { recursive: true });
  for (let n = 1; n <= 9; n++) {
    const id = `E-${fields.decided_at}-${n === 1 ? slug : `${slug.slice(0, 78)}-${n}`}`;
    const file = path.join(dir, `${id}.md`);
    const raw = serializeExample({ ...fields, ...pair, id, status: 'active' });
    const example = parseExample(raw, file); // what is written must read back
    if (await writeOnce(file, raw)) return { created: true, example };
    // Someone wrote this id first: if it is the same edit (a double click), that is the answer.
    try {
      const other = parseExample(await fs.readFile(file, 'utf8'), file);
      if (same(other)) return { created: false, example: other };
    } catch { /* a file we cannot read keeps its id; take the next */ }
  }
  throw Object.assign(new Error(`no free id for ${slug}`), { status: 409 });
}

async function readExample(dir: string, id: string): Promise<{ file: string; raw: string; example: Example }> {
  if (!EXAMPLE_ID.test(id)) throw Object.assign(new Error('bad example id'), { status: 400 });
  const file = path.join(dir, `${id}.md`);
  let raw: string;
  try { raw = await fs.readFile(file, 'utf8'); } catch { throw Object.assign(new Error('example not found'), { status: 404 }); }
  return { file, raw, example: parseExample(raw, file) };
}

async function replaceFrontmatter(file: string, raw: string, edit: (frontmatter: string) => string): Promise<Example> {
  const fm = FRONTMATTER.exec(raw)!;
  const next = raw.replace(fm[1], () => edit(fm[1]));
  const example = parseExample(next, file); // what is written must read back
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  await fs.writeFile(tmp, next, { flag: 'wx' });
  try {
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
  return example;
}

const ACTIVE_LINE = /^status: active[ \t]*$/m;
const RETIRED_LINE = /^status: retired[ \t]*$/m;
// Under the status line (where retire puts it), or, in a file edited by hand, the first line of the frontmatter.
const RETIRED_AT_LINE = /^retired_at:[^\r\n]*\r?\n|\r?\nretired_at:[^\r\n]*/;

/** Retire = `status: active` -> `status: retired` plus a `retired_at` line under it. Everything else stays byte for byte. */
export async function retireExample(dir: string, id: string, at: string): Promise<Example> {
  DATE.parse(at);
  const { file, raw, example } = await readExample(dir, id);
  if (example.meta.status === 'retired') throw Object.assign(new Error('already retired'), { status: 409 });
  if (!ACTIVE_LINE.test(FRONTMATTER.exec(raw)![1])) throw new Error('status line is not in the plain "status: active" form; edit the file by hand');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  return replaceFrontmatter(file, raw, (fm) => fm.replace(ACTIVE_LINE, `status: retired${eol}retired_at: ${at}`));
}

/** The undo of retire: `status: active` again and the `retired_at` line gone, so retire then restore gives back the same bytes. */
export async function restoreExample(dir: string, id: string): Promise<Example> {
  const { file, raw, example } = await readExample(dir, id);
  if (example.meta.status === 'active') throw Object.assign(new Error('already active'), { status: 409 });
  if (!RETIRED_LINE.test(FRONTMATTER.exec(raw)![1])) throw new Error('status line is not in the plain "status: retired" form; edit the file by hand');
  return replaceFrontmatter(file, raw, (fm) => fm.replace(RETIRED_LINE, 'status: active').replace(RETIRED_AT_LINE, ''));
}

// Once non-matches have been removed, any remaining restriction is an exact match.
export function registerPriority(a: Example, b: Example, requested?: string): number {
  if (!requested) return 0;
  return Number(Boolean(b.meta.register?.length)) - Number(Boolean(a.meta.register?.length));
}

/** The active examples that apply to one article, matching registers first, then newest first. A draft with no known medium gets no medium examples. */
export function examplesFor(examples: Example[], target: { draft: string | null; medium: string | null; mediumAliases?: MediumAliases; register?: string }): { draft: Example[]; medium: Example[]; global: Example[] } {
  const active = examples.filter((e) => e.meta.status === 'active' && appliesToRegister(e.meta.register, target.register))
    .sort((a, b) => registerPriority(a, b, target.register) || newestFirst(a, b));
  return {
    draft: target.draft ? active.filter((e) => e.meta.scope === 'draft' && e.meta.draft === target.draft) : [],
    medium: active.filter((e) => e.meta.scope === 'medium' && sameMedium(e.meta.medium, target.medium, target.mediumAliases)),
    global: active.filter((e) => e.meta.scope === 'global'),
  };
}
