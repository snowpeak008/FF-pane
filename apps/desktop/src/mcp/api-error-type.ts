/**
 * 把 CLI 报的错误文字换成和 Claude StopFailure 一样的类型名（rate_limit、overloaded……）。
 * Codex 的 rollout error、agy Stop 钩子的 error 都用它。钩子脚本单独打包，所以放在 mcp/ 下、只用纯函数。
 */

export function apiErrorTypeFromText(error: unknown): string {
  const text = typeof error === "string" ? error : JSON.stringify(error ?? "");
  const statusMatch = /"?status"?\s*[:=]\s*(\d{3})/.exec(text) ?? /\b(4\d\d|5\d\d)\b/.exec(text);
  const status = statusMatch !== null ? Number(statusMatch[1]) : undefined;
  const lower = text.toLowerCase();
  if (
    status === 429 ||
    /rate_limit|usage_limit|quota|too many requests|resource_?exhausted/.test(lower)
  ) {
    return "rate_limit";
  }
  if (status === 401 || status === 403 || /auth|unauthorized|forbidden|login/.test(lower)) {
    return "authentication_failed";
  }
  if (status === 529 || status === 503 || /overloaded/.test(lower)) {
    return "overloaded";
  }
  if (status === 404 || /model.*(not found|not supported|does not exist)/.test(lower)) {
    return "model_not_found";
  }
  if (status !== undefined && status >= 500) {
    return "server_error";
  }
  if (status === 400 || /invalid_request/.test(lower)) {
    return "invalid_request";
  }
  if (/context|max.?output|too long/.test(lower)) {
    return "max_output_tokens";
  }
  return "unknown";
}

/** 错误文字里的「Resets in 22h36m4s」（agy 额度用完时写的）。没有返回 undefined。 */
export function apiErrorResetsIn(error: unknown): string | undefined {
  const text = typeof error === "string" ? error : "";
  const match = /resets in\s+((?:\d+[dhms])+)/i.exec(text);
  return match?.[1]?.toLowerCase();
}
