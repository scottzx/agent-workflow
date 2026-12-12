/** Layer A small-room tools. Sender identity is injected by the authenticated caller, never by the model. */
export const ROOM_TOOL_NAMES = ['room_create', 'room_members', 'room_post', 'room_history'] as const;
export type RoomToolName = typeof ROOM_TOOL_NAMES[number];

const ROOM_MEMBERS_PROPERTIES = {
  roomId: { type: 'string', description: '房间 ID（room_create 返回）。' },
  action: { type: 'string', enum: ['list', 'add', 'remove'], description: 'list 只读；add 加成员；remove 移出成员（仅自己或创建者）。' },
  memberSessionId: { type: 'string', description: 'add/remove 的成员会话 ID。' },
  memberHost: { type: 'string', description: 'add 时必填：成员所在宿主。' },
} as const;

export const ROOM_MCP_TOOL_DEFS = [
  { name: 'room_create', description: '创建小型多会话群聊（≤16 人，默认 2 秒防抖，agent 连续唤醒上限 8 跳）。创建者自动加入；返回 roomId。',
    inputSchema: { type: 'object', properties: {
      title: { type: 'string', description: '可选群名。' },
      members: { type: 'array', description: '可选初始成员（不含创建者），最多 15 项。', maxItems: 15,
        items: { type: 'object', properties: { sessionId: { type: 'string' }, host: { type: 'string' } }, required: ['sessionId', 'host'], additionalProperties: false } },
      maxAutoHops: { type: 'integer', enum: [6, 7, 8], description: '连续 agent 唤醒上限，默认 8。' },
      clientRequestId: { type: 'string', description: '可选幂等键。' },
    }, required: [], additionalProperties: false } },
  { name: 'room_members', description: '查看群成员或增删成员。成员硬上限 16；只有本人或创建者可移除成员。',
    inputSchema: { type: 'object', properties: ROOM_MEMBERS_PROPERTIES, required: ['roomId', 'action'], additionalProperties: false } },
  { name: 'room_post', description: '向群聊发消息。只有 @sessionId 提及的成员被唤醒；发件人绝不回投；同窗多条消息合并为紧凑 Markdown。',
    inputSchema: { type: 'object', properties: {
      roomId: { type: 'string', description: '房间 ID。' },
      text: { type: 'string', description: '正文，最多 16 KiB。' },
      messageId: { type: 'string', description: '可选幂等键。' },
    }, required: ['roomId', 'text'], additionalProperties: false } },
  { name: 'room_history', description: '读取群聊最近消息（仅成员可调用）。返回最近 50 条，可分页。',
    inputSchema: { type: 'object', properties: {
      roomId: { type: 'string', description: '房间 ID。' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: '条数，默认 50。' },
      before: { type: 'integer', minimum: 1, description: '只返回 seq 小于此值的消息。' },
    }, required: ['roomId'], additionalProperties: false } },
] as const;

/** Convert the MCP JSON Schema to DSH's narrower native parameter DSL (no bounds/required arrays). */
export function roomDshParameters(name: RoomToolName): Record<string, unknown> {
  const definition = ROOM_MCP_TOOL_DEFS.find(tool => tool.name === name)!;
  const convert = (schema: Record<string, unknown>, required = false): Record<string, unknown> => {
    const type = String(schema.type);
    const node: Record<string, unknown> = { type };
    if (schema.description) node.description = schema.description;
    if (schema.enum && ['string', 'number', 'integer', 'boolean'].includes(type)) node.enum = [...(schema.enum as unknown[])];
    if (schema.items) node.items = convert(schema.items as Record<string, unknown>);
    if (type === 'object') {
      const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
      const requiredKeys = schema.required as string[] | undefined;
      if (properties) {
        node.properties = Object.fromEntries(Object.entries(properties).map(([key, value]) => [
          key, convert(value, Boolean(requiredKeys?.includes(key))),
        ]));
      }
      node.additionalProperties = schema.additionalProperties === undefined ? !properties : schema.additionalProperties;
    }
    if (required) node.required = true;
    return node;
  };
  return Object.fromEntries(Object.entries(definition.inputSchema.properties).map(([key, value]) => [
    key, convert(value as Record<string, unknown>, Boolean((definition.inputSchema as unknown as { required?: readonly string[] }).required?.includes(key))),
  ]));
}

export function roomToolDefinitions(parameters: Record<RoomToolName, Record<string, unknown>>) {
  return [
    { name: 'room_create', description: ROOM_MCP_TOOL_DEFS[0].description, parameters: parameters.room_create },
    { name: 'room_members', description: ROOM_MCP_TOOL_DEFS[1].description, parameters: parameters.room_members },
    { name: 'room_post', description: ROOM_MCP_TOOL_DEFS[2].description, parameters: parameters.room_post },
    { name: 'room_history', description: ROOM_MCP_TOOL_DEFS[3].description, parameters: parameters.room_history },
  ] as const;
}

/** Reject caller-supplied identity before a room call reaches the gateway. */
export function roomArguments(tool: RoomToolName, rawArgs: unknown): { value: Record<string, unknown> } | { error: string } {
  const args = rawArgs ?? {};
  if (typeof args !== 'object' || Array.isArray(args)) return { error: 'arguments must be an object' };
  const fields = args as Record<string, unknown>;
  const forged = Object.keys(fields).filter(key => ['sessionId', 'fromSessionId', 'host', 'fromHost', 'authorKind'].includes(key));
  if (forged.length) return { error: `${forged.join(', ')} is not accepted; session identity is bound to the authenticated caller` };
  const required: Record<RoomToolName, string[]> = {
    room_create: [], room_members: ['roomId', 'action'], room_post: ['roomId', 'text'], room_history: ['roomId'],
  };
  const missing = required[tool].filter(key => fields[key] === undefined);
  if (missing.length) return { error: `${missing.join(', ')} is required` };
  return { value: fields };
}
