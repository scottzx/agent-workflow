/**
 * The PM collaboration tool contract: 2 unified domain tools (`issue`, `pr`) aligned with
 * `docs/rfc/pm-issue-pr-protocol.md` (§7.1–§7.3) and `packages/pm/src/schema.ts`.
 *
 * This file is the single source of truth for names, descriptions, strict JSON Schemas,
 * DSH native parameter DSL conversion, and fail-closed argument validation across:
 *   - DSH native tools (`index.ts`)
 *   - In-process HTTP MCP `/1agents-acp/mcp` (`review.ts`, shared with Pi bridge)
 *   - Lightweight stdio fallback MCP (`review-mcp.ts` via `/1agents-acp/pm`)
 *
 * Security: callers are strictly forbidden from supplying any identity or authority field
 * (server-injected from the authenticated session and gateway capabilities).
 */

export const PM_TOOL_NAMES = ['issue', 'pr'] as const;
export type PmToolName = typeof PM_TOOL_NAMES[number];

export const PM_MAX_SUMMARY_CODE_POINTS = 400;
export const PM_MAX_BODY_BYTES = 8192;

/** Identity / authority fields callers are strictly forbidden from supplying (fail-closed). */
export const PM_FORBIDDEN_IDENTITY_KEYS = [
  'authorKind',
  'authorId',
  'authorSessionId',
  'originSessionId',
  'jobId',
  'attemptId',
  'actor',
  'author',
  'role',
  'roleKind',
  'roleId',
  'isA2AWorker',
  'sandboxMode',
] as const;

const FORBIDDEN_IDENTITY_SET: ReadonlySet<string> = new Set<string>(PM_FORBIDDEN_IDENTITY_KEYS);

const SHA256_RE = /^[a-f0-9]{64}$/;

