/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 资产库核心：统一登记/管理图片、音频、文档资产，索引与托管文件保存在工作区内。 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { bool, errorMessage, isRecord, text, whole } from "../../shared/http.ts";

export type AssetKind = "image" | "audio" | "document";

export type AssetConfig = {
  enabled: boolean;
  libraryDir: string;
  autoComfy: boolean;
  autoSvg: boolean;
  autoSing: boolean;
  autoDocuments: boolean;
  maxFileMiB: number;
};

export const ASSET_DEFAULTS: AssetConfig = {
  enabled: true,
  libraryDir: "assets",
  autoComfy: true,
  autoSvg: true,
  autoSing: true,
  autoDocuments: true,
  maxFileMiB: 64,
};

function safeDir(value: unknown, fallback: string): string {
  const raw = text(value, fallback, 300).trim().replace(/\\/g, "/");
  const parts = raw.split("/").filter((part) => part && part !== ".");
  if (!parts.length) return fallback;
  if (parts.some((part) => part === ".." || part.includes(":") || part === ".omni-assets")) return fallback;
  return parts.join("/");
}

export function normalizeAssetConfig(raw: unknown): AssetConfig {
  const source = isRecord(raw) ? raw : {};
  return {
    enabled: bool(source.enabled, ASSET_DEFAULTS.enabled),
    libraryDir: safeDir(source.libraryDir, ASSET_DEFAULTS.libraryDir),
    autoComfy: bool(source.autoComfy, ASSET_DEFAULTS.autoComfy),
    autoSvg: bool(source.autoSvg, ASSET_DEFAULTS.autoSvg),
    autoSing: bool(source.autoSing, ASSET_DEFAULTS.autoSing),
    autoDocuments: bool(source.autoDocuments, ASSET_DEFAULTS.autoDocuments),
    maxFileMiB: whole(source.maxFileMiB === "" || source.maxFileMiB === null || source.maxFileMiB === undefined ? ASSET_DEFAULTS.maxFileMiB : source.maxFileMiB, ASSET_DEFAULTS.maxFileMiB, 1, 1024),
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

export function typeForMime(mimeInput: unknown): AssetFileType | null {
  const mime = String(mimeInput ?? "").trim().toLowerCase().split(";")[0].trim();
  if (!mime) return null;
  if (mime === "image/jpg") return FILE_TYPES.jpg;
  if (mime === "audio/x-wav" || mime === "audio/wave" || mime === "audio/vnd.wave") return FILE_TYPES.wav;
  if (mime === "audio/mp3") return FILE_TYPES.mp3;
  if (mime === "audio/x-m4a") return FILE_TYPES.m4a;
  if (mime === "text/x-markdown" || mime === "text/md") return FILE_TYPES.md;
  if (mime === "text/x-rst") return FILE_TYPES.rst;
  for (const type of Object.values(FILE_TYPES)) {
    if (type.mime === mime) return type;
  }
  return null;
}

function extOf(name: string): string {
  const ext = extname(name).slice(1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : "";
}

function baseNameOf(name: string): string {
  const base = basename(String(name ?? "").replace(/\\/g, "/"));
  const stripped = extOf(base) ? base.slice(0, -(extOf(base).length + 1)) : base;
  return stripped || base;
}

export function cleanAssetTitle(value: unknown, fallback: string): string {
  const raw = typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim() : "";
  return (raw || fallback).slice(0, 160);
}

export function cleanAssetNote(value: unknown, max = 4000): string {
  return typeof value === "string" ? value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").slice(0, max) : "";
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

export type AssetRecord = {
  id: string;
  kind: AssetKind;
  source: string;
  path: string;
  title: string;
  tags: string[];
  note: string;
  prompt: string;
  favorite: boolean;
  mime: string;
  ext: string;
  size: number;
  sha256: string;
  managed: boolean;
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
};

export type AssetView = AssetRecord & { missing: boolean };

export type AssetIndexFile = { schema: 1; updatedAt: string; assets: AssetRecord[] };

export type AssetStats = {
  total: number;
  kinds: Record<AssetKind, number>;
  sources: Record<string, number>;
  bytes: number;
  favorites: number;
};

export type AssetPersona = {
  /** 宿主人格唯一 ID（用于生成不会与同名人格冲突的唯一后缀）。 */
  id: string;
  /** 人格显示名（用于文件夹前缀）。 */
  name: string;
};

export type RegisterAssetInput = {
  path: string;
  source?: string;
  kind?: AssetKind;
  title?: string;
  tags?: unknown;
  note?: unknown;
  prompt?: unknown;
  favorite?: boolean;
  metadata?: Record<string, unknown>;
  /** true：已有记录时用本次输入覆盖标题/标签/备注/收藏（显式保存）；默认保留用户已编辑的元数据。 */
  replaceMeta?: boolean;
  /** 内部使用：标记文件由资产库托管（位于 libraryDir/files 下）。 */
  managed?: boolean;
  /** 人格上下文：提供时把文件复制到 <libraryDir>/<人格名>-<唯一后缀>/ 下并托管（首次保存自动建目录）。 */
  persona?: AssetPersona | null;
};

export type SaveAssetBytesInput = {
  bytes: Buffer | Uint8Array;
  filename?: string;
  mime?: string;
  kind?: AssetKind;
  source?: string;
  title?: string;
  tags?: unknown;
  note?: unknown;
  prompt?: unknown;
  favorite?: boolean;
  metadata?: Record<string, unknown>;
  /** 人格上下文：提供时保存到 <libraryDir>/<人格名>-<唯一后缀>/ 下；缺省为公共 files/ 目录。 */
  persona?: AssetPersona | null;
};

/** 人格文件夹前缀清理：移除路径分隔符/控制字符与非法文件名字符，保留可读人格名。 */
export function cleanPersonaFolderPrefix(value: unknown): string {
  let raw = typeof value === "string" ? value : "";
  raw = raw.replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, " ").replace(/\s+/g, " ").trim();
  raw = raw.replace(/^\.+/, "").trim();
  raw = Array.from(raw).slice(0, 48).join("").replace(/\.+$/, "").trim();
  return raw || "人格";
}

/** 人格专属文件夹名：人格名 + 由人格 ID 派生的稳定唯一后缀（同名不同 ID 不会冲突）。 */
export function personaFolderName(name: string, id: string): string {
  const prefix = cleanPersonaFolderPrefix(name);
  const suffix = createHash("sha256").update(String(id)).digest("hex").slice(0, 8);
  return `${prefix}-${suffix}`;
}

function normalizePersona(value: unknown): AssetPersona | null {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" ? value.id.trim() : "";
  if (!id) return null;
  const name = cleanPersonaFolderPrefix(value.name || id);
  return { id, name };
}

export type AssetQuery = {
  kind?: string;
  source?: string;
  tag?: string;
  q?: string;
  favorite?: boolean;
  sort?: string;
  limit?: number;
  offset?: number;
};

export type AssetLibraryOptions = {
  root: string | (() => Promise<string> | string);
  config?: AssetConfig | (() => AssetConfig);
  now?: () => Date;
};

const INDEX_DIRNAME = ".omni-assets";
const INDEX_FILENAME = "index.json";
const TEXT_PREVIEW_EXTENSIONS = new Set(["md", "markdown", "txt", "rst", "html", "htm", "json", "csv", "tsv"]);
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{3,79}$/;

function resolveInside(rootInput: string, target: string): { root: string; full: string; relativePath: string } {
  const base = resolve(rootInput);
  const raw = String(target ?? "").trim();
  if (!raw) throw new Error("缺少 path");
  if (raw.includes("\0")) throw new Error("路径非法");
  const full = isAbsolute(raw) ? resolve(raw) : resolve(base, raw);
  const rel = relative(base, full);
  if (rel && (rel === ".." || rel.startsWith(".." + sep) || rel.startsWith("../") || isAbsolute(rel))) {
    throw new Error(`路径越界：${raw} 不在工作区内`);
  }
  return { root: base, full, relativePath: rel.split(sep).join("/") };
}

function normalizeStoredPath(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().replace(/\\/g, "/") : "";
  if (!raw || raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.includes("\0")) return "";
  const parts = raw.split("/").filter((part) => part && part !== ".");
  if (!parts.length || parts.some((part) => part === "..")) return "";
  return parts.join("/");
}

function normalizeStoredRecord(raw: unknown): AssetRecord | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" && ID_PATTERN.test(raw.id) ? raw.id : "";
  const path = normalizeStoredPath(raw.path);
  const kind = raw.kind === "image" || raw.kind === "audio" || raw.kind === "document" ? raw.kind : null;
  if (!id || !path || !kind) return null;
  const type = fileTypeOf(path);
  const mime = typeof raw.mime === "string" && raw.mime.trim() ? raw.mime.trim().slice(0, 120) : type?.mime ?? "application/octet-stream";
  const ext = typeof raw.ext === "string" && /^[a-z0-9]{1,10}$/i.test(raw.ext) ? raw.ext.toLowerCase() : type?.ext ?? extOf(path);
  const createdAt = typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : new Date(0).toISOString();
  const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : createdAt;
  return {
    id,
    kind,
    source: normalizeAssetSource(raw.source, "agent"),
    path,
    title: cleanAssetTitle(raw.title, baseNameOf(path)),
    tags: normalizeAssetTags(raw.tags),
    note: cleanAssetNote(raw.note),
    prompt: typeof raw.prompt === "string" ? raw.prompt.slice(0, 8000) : "",
    favorite: raw.favorite === true,
    mime,
    ext,
    size: typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size >= 0 ? Math.round(raw.size) : 0,
    sha256: typeof raw.sha256 === "string" && /^[a-f0-9]{64}$/i.test(raw.sha256) ? raw.sha256.toLowerCase() : "",
    managed: raw.managed === true,
    createdAt,
    updatedAt,
    metadata: isRecord(raw.metadata) ? structuredClone(raw.metadata) : {},
  };
}

const rootLocks = new Map<string, Promise<unknown>>();

function withRootLock<T>(root: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(root);
  const previous = rootLocks.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  rootLocks.set(key, run.then(() => undefined, () => undefined));
  return run;
}

async function ensureSafeDir(root: string, relativeDir: string): Promise<string> {
  const base = resolve(root);
  await mkdir(base, { recursive: true });
  let current = base;
  for (const part of relativeDir.split("/").filter(Boolean)) {
    current = join(current, part);
    let info = await lstat(current).catch(() => null);
    if (!info) {
      await mkdir(current);
      info = await lstat(current);
    }
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`资产库目录异常（不能是符号链接或文件）：${relativeDir}`);
  }
  return current;
}

function indexPathOf(root: string): string {
  return join(resolve(root), INDEX_DIRNAME, INDEX_FILENAME);
}

async function backupCorruptIndex(root: string, file: string): Promise<void> {
  const target = join(dirname(file), `index.corrupt-${Date.now()}.json`);
  await rename(file, target).catch(() => undefined);
}

async function loadIndex(root: string): Promise<AssetIndexFile> {
  const file = indexPathOf(root);
  let raw: string;
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024 * 1024) {
      throw new Error("资产库索引文件异常");
    }
    raw = await readFile(file, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return { schema: 1, updatedAt: new Date(0).toISOString(), assets: [] };
    if (error instanceof Error && error.message === "资产库索引文件异常") throw error;
    // .omni-assets 不存在（ENOTDIR 等）按空索引处理
    if (error?.code === "ENOTDIR") return { schema: 1, updatedAt: new Date(0).toISOString(), assets: [] };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await backupCorruptIndex(root, file);
    return { schema: 1, updatedAt: new Date(0).toISOString(), assets: [] };
  }
  if (!isRecord(parsed) || parsed.schema !== 1 || !Array.isArray(parsed.assets)) {
    await backupCorruptIndex(root, file);
    return { schema: 1, updatedAt: new Date(0).toISOString(), assets: [] };
  }
  const seen = new Set<string>();
  const assets: AssetRecord[] = [];
  for (const item of parsed.assets) {
    const record = normalizeStoredRecord(item);
    if (!record || seen.has(record.id) || seen.has("path:" + record.path)) continue;
    seen.add(record.id);
    seen.add("path:" + record.path);
    assets.push(record);
  }
  return { schema: 1, updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(), assets };
}

