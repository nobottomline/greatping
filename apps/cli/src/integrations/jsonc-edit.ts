import {
  createScanner,
  findNodeAtLocation,
  getNodeValue,
  type JSONPath,
  type Node,
  type ParseError,
  parseTree,
} from 'jsonc-parser';
import { lineColumn } from './json-file';

/** jsonc-parser's scanner token kinds (a const enum, not importable as a value). */
const Token = {
  Comma: 5,
  LineComment: 12,
  BlockComment: 13,
  LineBreak: 14,
  Trivia: 15,
  EOF: 17,
} as const;

/**
 * Edits a settings file the way its host reads it (JSON with comments and
 * trailing commas) by changing only the text of the value being set,
 * inserted or removed: comments, formatting, the neighbouring entries and
 * the user's own values inside them stay byte for byte. Every edit is parsed
 * again and checked to have made exactly the intended change; anything else
 * throws, and nothing is written.
 */
export class JsoncText {
  readonly bom: string;
  text: string;
  /** The file's own line break, for the lines GreatPing adds. */
  private readonly eol: '\r\n' | '\n';
  private parsedRoot: Node | null = null;
  private parsedText: string | null = null;

  constructor(
    original: string | null,
    private readonly path: string,
    /** Strict JSON has no comments/trailing commas. Retain its surrounding whitespace too. */
    private readonly exact = false,
  ) {
    const source = original ?? '';
    this.bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
    this.text = source.slice(this.bom.length);
    if (this.text.trim() === '') this.text = '{}\n';
    this.eol = this.text.includes('\r\n') ? '\r\n' : '\n';
    this.tree();
  }

  /** The whole text, as it is to be written. */
  toString(): string {
    if (this.exact) return this.bom + this.text;
    return `${this.bom}${this.text.endsWith('\n') ? this.text : `${this.text}${this.eol}`}`;
  }

  private refuse(why: string): never {
    throw new Error(`${this.path} ${why}; GreatPing left it as it is.`);
  }

  private parse(text: string): Node {
    const errors: ParseError[] = [];
    const root = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
    const [first] = errors;
    // Where, never the parser's message: it quotes the text around it.
    if (first || !root)
      this.refuse(`is not valid JSON${first ? ` (${lineColumn(text, first.offset)})` : ''}`);
    if (root.type !== 'object') this.refuse('is not a JSON object');
    return root;
  }

  private tree(): Node {
    if (this.parsedRoot && this.parsedText === this.text) return this.parsedRoot;
    const root = this.parse(this.text);
    this.parsedRoot = root;
    this.parsedText = this.text;
    return root;
  }

  private commit(next: string): void {
    const root = this.parse(next);
    this.text = next;
    this.parsedRoot = root;
    this.parsedText = next;
  }

  /** The value at `path`, or undefined. */
  get(path: JSONPath): unknown {
    const node = findNodeAtLocation(this.tree(), path);
    return node ? getNodeValue(node) : undefined;
  }

  /** Whether the object or array at `path` holds nothing, not even a comment. */
  bare(path: JSONPath): boolean {
    const node = findNodeAtLocation(this.tree(), path);
    if (!node || (node.children ?? []).length > 0) return false;
    return this.text.slice(node.offset + 1, this.closing(node)).trim() === '';
  }

  /**
   * Refuses a document in which an object along `path` holds one of the
   * path's keys twice: the host reads one of them, an edit could change the
   * other.
   */
  assertUnique(path: JSONPath): void {
    let node: Node | undefined = this.tree();
    for (const segment of path) {
      if (!node) return;
      if (node.type === 'object' && typeof segment === 'string') {
        const matches: Node[] = (node.children ?? []).filter(
          (property) => property.children?.[0]?.value === segment,
        );
        if (matches.length > 1) this.refuse(`has the key "${segment}" twice`);
        node = matches[0]?.children?.[1];
      } else if (node.type === 'array' && typeof segment === 'number') {
        node = node.children?.[segment];
      } else return;
    }
  }