/** A JSON-Schema-shaped property feeding MCP `inputSchema`, DSH `defineTool`, and runtime validation. */
export interface PmProperty {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  nullable?: boolean;
  enum?: readonly string[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  maxItems?: number;
  minItems?: number;
  items?: PmProperty;
  properties?: Record<string, PmProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface PmToolSpec {
  name: PmToolName;
  description: string;
  parameters: Record<string, PmProperty>;
  required: readonly string[];
}

const str = (description: string, minLength: number, maxLength: number): PmProperty => ({
  type: 'string',
  description,
  minLength,
  maxLength,
});

const strList = (description: string, maxItems: number, minLength: number, maxLength: number): PmProperty => ({
  type: 'array',
  description,
  maxItems,
  items: str('字符串项。', minLength, maxLength),
});

export const PM_TOOL_SPECS: readonly PmToolSpec[] = [
  {
    name: 'issue',
    description: '在已登记白名单 PM Scope 内管理跨会话 Issue（Markdown SSOT）：支持 action="list" | "get" | "create" | "update" | "comment" | "close" | "reopen"。支持根 PM 通过 scopeMode="subtree" 穿透检索子级；summary ≤400 字符、body ≤8192 字节，超限硬拒。严禁传入身份字段（由服务端从已鉴权会话注入）。动作级权限由服务端按 roleKind/roleId/Scope 归属硬拦截。',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'get', 'create', 'update', 'comment', 'close', 'reopen'],
        description: '动作：list / get / create / update / comment / close / reopen。',
      },
      cwd: str('目标工作目录（绝对路径）；省略时使用当前会话 cwd。', 1, 4096),
      issueId: str('目标 Issue ID（全局 iss_* 或当前 Scope 相对短号如 #1 / frontend#1）。', 1, 128),
      scopeMode: {
        type: 'string',
        enum: ['self', 'children', 'subtree'],
        default: 'self',
        description: 'list：作用域查询模式（默认 self）。',
      },
      maxDepth: {
        type: 'integer',
        minimum: 1,
        maximum: 16,
        default: 8,
        description: 'list：子树检索最大深度（1..16，默认 8）。',
      },
      includeArchived: {
        type: 'boolean',
        default: false,
        description: 'list：是否包含已归档 Scope（默认 false）。',
      },
      groupBy: {
        type: 'string',
        enum: ['none', 'scope', 'state'],
        default: 'none',
        description: 'list：分组方式（none / scope / state，默认 none）。',
      },
      state: {
        type: 'string',
        enum: ['open', 'closed', 'all'],
        default: 'open',
        description: 'list：状态过滤（open / closed / all，默认 open）。',
      },
      kind: {
        type: 'string',
        enum: ['task', 'requirement', 'bug', 'discussion'],
        description: 'Issue 类型（task / requirement / bug / discussion）。',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        default: 30,
        description: 'list：分页条数（1..100，默认 30）。',
      },
      offset: {
        type: 'integer',
        minimum: 0,
        default: 0,
        description: 'list：分页偏移（≥0，默认 0）。',
      },
      title: str('create/update：Issue 标题（1..200 字符）。', 1, 200),
      summary: {
        type: 'string',
        minLength: 1,
        maxLength: PM_MAX_SUMMARY_CODE_POINTS,
        description: 'comment 等动作必填的精炼摘要（≤400 Unicode 码点，超限硬拒）。',
      },
      body: {
        type: 'string',
        maxLength: PM_MAX_BODY_BYTES,
        description: '精炼正文（≤8192 UTF-8 字节，超限硬拒；长报告请外链本地文件）。',
      },
      labels: strList('标签列表（最多 20 项，每项 1..64 字符）。', 20, 1, 64),
      acceptanceCriteria: strList('验收标准列表（最多 50 项，每项 1..500 字符）。', 50, 1, 500),
      parentIssueId: {
        type: 'string',
        nullable: true,
        minLength: 1,
        maxLength: 128,
        description: '可选父 Issue ID（传 null 可解除关联）。',
      },
      links: {
        type: 'array',
        maxItems: 32,
        description: '关联 Issue 边（最多 32 项）。',
        items: {
          type: 'object',
          description: '单条 Issue 关联。',
          additionalProperties: false,
          required: ['toId', 'relation'],
          properties: {
            toId: str('目标 Issue ID 或短引用。', 1, 128),
            relation: {
              type: 'string',
              enum: ['relates', 'sub_issue', 'depends_on'],
              description: '关系类型（relates / sub_issue / depends_on）。',
            },
          },
        },
      },
      refs: strList('comment：引用短号或全局 ID 列表（最多 20 项）。', 20, 1, 128),
      idempotencyKey: str('写操作可选幂等键（1..128 字符）。', 1, 128),
    },
    required: ['action'],
  },
  {
    name: 'pr',
    description: '在已登记白名单 PM Scope 内管理泛化 PR（code / artifacts / report 三态合一，Markdown SSOT）：支持 action="list" | "get" | "open" | "update" | "comment" | "review" | "merge" | "close"。提交/更新/评价/合并会自动向关联 Issue 追加精炼联动记录；MVP 不改写 AsyncTodo 终态。summary ≤400 字符、body ≤8192 字节，超限硬拒。严禁传入身份字段（由服务端注入）。动作级权限（如 Worker 禁 approve/merge/close、禁跨级代合）由服务端硬拦截。',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'get', 'open', 'update', 'comment', 'review', 'merge', 'close'],
        description: '动作：list / get / open / update / comment / review / merge / close。',
      },
      cwd: str('目标工作目录（绝对路径）；省略时使用当前会话 cwd。', 1, 4096),
      prId: str('目标 PR ID（全局 pr_* 或当前 Scope 相对短号如 !1 / backend!1）。', 1, 128),
      scopeMode: {
        type: 'string',
        enum: ['self', 'children', 'subtree'],
        default: 'self',
        description: 'list：作用域查询模式（默认 self）。',
      },
      maxDepth: {
        type: 'integer',
        minimum: 1,
        maximum: 16,
        default: 8,
        description: 'list：子树检索最大深度（1..16，默认 8）。',
      },
      includeArchived: {
        type: 'boolean',
        default: false,
        description: 'list：是否包含已归档 Scope（默认 false）。',
      },
      state: {
        type: 'string',
        enum: ['draft', 'open', 'changes_requested', 'approved', 'merged', 'closed', 'all'],
        default: 'open',
        description: 'list：状态过滤（默认 open）。',
      },
      kind: {
        type: 'string',
        enum: ['code', 'artifacts', 'report'],
        description: 'PR 载体类型（code / artifacts / report）。',
      },
      todoId: str('可选关联 AsyncTodo ID（用于 todo(list) 只读投影）。', 1, 512),
      draft: {
        type: 'boolean',
        default: false,
        description: 'open/update：是否为草稿状态（默认 false）。',
      },
      title: str('open/update：PR 标题（1..200 字符）。', 1, 200),
      summary: {
        type: 'string',
        minLength: 1,
        maxLength: PM_MAX_SUMMARY_CODE_POINTS,
        description: '精炼交付/评审摘要（≤400 Unicode 码点，超限硬拒）。',
      },
      body: {
        type: 'string',
        maxLength: PM_MAX_BODY_BYTES,
        description: '精炼正文（≤8192 UTF-8 字节，超限硬拒；长报告请外链本地文件）。',
      },
      labels: strList('标签列表（最多 20 项，每项 1..64 字符）。', 20, 1, 64),
      keyChanges: strList('关键变更要点（最多 30 项，每项 1..400 字符）。', 30, 1, 400),
      verification: strList('验证结果摘要（最多 30 项，每项 1..400 字符）。', 30, 1, 400),
      openQuestions: strList('待确认问题列表（最多 20 项，每项 1..400 字符）。', 20, 1, 400),
      closesIssues: strList('合并时关联关闭（closes）的 Issue ID 或短号列表（最多 20 项）。', 20, 1, 128),
      relatesIssues: strList('关联（relates）的 Issue ID 或短号列表（最多 20 项）。', 20, 1, 128),
      payload: {
        type: 'object',
        additionalProperties: true,
        description: '按 kind 校验的载体载荷：{code:{branch,baseBranch,commitSha?,worktreePath?,diffStat?}} | {artifacts:{files:[{path,sha256,sizeBytes,mediaType?}]}} | {report:{reportPaths?}}。',
      },
      verdict: {
        type: 'string',
        enum: ['comment', 'request_changes', 'approve'],
        description: 'review：评审结论（comment / request_changes / approve）。',
      },
      expectedRevision: {
        type: 'integer',
        minimum: 1,
        description: 'review(approve)/merge：乐观锁修订号。',
      },
      expectedDeliveryDigest: {
        type: 'string',
        minLength: 64,
        maxLength: 64,
        pattern: '^[a-f0-9]{64}$',
        description: 'review(approve)/merge：artifacts 载体的 64 位小写 hex SHA-256 交付摘要。',
      },
      autoCloseIssues: {
        type: 'boolean',
        default: false,
        description: 'merge：是否自动关闭 closes 关联 Issue（默认 false）。',
      },
      linkIssue: {
        type: 'boolean',
        default: true,
        description: 'comment：是否同步向关联 Issue 追加精炼联动评论（默认 true）。',
      },
      refs: strList('comment/review：引用短号或全局 ID 列表（最多 20 项）。', 20, 1, 128),
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 100,
        default: 30,
        description: 'list：分页条数（1..100，默认 30）。',
      },
      offset: {
        type: 'integer',
        minimum: 0,
        default: 0,
        description: 'list：分页偏移（≥0，默认 0）。',
      },
      idempotencyKey: str('写操作可选幂等键（1..128 字符）。', 1, 128),
    },
    required: ['action'],
  },
];

