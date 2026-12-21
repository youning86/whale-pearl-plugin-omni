/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 资产库子插件配置与类型辅助；实际资产存储与索引由内核 ctx.assets 统一管理。 */
import { bool, isRecord, text } from "../../shared/http.ts";

export type AssetKind = "image" | "audio" | "document";
export type AssetScope = "public" | "entity" | "plugin" | "temporary";

export type AssetConfig = {
  enabled: boolean;
  autoComfy: boolean;
  autoSvg: boolean;
  autoSing: boolean;
  autoDocuments: boolean;
};

export const ASSET_DEFAULTS: AssetConfig = {
  enabled: true,
  autoComfy: true,
  autoSvg: true,
  autoSing: true,
  autoDocuments: true,
};

export function normalizeAssetConfig(raw: unknown): AssetConfig {
  const source = isRecord(raw) ? raw : {};
  return {
    enabled: bool(source.enabled, ASSET_DEFAULTS.enabled),
    autoComfy: bool(source.autoComfy, ASSET_DEFAULTS.autoComfy),
    autoSvg: bool(source.autoSvg, ASSET_DEFAULTS.autoSvg),
    autoSing: bool(source.autoSing, ASSET_DEFAULTS.autoSing),
    autoDocuments: bool(source.autoDocuments, ASSET_DEFAULTS.autoDocuments),
  };
}

export type AssetFileType = { kind: AssetKind; mime: string; ext: string };

const FILE_TYPES: Record<string, AssetFileType> = {
  png: { kind: "image", mime: "image/png", ext: "png" },
  jpg: { kind: "image", mime: "image/jpeg", ext: "jpg" },
  jpeg: { kind: "image", mime: "image/jpeg", ext: "jpeg" },
  webp: { kind: "image", mime: "image/webp", ext: "webp" },
  gif: { kind: "image", mime: "image/gif", ext: "gif" },
  bmp: { kind: "image", mime: "image/bmp", ext: "bmp" },
  avif: { kind: "image", mime: "image/avif", ext: "avif" },
  svg: { kind: "image", mime: "image/svg+xml", ext: "svg" },
  wav: { kind: "audio", mime: "audio/wav", ext: "wav" },
  mp3: { kind: "audio", mime: "audio/mpeg", ext: "mp3" },
  ogg: { kind: "audio", mime: "audio/ogg", ext: "ogg" },
  opus: { kind: "audio", mime: "audio/opus", ext: "opus" },
  flac: { kind: "audio", mime: "audio/flac", ext: "flac" },
  m4a: { kind: "audio", mime: "audio/mp4", ext: "m4a" },
  aac: { kind: "audio", mime: "audio/aac", ext: "aac" },
  md: { kind: "document", mime: "text/markdown", ext: "md" },
  markdown: { kind: "document", mime: "text/markdown", ext: "markdown" },
  txt: { kind: "document", mime: "text/plain", ext: "txt" },
  rst: { kind: "document", mime: "text/plain", ext: "rst" },
  html: { kind: "document", mime: "text/html", ext: "html" },
  htm: { kind: "document", mime: "text/html", ext: "htm" },
  json: { kind: "document", mime: "application/json", ext: "json" },
  csv: { kind: "document", mime: "text/csv", ext: "csv" },
  tsv: { kind: "document", mime: "text/tab-separated-values", ext: "tsv" },
  pdf: { kind: "document", mime: "application/pdf", ext: "pdf" },
  docx: { kind: "document", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ext: "docx" },
  doc: { kind: "document", mime: "application/msword", ext: "doc" },
};

export const ACCEPTED_ASSET_EXTENSIONS = Object.keys(FILE_TYPES);

export function fileTypeOf(nameOrExt: string): AssetFileType | null {
  const raw = String(nameOrExt ?? "").trim().toLowerCase();
  if (!raw) return null;
  const ext = raw.includes(".") ? raw.slice(raw.lastIndexOf(".") + 1) : raw;
  return FILE_TYPES[ext] ?? null;
}

export function cleanAssetTitle(value: unknown, fallback: string): string {
  const raw = typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim() : "";
  return (raw || fallback).slice(0, 160);
}

export function normalizeAssetTags(value: unknown): string[] {
  const source = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,，;；\n]/) : [];
  const out: string[] = [];
  for (const item of source) {
    if (typeof item !== "string" && typeof item !== "number") continue;
    const tag = String(item).trim().replace(/^#+/, "").replace(/\s+/g, " ").trim().slice(0, 40);
    if (!tag) continue;
    if (!out.includes(tag)) out.push(tag);
    if (out.length >= 24) break;
  }
  return out;
}

export function normalizeAssetSource(value: unknown, fallback = "agent"): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(raw) ? raw : fallback;
}

export function textValue(value: unknown, fallback = ""): string {
  return text(value, fallback, 400).trim();
}