  /** Sets the value at `path`: replaces it, or adds the last key to its object. */
  set(path: JSONPath, value: unknown): void {
    this.assertUnique(path);
    const root = this.tree();
    const node = findNodeAtLocation(root, path);
    if (node) {
      this.assertNoDuplicates(node);
      this.splice(
        node.offset,
        node.offset + node.length,
        this.render(value, this.indentAt(node.offset)),
      );
    } else {
      const key = path.at(-1);
      if (typeof key !== 'string') this.refuse('has no element to replace');
      const parentPath = path.slice(0, -1);
      if (findNodeAtLocation(root, parentPath) === undefined && parentPath.length > 0)
        this.set(parentPath, {});
      const parent = parentPath.length ? findNodeAtLocation(this.tree(), parentPath) : this.tree();
      if (parent?.type !== 'object') this.refuse(`has no object at ${parentPath.join('.')}`);
      this.append(parent, `${JSON.stringify(key)}: `, value);
    }
    if (JSON.stringify(this.get(path)) !== JSON.stringify(value))
      this.refuse('could not be edited as intended');
  }

  /** Appends an element to the array at `path`. */
  push(path: JSONPath, value: unknown): void {
    this.assertUnique(path);
    const array = findNodeAtLocation(this.tree(), path);
    if (array?.type !== 'array') this.refuse(`has no list at ${path.join('.')}`);
    const before = array.children?.length ?? 0;
    this.append(array, '', value);
    const after = this.get(path);
    if (
      !Array.isArray(after) ||
      after.length !== before + 1 ||
      JSON.stringify(after.at(-1)) !== JSON.stringify(value)
    )
      this.refuse('could not be edited as intended');
  }

  /**
   * Removes the key or element at `path`: its own text, the comment that
   * ends its line, its line when nothing else is on it, and one separating
   * comma token. Comments and whitespace of its neighbours stay.
   */
  remove(path: JSONPath): void {
    this.assertUnique(path);
    const root = this.tree();
    const node = findNodeAtLocation(root, path);
    if (!node) return;
    const member = node.parent?.type === 'property' ? node.parent : node;
    const container = member.parent;
    if (!container) this.refuse('cannot lose its root');
    // Everything removed is read as the host reads it: no key twice inside.
    this.assertNoDuplicates(member);
    const siblings = container.children ?? [];
    const index = siblings.indexOf(member);
    const parentPath = path.slice(0, -1);
    const before = getNodeValue(container) as Record<string, unknown> | unknown[];
    const close = this.closing(container);
    const start = member.offset;
    const end = member.offset + member.length;
    // Only whitespace before it on its line: its line goes with it.
    const lineStart = this.lineStart(start);
    const ownLine = lineStart !== start || this.text[start - 1] === '\n';
    const ranges: Array<[number, number]> = [];
    const comma = this.commaAfter(end, siblings[index + 1]?.offset ?? close);
    if (this.exact) {
      const previous = siblings[index - 1];
      // Exact insertion puts the separator before the new member and leaves
      // the previous member's trailing whitespace, comments and comma after
      // it. Remove the separator and member as separate ranges: comments
      // attached to either side by the user must survive.
      const separator = previous
        ? this.commaAfter(previous.offset + previous.length, start)
        : comma;
      ranges.push([start, end]);
      if (separator !== null) ranges.push([separator, separator + 1]);
    } else if (comma !== null) {
      // Its comma follows: the member through that comma and its own comment.
      const tail = this.attached(comma + 1);
      ranges.push(ownLine ? this.lineRange(lineStart, tail) : [start, this.spaces(tail)]);
    } else {
      const previous = siblings[index - 1];
      const tail = this.attached(end);
      const separator = previous ? this.commaAfter(previous.offset + previous.length, start) : null;
      if (separator !== null && this.text.slice(separator + 1, start).trim() === '')
        // Only whitespace between the comma before it and itself.
        ranges.push([separator, tail]);
      else {
        // The comma token alone (a comment after it is the neighbour's),
        // and the member on its own.
        if (separator !== null) ranges.push([separator, separator + 1]);
        ranges.push(ownLine ? this.lineRange(lineStart, tail) : [start, tail]);
      }
    }
    let next = this.text;
    for (const [from, to] of ranges.sort((a, b) => b[0] - a[0]))
      next = `${next.slice(0, from)}${next.slice(to)}`;
    this.commit(next);
    // A container left with only whitespace inside closes up again.
    const after = parentPath.length ? findNodeAtLocation(this.tree(), parentPath) : this.tree();
    if (!this.exact && after && (after.children ?? []).length === 0) {
      const inner = this.text.slice(after.offset + 1, this.closing(after));
      if (inner.trim() === '') this.splice(after.offset + 1, this.closing(after));
    }
    const now = this.get(parentPath);
    const expected = Array.isArray(before)
      ? before.filter((_, at) => at !== index)
      : Object.fromEntries(Object.entries(before).filter(([key]) => key !== path.at(-1)));
    if (JSON.stringify(now) !== JSON.stringify(expected))
      this.refuse('could not be edited as intended');
  }