function propertyToJsonSchema(property: PmProperty): Record<string, unknown> {
  const schema: Record<string, unknown> = {
    type: property.nullable ? [property.type, 'null'] : property.type,
    description: property.description,
  };
  if (property.enum) schema.enum = [...property.enum];
  if (property.default !== undefined) schema.default = property.default;
  if (property.minimum !== undefined) schema.minimum = property.minimum;
  if (property.maximum !== undefined) schema.maximum = property.maximum;
  if (property.minLength !== undefined) schema.minLength = property.minLength;
  if (property.maxLength !== undefined) schema.maxLength = property.maxLength;
  if (property.pattern !== undefined) schema.pattern = property.pattern;
  if (property.minItems !== undefined) schema.minItems = property.minItems;
  if (property.maxItems !== undefined) schema.maxItems = property.maxItems;
  if (property.items) schema.items = propertyToJsonSchema(property.items);
  if (property.type === 'object') {
    if (property.properties) {
      schema.properties = Object.fromEntries(
        Object.entries(property.properties).map(([key, value]) => [key, propertyToJsonSchema(value)]),
      );
    }
    if (property.required) schema.required = [...property.required];
    schema.additionalProperties = typeof property.additionalProperties === 'boolean'
      ? property.additionalProperties
      : !property.properties;
  }
  return schema;
}

