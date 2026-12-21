/**
 * Bearer Token 常量时间校验（使用 Web Crypto SHA-256 + timingSafeEqual，防止时序侧信道泄露长度或前缀）
 */
export async function verifyBearerToken(
  authHeader: string | null,
  expectedToken: string | undefined,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!expectedToken || expectedToken.trim().length === 0) {
    return {
      ok: false,
      status: 503,
      error: "服务端尚未配置 BRIDGE_TOKEN 密钥，请先运行 npx wrangler secret put BRIDGE_TOKEN",
    };
  }
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return {
      ok: false,
      status: 401,
      error: "缺少或格式错误的 Authorization: Bearer <密钥> 请求头",
    };
  }
  const provided = authHeader.slice("Bearer ".length).trim();
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expectedToken.trim())),
  ]);
  const valid = crypto.subtle.timingSafeEqual(providedHash, expectedHash);
  if (!valid) {
    return { ok: false, status: 401, error: "访问密钥（Bearer Token）无效" };
  }
  return { ok: true };
}