  /** Refuses a value that holds any key twice, at any depth. */
  private assertNoDuplicates(node: Node): void {
    if (node.type === 'property') {
      const value = node.children?.[1];
      if (value) this.assertNoDuplicates(value);
      return;
    }
    if (node.type === 'object') {
      const keys = new Set<unknown>();
      for (const property of node.children ?? []) {
        const key = property.children?.[0]?.value;
        if (keys.has(key)) this.refuse(`has the key "${String(key)}" twice`);
        keys.add(key);
      }
    }
    for (const child of node.children ?? []) this.assertNoDuplicates(child);
  }

  /** Past a comment that starts on the same line at `offset` (after spaces); else `offset`. */
  private attached(offset: number): number {
    const at = this.spaces(offset);
    if (this.text.startsWith('//', at)) {
      const line = this.text.indexOf('\n', at);
      if (line === -1) return this.text.length;
      // The comment ends before its line break, `\r\n` as well as `\n`.
      return this.text[line - 1] === '\r' ? line - 1 : line;
    }
    if (this.text.startsWith('/*', at)) {
      const close = this.text.indexOf('*/', at + 2);
      if (close !== -1 && !this.text.slice(at, close).includes('\n')) return close + 2;
    }
    return offset;
  }

  /** Past spaces and tabs at `offset`. */
  private spaces(offset: number): number {
    let at = offset;
    while (this.text[at] === ' ' || this.text[at] === '\t') at++;
    return at;
  }

  /** Where the last comment between `from` and `to` ends, or null without one. */
  private commentsEnd(from: number, to: number): number | null {
    const scanner = createScanner(this.text.slice(from, to), false);
    let end: number | null = null;
    for (let kind = scanner.scan(); kind !== Token.EOF; kind = scanner.scan())
      if (kind === Token.LineComment || kind === Token.BlockComment)
        end = from + scanner.getTokenOffset() + scanner.getTokenLength();
    return end;
  }

  /**
   * The range of a member that starts a line: the whole line when nothing
   * else follows on it, or the line break before it when something does
   * (a closing brace written after it), so the text around closes up as it
   * was.
   */
  private lineRange(lineStart: number, tail: number): [number, number] {
    const end = this.lineEnd(tail);
    if (end !== tail || lineStart === 0 || this.text[lineStart - 1] !== '\n')
      return [lineStart, end];
    // The break before the line, `\r\n` whole.
    const before = this.text[lineStart - 2] === '\r' ? lineStart - 2 : lineStart - 1;
    // A line comment ending the line before would swallow what follows.
    if (this.endsWithLineComment(before)) return [lineStart, tail];
    return [before, tail];
  }

  /** Whether the line ending where its line break starts (`newline`) ends with a `//` comment. */
  private endsWithLineComment(newline: number): boolean {
    let start = newline;
    while (start > 0 && this.text[start - 1] !== '\n') start--;
    const scanner = createScanner(this.text.slice(start, newline), false);
    let last: number | null = null;
    for (let kind = scanner.scan(); kind !== Token.EOF; kind = scanner.scan())
      if (kind !== Token.Trivia) last = kind;
    return last === Token.LineComment;
  }