/** One MCP `tools/list` entry per PM tool (`issue`, `pr`). */
export function pmMcpTools(): Array<{ name: PmToolName; description: string; inputSchema: Record<string, unknown> }> {
  return PM_TOOL_SPECS.map(spec => ({
    name: spec.name,
    description: spec.description,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(
        Object.entries(spec.parameters).map(([key, value]) => [key, propertyToJsonSchema(value)]),
      ),
      required: [...spec.required],
      additionalProperties: false,
    },
  }));
}

/** DSH native `@deepseek-ai/dsh-tools` parameter DSL converter. */
export function pmDshParameters(spec: PmToolSpec): Record<string, unknown> {
  const scalar = new Set<PmProperty['type']>(['string', 'number', 'integer', 'boolean']);
  const convert = (property: PmProperty, isRequired?: boolean): Record<string, unknown> => {
    const node: Record<string, unknown> = {
      type: property.type,
      description: property.description,
    };
    if (property.enum && scalar.has(property.type)) node.enum = [...property.enum];
    if (property.items) node.items = convert(property.items);
    if (property.type === 'object') {
      if (property.properties) {
        node.properties = Object.fromEntries(
          Object.entries(property.properties).map(([key, value]) => [
            key,
            convert(value, Boolean(property.required?.includes(key))),
          ]),
        );
      }
      node.additionalProperties = typeof property.additionalProperties === 'boolean'
        ? property.additionalProperties
        : !property.properties;
    }
    if (isRequired === true) node.required = true;
    return node;
  };
  return Object.fromEntries(
    Object.entries(spec.parameters).map(([key, value]) => [key, convert(value, spec.required.includes(key))]),
  );
}

export type PmValidation = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

function countCodePoints(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

/**
 * Strict, fail-closed validator for `issue` / `pr`.
 * - Rejects caller-supplied identity/authority spoofing keys (`PM_FORBIDDEN_IDENTITY_KEYS`).
 * - Rejects unknown keys (`additionalProperties: false`).
 * - Enforces hard conciseness limits (`summary` ≤ 400 code points, `body` ≤ 8192 UTF-8 bytes).
 */
export function validatePmArguments(name: string, raw: unknown): PmValidation {
  const spec = PM_TOOL_SPECS.find(item => item.name === name);
  if (!spec) return { ok: false, error: `Unknown PM tool: ${name}` };
  const record = raw === undefined ? {} : raw;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, error: 'arguments must be an object' };
  }
  const input = record as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_IDENTITY_SET.has(key) && input[key] !== undefined) {
      return {
        ok: false,
        error: `${key} is not accepted; caller identity and authority are server-injected`,
      };
    }
  }
  const unknown = Object.keys(input).filter(key => !(key in spec.parameters));
  if (unknown.length > 0) {
    return { ok: false, error: `unexpected argument: ${unknown.join(', ')}` };
  }

  const value: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(spec.parameters)) {
    const item = input[key];
    if (item === undefined) {
      if (spec.required.includes(key)) return { ok: false, error: `${key} is required` };
      continue;
    }
    if (item === null) {
      if (property.nullable) {
        value[key] = null;
        continue;
      }
      if (spec.required.includes(key)) return { ok: false, error: `${key} is required` };
      return { ok: false, error: `${key}: must be a ${property.type}` };
    }
    if (key === 'summary') {
      if (typeof item !== 'string') return { ok: false, error: 'summary: must be a string' };
      if (item.length < 1) return { ok: false, error: 'summary: must be at least 1 characters' };
      const cp = countCodePoints(item);
      if (cp > PM_MAX_SUMMARY_CODE_POINTS) {
        return {
          ok: false,
          error: `PM_SUMMARY_TOO_LARGE: summary exceeds hard limit of ${PM_MAX_SUMMARY_CODE_POINTS} Unicode code points (got ${cp})`,
        };
      }
      value[key] = item;
      continue;
    }
    if (key === 'body') {
      if (typeof item !== 'string') return { ok: false, error: 'body: must be a string' };
      const bytes = Buffer.byteLength(item, 'utf8');
      if (bytes > PM_MAX_BODY_BYTES) {
        return {
          ok: false,
          error: `PM_BODY_TOO_LARGE: body exceeds hard limit of ${PM_MAX_BODY_BYTES} UTF-8 bytes (got ${bytes})`,
        };
      }
      value[key] = item;
      continue;
    }
    const normalized = validateProperty(property, item, key);
    if ('error' in normalized) return { ok: false, error: normalized.error };
    value[key] = normalized.value;
  }

  return { ok: true, value };
}

