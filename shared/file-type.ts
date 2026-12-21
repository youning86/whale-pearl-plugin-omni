/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 文件扩展名类型识别（omni 工具自动登记资产时使用；资产存储与索引由内核 ctx.assets 负责）。 */
export type AssetKind = "image" | "audio" | "document";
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

export function assetTargetFromSession(session: any): Record<string, unknown> {
  const entityId = typeof session?.entityId === "string" ? session.entityId.trim() : "";
  if (entityId) return { scope: "entity", entityId };
  const personaId = typeof session?.personaId === "string" ? session.personaId.trim() : "";
  if (/^ent_[A-Za-z0-9_-]+$/.test(personaId)) return { scope: "entity", entityId: personaId };
  return { scope: "plugin" };
}
