/**
 * Controlled strict YAML Frontmatter subset codec, Markdown renderers,
 * directory skeleton helpers, and atomic file persistence (`tmp -> fsync -> rename`).
 *
 * Zero external YAML dependencies.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { CommentFrontmatter, IssueFrontmatter, PrFrontmatter } from './schema.js';
import { formatNumberedDir } from './scope.js';

export const PM_DIR_RELATIVE = path.join('.1agents', 'pm');

// ---------------------------------------------------------------------------
// Atomic write protocol (§4.1)
// ---------------------------------------------------------------------------

/**
 * Atomically write a UTF-8 file in the same directory:
 * write `.<name>.<pid>.<rand>.tmp` -> `fsync` -> `rename`.
 */
export function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const tmpName = `.${base}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, 'wx', 0o644);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Idempotently create `<scopeRoot>/.1agents/pm/{issues,prs}` with mode `0o755`.
 * Never overwrites existing ISSUE.md / PR.md files.
 */
export function ensureScopeSkeleton(scopeRoot: string): {
  pmDir: string;
  issuesDir: string;
  prsDir: string;
} {
  const pmDir = path.join(scopeRoot, PM_DIR_RELATIVE);
  const issuesDir = path.join(pmDir, 'issues');
  const prsDir = path.join(pmDir, 'prs');
  mkdirSync(issuesDir, { recursive: true, mode: 0o755 });
  mkdirSync(prsDir, { recursive: true, mode: 0o755 });
  return { pmDir, issuesDir, prsDir };
}

/**
 * Resolve or create the entity directory (`NNNN-<slug>`). When updating an
 * existing entity, always reuse its existing directory so files are never orphaned.
 */
export function ensureEntityDir(
  parentDir: string,
  number: number,
  title: string,
  existingFilePath?: string,
): string {
  const dir = existingFilePath
    ? path.dirname(existingFilePath)
    : path.join(parentDir, formatNumberedDir(number, title));
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  return dir;
}

// ---------------------------------------------------------------------------
// Strict YAML Frontmatter subset serializer
// ---------------------------------------------------------------------------

const YAML_RESERVED_WORDS = new Set([
  'null', 'Null', 'NULL', '~',
  'true', 'True', 'TRUE',
  'false', 'False', 'FALSE',
  'yes', 'Yes', 'YES',
  'no', 'No', 'NO',
  'on', 'On', 'ON',
  'off', 'Off', 'OFF',
]);

const NUMERIC_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const SAFE_PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function needsYamlQuotes(value: string): boolean {
  if (value.length === 0) return true;
  if (YAML_RESERVED_WORDS.has(value)) return true;
  if (NUMERIC_PATTERN.test(value)) return true;
  if (value !== value.trim()) return true;
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(value)) return true;
  if (/[:#]\s|[:#]$|[\r\n\t]|[\x00-\x1f\x7f]/.test(value)) return true;
  if (value.includes('---')) return true;
  return false;
}

function escapeDoubleQuoted(value: string): string {
  let out = '';
  for (const ch of value) {
    switch (ch) {
      case '\\': out += '\\\\'; break;
      case '"': out += '\\"'; break;
      case '\n': out += '\\n'; break;
      case '\r': out += '\\r'; break;
      case '\t': out += '\\t'; break;
      case '\0': out += '\\0'; break;
      default: {
        const code = ch.codePointAt(0)!;
        if (code < 0x20 || code === 0x7f) {
          out += `\\u${code.toString(16).padStart(4, '0')}`;
        } else {
          out += ch;
        }
      }
    }
  }
  return `"${out}"`;
}

function formatYamlScalar(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Unsupported non-finite YAML number: ${String(value)}`);
    return String(value);
  }
  if (typeof value === 'string') {
    return needsYamlQuotes(value) ? escapeDoubleQuoted(value) : value;
  }
  throw new Error(`Unsupported YAML scalar type: ${typeof value}`);
}