function validateProperty(
  property: PmProperty,
  raw: unknown,
  path: string,
): { value: unknown } | { error: string } {
  const fail = (message: string) => ({ error: `${path}: ${message}` });
  if (raw === null) {
    if (property.nullable) return { value: null };
    return fail(`must be a ${property.type}`);
  }
  if (property.type === 'object') {
    if (typeof raw !== 'object' || Array.isArray(raw)) return fail('must be an object');
    const record = raw as Record<string, unknown>;
    const allowed = property.properties ?? {};
    const open = property.additionalProperties ?? !property.properties;
    if (open && !property.properties) {
      return { value: { ...record } };
    }
    const extra = open ? [] : Object.keys(record).filter(key => !(key in allowed));
    if (extra.length > 0) return fail(`unexpected argument: ${extra.join(', ')}`);
    const value: Record<string, unknown> = open ? { ...record } : {};
    for (const [key, child] of Object.entries(allowed)) {
      const item = record[key];
      if (item === undefined) {
        if (property.required?.includes(key)) return fail(`${key} is required`);
        continue;
      }
      const normalized = validateProperty(child, item, `${path}.${key}`);
      if ('error' in normalized) return normalized;
      value[key] = normalized.value;
    }
    return { value };
  }
  if (property.type === 'array') {
    if (!Array.isArray(raw)) return fail('must be an array');
    if (property.minItems !== undefined && raw.length < property.minItems) {
      return fail(`must have at least ${property.minItems} items`);
    }
    if (property.maxItems !== undefined && raw.length > property.maxItems) {
      return fail(`must have at most ${property.maxItems} items`);
    }
    const value: unknown[] = [];
    for (let index = 0; index < raw.length; index += 1) {
      const normalized = validateProperty(property.items!, raw[index], `${path}[${index}]`);
      if ('error' in normalized) return normalized;
      value.push(normalized.value);
    }
    return { value };
  }
  if (property.type === 'string') {
    if (typeof raw !== 'string') return fail('must be a string');
    if (property.minLength !== undefined && raw.length < property.minLength) {
      return fail(`must be at least ${property.minLength} characters`);
    }
    if (property.maxLength !== undefined && raw.length > property.maxLength) {
      return fail(`must be at most ${property.maxLength} characters`);
    }
    if (property.pattern !== undefined) {
      const re = property.pattern === '^[a-f0-9]{64}$' ? SHA256_RE : new RegExp(property.pattern);
      if (!re.test(raw)) return fail(`must match pattern ${property.pattern}`);
    }
    if (property.enum && !property.enum.includes(raw)) {
      return fail(`must be one of ${property.enum.join(', ')}`);
    }
    return { value: raw };
  }
  if (property.type === 'integer') {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) return fail('must be an integer');
    if (property.minimum !== undefined && raw < property.minimum) return fail(`must be >= ${property.minimum}`);
    if (property.maximum !== undefined && raw > property.maximum) return fail(`must be <= ${property.maximum}`);
    return { value: raw };
  }
  if (property.type === 'number') {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return fail('must be a number');
    if (property.minimum !== undefined && raw < property.minimum) return fail(`must be >= ${property.minimum}`);
    if (property.maximum !== undefined && raw > property.maximum) return fail(`must be <= ${property.maximum}`);
    return { value: raw };
  }
  if (typeof raw !== 'boolean') return fail('must be a boolean');
  return { value: raw };
}