async function saveIndex(root: string, index: AssetIndexFile): Promise<void> {
  const dir = await ensureSafeDir(root, INDEX_DIRNAME);
  const file = join(dir, INDEX_FILENAME);
  const temp = join(dir, `${INDEX_FILENAME}.tmp-${randomBytes(4).toString("hex")}`);
  try {
    await writeFile(temp, JSON.stringify({ schema: 1, updatedAt: index.updatedAt, assets: index.assets }, null, 2) + "\n", "utf8");
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function makeAssetId(existing: Set<string>, now: Date): string {
  for (let i = 0; i < 10; i += 1) {
    const id = `asset-${now.getTime().toString(36)}-${randomBytes(4).toString("hex")}`;
    if (!existing.has(id)) return id;
  }
  throw new Error("无法生成资产 ID");
}

function statsOf(assets: AssetRecord[]): AssetStats {
  const stats: AssetStats = {
    total: assets.length,
    kinds: { image: 0, audio: 0, document: 0 },
    sources: {},
    bytes: 0,
    favorites: 0,
  };
  for (const asset of assets) {
    stats.kinds[asset.kind] += 1;
    stats.sources[asset.source] = (stats.sources[asset.source] ?? 0) + 1;
    stats.bytes += Math.max(0, asset.size || 0);
    if (asset.favorite) stats.favorites += 1;
  }
  return stats;
}

function viewOf(record: AssetRecord, missing: boolean): AssetView {
  return { ...record, missing };
}

function resolveTypeFromInput(input: { filename?: string; mime?: string; kind?: AssetKind; contentDefault?: boolean }): AssetFileType {
  const filename = typeof input.filename === "string" ? input.filename.trim() : "";
  const base = filename.replace(/\\/g, "/").split("/").pop() ?? "";
  const extKnown = base.includes(".") ? fileTypeOf(extOf(base)) : null;
  let type = extKnown;
  if (!type && input.mime) type = typeForMime(input.mime);
  if (!type && !base && input.kind === "document") type = FILE_TYPES.md;
  if (!type && !base && input.contentDefault) type = FILE_TYPES.md;
  if (!type) {
    if (base && extOf(base)) throw new Error(`不支持的文件类型：.${extOf(base)}（支持：${ACCEPTED_ASSET_EXTENSIONS.join(", ")}）`);
    throw new Error(`无法识别文件类型，请提供 filename 或 mime（支持：${ACCEPTED_ASSET_EXTENSIONS.join(", ")}）`);
  }
  if (input.kind && input.kind !== type.kind) {
    throw new Error(`文件类型与 kind 不匹配：${type.ext} 属于 ${type.kind}，不是 ${input.kind}`);
  }
  return type;
}

function parseKind(value: unknown): AssetKind | undefined {
  if (value === "image" || value === "audio" || value === "document") return value;
  if (value === undefined || value === null || value === "") return undefined;
  throw new Error("kind 只支持 image / audio / document");
}

export class AssetLibrary {
  private readonly rootOption: AssetLibraryOptions["root"];
  private readonly configOption: NonNullable<AssetLibraryOptions["config"]>;
  private readonly now: () => Date;

  constructor(options: AssetLibraryOptions) {
    this.rootOption = options.root;
    this.configOption = options.config ?? ASSET_DEFAULTS;
    this.now = options.now ?? (() => new Date());
  }

  private async root(): Promise<string> {
    const value = typeof this.rootOption === "function" ? await this.rootOption() : this.rootOption;
    const resolved = resolve(String(value ?? ""));
    if (!resolved) throw new Error("缺少工作区路径");
    return resolved;
  }

  private config(): AssetConfig {
    const value = typeof this.configOption === "function" ? this.configOption() : this.configOption;
    return value ?? ASSET_DEFAULTS;
  }

  private maxBytes(): number {
    return this.config().maxFileMiB * 1024 * 1024;
  }

  private normalizeMetadata(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) return {};
    try {
      const json = JSON.stringify(value);
      if (json.length > 32 * 1024) return { truncated: true };
      return JSON.parse(json);
    } catch {
      return {};
    }
  }

  private async fileExistsInside(root: string, relPath: string): Promise<boolean> {
    try {
      const { full } = resolveInside(root, relPath);
      const info = await lstat(full);
      return info.isFile() && !info.isSymbolicLink();
    } catch {
      return false;
    }
  }

  async registerFile(input: RegisterAssetInput): Promise<AssetRecord> {
    if (!isRecord(input)) throw new Error("参数必须是对象");
    const root = await this.root();
    const cfg = this.config();
    return await withRootLock(root, async () => {
      const resolved = resolveInside(root, String(input.path ?? ""));
      if (!resolved.relativePath) throw new Error("资产路径不能是工作区根目录");
      const info = await lstat(resolved.full).catch((error: any) => {
        throw new Error(`文件不存在或无法访问：${resolved.relativePath}${error?.code === "ENOENT" ? "" : `（${errorMessage(error)}）`}`);
      });
      if (!info.isFile() || info.isSymbolicLink()) throw new Error(`不是普通文件：${resolved.relativePath}`);
      const type = fileTypeOf(resolved.relativePath);
      if (!type) throw new Error(`不支持的文件类型：${resolved.relativePath}（支持：${ACCEPTED_ASSET_EXTENSIONS.join(", ")}）`);
      if (input.kind && input.kind !== type.kind) throw new Error(`文件类型与 kind 不匹配：${type.ext} 属于 ${type.kind}，不是 ${input.kind}`);
      if (info.size > this.maxBytes()) {
        throw new Error(`文件 ${info.size} 字节，超过资产库单文件上限 ${cfg.maxFileMiB} MiB`);
      }
      if ((type.kind === "image" || type.kind === "audio") && info.size === 0) throw new Error("图片/音频文件为空");
      const sha256 = await sha256File(resolved.full);
      const index = await loadIndex(root);
      const nowIso = this.now().toISOString();
      const persona = normalizePersona(input.persona);
      const inputTags = normalizeAssetTags(input.tags);
      const inputNote = input.note !== undefined ? cleanAssetNote(input.note) : undefined;
      const inputPrompt = typeof input.prompt === "string" ? input.prompt.slice(0, 8000) : undefined;
      const metadata = this.normalizeMetadata(input.metadata);

      // 人格上下文：把文件复制进人格专属文件夹（首次保存时自动创建 <人格名>-<唯一后缀>/），
      // 记录指向资产库托管副本，原工作区文件保留不动；同一人格重复登记同一源路径时复用旧记录覆盖副本。
      if (persona) {
        const libraryDir = cfg.libraryDir.replace(/\/+$/, "");
        const folder = personaFolderName(persona.name, persona.id);
        const targetDirRel = `${libraryDir}/${folder}`;
        const personaMeta = { personaId: persona.id, personaName: persona.name, sourcePath: resolved.relativePath };
        const existingCopy = index.assets.find((item) =>
          item.managed && item.metadata?.personaId === persona.id && item.metadata?.sourcePath === resolved.relativePath);
        let record: AssetRecord;
        let relPath: string;
        let fullPath: string;
        if (existingCopy) {
          record = existingCopy;
          relPath = existingCopy.path;
          await ensureSafeDir(root, relPath.split("/").slice(0, -1).join("/"));
          fullPath = resolveInside(root, relPath).full;
        } else {
          const ids = new Set(index.assets.map((item) => item.id));
          const id = makeAssetId(ids, this.now());
          relPath = `${targetDirRel}/${id}.${type.ext}`;
          await ensureSafeDir(root, libraryDir);
          await ensureSafeDir(root, targetDirRel);
          fullPath = resolveInside(root, relPath).full;
          record = {
            id,
            kind: type.kind,
            source: normalizeAssetSource(input.source, "agent"),
            path: relPath,
            title: cleanAssetTitle(input.title, baseNameOf(resolved.relativePath)),
            tags: inputTags,
            note: inputNote ?? "",
            prompt: inputPrompt ?? "",
            favorite: input.favorite === true,
            mime: type.mime,
            ext: type.ext,
            size: info.size,
            sha256,
            managed: true,
            createdAt: nowIso,
            updatedAt: nowIso,
            metadata: { ...metadata, ...personaMeta },
          };
          try {
            await writeFile(fullPath, await readFile(resolved.full), { flag: "wx", mode: 0o644 });
          } catch (error) {
            throw new Error("保存资产文件失败：" + errorMessage(error));
          }
          index.assets.push(record);
          index.updatedAt = nowIso;
          try {
            await saveIndex(root, index);
          } catch (error) {
            await rm(fullPath, { force: true }).catch(() => undefined);
            throw error;
          }
          return record;
        }
        // 复用已有托管副本：覆盖副本内容并更新记录的来源/元数据（replaceMeta 语义与普通登记一致）。
        const replace = input.replaceMeta === true;
        const bytes = await readFile(resolved.full);
        try {
          await writeFile(fullPath, bytes, { mode: 0o644 });
        } catch (error) {
          throw new Error("保存资产文件失败：" + errorMessage(error));
        }
        record.kind = type.kind;
        record.source = input.source ? normalizeAssetSource(input.source, record.source) : record.source;
        record.mime = type.mime;
        record.ext = type.ext;
        record.size = info.size;
        record.sha256 = sha256;
        record.managed = true;
        record.updatedAt = nowIso;
        record.metadata = { ...record.metadata, ...metadata, ...personaMeta };
        if (replace) {
          if (input.title !== undefined) record.title = cleanAssetTitle(input.title, record.title);
          record.tags = inputTags;
          if (inputNote !== undefined) record.note = inputNote;
          if (inputPrompt !== undefined) record.prompt = inputPrompt;
          if (input.favorite !== undefined) record.favorite = input.favorite === true;
        } else {
          if (input.title !== undefined && !record.title) record.title = cleanAssetTitle(input.title, baseNameOf(resolved.relativePath));
          record.tags = normalizeAssetTags([...record.tags, ...inputTags]);
          if (inputNote !== undefined && !record.note) record.note = inputNote;
          if (inputPrompt !== undefined && inputPrompt) record.prompt = inputPrompt;
          if (input.favorite === true) record.favorite = true;
        }
        index.updatedAt = nowIso;
        await saveIndex(root, index);
        return record;
      }

      const managed = input.managed === true || resolved.relativePath.startsWith(`${cfg.libraryDir.replace(/\/+$/, "")}/files/`);
      const existing = index.assets.find((item) => item.path === resolved.relativePath);
      const source = normalizeAssetSource(input.source, existing?.source ?? "agent");
      if (existing) {
        const replace = input.replaceMeta === true;
        existing.kind = type.kind;
        existing.source = input.source ? source : existing.source;
        existing.path = resolved.relativePath;
        existing.mime = type.mime;
        existing.ext = type.ext;
        existing.size = info.size;
        existing.sha256 = sha256;
        existing.managed = existing.managed || managed;
        existing.updatedAt = nowIso;
        existing.metadata = { ...existing.metadata, ...metadata };
        if (replace) {
          if (input.title !== undefined) existing.title = cleanAssetTitle(input.title, existing.title);
          existing.tags = inputTags;
          if (inputNote !== undefined) existing.note = inputNote;
          if (inputPrompt !== undefined) existing.prompt = inputPrompt;
          if (input.favorite !== undefined) existing.favorite = input.favorite === true;
        } else {
          if (input.title !== undefined && !existing.title) existing.title = cleanAssetTitle(input.title, baseNameOf(resolved.relativePath));
          existing.tags = normalizeAssetTags([...existing.tags, ...inputTags]);
          if (inputNote !== undefined && !existing.note) existing.note = inputNote;
          if (inputPrompt !== undefined && inputPrompt) existing.prompt = inputPrompt;
          if (input.favorite === true) existing.favorite = true;
        }
        index.updatedAt = nowIso;
        await saveIndex(root, index);
        return existing;
      }
      const ids = new Set(index.assets.map((item) => item.id));
      const record: AssetRecord = {
        id: makeAssetId(ids, this.now()),
        kind: type.kind,
        source,
        path: resolved.relativePath,
        title: cleanAssetTitle(input.title, baseNameOf(resolved.relativePath)),
        tags: inputTags,
        note: inputNote ?? "",
        prompt: inputPrompt ?? "",
        favorite: input.favorite === true,
        mime: type.mime,
        ext: type.ext,
        size: info.size,
        sha256,
        managed,
        createdAt: nowIso,
        updatedAt: nowIso,
        metadata,
      };
      index.assets.push(record);
      index.updatedAt = nowIso;
      await saveIndex(root, index);
      return record;
    });
  }

  async saveBytes(input: SaveAssetBytesInput): Promise<AssetRecord> {
    if (!isRecord(input)) throw new Error("参数必须是对象");
    const root = await this.root();
    const cfg = this.config();
    return await withRootLock(root, async () => {
      const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes ?? []);
      if (!bytes.length) throw new Error("文件内容为空");
      if (bytes.length > this.maxBytes()) throw new Error(`文件 ${bytes.length} 字节，超过资产库单文件上限 ${cfg.maxFileMiB} MiB`);
      const kind = parseKind(input.kind);
      const rawName = typeof input.filename === "string" ? input.filename.trim().replace(/\\/g, "/").split("/").pop() ?? "" : "";
      if (rawName.includes("\0") || rawName === "." || rawName === "..") throw new Error("filename 无效");
      const type = resolveTypeFromInput({ filename: rawName || undefined, mime: input.mime, kind });
      const index = await loadIndex(root);
      const ids = new Set(index.assets.map((item) => item.id));
      const id = makeAssetId(ids, this.now());
      const persona = normalizePersona(input.persona);
      const libraryDir = cfg.libraryDir.replace(/\/+$/, "");
      // 公共资产仍放 libraryDir/files/；带人格上下文时放 libraryDir/<人格名>-<唯一后缀>/，首次保存自动建目录。
      const targetDirRel = persona ? `${libraryDir}/${personaFolderName(persona.name, persona.id)}` : `${libraryDir}/files`;
      await ensureSafeDir(root, libraryDir);
      const targetDir = await ensureSafeDir(root, targetDirRel);
      const relPath = `${targetDirRel}/${id}.${type.ext}`;
      const fullPath = join(targetDir, `${id}.${type.ext}`);
      try {
        await writeFile(fullPath, bytes, { flag: "wx", mode: 0o644 });
      } catch (error) {
        throw new Error("保存资产文件失败：" + errorMessage(error));
      }
      const nowIso = this.now().toISOString();
      const titleFallback = rawName ? baseNameOf(rawName) : `未命名${type.kind === "document" ? "文档" : type.kind === "image" ? "图片" : "音频"}`;
      const record: AssetRecord = {
        id,
        kind: type.kind,
        source: normalizeAssetSource(input.source, "agent"),
        path: relPath,
        title: cleanAssetTitle(input.title, titleFallback),
        tags: normalizeAssetTags(input.tags),
        note: input.note !== undefined ? cleanAssetNote(input.note) : "",
        prompt: typeof input.prompt === "string" ? input.prompt.slice(0, 8000) : "",
        favorite: input.favorite === true,
        mime: type.mime,
        ext: type.ext,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        managed: true,
        createdAt: nowIso,
        updatedAt: nowIso,
        metadata: {
          ...this.normalizeMetadata(input.metadata),
          ...(persona ? { personaId: persona.id, personaName: persona.name } : {}),
        },
      };
      index.assets.push(record);
      index.updatedAt = nowIso;
      try {
        await saveIndex(root, index);
      } catch (error) {
        await rm(fullPath, { force: true }).catch(() => undefined);
        throw error;
      }
      return record;
    });
  }

  async list(query: AssetQuery = {}): Promise<{ assets: AssetView[]; total: number; stats: AssetStats }> {
    const root = await this.root();
    return await withRootLock(root, async () => {
      const index = await loadIndex(root);
      const stats = statsOf(index.assets);
      const kindFilter = typeof query.kind === "string" && query.kind.trim() ? query.kind.trim() : "";
      const sourceFilter = typeof query.source === "string" && query.source.trim() ? query.source.trim().toLowerCase() : "";
      const tagFilter = typeof query.tag === "string" && query.tag.trim() ? query.tag.trim().toLowerCase() : "";
      const q = typeof query.q === "string" ? query.q.trim().toLowerCase() : "";
      const favoriteOnly = query.favorite === true;
      const matched = index.assets.filter((asset) => {
        if (kindFilter && asset.kind !== kindFilter) return false;
        if (sourceFilter && asset.source !== sourceFilter) return false;
        if (tagFilter && !asset.tags.some((tag) => tag.toLowerCase() === tagFilter)) return false;
        if (favoriteOnly && !asset.favorite) return false;
        if (q) {
          const haystack = [asset.title, asset.note, asset.prompt, asset.path, asset.source, asset.ext, ...asset.tags].join("\n").toLowerCase();
          if (!haystack.includes(q)) return false;
        }
        return true;
      });
      const sort = typeof query.sort === "string" ? query.sort : "newest";
      matched.sort((a, b) => {
        if (sort === "oldest") return a.createdAt.localeCompare(b.createdAt);
        if (sort === "title") return a.title.localeCompare(b.title, "zh-CN");
        if (sort === "size") return b.size - a.size;
        if (sort === "updated") return b.updatedAt.localeCompare(a.updatedAt);
        return b.createdAt.localeCompare(a.createdAt);
      });
      const total = matched.length;
      const limit = Number.isFinite(Number(query.limit)) ? Math.min(500, Math.max(1, Math.round(Number(query.limit)))) : 120;
      const offset = Number.isFinite(Number(query.offset)) ? Math.max(0, Math.round(Number(query.offset))) : 0;
      const page = matched.slice(offset, offset + limit);
      const assets: AssetView[] = [];
      for (const record of page) assets.push(viewOf(record, !(await this.fileExistsInside(root, record.path))));
      return { assets, total, stats };
    });
  }

  async get(idInput: unknown): Promise<AssetView | null> {
    const id = String(idInput ?? "").trim();
    if (!id) throw new Error("缺少 id");
    const root = await this.root();
    return await withRootLock(root, async () => {
      const index = await loadIndex(root);
      const record = index.assets.find((item) => item.id === id || item.path === id);
      if (!record) return null;
      return viewOf(record, !(await this.fileExistsInside(root, record.path)));
    });
  }

  async update(idInput: unknown, patch: Record<string, unknown>): Promise<AssetView> {
    const id = String(idInput ?? "").trim();
    if (!id) throw new Error("缺少 id");
    if (!isRecord(patch)) throw new Error("更新参数必须是对象");
    const root = await this.root();
    return await withRootLock(root, async () => {
      const index = await loadIndex(root);
      const record = index.assets.find((item) => item.id === id);
      if (!record) throw new Error(`资产不存在：${id}`);
      if (Object.prototype.hasOwnProperty.call(patch, "title")) record.title = cleanAssetTitle(patch.title, record.title);
      if (Object.prototype.hasOwnProperty.call(patch, "tags")) record.tags = normalizeAssetTags(patch.tags);
      if (Object.prototype.hasOwnProperty.call(patch, "note")) record.note = cleanAssetNote(patch.note);
      if (Object.prototype.hasOwnProperty.call(patch, "prompt")) record.prompt = typeof patch.prompt === "string" ? patch.prompt.slice(0, 8000) : "";
      if (Object.prototype.hasOwnProperty.call(patch, "favorite")) record.favorite = patch.favorite === true;
      if (Object.prototype.hasOwnProperty.call(patch, "metadata")) record.metadata = { ...record.metadata, ...this.normalizeMetadata(patch.metadata) };
      record.updatedAt = this.now().toISOString();
      index.updatedAt = record.updatedAt;
      await saveIndex(root, index);
      return viewOf(record, !(await this.fileExistsInside(root, record.path)));
    });
  }

  async remove(idInput: unknown, options: { deleteFile?: boolean } = {}): Promise<{ removed: boolean; fileDeleted: boolean; record: AssetRecord | null }> {
    const id = String(idInput ?? "").trim();
    if (!id) throw new Error("缺少 id");
    const root = await this.root();
    return await withRootLock(root, async () => {
      const index = await loadIndex(root);
      const position = index.assets.findIndex((item) => item.id === id);
      if (position < 0) return { removed: false, fileDeleted: false, record: null };
      const record = index.assets[position];
      let fileDeleted = false;
      if (record.managed || options.deleteFile === true) {
        try {
          const { full, relativePath } = resolveInside(root, record.path);
          if (relativePath) {
            const info = await lstat(full);
            if (info.isFile() && !info.isSymbolicLink()) {
              await rm(full, { force: true });
              fileDeleted = true;
            }
          }
        } catch {
          // 文件已缺失或路径异常：只移除记录
        }
      }
      index.assets.splice(position, 1);
      index.updatedAt = this.now().toISOString();
      await saveIndex(root, index);
      return { removed: true, fileDeleted, record };
    });
  }

  async readFile(idInput: unknown): Promise<{ record: AssetRecord; bytes: Buffer }> {
    const id = String(idInput ?? "").trim();
    if (!id) throw new Error("缺少 id");
    const root = await this.root();
    return await withRootLock(root, async () => {
      const index = await loadIndex(root);
      const record = index.assets.find((item) => item.id === id);
      if (!record) throw new Error(`资产不存在：${id}`);
      const { full } = resolveInside(root, record.path);
      const info = await lstat(full).catch(() => null);
      if (!info || !info.isFile() || info.isSymbolicLink()) throw new Error(`资产文件不存在：${record.path}`);
      return { record, bytes: await readFile(full) };
    });
  }

  async preview(idInput: unknown, maxCharsInput?: unknown): Promise<{ record: AssetView; previewKind: "text" | "none"; text: string }> {
    const id = String(idInput ?? "").trim();
    if (!id) throw new Error("缺少 id");
    const maxChars = Number.isFinite(Number(maxCharsInput)) ? Math.min(20000, Math.max(200, Math.round(Number(maxCharsInput)))) : 4000;
    const root = await this.root();
    return await withRootLock(root, async () => {
      const index = await loadIndex(root);
      const record = index.assets.find((item) => item.id === id);
      if (!record) throw new Error(`资产不存在：${id}`);
      const missing = !(await this.fileExistsInside(root, record.path));
      const view = viewOf(record, missing);
      if (missing || record.kind !== "document" || !TEXT_PREVIEW_EXTENSIONS.has(record.ext)) {
        return { record: view, previewKind: "none", text: "" };
      }
      const { full } = resolveInside(root, record.path);
      const info = await lstat(full);
      if (!info.isFile() || info.isSymbolicLink()) return { record: view, previewKind: "none", text: "" };
      const readLimit = Math.min(info.size, maxChars * 4 + 4096);
      const handle = await open(full, "r");
      try {
        const buffer = Buffer.alloc(readLimit);
        const { bytesRead } = await handle.read(buffer, 0, readLimit, 0);
        return { record: view, previewKind: "text", text: buffer.subarray(0, bytesRead).toString("utf8").slice(0, maxChars) };
      } finally {
        await handle.close().catch(() => undefined);
      }
    });
  }

  async stats(): Promise<AssetStats> {
    const root = await this.root();
    return await withRootLock(root, async () => statsOf((await loadIndex(root)).assets));
  }
}
