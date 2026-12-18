/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 设置页与远程客户端共用的小工具。 */

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || "未知错误";
  if (typeof error === "string") return error || "未知错误";
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function jsonReply(res: any, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

export async function readBody(req: any, limit = 256 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw new Error("请求体过大");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
}

export function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeBaseUrl(value: unknown): string {
  let raw = typeof value === "string" ? value.trim() : "";
  if (!raw || /\s/.test(raw) || raw.startsWith("/")) return "";
  try {
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      // 允许只填 IP:端口 / 域名（默认 http://）；其它非 http(s) scheme 与无点无端口的单词仍拒绝。
      if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/]+:\d+(?:[/?#]|$)/.test(raw)) return "";
      if (!/[.:]/.test(raw) && raw.toLowerCase() !== "localhost") return "";
      raw = "http://" + raw;
    }
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/** 解析 HTTP 错误响应体里常见的 error/message/detail 字段。 */
export function detailOf(body: unknown, max = 300): string {
  if (!body || typeof body !== "object") return String(body ?? "").slice(0, max);
  const source = body as any;
  const detail = source.error ?? source.message ?? source.detail;
  const listText = (list: unknown[]): string => list
    .map((item: any) => (typeof item === "string" ? item : [Array.isArray(item?.loc) ? item.loc.join(".") : item?.loc, item?.msg].filter(Boolean).join(": ")))
    .filter(Boolean)
    .join("；")
    .slice(0, max);
  if (typeof detail === "string") return detail.slice(0, max);
  // FastAPI/ZONOS 422：detail 是 [{loc:["body","language"], msg:"..."}] 数组，先于普通对象判断。
  if (Array.isArray(detail)) return listText(detail);
  if (detail && typeof detail === "object") {
    if (typeof detail.message === "string") return detail.message.slice(0, max);
    return JSON.stringify(detail).slice(0, max);
  }
  if (Array.isArray(source.detail)) return listText(source.detail);
  return JSON.stringify(body).slice(0, max);
}

export function describeFetchError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as any).cause;
    const code = (error as any).code ?? cause?.code ?? cause?.errno;
    const message = error.message || String(error);
    const text = code && !message.includes(String(code)) ? `${code} ${message}` : message;
    if (/ENOTFOUND|EAI_AGAIN/i.test(text)) return `${text}（域名解析失败）`;
    if (/ECONNREFUSED/i.test(text)) return `${text}（连接被拒绝，端口未开或服务未启动）`;
    if (/ETIMEDOUT|TIMEOUT|aborted|AbortError/i.test(text)) return `${text}（请求超时或被取消）`;
    return text;
  }
  return errorMessage(error);
}

export function text(value: unknown, fallback: string, max = 500): string {
  return typeof value === "string" ? value.slice(0, max) : fallback;
}

export function whole(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}
