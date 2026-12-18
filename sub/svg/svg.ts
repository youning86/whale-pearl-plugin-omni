/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** SVG 绘画子插件核心：校验 SVG 文本并安全落盘到工作区。 */
import { bool, isRecord, text, whole } from "../../shared/http.ts";

export type SvgConfig = {
  enabled: boolean;
  outputDir: string;
  maxBytes: number;
};

export const SVG_DEFAULTS: SvgConfig = {
  enabled: true,
  outputDir: "svg",
  maxBytes: 2 * 1024 * 1024,
};

function safeRelativeDir(value: unknown): string {
  const raw = text(value, SVG_DEFAULTS.outputDir, 300).trim().replace(/\\/g, "/");
  const parts = raw.split("/").filter((part) => part && part !== ".");
  if (!parts.length) return SVG_DEFAULTS.outputDir;
  if (parts.some((part) => part === ".." || part.includes(":"))) return SVG_DEFAULTS.outputDir;
  return parts.join("/");
}

export function normalizeSvgConfig(raw: unknown): SvgConfig {
  const source = isRecord(raw) ? raw : {};
  return {
    enabled: bool(source.enabled, SVG_DEFAULTS.enabled),
    outputDir: safeRelativeDir(source.outputDir),
    maxBytes: whole(source.maxBytes, SVG_DEFAULTS.maxBytes, 1024, 20 * 1024 * 1024),
  };
}

export function safeSvgFilename(input: unknown, now = Date.now()): string {
  const raw = typeof input === "string" ? input.trim() : "";
  if (raw) {
    if (/[\\/]/.test(raw) || raw.includes("..") || raw.includes("\0")) throw new Error("filename 只能是文件名，不能包含路径分隔符或 ..");
    const base = raw.toLowerCase().endsWith(".svg") ? raw : `${raw}.svg`;
    if (!/^[A-Za-z0-9._\-\u4e00-\u9fff]+$/.test(base)) throw new Error("filename 包含不支持的字符");
    if (base.length > 120) throw new Error("filename 过长（最多 120 字符）");
    return base;
  }
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `omni-svg-${stamp}-${Math.random().toString(36).slice(2, 8)}.svg`;
}

export type SvgInfo = { bytes: number; width?: string; height?: string; viewBox?: string };

/** 校验 SVG 文本：只允许 SVG 标记，拒绝脚本/事件处理器/javascript: URL，限制大小。 */
export function validateSvg(input: unknown, maxBytes: number): { svg: string; info: SvgInfo } {
  if (typeof input !== "string") throw new Error("参数 svg 必须是字符串");
  const svg = input.trim();
  if (!svg) throw new Error("SVG 内容为空");
  const bytes = Buffer.byteLength(svg, "utf8");
  if (bytes > maxBytes) throw new Error(`SVG ${bytes} 字节，超过上限 ${maxBytes} 字节`);
  if (!/<svg\b/i.test(svg) || !/<\/svg\s*>/i.test(svg)) throw new Error("SVG 内容必须包含完整的 <svg ...>...</svg> 根元素");
  if (/<script\b/i.test(svg)) throw new Error("SVG 中不允许包含 <script> 标签");
  if (/\son[a-z]+\s*=/i.test(svg)) throw new Error("SVG 中不允许包含 on* 事件处理属性");
  if (/javascript\s*:/i.test(svg)) throw new Error("SVG 中不允许包含 javascript: 链接");
  if (/<!ENTITY\b/i.test(svg) || /<!DOCTYPE/i.test(svg)) throw new Error("SVG 中不允许包含 DOCTYPE/ENTITY 声明");
  const openTag = /<svg\b[^>]*>/i.exec(svg)?.[0] ?? "";
  const attr = (name: string) => {
    const match = new RegExp(`${name}\\s*=\\s*["']([^"']+)["']`, "i").exec(openTag);
    return match?.[1];
  };
  const info: SvgInfo = { bytes };
  const width = attr("width");
  const height = attr("height");
  const viewBox = attr("viewBox");
  if (width) info.width = width;
  if (height) info.height = height;
  if (viewBox) info.viewBox = viewBox;
  return { svg: svg + "\n", info };
}