  /** Where a comma between `from` and `to` is, skipping comments and whitespace; else null. */
  private commaAfter(from: number, to: number): number | null {
    const scanner = createScanner(this.text.slice(from, to), false);
    for (let kind = scanner.scan(); kind !== Token.EOF; kind = scanner.scan()) {
      if (kind === Token.Comma) return from + scanner.getTokenOffset();
      if (
        kind !== Token.Trivia &&
        kind !== Token.LineBreak &&
        kind !== Token.LineComment &&
        kind !== Token.BlockComment
      )
        return null;
    }
    return null;
  }

  /** The offset of a container's closing brace or bracket. */
  private closing(container: Node): number {
    return container.offset + container.length - 1;
  }

  /** The start of the line at `offset` when only whitespace precedes it there. */
  private lineStart(offset: number): number {
    let start = offset;
    while (start > 0 && (this.text[start - 1] === ' ' || this.text[start - 1] === '\t')) start--;
    return start > 0 && this.text[start - 1] === '\n' ? start : offset;
  }

  /** Past the line break at `offset` when only whitespace is left on its line. */
  private lineEnd(offset: number): number {
    let end = offset;
    while (this.text[end] === ' ' || this.text[end] === '\t') end++;
    if (this.text[end] === '\r' && this.text[end + 1] === '\n') return end + 2;
    return this.text[end] === '\n' ? end + 1 : offset;
  }

  /** The whitespace that starts the line holding `offset`. */
  private indentAt(offset: number): string {
    const line = this.text.lastIndexOf('\n', offset - 1) + 1;
    return /^[ \t]*/.exec(this.text.slice(line))?.[0] ?? '';
  }

  private render(value: unknown, indent: string): string {
    return JSON.stringify(value, null, 2).replace(/\n/g, `${this.eol}${indent}`);
  }

  /** Adds a member at the end of a container, before any comment that closes it. */
  private append(container: Node, prefix: string, value: unknown): void {
    const children = container.children ?? [];
    const last = children.at(-1);
    const close = this.closing(container);
    const outer = this.indentAt(container.offset);
    const indent = last ? this.indentAt(last.offset) : `${outer}  `;
    const member = `${prefix}${this.render(value, indent)}`;
    const eol = this.eol;
    if (this.exact) {
      const at = last ? last.offset + last.length : container.offset + 1;
      this.splice(at, at, last ? `,${member}` : member);
      return;
    }
    if (!last) {
      const inner = this.text.slice(container.offset + 1, close);
      // Empty, or only whitespace: laid out anew. Comments inside stay, and
      // the member goes after them.
      if (inner.trim() === '')
        this.splice(container.offset + 1, close, `${eol}${indent}${member}${eol}${outer}`);
      else if (this.lineStart(close) !== close || this.text[close - 1] === '\n')
        this.splice(this.lineStart(close), this.lineStart(close), `${indent}${member}${eol}`);
      else this.splice(close, close, `${eol}${indent}${member}${eol}${outer}`);
      return;
    }
    const lastEnd = last.offset + last.length;
    const trailing = this.commaAfter(lastEnd, close);
    // After the last member's comma (or a new one) and after every comment
    // up to the closing brace or bracket, which belong to that member or the
    // container: on its own line, so a removal takes only that line.
    const at = trailing === null ? lastEnd : trailing + 1;
    const insertAt = this.commentsEnd(at, close) ?? at;
    // One change, so the text parses at every step.
    const comma = trailing === null ? ',' : '';
    const next = `${this.text.slice(0, lastEnd)}${comma}${this.text.slice(lastEnd, insertAt)}${eol}${indent}${member}${trailing === null ? '' : ','}${this.text.slice(insertAt)}`;
    this.commit(next);
  }

  private splice(start: number, end: number, insert = ''): void {
    const next = `${this.text.slice(0, start)}${insert}${this.text.slice(end)}`;
    this.commit(next);
  }
}
