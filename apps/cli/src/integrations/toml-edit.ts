import { isDeepStrictEqual } from 'node:util';
import { parse, stringify } from 'smol-toml';
import type { Json } from './json-file';

function tomlObject(text: string, path: string): Json {
  try {
    return parse(text);
  } catch {
    // Parser errors quote configuration values, which might be credentials.
    throw new Error(`${path} is not valid TOML.`);
  }
}

function tableArray(value: Json, key: string, path: string): Json[] {
  const entries = value[key];
  if (entries === undefined) return [];
  if (
    !Array.isArray(entries) ||
    entries.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))
  )
    throw new Error(`${path} does not contain a TOML array of ${key} tables.`);
  return entries as Json[];
}

/** Distinguishes a newline the installer added to a file with none at EOF. */
const JOIN = ' # GreatPing added the preceding line break';
const EMPTY = '# GreatPing preserves an empty array: ';
const EMPTY_ARRAY =
  /^\uFEFF?[\t ]*(?:"[^"\r\n]+"|'[^'\r\n]+'|[\w-]+)[\t ]*=[\t ]*\[(?:[\t \r\n]|#[^\r\n]*\r?\n)*\][\t ]*(?:#[^\r\n]*)?$/gm;
const SAVED_EMPTY_LINE = /^\uFEFF?# GreatPing preserves an empty array: [^\r\n]*/gm;
const SAVED_EMPTY_BLOCK =
  /^# GreatPing preserves an empty array: [^\r\n]*(?:\r?\n# GreatPing preserves an empty array: [^\r\n]*)*/;
const commentEmpty = (assignment: string) =>
  EMPTY + assignment.replace(/\r?\n/g, (newline) => newline + EMPTY);

/**
 * Edits top-level TOML arrays of tables. smol-toml determines ownership from
 * parsed entries, not matching commands in comments or multiline strings.
 * Only standalone table headers outside a multiline value delimit ranges.
 */
export class TomlTables {
  private text: string;

  constructor(
    text: string | null,
    private readonly path: string,
    private readonly key: string,
  ) {
    this.text = text ?? '';
  }

  entries(): Json[] {
    return tableArray(tomlObject(this.text, this.path), this.key, this.path);
  }

