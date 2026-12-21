/**
 * 轻量无状态 MCP (Model Context Protocol) Streamable HTTP 协议处理器。
 * 完整支持 MCP 2024-11-05 / 2025-03-26 / 2025-06-18 / 2025-11-25 规范（JSON-RPC 2.0 + JSON / SSE 响应），
 * 零第三方运行时依赖，冷启动极快，同时兼容严格与宽松的 Accept 请求头（完美适配 Meta Muse 动态连接器）。
 */

export interface JsonSchemaProperty {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description?: string;
  enum?: readonly string[];
  nullable?: boolean;
  minimum?: number;
  maximum?: number;
  items?: JsonSchemaProperty | { type: string; properties?: Record<string, JsonSchemaProperty>; required?: string[] };
  properties?: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
}

export interface ToolInputSchema {
  type: "object";
  properties: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface ToolResult {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
}

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: ToolInputSchema;
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}

export interface StatelessMcpServerConfig {
  name: string;
  version: string;
  instructions?: string;
  tools: McpToolDef[];
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_VERSION = "2025-06-18";

function validateToolArgs(
  schema: ToolInputSchema,
  args: Record<string, unknown>,
): string | null {
  for (const reqKey of schema.required ?? []) {
    if (args[reqKey] === undefined || args[reqKey] === null) {
      return `缺少必填参数：${reqKey}`;
    }
  }
  for (const [key, prop] of Object.entries(schema.properties)) {
    const val = args[key];
    if (val === undefined) continue;
    if (val === null) {
      if (prop.nullable) continue;
      return `参数 ${key} 不能为 null`;
    }
    switch (prop.type) {
      case "string":
        if (typeof val !== "string") return `参数 ${key} 应为字符串`;
        if (prop.enum && !prop.enum.includes(val)) {
          return `参数 ${key} 取值必须是 [${prop.enum.join(", ")}] 之一`;
        }
        break;
      case "integer":
        if (typeof val !== "number" || !Number.isInteger(val)) return `参数 ${key} 应为整数`;
        if (prop.minimum !== undefined && val < prop.minimum) return `参数 ${key} 不能小于 ${prop.minimum}`;
        if (prop.maximum !== undefined && val > prop.maximum) return `参数 ${key} 不能大于 ${prop.maximum}`;
        break;
      case "number":
        if (typeof val !== "number" || Number.isNaN(val)) return `参数 ${key} 应为数字`;
        if (prop.minimum !== undefined && val < prop.minimum) return `参数 ${key} 不能小于 ${prop.minimum}`;
        if (prop.maximum !== undefined && val > prop.maximum) return `参数 ${key} 不能大于 ${prop.maximum}`;
        break;
      case "boolean":
        if (typeof val !== "boolean") return `参数 ${key} 应为布尔值`;
        break;
      case "array":
        if (!Array.isArray(val)) return `参数 ${key} 应为数组`;
        break;
      case "object":
        if (typeof val !== "object" || Array.isArray(val)) return `参数 ${key} 应为对象`;
        break;
    }
  }
  return null;
}

async function dispatchRpc(
  config: StatelessMcpServerConfig,
  toolMap: Map<string, McpToolDef>,
  msg: JsonRpcRequest,
): Promise<JsonRpcResponse | null> {
  const isNotification = msg.id === undefined;
  const id = msg.id ?? null;

  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
    };
  }

  if (isNotification || msg.method.startsWith("notifications/")) {
    return null;
  }

  switch (msg.method) {
    case "initialize": {
      const requested =
        typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: config.name,
            version: config.version,
          },
          ...(config.instructions ? { instructions: config.instructions } : {}),
        },
      };
    }

    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    case "tools/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: config.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        },
      };

    case "tools/call": {
      const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
      const tool = toolMap.get(toolName);
      if (!tool) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `未知工具：${toolName}` },
        };
      }
      const rawArgs = msg.params?.arguments;
      const args =
        rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};
      const argErr = validateToolArgs(tool.inputSchema, args);
      if (argErr) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: argErr }) }],
          },
        };
      }
      try {
        const res = await tool.handler(args);
        return { jsonrpc: "2.0", id, result: res };
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: errMsg }) }],
          },
        };
      }
    }

    case "resources/list":
      return { jsonrpc: "2.0", id, result: { resources: [] } };

    case "resources/templates/list":
      return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };

    case "prompts/list":
      return { jsonrpc: "2.0", id, result: { prompts: [] } };

    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      };
  }
}

export async function handleMcpHttpRequest(
  request: Request,
  config: StatelessMcpServerConfig,
): Promise<Response> {
  if (request.method === "GET") {
    // 无状态 MCP 服务无需常驻服务端推送流，按规范返回 405
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Stateless MCP endpoint does not offer GET SSE stream" },
        id: null,
      }),
      {
        status: 405,
        headers: { Allow: "POST, DELETE", "Content-Type": "application/json" },
      },
    );
  }

  if (request.method === "DELETE") {
    return new Response(null, { status: 200 });
  }

  if (request.method !== "POST") {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed" },
        id: null,
      }),
      {
        status: 405,
        headers: { Allow: "POST, DELETE", "Content-Type": "application/json" },
      },
    );
  }

  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: Invalid JSON" } },
      { status: 400 },
    );
  }

  const toolMap = new Map(config.tools.map((t) => [t.name, t]));
  const isBatch = Array.isArray(parsed);
  const messages = (isBatch ? parsed : [parsed]) as JsonRpcRequest[];

  if (messages.length === 0) {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Empty JSON-RPC batch" } },
      { status: 400 },
    );
  }

  const responses: JsonRpcResponse[] = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") {
      responses.push({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC message" },
      });
      continue;
    }
    const r = await dispatchRpc(config, toolMap, m);
    if (r !== null) responses.push(r);
  }

  if (responses.length === 0) {
    return new Response(null, { status: 202 });
  }

  const accept = (request.headers.get("Accept") || "").toLowerCase();
  const prefersOnlySse =
    accept.includes("text/event-stream") && !accept.includes("application/json") && !accept.includes("*/*");

  if (prefersOnlySse) {
    const sseBody = responses.map((r) => `event: message\ndata: ${JSON.stringify(r)}\n\n`).join("");
    return new Response(sseBody, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      },
    });
  }

  return Response.json(isBatch ? responses : responses[0]);
}
