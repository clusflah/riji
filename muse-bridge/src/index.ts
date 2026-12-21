/**
 * 日迹 (riji) <-> Meta Muse 远程 MCP 与双向同步 Worker 入口
 *
 * 路由：
 *   GET  /          健康检查（不返回任何用户数据）
 *   ALL  /mcp       Meta Muse Custom Connector 远程 Streamable HTTP MCP 接口（需 Bearer Token）
 *   GET  /api/ping  日迹 App 测试连接与查看云端同步水位（需 Bearer Token）
 *   POST /api/sync  日迹 App 双向增量/全量同步（需 Bearer Token）
 */
import { verifyBearerToken } from "./auth";
import { ensureSchema } from "./db";
import { buildRijiMcpConfig } from "./mcp";
import { handleMcpHttpRequest } from "./mcp_protocol";
import { handlePing, handleSync } from "./sync";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, Mcp-Session-Id, Last-Event-ID, Mcp-Protocol-Version",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      if (path === "/" && request.method === "GET") {
        return withCors(
          Response.json({
            service: "riji-muse-bridge",
            status: "ok",
            mcpEndpoint: `${url.origin}/mcp`,
            syncEndpoint: `${url.origin}/api/sync`,
          }),
        );
      }

      if (path === "/mcp" || path === "/api/ping" || path === "/api/sync") {
        const auth = await verifyBearerToken(
          request.headers.get("Authorization"),
          env.BRIDGE_TOKEN,
        );
        if (!auth.ok) {
          console.log(
            JSON.stringify({
              message: "auth rejected",
              path,
              method: request.method,
              status: auth.status,
            }),
          );
          return withCors(
            Response.json(
              { error: auth.error },
              {
                status: auth.status,
                headers:
                  auth.status === 401
                    ? { "WWW-Authenticate": 'Bearer realm="riji-muse-bridge"' }
                    : undefined,
              },
            ),
          );
        }

        await ensureSchema(env.DB);

        if (path === "/mcp") {
          console.log(
            JSON.stringify({ message: "mcp request", method: request.method, path }),
          );
          const res = await handleMcpHttpRequest(request, buildRijiMcpConfig(env));
          return withCors(res);
        }

        if (path === "/api/ping" && request.method === "GET") {
          return withCors(await handlePing(env.DB, env.DEFAULT_TIMEZONE));
        }

        if (path === "/api/sync" && request.method === "POST") {
          console.log(JSON.stringify({ message: "phone sync", method: "POST", path }));
          return withCors(await handleSync(request, env.DB, env.DEFAULT_TIMEZONE));
        }
      }

      return withCors(Response.json({ error: "Not found" }, { status: 404 }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          message: "unhandled worker error",
          path,
          method: request.method,
          error: message,
        }),
      );
      return withCors(Response.json({ error: `服务器内部错误：${message}` }, { status: 500 }));
    }
  },
} satisfies ExportedHandler<Env>;