function formatYamlKey(key: string): string {
  return SAFE_PLAIN_KEY.test(key) ? key : escapeDoubleQuoted(key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function serializeYamlValue(value: unknown, indent: number): string[] {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    const lines: string[] = [];
    for (const item of value) {
      if (isPlainObject(item)) {
        const entries = Object.entries(item).filter(([, v]) => v !== undefined);
        if (entries.length === 0) {
          lines.push(`${pad}- {}`);
          continue;
        }
        const [firstKey, firstVal] = entries[0]!;
        const fk = formatYamlKey(firstKey);
        if (isPlainObject(firstVal) && Object.keys(firstVal).filter(k => firstVal[k] !== undefined).length > 0) {
          lines.push(`${pad}- ${fk}:`);
          lines.push(...serializeYamlValue(firstVal, indent + 4));
        } else if (Array.isArray(firstVal) && firstVal.length > 0) {
          lines.push(`${pad}- ${fk}:`);
          lines.push(...serializeYamlValue(firstVal, indent + 4));
        } else if (isPlainObject(firstVal)) {
          lines.push(`${pad}- ${fk}: {}`);
        } else if (Array.isArray(firstVal)) {
          lines.push(`${pad}- ${fk}: []`);
        } else {
          lines.push(`${pad}- ${fk}: ${formatYamlScalar(firstVal)}`);
        }
        for (let i = 1; i < entries.length; i += 1) {
          const [k, v] = entries[i]!;
          lines.push(...serializeYamlKeyValue(k, v, indent + 2));
        }
      } else if (Array.isArray(item)) {
        if (item.length === 0) {
          lines.push(`${pad}- []`);
        } else {
          lines.push(`${pad}-`);
          lines.push(...serializeYamlValue(item, indent + 2));
        }
      } else {
        lines.push(`${pad}- ${formatYamlScalar(item)}`);
      }
    }
    return lines;
  }

  if (isPlainObject(value)) {
    const lines: string[] = [];
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      lines.push(...serializeYamlKeyValue(k, v, indent));
    }
    return lines;
  }

  return [`${pad}${formatYamlScalar(value)}`];
}