  remove(own: (entry: Json) => boolean): boolean {
    const original = tomlObject(this.text, this.path);
    const entries = tableArray(original, this.key, this.path);
    const discard = entries.map(own);
    if (!discard.includes(true)) return false;
    const ranges: { entry: number; start: number; end: number; join: boolean }[] = [];
    let current: (typeof ranges)[number] | undefined;
    let entry = -1;
    for (const line of this.text.matchAll(/^\uFEFF?[\t ]*\[.+$/gm)) {
      const bom = line.index === 0 && line[0].startsWith('\uFEFF') ? 1 : 0;
      const start = line.index + bom;
      const raw = line[0].slice(bom);
      let header: Json;
      try {
        header = parse(raw);
        if (Object.keys(header).length === 0) continue;
        // A convincing header inside a multiline value also parses by itself.
        parse(this.text.slice(0, start));
      } catch {
        continue;
      }
      if (current) current.end = start;
      current = undefined;
      const instances = header[this.key];
      if (instances === undefined) continue;
      // Dotted headers under this key belong to its last array element,
      // even if tables of other keys came between them and that element.
      const top = Array.isArray(instances) && raw.trimStart().startsWith('[[');
      if (top) entry++;
      if (entry < 0) continue;
      current = { entry, start, end: this.text.length, join: top && raw.endsWith(JOIN) };
      ranges.push(current);
    }
    if (entry + 1 !== entries.length) this.unsupported();

    let next = this.text;
    for (let index = ranges.length - 1; index >= 0; index--) {
      const range = ranges[index];
      if (!range || !discard[range.entry]) continue;
      // Keep whitespace and comments separating the entry from the next one.
      // A multiline value can *end* in neither whitespace nor a comment,
      // except after its closing delimiter.
      const block = next.slice(range.start, range.end);
      // Work backwards on complete lines; leave the newline of the last key
      // inside the removed entry.
      const lines = block.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      while (lines.length > 1 && /^[\t ]*(?:#[^\r\n]*)?(?:\r?\n)?$/.test(lines.at(-1) ?? ''))
        lines.pop();
      const end = range.start + lines.join('').length;
      const start =
        range.join && end === next.length
          ? range.start - (next.slice(0, range.start).endsWith('\r\n') ? 2 : 1)
          : range.start;
      next = next.slice(0, Math.max(0, start)) + next.slice(end);
    }
    const kept = entries.filter((_entry, index) => !discard[index]);
    if (kept.length > 0) original[this.key] = kept;
    else {
      delete original[this.key];
      const empty = this.emptyAssignment(next, true);
      if (empty) {
        next = empty;
        original[this.key] = [];
      }
    }
    if (!isDeepStrictEqual(tomlObject(next, this.path), original)) this.unsupported();
    this.text = next;
    return true;
  }

  append(entries: Json[]): void {
    if (entries.length === 0) return;
    const original = tomlObject(this.text, this.path);
    const present = tableArray(original, this.key, this.path);
    const empty = present.length === 0 && Object.hasOwn(original, this.key);
    const base = empty ? this.emptyAssignment(this.text, false) : this.text;
    if (base === null) this.unsupported();
    const newline = base.includes('\r\n') ? '\r\n' : '\n';
    const join = base.length > 0 && !base.endsWith('\n');
    const rendered = entries.map((entry) => stringify({ [this.key]: [entry] })).join('');
    const parsed = tableArray(parse(rendered), this.key, this.path);
    // Do not introduce separator lines between generated parent and child
    // tables: the remover deliberately keeps any such lines it finds.
    let addition = rendered.replace(/\n\n(?=\[)/g, '\n');
    original[this.key] = [...present, ...parsed];
    if (join) addition = addition.replace('\n', `${JOIN}\n`);
    const next = base + (join ? newline : '') + addition.replaceAll('\n', newline);
    if (!isDeepStrictEqual(tomlObject(next, this.path), original)) this.unsupported();
    this.text = next;
  }

  /** Vibe writes `mcp_servers = []` after removing its last entry. */
  private emptyAssignment(text: string, restore: boolean): string | null {
    const expected = tomlObject(text, this.path);
    if (restore) expected[this.key] = [];
    else delete expected[this.key];
    let candidate: string | null = null;
    let matches = 0;
    for (const line of text.matchAll(restore ? SAVED_EMPTY_LINE : EMPTY_ARRAY)) {
      const bom = line.index === 0 && line[0].startsWith('\uFEFF') ? 1 : 0;
      const start = line.index + bom;
      let raw = line[0].slice(bom);
      let assignment = raw;
      if (restore) {
        const block = SAVED_EMPTY_BLOCK.exec(text.slice(start))?.[0] ?? '';
        const saved = block.replace(/^# GreatPing preserves an empty array: /gm, '');
        // Stop exactly at the closing bracket (and its own comment), not
        // at an unrelated following line that starts with the same prefix.
        const statement = saved.matchAll(EMPTY_ARRAY).next().value;
        if (statement?.index !== 0) continue;
        assignment = statement[0];
        raw = commentEmpty(assignment);
      }
      try {
        const entry = parse(assignment);
        if (
          Object.keys(entry).length !== 1 ||
          !Array.isArray(entry[this.key]) ||
          tableArray(entry, this.key, this.path).length !== 0
        )
          continue;
        const updated =
          text.slice(0, start) +
          (restore ? assignment : commentEmpty(assignment)) +
          text.slice(start + raw.length);
        if (isDeepStrictEqual(parse(updated), expected)) {
          candidate = updated;
          matches++;
        }
      } catch {
        // It may be a lookalike inside a multiline value.
      }
    }
    if (matches > 1) this.unsupported();
    return candidate;
  }

  private unsupported(): never {
    throw new Error(
      `${this.path} does not use editable [[${this.key}]] entries; it is left as it is.`,
    );
  }

  toString(): string {
    return this.text;
  }
}