function serializeYamlKeyValue(key: string, value: unknown, indent: number): string[] {
  const pad = ' '.repeat(indent);
  const k = formatYamlKey(key);
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}${k}: []`];
    return [`${pad}${k}:`, ...serializeYamlValue(value, indent + 2)];
  }
  if (isPlainObject(value)) {
    const definedKeys = Object.keys(value).filter(ck => value[ck] !== undefined);
    if (definedKeys.length === 0) return [`${pad}${k}: {}`];
    return [`${pad}${k}:`, ...serializeYamlValue(value, indent + 2)];
  }
  return [`${pad}${k}: ${formatYamlScalar(value)}`];
}

export function stringifyFrontmatter(frontmatter: Record<string, unknown>, body: string): string {
  const lines = serializeYamlValue(frontmatter, 0);
  const normalizedBody = body.replace(/\r\n/g, '\n').replace(/^\n+/, '').replace(/\s+$/, '');
  if (normalizedBody.length === 0) {
    return `---\n${lines.join('\n')}\n---\n`;
  }
  return `---\n${lines.join('\n')}\n---\n\n${normalizedBody}\n`;
}

// ---------------------------------------------------------------------------
// Strict YAML Frontmatter subset parser
// ---------------------------------------------------------------------------

interface YamlLine {
  indent: number;
  text: string;
  lineNo: number;
}

function parseDoubleQuotedString(input: string, lineNo: number): string {
  let out = '';
  let i = 1; // skip opening "
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '"') {
      const rest = input.slice(i + 1).trim();
      if (rest.length > 0) {
        throw new Error(`Unexpected trailing characters after quoted string at frontmatter line ${lineNo}`);
      }
      return out;
    }
    if (ch === '\\') {
      i += 1;
      if (i >= input.length) throw new Error(`Unterminated escape sequence at frontmatter line ${lineNo}`);
      const esc = input[i]!;
      switch (esc) {
        case '"': out += '"'; break;
        case '\\': out += '\\'; break;
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case '0': out += '\0'; break;
        case 'u': {
          const hex = input.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new Error(`Invalid unicode escape \\u${hex} at frontmatter line ${lineNo}`);
          }
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
          break;
        }
        default:
          throw new Error(`Unsupported escape \\${esc} at frontmatter line ${lineNo}`);
      }
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  throw new Error(`Unterminated double-quoted string at frontmatter line ${lineNo}`);
}

function parseSingleQuotedString(input: string, lineNo: number): string {
  let out = '';
  let i = 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "'") {
      if (input[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      const rest = input.slice(i + 1).trim();
      if (rest.length > 0) {
        throw new Error(`Unexpected trailing characters after single-quoted string at frontmatter line ${lineNo}`);
      }
      return out;
    }
    out += ch;
    i += 1;
  }
  throw new Error(`Unterminated single-quoted string at frontmatter line ${lineNo}`);
}

function parseYamlScalar(raw: string, lineNo: number): unknown {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed === '[]') return [];
  if (trimmed === '{}') return {};
  if (trimmed === 'null' || trimmed === 'Null' || trimmed === 'NULL' || trimmed === '~') return null;
  if (trimmed === 'true' || trimmed === 'True' || trimmed === 'TRUE') return true;
  if (trimmed === 'false' || trimmed === 'False' || trimmed === 'FALSE') return false;
  if (trimmed.startsWith('"')) return parseDoubleQuotedString(trimmed, lineNo);
  if (trimmed.startsWith("'")) return parseSingleQuotedString(trimmed, lineNo);
  if (trimmed.startsWith('&') || trimmed.startsWith('*') || trimmed.startsWith('!')) {
    throw new Error(`Unsupported YAML anchor/alias/tag at frontmatter line ${lineNo}`);
  }
  if (NUMERIC_PATTERN.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

function splitKeyValue(text: string, lineNo: number): { key: string; rawValue: string } | null {
  if (text.startsWith('"')) {
    let i = 1;
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '"') {
        const after = text.slice(i + 1);
        if (after === ':') return { key: parseDoubleQuotedString(text.slice(0, i + 1), lineNo), rawValue: '' };
        if (after.startsWith(': ')) return { key: parseDoubleQuotedString(text.slice(0, i + 1), lineNo), rawValue: after.slice(2) };
        break;
      }
      i += 1;
    }
    return null;
  }
  const colonIdx = text.indexOf(':');
  if (colonIdx === -1) return null;
  const after = text[colonIdx + 1];
  if (after !== undefined && after !== ' ') return null;
  const key = text.slice(0, colonIdx).trim();
  if (!key) return null;
  const rawValue = after === undefined ? '' : text.slice(colonIdx + 2);
  return { key, rawValue };
}

class YamlCursor {
  index = 0;
  constructor(readonly lines: readonly YamlLine[]) {}
  peek(): YamlLine | undefined { return this.lines[this.index]; }
  next(): YamlLine { return this.lines[this.index++]!; }
}

function parseYamlBlock(cursor: YamlCursor, expectedIndent: number): unknown {
  const line = cursor.peek();
  if (!line || line.indent < expectedIndent) return null;
  if (line.indent > expectedIndent) {
    throw new Error(`Unexpected indentation at frontmatter line ${line.lineNo}`);
  }
  if (line.text === '-' || line.text.startsWith('- ')) {
    return parseYamlSequence(cursor, expectedIndent);
  }
  return parseYamlMapping(cursor, expectedIndent);
}

function parseYamlSequence(cursor: YamlCursor, seqIndent: number): unknown[] {
  const result: unknown[] = [];
  while (true) {
    const line = cursor.peek();
    if (!line || line.indent < seqIndent) break;
    if (line.indent > seqIndent) {
      throw new Error(`Unexpected sequence indentation at frontmatter line ${line.lineNo}`);
    }
    if (line.text !== '-' && !line.text.startsWith('- ')) break;
    cursor.next();
    const afterDash = line.text === '-' ? '' : line.text.slice(2);
    if (afterDash.trim() === '') {
      const next = cursor.peek();
      if (next && next.indent > seqIndent) {
        result.push(parseYamlBlock(cursor, next.indent));
      } else {
        result.push(null);
      }
      continue;
    }

    const kv = splitKeyValue(afterDash, line.lineNo);
    if (kv) {
      const obj: Record<string, unknown> = {};
      const itemKeyIndent = seqIndent + 2;
      if (kv.rawValue.trim() === '') {
        const next = cursor.peek();
        if (next && next.indent > itemKeyIndent) {
          obj[kv.key] = parseYamlBlock(cursor, next.indent);
        } else {
          obj[kv.key] = null;
        }
      } else {
        obj[kv.key] = parseYamlScalar(kv.rawValue, line.lineNo);
      }

      // Consume sibling keys aligned at itemKeyIndent
      while (true) {
        const sib = cursor.peek();
        if (!sib || sib.indent < itemKeyIndent) break;
        if (sib.indent > itemKeyIndent) {
          throw new Error(`Unexpected indentation inside sequence mapping at frontmatter line ${sib.lineNo}`);
        }
        const skv = splitKeyValue(sib.text, sib.lineNo);
        if (!skv) {
          throw new Error(`Expected key: value inside sequence mapping at frontmatter line ${sib.lineNo}`);
        }
        cursor.next();
        if (skv.rawValue.trim() === '') {
          const next = cursor.peek();
          if (next && next.indent > itemKeyIndent) {
            obj[skv.key] = parseYamlBlock(cursor, next.indent);
          } else {
            obj[skv.key] = null;
          }
        } else {
          obj[skv.key] = parseYamlScalar(skv.rawValue, sib.lineNo);
        }
      }
      result.push(obj);
      continue;
    }

    result.push(parseYamlScalar(afterDash, line.lineNo));
  }
  return result;
}

function parseYamlMapping(cursor: YamlCursor, mapIndent: number): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  while (true) {
    const line = cursor.peek();
    if (!line || line.indent < mapIndent) break;
    if (line.indent > mapIndent) {
      throw new Error(`Unexpected mapping indentation at frontmatter line ${line.lineNo}`);
    }
    const kv = splitKeyValue(line.text, line.lineNo);
    if (!kv) {
      throw new Error(`Expected key: value at frontmatter line ${line.lineNo}: ${line.text}`);
    }
    cursor.next();
    if (kv.rawValue.trim() === '') {
      const next = cursor.peek();
      if (next && next.indent > mapIndent) {
        result[kv.key] = parseYamlBlock(cursor, next.indent);
      } else {
        result[kv.key] = null;
      }
    } else {
      result[kv.key] = parseYamlScalar(kv.rawValue, line.lineNo);
    }
  }
  return result;
}

export function parseFrontmatter(markdown: string): { frontmatter: Record<string, unknown>; body: string } {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    throw new Error('Markdown file is missing opening YAML frontmatter delimiter "---".');
  }
  const rest = normalized.slice(4);
  const closeIdx = rest.indexOf('\n---\n');
  const closeAtEnd = rest.endsWith('\n---') && closeIdx === -1;
  if (closeIdx === -1 && !closeAtEnd) {
    if (rest.startsWith('---\n') || rest === '---') {
      const body = rest.startsWith('---\n') ? rest.slice(4).replace(/^\n+/, '') : '';
      return { frontmatter: {}, body };
    }
    throw new Error('Markdown file is missing closing YAML frontmatter delimiter "---".');
  }

  const rawYaml = closeAtEnd ? rest.slice(0, rest.length - 4) : rest.slice(0, closeIdx);
  const body = closeAtEnd ? '' : rest.slice(closeIdx + 5).replace(/^\n+/, '');

  const yamlLines: YamlLine[] = [];
  const rawLines = rawYaml.split('\n');
  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i]!;
    if (rawLine.trim().length === 0) continue;
    if (rawLine.trimStart().startsWith('#')) continue;
    const match = /^( *)/.exec(rawLine)!;
    const indent = match[1]!.length;
    if (rawLine.slice(indent).startsWith('\t') || rawLine.slice(0, indent).includes('\t')) {
      throw new Error(`Tabs are not allowed in YAML frontmatter indentation (line ${i + 2}).`);
    }
    yamlLines.push({ indent, text: rawLine.slice(indent), lineNo: i + 2 });
  }

  if (yamlLines.length === 0) {
    return { frontmatter: {}, body };
  }
  const cursor = new YamlCursor(yamlLines);
  const parsed = parseYamlBlock(cursor, yamlLines[0]!.indent);
  if (!isPlainObject(parsed)) {
    throw new Error('YAML frontmatter root must be a mapping object.');
  }
  return { frontmatter: parsed, body };
}

// ---------------------------------------------------------------------------
// Domain Markdown renderers (§4.2)
// ---------------------------------------------------------------------------

export function renderIssueMarkdown(fm: IssueFrontmatter, body: string): string {
  const ordered: Record<string, unknown> = {
    schemaVersion: fm.schemaVersion,
    type: fm.type,
    id: fm.id,
    scopeRoot: fm.scopeRoot,
    number: fm.number,
    title: fm.title,
    kind: fm.kind,
    state: fm.state,
    labels: fm.labels,
    parentIssueId: fm.parentIssueId,
    links: fm.links,
    acceptanceCriteria: fm.acceptanceCriteria,
    authorKind: fm.authorKind,
    authorId: fm.authorId,
    externalRef: fm.externalRef,
    createdAt: fm.createdAt,
    updatedAt: fm.updatedAt,
    closedAt: fm.closedAt,
    closedByPrId: fm.closedByPrId,
  };
  return stringifyFrontmatter(ordered, body);
}

export function renderPrMarkdown(fm: PrFrontmatter, extraBody?: string): string {
  const ordered: Record<string, unknown> = {
    schemaVersion: fm.schemaVersion,
    type: fm.type,
    id: fm.id,
    scopeRoot: fm.scopeRoot,
    number: fm.number,
    revision: fm.revision,
    title: fm.title,
    kind: fm.kind,
    state: fm.state,
    labels: fm.labels,
    todoId: fm.todoId,
    originSessionId: fm.originSessionId,
    jobId: fm.jobId,
    attemptId: fm.attemptId,
    linkedIssues: fm.linkedIssues,
    payload: fm.payload,
    deliveryDigest: fm.deliveryDigest,
    summary: fm.summary,
    keyChanges: fm.keyChanges,
    verification: fm.verification,
    openQuestions: fm.openQuestions,
    authorKind: fm.authorKind,
    authorId: fm.authorId,
    externalRef: fm.externalRef,
    createdAt: fm.createdAt,
    updatedAt: fm.updatedAt,
    mergedAt: fm.mergedAt,
    mergedBy: fm.mergedBy,
  };

  const sections: string[] = [`## 精炼交付结论\n\n${fm.summary}`];
  if (fm.keyChanges.length > 0) {
    sections.push(`## 关键变更\n\n${fm.keyChanges.map(item => `- ${item}`).join('\n')}`);
  }
  if (fm.verification.length > 0) {
    sections.push(`## 验证结果\n\n${fm.verification.map(item => `- ${item}`).join('\n')}`);
  }
  if (fm.openQuestions.length > 0) {
    sections.push(`## 待确认问题\n\n${fm.openQuestions.map(item => `- ${item}`).join('\n')}`);
  }
  if (extraBody && extraBody.trim().length > 0) {
    sections.push(extraBody.trim());
  }
  return stringifyFrontmatter(ordered, sections.join('\n\n'));
}

export function renderCommentMarkdown(fm: CommentFrontmatter, body: string): string {
  const ordered: Record<string, unknown> = {
    schemaVersion: fm.schemaVersion,
    type: fm.type,
    id: fm.id,
    targetType: fm.targetType,
    targetId: fm.targetId,
    scopeRoot: fm.scopeRoot,
    seq: fm.seq,
    authorKind: fm.authorKind,
    authorId: fm.authorId,
    verdict: fm.verdict,
    summary: fm.summary,
    refs: fm.refs,
    sourcePrId: fm.sourcePrId,
    createdAt: fm.createdAt,
  };
  return stringifyFrontmatter(ordered, body);
}
