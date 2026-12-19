/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 工具管理核心：按固定清单下载 FFmpeg / Git 到插件自己的 data/tools 目录并校验安装。
 * 不在发行包内预置任何二进制；只有页面按钮触发的显式安装才会联网下载。
 * 支持 zip（按清单选择性提取或安全全量提取）与 gzip/raw 单文件；全程流式校验大小与 SHA-256。
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { PassThrough, Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createInflateRaw } from "node:zlib";
import { describeFetchError, errorMessage } from "../../shared/http.ts";
import {
  CUSTOM_TOOL_MAX_BYTES,
  CUSTOM_TOOL_MAX_EXPANDED_BYTES,
  CUSTOM_TOOL_MAX_FILES,
  CUSTOM_TOOL_RECORD_SCHEMA,
  CUSTOM_TOOLS_DIRNAME,
  customExecutableKey,
  customToolInstallDir,
  inspectCustomTool,
  inspectManagedTool,
  isCustomToolId,
  MANAGED_TOOLS_ROOT,
  manifestDownloadBytes,
  manifestFor,
  platformKey,
  scanInstalledCustomTools,
  supportedPlatforms,
  TOOL_IDS,
  TOOL_LABELS,
  TOOL_RECORD_NAME,
  TOOL_RECORD_SCHEMA,
  toolInstallDir,
  toolSourcesPath,
  readToolSources,
  TOOL_SOURCES_FILE,
  TOOL_SOURCES_SCHEMA,
  type CustomToolArchive,
  type CustomToolInstallRecord,
  type CustomToolSource,
  type InspectOptions,
  type InstalledCustomTool,
  type InstalledTool,
  type ToolArtifact,
  type ToolId,
  type ToolInstallRecord,
  type ToolManifest,
  type ToolSourceMode,
  type ToolSourceSetting,
  type ToolSourcesDocument,
} from "../../shared/toolbox.ts";

export class ToolboxError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ToolboxError";
    this.code = code;
  }
}

function fail(code: string, message: string): never {
  throw new ToolboxError(code, message);
}

function messageOf(error: unknown): string {
  if (error instanceof ToolboxError) return error.message;
  return errorMessage(error);
}

/* ================================ CRC32（ZIP 成员校验） ================================ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array, previous = 0): number {
  let c = (previous ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i += 1) c = (CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}

/* ================================ ZIP 中央目录解析与安全提取 ================================ */

type ZipEntry = {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDirectory: boolean;
};

async function readExact(fd: any, length: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await fd.read(buffer, filled, length - filled, position + filled);
    if (!bytesRead) fail("invalid_archive", "压缩包文件被截断。");
    filled += bytesRead;
  }
  return buffer;
}

function safeRelativeParts(name: string, label: string): string[] {
  if (!name || name.length > 300 || name.includes("\0") || name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    fail("invalid_archive", `${label} 路径无效。`);
  }
  const trimmed = name.endsWith("/") ? name.slice(0, -1) : name;
  const parts = trimmed.split("/");
  if (!parts.length) fail("invalid_archive", `${label} 路径无效。`);
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.length > 240 || /[\x00-\x1f<>:"|?*]/.test(part) || /[. ]$/.test(part)) {
      fail("invalid_archive", `${label} 路径无效。`);
    }
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) fail("invalid_archive", `${label} 路径无效。`);
  }
  return parts;
}

function safeDest(jobDir: string, relative: string): string {
  const parts = safeRelativeParts(relative, "解压目标");
  const base = resolve(jobDir);
  const full = resolve(base, ...parts);
  if (full === base || !full.startsWith(base + sep)) fail("invalid_archive", "解压目标越界。");
  return full;
}

const MAX_CENTRAL_DIRECTORY = 16 * 1024 * 1024;

async function readZipEntries(zipPath: string): Promise<ZipEntry[]> {
  const info = await lstat(zipPath);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 22) fail("invalid_archive", "压缩包文件损坏。");
  const archiveSize = info.size;
  const fd = await open(zipPath, "r");
  try {
    const tailLength = Math.min(archiveSize, 65557);
    const tail = await readExact(fd, tailLength, archiveSize - tailLength);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) fail("invalid_archive", "不是有效的 ZIP 压缩包。");
    const disk = tail.readUInt16LE(eocd + 4);
    const cdDisk = tail.readUInt16LE(eocd + 6);
    const diskEntries = tail.readUInt16LE(eocd + 8);
    const totalEntries = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (disk !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) fail("invalid_archive", "不支持分卷 ZIP 压缩包。");
    if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) fail("invalid_archive", "不支持 ZIP64 压缩包。");
    if (cdSize > MAX_CENTRAL_DIRECTORY || cdOffset + cdSize > archiveSize) fail("invalid_archive", "ZIP 中央目录无效。");
    const cd = await readExact(fd, cdSize, cdOffset);
    const entries: ZipEntry[] = [];
    let at = 0;
    for (let i = 0; i < totalEntries; i += 1) {
      if (at + 46 > cd.length || cd.readUInt32LE(at) !== 0x02014b50) fail("invalid_archive", "ZIP 中央目录项无效。");
      const flags = cd.readUInt16LE(at + 8);
      const method = cd.readUInt16LE(at + 10);
      const crc = cd.readUInt32LE(at + 16);
      const compressedSize = cd.readUInt32LE(at + 20);
      const uncompressedSize = cd.readUInt32LE(at + 24);
      const nameLen = cd.readUInt16LE(at + 28);
      const extraLen = cd.readUInt16LE(at + 30);
      const commentLen = cd.readUInt16LE(at + 32);
      const diskStart = cd.readUInt16LE(at + 34);
      const externalAttrs = cd.readUInt32LE(at + 38);
      const localHeaderOffset = cd.readUInt32LE(at + 42);
      if (at + 46 + nameLen + extraLen + commentLen > cd.length) fail("invalid_archive", "ZIP 中央目录被截断。");
      const nameBuf = cd.subarray(at + 46, at + 46 + nameLen);
      at += 46 + nameLen + extraLen + commentLen;
      if (diskStart !== 0) fail("invalid_archive", "不支持分卷 ZIP 压缩包。");
      if (flags & 0x1) fail("invalid_archive", "不支持加密的 ZIP 压缩包。");
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) fail("invalid_archive", "不支持 ZIP64 压缩包。");
      if (method !== 0 && method !== 8) fail("invalid_archive", "ZIP 使用了不支持的压缩方式。");
      const unixMode = (externalAttrs >>> 16) & 0xffff;
      if ((unixMode & 0o170000) === 0o120000) fail("invalid_archive", "ZIP 不允许包含符号链接。");
      const name = nameBuf.toString("utf8");
      if (name.includes("\0")) fail("invalid_archive", "ZIP 成员名称无效。");
      entries.push({
        name,
        method,
        flags,
        crc,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        isDirectory: name.endsWith("/"),
      });
    }
    return entries;
  } finally {
    await fd.close().catch(() => undefined);
  }
}

async function openZipEntryStream(zipPath: string, archiveSize: number, entry: ZipEntry): Promise<Readable> {
  if (entry.compressedSize === 0) return Readable.from([]);
  const fd = await open(zipPath, "r");
  let dataStart: number;
  try {
    const local = await readExact(fd, 30, entry.localHeaderOffset);
    if (local.readUInt32LE(0) !== 0x04034b50) fail("invalid_archive", "ZIP 本地文件头无效。");
    const nameLen = local.readUInt16LE(26);
    const extraLen = local.readUInt16LE(28);
    dataStart = entry.localHeaderOffset + 30 + nameLen + extraLen;
  } finally {
    await fd.close().catch(() => undefined);
  }
  const dataEnd = dataStart + entry.compressedSize - 1;
  if (dataEnd >= archiveSize) fail("invalid_archive", "ZIP 成员数据越界。");
  return createReadStream(zipPath, { start: dataStart, end: dataEnd });
}

type ExtractExpected = { bytes?: number; sha256?: string; label: string };

async function extractZipEntry(
  zipPath: string,
  archiveSize: number,
  entry: ZipEntry,
  destPath: string,
  maxBytes: number,
  expected: ExtractExpected,
  signal: AbortSignal,
): Promise<number> {
  await mkdir(dirname(destPath), { recursive: true });
  let bytes = 0;
  let crc = 0;
  const hash = createHash("sha256");
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > maxBytes) return callback(new ToolboxError("size_limit", "解压内容超过大小上限。"));
        crc = crc32(buf, crc);
        hash.update(buf);
        callback(null, buf);
      } catch (error) {
        callback(error as Error);
      }
    },
  });
  const source = await openZipEntryStream(zipPath, archiveSize, entry);
  const decoder = entry.method === 8 ? createInflateRaw() : new PassThrough();
  await pipeline(source, decoder, meter, createWriteStream(destPath, { flags: "wx", mode: 0o644 }), { signal });
  if (bytes !== entry.uncompressedSize) fail("invalid_archive", `解压大小与 ZIP 目录不符：${expected.label}`);
  if ((crc >>> 0) !== (entry.crc >>> 0)) fail("invalid_archive", `解压 CRC 校验失败：${expected.label}`);
  if (expected.bytes !== undefined && bytes !== expected.bytes) fail("checksum_mismatch", `文件大小与清单不符：${expected.label}`);
  if (expected.sha256) {
    if (hash.digest("hex") !== expected.sha256.toLowerCase()) fail("checksum_mismatch", `文件校验失败（SHA-256 不匹配）：${expected.label}`);
  }
  signal.throwIfAborted();
  return bytes;
}

async function extractZipArtifact(
  zipPath: string,
  jobDir: string,
  artifact: Extract<ToolArtifact, { kind: "zip" }>,
  signal: AbortSignal,
): Promise<{ files: number; bytes: number }> {
  const info = await lstat(zipPath);
  if (!info.isFile() || info.isSymbolicLink()) fail("invalid_archive", "压缩包文件无效。");
  const entries = await readZipEntries(zipPath);
  const seen = new Set<string>();
  let files = 0;
  let bytes = 0;

  if (artifact.extract === "all") {
    if (entries.length > artifact.maxFiles) fail("size_limit", "压缩包成员数量超过上限。");
    let total = 0;
    for (const entry of entries) {
      if (entry.isDirectory) safeRelativeParts(entry.name, "压缩包成员");
      else safeRelativeParts(entry.name, "压缩包成员");
      total += entry.uncompressedSize;
      if (total > artifact.maxExpandedBytes) fail("size_limit", "压缩包解压总量超过上限。");
    }
    for (const entry of entries) {
      signal.throwIfAborted();
      if (entry.isDirectory) {
        const destDir = safeDest(jobDir, entry.name);
        await mkdir(destDir, { recursive: true });
        continue;
      }
      const dest = safeDest(jobDir, entry.name);
      if (seen.has(dest)) fail("invalid_archive", "压缩包包含重复成员。");
      seen.add(dest);
      const size = await extractZipEntry(zipPath, info.size, entry, dest, Math.max(0, artifact.maxExpandedBytes - bytes), {
        label: entry.name.replace(/^.*\//, ""),
      }, signal);
      files += 1;
      bytes += size;
      if (files > artifact.maxFiles) fail("size_limit", "压缩包成员数量超过上限。");
    }
    signal.throwIfAborted();
    return { files, bytes };
  }

  if (artifact.extract.length > artifact.maxFiles) fail("size_limit", "提取文件数量超过上限。");
  const byName = new Map<string, ZipEntry>();
  for (const entry of entries) {
    if (byName.has(entry.name)) fail("invalid_archive", "压缩包包含重复成员。");
    byName.set(entry.name, entry);
  }
  let plannedBytes = 0;
  for (const spec of artifact.extract) {
    const entry = byName.get(spec.member);
    if (!entry || entry.isDirectory) fail("invalid_archive", `压缩包缺少清单列出的文件：${spec.member}`);
    plannedBytes += entry.uncompressedSize;
    if (plannedBytes > artifact.maxExpandedBytes) fail("size_limit", "压缩包解压总量超过上限。");
  }
  let remaining = artifact.maxExpandedBytes;
  for (const spec of artifact.extract) {
    signal.throwIfAborted();
    const entry = byName.get(spec.member)!;
    const dest = safeDest(jobDir, spec.as);
    if (seen.has(dest)) fail("invalid_archive", "解压目标重复。");
    seen.add(dest);
    const size = await extractZipEntry(zipPath, info.size, entry, dest, remaining, {
      bytes: spec.bytes ?? entry.uncompressedSize,
      sha256: spec.sha256,
      label: spec.as,
    }, signal);
    files += 1;
    bytes += size;
    remaining -= size;
  }
  return { files, bytes };
}

/* ================================ tar.gz 安全解压（常规文件 / 目录 / 内部相对符号链接） ================================ */

class TarByteReader {
  private readonly queue: Buffer[] = [];
  private queued = 0;
  private ended = false;
  private readonly iterator: AsyncIterator<unknown>;

  constructor(stream: Readable) {
    this.iterator = (stream as any)[Symbol.asyncIterator]();
  }

  /** 读取恰好 n 字节；流提前结束返回 null。 */
  async take(n: number): Promise<Buffer | null> {
    if (n === 0) return Buffer.alloc(0);
    while (this.queued < n && !this.ended) {
      const next = await this.iterator.next();
      if (next.done) {
        this.ended = true;
        break;
      }
      const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as any);
      if (buf.length > 0) {
        this.queue.push(buf);
        this.queued += buf.length;
      }
    }
    if (this.queued < n) return null;
    const first = this.queue[0];
    if (first.length >= n) {
      const out = first.subarray(0, n);
      if (first.length === n) this.queue.shift();
      else this.queue[0] = first.subarray(n);
      this.queued -= n;
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let offset = 0;
    while (offset < n) {
      const head = this.queue[0];
      const need = n - offset;
      if (head.length <= need) {
        head.copy(out, offset);
        offset += head.length;
        this.queue.shift();
        this.queued -= head.length;
      } else {
        head.copy(out, offset, 0, need);
        this.queue[0] = head.subarray(need);
        this.queued -= need;
        offset += need;
      }
    }
    return out;
  }

  async skip(n: number): Promise<void> {
    let remaining = n;
    while (remaining > 0) {
      const chunk = await this.take(Math.min(remaining, 64 * 1024));
      if (!chunk) fail("invalid_archive", "tar 归档被截断。");
      remaining -= chunk.length;
    }
  }
}

function tarFieldString(field: Buffer): string {
  const end = field.indexOf(0);
  return (end >= 0 ? field.subarray(0, end) : field).toString("utf8");
}

function parseTarNumber(field: Buffer): number | null {
  if (field.length > 0 && (field[0] & 0x80) !== 0) {
    if ((field[0] & 0x40) !== 0) return null; // 负数
    let value = field[0] & 0x3f;
    for (let i = 1; i < field.length; i += 1) {
      value = value * 256 + field[i];
      if (!Number.isSafeInteger(value)) return null;
    }
    return value;
  }
  const text = field.toString("latin1").replace(/\0.*$/, "").trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) return null;
  const value = Number.parseInt(text, 8);
  return Number.isSafeInteger(value) ? value : null;
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) fail("invalid_archive", "tar pax 扩展头无效。");
    const lenText = data.subarray(offset, space).toString("latin1");
    if (!/^[0-9]+$/.test(lenText)) fail("invalid_archive", "tar pax 扩展头无效。");
    const len = Number.parseInt(lenText, 10);
    if (!Number.isSafeInteger(len) || len <= space - offset + 1 || offset + len > data.length) fail("invalid_archive", "tar pax 扩展头无效。");
    const record = data.subarray(space + 1, offset + len).toString("utf8").replace(/\n$/, "");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    offset += len;
  }
  return out;
}

function tarEntryPath(raw: string, label: string): { rel: string; parts: string[] } {
  if (!raw || raw.includes("\0") || raw.includes("\\") || raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    fail("invalid_archive", `${label} 路径无效。`);
  }
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") fail("invalid_archive", `${label} 路径包含越界片段。`);
    parts.push(part);
  }
  if (!parts.length) return { rel: "", parts: [] };
  const rel = parts.join("/");
  safeRelativeParts(rel, label);
  return { rel, parts };
}

function tarSymlinkTarget(entryParts: string[], rawTarget: string, label: string): void {
  if (!rawTarget || rawTarget.includes("\0") || rawTarget.includes("\\") || rawTarget.startsWith("/") || /^[A-Za-z]:/.test(rawTarget)) {
    fail("invalid_archive", `${label} 符号链接目标无效。`);
  }
  const resolved = entryParts.slice(0, -1);
  for (const part of rawTarget.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!resolved.length) fail("invalid_archive", `${label} 符号链接目标越界。`);
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  if (!resolved.length) fail("invalid_archive", `${label} 符号链接目标无效。`);
  safeRelativeParts(resolved.join("/"), label);
}

async function extractTarGzipArtifact(
  tarPath: string,
  jobDir: string,
  artifact: Extract<ToolArtifact, { kind: "tar-gzip" }>,
  signal: AbortSignal,
): Promise<{ files: number; bytes: number }> {
  const info = await lstat(tarPath);
  if (!info.isFile() || info.isSymbolicLink()) fail("invalid_archive", "压缩包文件无效。");
  const source = createReadStream(tarPath);
  const gunzip = createGunzip();
  const onAbort = () => {
    source.destroy();
    gunzip.destroy();
  };
  if (signal.aborted) fail("cancelled", "已取消。");
  signal.addEventListener("abort", onAbort, { once: true });
  source.on("error", (error) => gunzip.destroy(error));
  source.pipe(gunzip);
  const reader = new TarByteReader(gunzip);
  const seen = new Set<string>();
  const symlinkPaths = new Set<string>();
  let pendingName: string | undefined;
  let pendingLink: string | undefined;
  let pendingPax: Record<string, string> = {};
  let files = 0;
  let bytes = 0;

  const skipPadding = async (size: number) => {
    const pad = (512 - (size % 512)) % 512;
    if (pad) await reader.skip(pad);
  };

  const readSmallData = async (size: number): Promise<Buffer> => {
    if (size > 1024 * 1024) fail("invalid_archive", "tar 扩展头过大。");
    const out = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const chunk = await reader.take(size - offset);
      if (!chunk) fail("invalid_archive", "tar 归档被截断。");
      chunk.copy(out, offset);
      offset += chunk.length;
    }
    await skipPadding(size);
    return out;
  };

  const checkAncestors = (parts: string[], label: string) => {
    for (let i = 1; i < parts.length; i += 1) {
      if (symlinkPaths.has(parts.slice(0, i).join("/"))) {
        fail("invalid_archive", `${label} 路径经过符号链接，拒绝写入。`);
      }
    }
  };

  try {
    for (;;) {
      signal.throwIfAborted();
      const header = await reader.take(512);
      if (!header) fail("invalid_archive", "tar 归档被截断或缺少结束块。");
      if (header.every((byte) => byte === 0)) break;
      const storedChecksum = parseTarNumber(header.subarray(148, 156));
      if (storedChecksum === null) fail("invalid_archive", "tar 文件头校验和无效。");
      let checksum = 0;
      for (let i = 0; i < 512; i += 1) checksum += i >= 148 && i < 156 ? 0x20 : header[i];
      if (checksum !== storedChecksum) fail("invalid_archive", "tar 文件头校验失败。");

      const type = String.fromCharCode(header[156] || 0x30);
      const mode = parseTarNumber(header.subarray(100, 108)) ?? 0o644;
      let size: number;
      if (pendingPax.size !== undefined) {
        if (!/^[0-9]+$/.test(pendingPax.size)) fail("invalid_archive", "tar pax 文件大小无效。");
        size = Number.parseInt(pendingPax.size, 10);
        if (!Number.isSafeInteger(size)) fail("invalid_archive", "tar pax 文件大小无效。");
      } else {
        const parsedSize = parseTarNumber(header.subarray(124, 136));
        if (parsedSize === null) fail("invalid_archive", "tar 文件大小无效。");
        size = parsedSize;
      }

      if (type === "L" || type === "K" || type === "x" || type === "g") {
        const data = await readSmallData(size);
        if (type === "L") pendingName = tarFieldString(data);
        else if (type === "K") pendingLink = tarFieldString(data);
        else if (type === "x") pendingPax = { ...pendingPax, ...parsePaxRecords(data) };
        continue;
      }

      const prefix = tarFieldString(header.subarray(345, 500));
      const rawName = pendingPax.path ?? pendingName ?? (prefix ? `${prefix}/${tarFieldString(header.subarray(0, 100))}` : tarFieldString(header.subarray(0, 100)));
      const rawLink = pendingPax.linkpath ?? pendingLink ?? tarFieldString(header.subarray(157, 257));
      pendingName = undefined;
      pendingLink = undefined;
      pendingPax = {};

      const { rel, parts } = tarEntryPath(rawName, "tar 成员");
      const label = rel || rawName || ".";
      if (type === "5") {
        if (rel) {
          checkAncestors(parts, label);
          const dest = safeDest(jobDir, rel);
          try {
            await mkdir(dest, { recursive: true });
          } catch {
            fail("invalid_archive", `无法创建目录：${label}`);
          }
        }
        if (size > 0) await readSmallData(size);
        continue;
      }
      if (type === "0" || type === "7") {
        if (!rel) fail("invalid_archive", "tar 成员路径为空。");
        checkAncestors(parts, label);
        if (files + 1 > artifact.maxFiles) fail("size_limit", "tar 归档文件数量超过上限。");
        if (bytes + size > artifact.maxExpandedBytes) fail("size_limit", "tar 归档解压总量超过上限。");
        const dest = safeDest(jobDir, rel);
        if (seen.has(rel)) fail("invalid_archive", "tar 归档包含重复成员。");
        const existing = await lstat(dest).catch(() => null);
        if (existing) fail("invalid_archive", "tar 归档包含重复成员。");
        seen.add(rel);
        await mkdir(dirname(dest), { recursive: true });
        const fileMode = (mode & 0o111) !== 0 ? 0o755 : 0o644;
        const handle = await open(dest, "wx", fileMode);
        try {
          let remaining = size;
          while (remaining > 0) {
            signal.throwIfAborted();
            const chunk = await reader.take(Math.min(remaining, 64 * 1024));
            if (!chunk) fail("invalid_archive", `tar 归档被截断：${label}`);
            let written = 0;
            while (written < chunk.length) {
              const res = await handle.write(chunk, written, chunk.length - written);
              written += res.bytesWritten;
            }
            remaining -= chunk.length;
          }
        } finally {
          await handle.close().catch(() => undefined);
        }
        await skipPadding(size);
        files += 1;
        bytes += size;
        continue;
      }
      if (type === "2") {
        if (!rel) fail("invalid_archive", "tar 符号链接路径为空。");
        checkAncestors(parts, label);
        tarSymlinkTarget(parts, rawLink, label);
        if (files + 1 > artifact.maxFiles) fail("size_limit", "tar 归档文件数量超过上限。");
        if (seen.has(rel)) fail("invalid_archive", "tar 归档包含重复成员。");
        const dest = safeDest(jobDir, rel);
        const existing = await lstat(dest).catch(() => null);
        if (existing) fail("invalid_archive", "tar 归档包含重复成员。");
        await mkdir(dirname(dest), { recursive: true });
        try {
          await symlink(rawLink, dest);
        } catch {
          fail("invalid_archive", `无法创建符号链接：${label}`);
        }
        seen.add(rel);
        symlinkPaths.add(rel);
        files += 1;
        if (size > 0) await readSmallData(size);
        continue;
      }
      fail("invalid_archive", `tar 归档包含不支持的条目类型：${type}`);
    }
    signal.throwIfAborted();
    return { files, bytes };
  } catch (error) {
    if (signal.aborted) fail("cancelled", "已取消。");
    if (error instanceof ToolboxError) throw error;
    fail("invalid_archive", "tar.gz 解压失败：" + messageOf(error));
  } finally {
    signal.removeEventListener("abort", onAbort);
    source.destroy();
    gunzip.destroy();
  }
}

/* ================================ 下载与提取单个产物 ================================ */

type Progress = (downloadedInArtifact: number, totalHint?: number) => void;

async function downloadArtifact(
  fetchImpl: typeof fetch,
  artifact: ToolArtifact,
  destPath: string,
  timeoutMs: number,
  signal: AbortSignal,
  progress: Progress,
): Promise<{ bytes: number }> {
  const timeout = AbortSignal.timeout(Math.max(1000, timeoutMs));
  const combined = AbortSignal.any([signal, timeout]);
  let response: Response;
  try {
    response = await fetchImpl(artifact.url, {
      method: "GET",
      redirect: "follow",
      signal: combined,
      headers: { "User-Agent": "whalelife-omni-toolbox/0.1" },
    });
  } catch (error) {
    if (signal.aborted) fail("cancelled", "已取消下载。");
    if (timeout.aborted) fail("timeout", "下载超时。");
    fail("download_failed", "下载失败：" + describeFetchError(error));
  }
  if (!response || !response.ok) {
    fail("download_failed", `下载失败（HTTP ${Number(response?.status ?? 0)}）`);
  }
  const declared = Number(response.headers?.get?.("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > 0 && declared > artifact.maxBytes) {
    fail("size_limit", "远程文件大小超过清单上限。");
  }
  const limit = artifact.bytes !== undefined ? Math.min(artifact.bytes, artifact.maxBytes) : artifact.maxBytes;
  let bytes = 0;
  const hash = createHash("sha256");
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > limit) {
          return callback(new ToolboxError("size_limit", artifact.bytes !== undefined ? "下载内容大小与清单不符。" : "下载内容超过大小上限。"));
        }
        hash.update(buf);
        progress(bytes, Number.isFinite(declared) && declared > 0 ? declared : undefined);
        callback(null, buf);
      } catch (error) {
        callback(error as Error);
      }
    },
  });
  await mkdir(dirname(destPath), { recursive: true });
  try {
    let source: Readable;
    const body: any = response.body;
    if (body && typeof body[Symbol.asyncIterator] === "function") source = Readable.from(body);
    else {
      const buf = Buffer.from(await response.arrayBuffer());
      source = Readable.from([buf]);
    }
    await pipeline(source, meter, createWriteStream(destPath, { flags: "wx", mode: 0o600 }), { signal: combined });
  } catch (error) {
    await rm(destPath, { force: true }).catch(() => undefined);
    if (signal.aborted) fail("cancelled", "已取消下载。");
    if (timeout.aborted) fail("timeout", "下载超时。");
    if (error instanceof ToolboxError) throw error;
    if (/aborted|abort/i.test(String((error as any)?.name ?? "") + " " + String((error as any)?.message ?? ""))) {
      fail("download_failed", "下载中断。");
    }
    fail("download_failed", "下载失败：" + messageOf(error));
  }
  if (signal.aborted) fail("cancelled", "已取消下载。");
  if (artifact.bytes !== undefined && bytes !== artifact.bytes) {
    fail("checksum_mismatch", "下载文件大小与清单不符。");
  }
  if (hash.digest("hex") !== artifact.sha256.toLowerCase()) {
    fail("checksum_mismatch", "压缩包校验失败（SHA-256 不匹配），已取消安装。");
  }
  return { bytes };
}

async function extractGzipArtifact(
  archivePath: string,
  jobDir: string,
  artifact: Extract<ToolArtifact, { kind: "gzip-file" }>,
  signal: AbortSignal,
): Promise<{ files: number; bytes: number }> {
  const dest = safeDest(jobDir, artifact.file);
  await mkdir(dirname(dest), { recursive: true });
  const maxBytes = artifact.expectedBytes !== undefined ? artifact.expectedBytes + 1024 : 512 * 1024 * 1024;
  let bytes = 0;
  const hash = createHash("sha256");
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > maxBytes) return callback(new ToolboxError("size_limit", "解压内容超过大小上限。"));
        hash.update(buf);
        callback(null, buf);
      } catch (error) {
        callback(error as Error);
      }
    },
  });
  await pipeline(createReadStream(archivePath), createGunzip(), meter, createWriteStream(dest, { flags: "wx", mode: 0o644 }), { signal });
  if (artifact.expectedBytes !== undefined && bytes !== artifact.expectedBytes) {
    fail("checksum_mismatch", `解压大小与清单不符：${artifact.file}`);
  }
  if (artifact.expectedSha256 && hash.digest("hex") !== artifact.expectedSha256.toLowerCase()) {
    fail("checksum_mismatch", `解压内容校验失败（SHA-256 不匹配）：${artifact.file}`);
  }
  signal.throwIfAborted();
  return { files: 1, bytes };
}

/* ================================ 可执行校验 ================================ */

type RunResult = { code: number | null; output: string; timedOut: boolean };

function runCommand(exe: string, args: string[], options: { signal: AbortSignal; timeoutMs: number }): Promise<RunResult> {
  return new Promise((resolveRun, rejectRun) => {
    let child: any;
    try {
      child = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, shell: false });
    } catch (error) {
      rejectRun(new ToolboxError("verify_failed", "无法启动校验命令：" + messageOf(error)));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let timedOut = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      fn();
    };
    const kill = () => {
      try { child.kill(); } catch { /* 忽略 */ }
    };
    const onAbort = () => {
      kill();
      finish(() => rejectRun(new ToolboxError("cancelled", "已取消。")));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, Math.max(1000, options.timeoutMs));
    timer.unref?.();
    if (options.signal.aborted) return onAbort();
    options.signal.addEventListener("abort", onAbort, { once: true });
    const collect = (chunk: Buffer) => {
      if (total >= 64 * 1024) return;
      const buf = Buffer.from(chunk);
      const room = 64 * 1024 - total;
      chunks.push(buf.length > room ? buf.subarray(0, room) : buf);
      total += Math.min(buf.length, room);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("error", (error: Error) => finish(() => rejectRun(new ToolboxError("verify_failed", "无法执行工具：" + error.message))));
    child.on("close", (code: number | null) => {
      finish(() => resolveRun({ code, output: Buffer.concat(chunks).toString("utf8"), timedOut }));
    });
  });
}

async function sha256File(path: string, signal: AbortSignal): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path, { signal })) {
    const buf = Buffer.from(chunk as Buffer);
    bytes += buf.length;
    hash.update(buf);
  }
  return { bytes, sha256: hash.digest("hex") };
}

/* ================================ 管理器 ================================ */

export type ToolPhase = "idle" | "downloading" | "extracting" | "verifying" | "installing" | "done" | "error" | "cancelled";

export type ToolState = {
  id: ToolId;
  name: string;
  supported: boolean;
  platform: string;
  version?: string;
  license?: string;
  source?: string;
  homepage?: string;
  notes?: string[];
  supportedPlatforms?: string[];
  downloadBytes?: number;
  executables?: string[];
  installed: boolean;
  installedVersion?: string;
  installedAt?: string;
  /** 下载区当前 URL：优先用户自定义 URL，其次固定清单预置 URL。 */
  downloadUrl?: string;
  /** 用户在工具管理里填写的本地路径（不下载直接调用）；与 sourceMode 联动。 */
  localPath?: string;
  localPathExists?: boolean;
  sourceMode: ToolSourceMode;
  installedSource?: "official" | "custom" | "local";
  busy: boolean;
  phase: ToolPhase;
  downloadedBytes: number;
  totalBytes: number;
  message: string;
  error?: { code: string; error: string };
};

type InternalState = {
  phase: ToolPhase;
  downloadedBytes: number;
  totalBytes: number;
  message: string;
  error?: { code: string; error: string };
};

type Job = { controller: AbortController; promise: Promise<void> };

export type ToolboxManagerOptions = {
  root?: string;
  platform?: string;
  arch?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  verify?: boolean;
  /** 测试注入清单；未提供的工具仍按当前平台从固定清单查找，传 null 表示该工具无清单。 */
  manifests?: Partial<Record<ToolId, ToolManifest | null>>;
};

function parseToolId(value: unknown): ToolId {
  if (typeof value !== "string" || !(TOOL_IDS as readonly string[]).includes(value)) {
    fail("invalid_input", "工具名称无效，只支持 ffmpeg / git。");
  }
  return value as ToolId;
}

/* ================================ 自定义工具辅助 ================================ */

export type CustomToolMetaInput = {
  id?: unknown;
  name?: unknown;
  version?: unknown;
  executable?: unknown;
  sha256?: unknown;
  archive?: unknown;
  license?: unknown;
  notes?: unknown;
  url?: unknown;
  filename?: unknown;
};

export type CustomToolState = {
  custom: true;
  id: string;
  name: string;
  version: string;
  platform: string;
  sourceType?: "upload" | "url";
  sourceUrl?: string;
  filename?: string;
  archive?: string;
  installed: boolean;
  installedVersion?: string;
  installedAt?: string;
  executable?: string;
  executables?: string[];
  sha256?: string;
  sizeBytes?: number;
  files?: number;
  notes?: string[];
  busy: boolean;
  phase: ToolPhase;
  downloadedBytes: number;
  totalBytes: number;
  message: string;
  error?: { code: string; error: string };
};

type CustomArchiveChoice = "auto" | CustomToolArchive;

type CustomSpec = {
  id: string;
  name: string;
  version: string;
  platform: string;
  arch: string;
  executable?: string;
  sha256?: string;
  archive: CustomArchiveChoice;
  license: string;
  notes: string[];
  sourceType: "upload" | "url";
  url?: string;
  filename?: string;
};

type CustomJob = { controller: AbortController; promise: Promise<void>; spec: CustomSpec };

type CustomSourceJob =
  | { type: "url"; url: string }
  | { type: "upload"; tempPath: string; downloadBytes: number; sha256: string };

function cleanCustomText(value: unknown, max = 80): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, max);
}

function normalizeCustomId(value: unknown): string {
  if (typeof value !== "string") fail("invalid_input", "自定义工具 ID 必须是字符串。");
  return value.trim();
}

function parseCustomSpec(input: CustomToolMetaInput, sourceType: "upload" | "url", platform: string, arch: string): CustomSpec {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("invalid_input", "自定义工具参数必须是对象。");
  const id = normalizeCustomId(input.id);
  if (!isCustomToolId(id)) fail("invalid_input", "工具 ID 无效：只能使用 1–32 位小写字母、数字、下划线和连字符，且不能为 custom。");
  const name = cleanCustomText(input.name, 80) || id;
  const versionRaw = cleanCustomText(input.version, 40) || "custom";
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/.test(versionRaw)) fail("invalid_input", "版本号无效：只能使用字母、数字和 . _ + -，且不能以符号开头。");
  let executable: string | undefined;
  if (input.executable !== undefined && input.executable !== null && String(input.executable).trim() !== "") {
    const raw = String(input.executable).trim();
    if (raw.endsWith("/") || raw.endsWith("\\")) fail("invalid_input", "可执行文件路径无效。");
    executable = safeRelativeParts(raw, "可执行文件").join("/");
  }
  const archiveRaw = cleanCustomText(input.archive, 10).toLowerCase() || "auto";
  if (!["auto", "raw", "zip", "gzip"].includes(archiveRaw)) fail("invalid_input", "包类型只支持 auto / raw / zip / gzip。");
  let sha256: string | undefined;
  const shaRaw = cleanCustomText(input.sha256, 80).toLowerCase();
  if (shaRaw) {
    if (!/^[a-f0-9]{64}$/.test(shaRaw)) fail("invalid_input", "SHA-256 必须是 64 位十六进制字符串。");
    sha256 = shaRaw;
  }
  const license = cleanCustomText(input.license, 80) || "自定义（用户提供）";
  const notes = Array.isArray(input.notes)
    ? input.notes.map((item) => cleanCustomText(item, 160)).filter(Boolean).slice(0, 6)
    : [];
  let url: string | undefined;
  let filename: string | undefined;
  if (sourceType === "url") {
    const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
    if (!rawUrl) fail("invalid_input", "请填写要获取工具的 URL。");
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      fail("invalid_input", "URL 格式无效。");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") fail("invalid_input", "URL 只支持 http/https。");
    if (rawUrl.length > 2000) fail("invalid_input", "URL 过长。");
    url = parsed.href;
  } else {
    const rawName = typeof input.filename === "string" ? input.filename.trim() : "";
    if (rawName) {
      const base = rawName.split(/[\\/]/).pop() ?? "";
      if (!base || base.length > 200 || /[\x00-\x1f\x7f]/.test(base) || base === "." || base === "..") fail("invalid_input", "上传文件名无效。");
      filename = base;
    }
  }
  return { id, name, version: versionRaw, platform, arch, executable, sha256, archive: archiveRaw as CustomArchiveChoice, license, notes, sourceType, url, filename };
}

function sourceBasename(spec: CustomSpec): string {
  if (spec.filename) return spec.filename;
  if (spec.url) {
    try {
      const name = decodeURIComponent(new URL(spec.url).pathname.split("/").filter(Boolean).pop() || "");
      return name;
    } catch { /* ignore */ }
  }
  return "";
}

function suggestedCustomExecutable(spec: CustomSpec, archive: CustomToolArchive): string | undefined {
  if (spec.executable) return spec.executable;
  const win = spec.platform === "win32";
  if (spec.id === "ffmpeg") return win ? "ffmpeg.exe" : "ffmpeg";
  if (spec.id === "git") return win ? "git.exe" : "git";
  if (archive === "zip") return undefined;
  let base = sourceBasename(spec);
  if (archive === "gzip" && /\.gz$/i.test(base)) base = base.slice(0, -3);
  const cleaned = base.replace(/[\x00-\x1f\x7f<>:"|?*\\/]/g, "_").replace(/[. ]+$/g, "").trim();
  if (cleaned && cleaned !== "." && cleaned !== ".." && cleaned.length <= 160) return cleaned;
  return win ? "tool.exe" : "tool";
}

function sniffArchiveKind(path: string): Promise<CustomToolArchive> {
  return (async () => {
    const fd = await open(path, "r");
    try {
      const buf = Buffer.alloc(8);
      let filled = 0;
      while (filled < 8) {
        const { bytesRead } = await fd.read(buf, filled, 8 - filled, filled);
        if (!bytesRead) break;
        filled += bytesRead;
      }
      if (filled >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return "gzip";
      if (filled >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06) || (buf[2] === 0x07 && buf[3] === 0x08))) return "zip";
      return "raw";
    } finally {
      await fd.close().catch(() => undefined);
    }
  })();
}

function pickZipExecutable(entries: ZipEntry[], spec: CustomSpec): string | undefined {
  if (spec.executable) return spec.executable;
  const files = entries.filter((entry) => !entry.isDirectory);
  const wanted = new Set([spec.id.toLowerCase(), `${spec.id.toLowerCase()}.exe`, `${customExecutableKey(spec.id)}.exe`]);
  const matches = files.filter((entry) => wanted.has(entry.name.split("/").pop()!.toLowerCase()));
  if (matches.length) {
    matches.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
    return matches[0].name;
  }
  if (files.length === 1) return files[0].name;
  return undefined;
}

async function downloadCustomFile(
  fetchImpl: typeof fetch,
  url: string,
  destPath: string,
  options: {
    timeoutMs: number;
    signal: AbortSignal;
    expectedSha256?: string;
    progress?: (bytes: number, totalHint?: number) => void;
  },
): Promise<{ bytes: number; sha256: string }> {
  const timeout = AbortSignal.timeout(Math.max(1000, options.timeoutMs));
  const combined = AbortSignal.any([options.signal, timeout]);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      signal: combined,
      headers: { "User-Agent": "whalelife-omni-toolbox/0.1" },
    });
  } catch (error) {
    if (options.signal.aborted) fail("cancelled", "已取消下载。");
    if (timeout.aborted) fail("timeout", "下载超时。");
    fail("download_failed", "下载失败：" + describeFetchError(error));
  }
  if (!response || !response.ok) fail("download_failed", `下载失败（HTTP ${Number(response?.status ?? 0)}）`);
  const declared = Number(response.headers?.get?.("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > CUSTOM_TOOL_MAX_BYTES) fail("size_limit", "远程文件超过 512 MiB 上限。");
  let bytes = 0;
  const hash = createHash("sha256");
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > CUSTOM_TOOL_MAX_BYTES) return callback(new ToolboxError("size_limit", "下载内容超过 512 MiB 上限。"));
        hash.update(buf);
        options.progress?.(bytes, Number.isFinite(declared) && declared > 0 ? declared : undefined);
        callback(null, buf);
      } catch (error) {
        callback(error as Error);
      }
    },
  });
  await mkdir(dirname(destPath), { recursive: true });
  try {
    const body: any = response.body;
    const source = body && typeof body[Symbol.asyncIterator] === "function" ? Readable.from(body) : Readable.from([Buffer.from(await response.arrayBuffer())]);
    await pipeline(source, meter, createWriteStream(destPath, { flags: "wx", mode: 0o600 }), { signal: combined });
  } catch (error) {
    await rm(destPath, { force: true }).catch(() => undefined);
    if (options.signal.aborted) fail("cancelled", "已取消下载。");
    if (timeout.aborted) fail("timeout", "下载超时。");
    if (error instanceof ToolboxError) throw error;
    fail("download_failed", "下载失败：" + messageOf(error));
  }
  if (options.signal.aborted) fail("cancelled", "已取消下载。");
  if (bytes === 0) fail("invalid_input", "下载的文件为空。");
  const sha256 = hash.digest("hex");
  if (options.expectedSha256 && sha256 !== options.expectedSha256.toLowerCase()) {
    fail("checksum_mismatch", "下载文件校验失败（SHA-256 与填写的校验值不匹配），已取消安装。");
  }
  return { bytes, sha256 };
}

export class ToolboxManager {
  readonly root: string;
  readonly platform: string;
  readonly arch: string;
  private readonly parentSignal: AbortSignal;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly verifyEnabled: boolean;
  private readonly manifestsOverride?: Partial<Record<ToolId, ToolManifest | null>>;
  private readonly states = new Map<ToolId, InternalState>();
  private readonly jobs = new Map<ToolId, Job>();
  private readonly customStates = new Map<string, InternalState>();
  private readonly customSpecs = new Map<string, CustomSpec>();
  private readonly customJobs = new Map<string, CustomJob>();
  private readonly customUploading = new Set<string>();
  private sources: ToolSourcesDocument = { schema: TOOL_SOURCES_SCHEMA, tools: {} };
  private closed = false;

  constructor(options: ToolboxManagerOptions = {}) {
    this.root = resolve(options.root ?? MANAGED_TOOLS_ROOT);
    this.sources = readToolSources(this.root);
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.parentSignal = options.signal ?? new AbortController().signal;
    this.fetchImpl = options.fetchImpl ?? ((input: any, init?: any) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
    this.verifyEnabled = options.verify !== false;
    this.manifestsOverride = options.manifests;
    for (const id of TOOL_IDS) this.states.set(id, { phase: "idle", downloadedBytes: 0, totalBytes: 0, message: "" });
  }

  private manifestOf(id: ToolId): ToolManifest | null {
    if (this.manifestsOverride && Object.prototype.hasOwnProperty.call(this.manifestsOverride, id)) {
      return this.manifestsOverride[id] ?? null;
    }
    return manifestFor(id, this.platform, this.arch);
  }

  private inspectOptions(manifest: ToolManifest | null): InspectOptions {
    return { root: this.root, manifest };
  }

  private installedOf(id: ToolId): InstalledTool | null {
    return inspectManagedTool(id, this.inspectOptions(this.manifestOf(id)));
  }

  private stateOf(id: ToolId): ToolState {
    const manifest = this.manifestOf(id);
    const officialInstalled = this.installedOf(id);
    const customInstalled = inspectCustomTool(id, this.customInspectOptions());
    const saved = this.sources.tools[id];
    const localActive = saved?.mode === "local" && Boolean(saved.localPath);
    const localPath = saved?.localPath;
    const localPathExists = localPath ? existsSync(localPath) : undefined;
    const installed = Boolean(officialInstalled || customInstalled || localActive);
    const installedSource: ToolState["installedSource"] = localActive ? "local" : customInstalled ? "custom" : officialInstalled ? "official" : undefined;
    const officialJob = this.jobs.get(id);
    const customJob = this.customJobs.get(id);
    const officialInternal = this.states.get(id)!;
    const customInternal = this.customStates.get(id);
    const job = customJob ?? officialJob;
    const internal = customJob
      ? customInternal!
      : officialJob
        ? officialInternal
        : officialInternal.phase !== "idle"
          ? officialInternal
          : customInternal ?? officialInternal;
    const presetUrl = manifest?.artifacts[0]?.url;
    const downloadUrl = saved?.downloadUrl || presetUrl || "";
    const sourceMode: ToolSourceMode = saved?.mode ?? "download";
    const notes = localActive
      ? [`已选择本地路径：${localPath}${localPathExists ? "" : "（当前未检测到该文件）"}`, ...(manifest?.notes ?? [])]
      : customInstalled
        ? [`已安装自定义下载版本 ${customInstalled.version}（${customInstalled.record.source.type === "url" ? customInstalled.record.source.url : "本地上传"}）`]
        : manifest?.notes;
    const executables = localActive
      ? [String(localPath).split(/[\\/]/).pop() || id]
      : customInstalled
        ? Object.keys(customInstalled.executables)
        : manifest ? Object.keys(manifest.executables) : undefined;
    return {
      id,
      name: TOOL_LABELS[id],
      supported: Boolean(manifest),
      platform: platformKey(this.platform, this.arch),
      ...(manifest ? {
        version: manifest.version,
        license: manifest.license,
        source: manifest.source,
        ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
        downloadBytes: manifestDownloadBytes(manifest),
      } : {
        supportedPlatforms: supportedPlatforms(id),
      }),
      ...(notes?.length ? { notes } : {}),
      ...(downloadUrl ? { downloadUrl } : {}),
      ...(localPath ? { localPath } : {}),
      ...(localPathExists !== undefined ? { localPathExists } : {}),
      sourceMode,
      ...(installedSource ? { installedSource } : {}),
      ...(executables ? { executables } : {}),
      installed,
      ...(localActive
        ? { installedVersion: "local" }
        : customInstalled
          ? { installedVersion: customInstalled.version, installedAt: customInstalled.installedAt }
          : officialInstalled
            ? { installedVersion: officialInstalled.version, installedAt: officialInstalled.installedAt }
            : {}),
      busy: Boolean(job),
      phase: internal.phase,
      downloadedBytes: internal.downloadedBytes,
      totalBytes: internal.totalBytes,
      message: internal.message,
      ...(internal.error ? { error: internal.error } : {}),
    };
  }

  private customInspectOptions(): InspectOptions {
    return { root: this.root, platform: this.platform, arch: this.arch };
  }

  private customStateOf(id: string, specOverride?: CustomSpec): CustomToolState {
    const installed: InstalledCustomTool | null = inspectCustomTool(id, this.customInspectOptions());
    const def = specOverride ?? this.customSpecs.get(id);
    const internal = this.customStates.get(id) ?? { phase: "idle" as ToolPhase, downloadedBytes: 0, totalBytes: 0, message: "" };
    const job = this.customJobs.get(id);
    const source = def
      ? (def.sourceType === "url" ? { type: "url" as const, ...(def.url ? { url: def.url } : {}) } : { type: "upload" as const, ...(def.filename ? { filename: def.filename } : {}) })
      : installed?.record.source;
    const archive = def ? (def.archive === "auto" ? installed?.record.archive : def.archive) : installed?.record.archive;
    const name = def?.name ?? installed?.name ?? id;
    const version = def?.version ?? installed?.version ?? "custom";
    return {
      custom: true,
      id,
      name,
      version,
      platform: platformKey(this.platform, this.arch),
      ...(source ? { sourceType: source.type } : {}),
      ...(source?.url ? { sourceUrl: source.url } : {}),
      ...(source?.filename ? { filename: source.filename } : {}),
      ...(archive ? { archive } : {}),
      installed: Boolean(installed),
      ...(installed ? {
        installedVersion: installed.version,
        installedAt: installed.installedAt,
        executable: installed.executable.file,
        executables: Object.keys(installed.executables),
        sha256: installed.record.sha256,
        sizeBytes: installed.record.totalBytes,
        files: installed.record.files,
      } : {
        ...(def?.executable ? { executable: def.executable } : {}),
        ...(def?.sha256 ? { sha256: def.sha256 } : {}),
      }),
      ...(def?.notes.length || installed?.record.notes?.length ? { notes: def?.notes.length ? def.notes : installed?.record.notes } : {}),
      busy: Boolean(job),
      phase: internal.phase,
      downloadedBytes: internal.downloadedBytes,
      totalBytes: internal.totalBytes,
      message: internal.message,
      ...(internal.error ? { error: internal.error } : {}),
    };
  }

  status(): { platform: string; tools: ToolState[]; custom: CustomToolState[] } {
    const customIds = new Set<string>();
    for (const installed of scanInstalledCustomTools(this.customInspectOptions())) {
      if (!(TOOL_IDS as readonly string[]).includes(installed.id)) customIds.add(installed.id);
    }
    for (const id of this.customStates.keys()) if (!(TOOL_IDS as readonly string[]).includes(id)) customIds.add(id);
    for (const id of this.customJobs.keys()) if (!(TOOL_IDS as readonly string[]).includes(id)) customIds.add(id);
    return {
      platform: platformKey(this.platform, this.arch),
      tools: TOOL_IDS.map((id) => this.stateOf(id)),
      custom: [...customIds].sort((a, b) => a.localeCompare(b)).map((id) => this.customStateOf(id)),
    };
  }

  isCustomBusy(idInput: unknown): boolean {
    try {
      const id = normalizeCustomId(idInput);
      return this.customJobs.has(id) || this.customUploading.has(id);
    } catch {
      return false;
    }
  }

  async init(): Promise<void> {
    if (this.closed) fail("stopped", "工具管理已停用。");
    await mkdir(this.root, { recursive: true });
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink()) fail("unsafe_storage", "工具安装目录异常（不能是符号链接）。");
  }

  private async persistSources(next: ToolSourcesDocument): Promise<void> {
    await this.init();
    await writeFile(toolSourcesPath(this.root), JSON.stringify(next, null, 2) + "\n", "utf8");
  }

  /** 保存用户为 FFmpeg / Git 选择的来源（下载 URL 或本地路径）。 */
  async setToolSource(tool: unknown, input: { mode?: unknown; downloadUrl?: unknown; localPath?: unknown } = {}): Promise<ToolState> {
    const id = parseToolId(tool);
    if (this.closed || this.parentSignal.aborted) fail("stopped", "工具管理已停用。");
    if (this.jobs.has(id) || this.customJobs.has(id) || this.customUploading.has(id)) fail("busy", "工具正在下载或安装中，暂不能切换来源。");
    const current = this.sources.tools[id];
    const modeInput = input.mode;
    let mode: ToolSourceMode | undefined;
    if (modeInput !== undefined) {
      if (modeInput !== "download" && modeInput !== "local") fail("invalid_input", "来源模式只支持 download / local。");
      mode = modeInput;
    }
    let localPath = current?.localPath;
    if (Object.prototype.hasOwnProperty.call(input, "localPath")) {
      const raw = input.localPath;
      if (raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "")) localPath = undefined;
      else {
        const cleaned = typeof raw === "string" ? raw.trim() : "";
        if (!cleaned || cleaned.length > 1000 || /[\x00-\x1f\x7f]/.test(cleaned)) {
          fail("invalid_input", "本地路径无效（不能为空、含控制字符，最长 1000 字符）。");
        }
        localPath = cleaned;
      }
    }
    let downloadUrl = current?.downloadUrl;
    if (Object.prototype.hasOwnProperty.call(input, "downloadUrl")) {
      const raw = input.downloadUrl;
      if (raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "")) downloadUrl = undefined;
      else {
        const text = typeof raw === "string" ? raw.trim() : "";
        let parsed: URL;
        try {
          parsed = new URL(text);
        } catch {
          fail("invalid_input", "下载 URL 格式无效。");
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") fail("invalid_input", "下载 URL 只支持 http/https。");
        if (text.length > 2000) fail("invalid_input", "下载 URL 过长。");
        downloadUrl = text;
      }
    }
    const nextMode: ToolSourceMode = mode ?? current?.mode ?? "download";
    if (nextMode === "local" && !localPath) fail("invalid_input", "使用本地路径前请填写可执行文件路径。");
    const setting: ToolSourceSetting = {
      mode: nextMode,
      ...(downloadUrl ? { downloadUrl } : {}),
      ...(localPath ? { localPath } : {}),
      updatedAt: new Date().toISOString(),
    };
    const nextDoc: ToolSourcesDocument = { schema: TOOL_SOURCES_SCHEMA, tools: { ...this.sources.tools, [id]: setting } };
    await this.persistSources(nextDoc);
    this.sources = nextDoc;
    return this.stateOf(id);
  }

  /**
   * 页面按钮入口：工具可走预置固定清单/自定义下载 URL（下载安装），也可单独调用 setToolSource 选择本地路径。
   * URL 等于固定清单里的预置地址时仍使用官方固定清单（完整大小/SHA/版本校验）；自定义 URL 则走自定义安装管线。
   */
  async installTool(tool: unknown, options: { url?: unknown; sha256?: unknown } = {}): Promise<{ started: boolean; state: ToolState }> {
    const id = parseToolId(tool);
    if (this.closed || this.parentSignal.aborted) fail("stopped", "工具管理已停用。");
    if (this.jobs.has(id) || this.customJobs.has(id) || this.customUploading.has(id)) return { started: false, state: this.stateOf(id) };
    const rawUrl = typeof options.url === "string" ? options.url.trim() : "";
    const sha = typeof options.sha256 === "string" ? options.sha256.trim().toLowerCase() : "";
    if (sha && !/^[a-f0-9]{64}$/.test(sha)) fail("invalid_input", "SHA-256 必须是 64 位十六进制字符串。");
    const manifest = this.manifestOf(id);
    const saved = this.sources.tools[id];
    const url = rawUrl || saved?.downloadUrl || manifest?.artifacts[0]?.url || "";
    if (url) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        fail("invalid_input", "下载 URL 格式无效。");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") fail("invalid_input", "下载 URL 只支持 http/https。");
      if (url.length > 2000) fail("invalid_input", "下载 URL 过长。");
    }
    if (!url && !manifest) {
      fail("unsupported_platform", `${TOOL_LABELS[id]} 在当前平台（${platformKey(this.platform, this.arch)}）暂无固定下载资源；请在工具管理填写自定义下载 URL 或使用本地路径。`);
    }
    const useOfficial = manifest !== null && (!url || manifest.artifacts.some((artifact) => artifact.url === url));
    if (useOfficial) {
      const existingOfficial = this.jobs.get(id);
      if (existingOfficial) return { started: false, state: this.stateOf(id) };
      const setting: ToolSourceSetting = {
        mode: "download",
        ...(saved?.localPath ? { localPath: saved.localPath } : {}),
        updatedAt: new Date().toISOString(),
      };
      const nextDoc: ToolSourcesDocument = { schema: TOOL_SOURCES_SCHEMA, tools: { ...this.sources.tools, [id]: setting } };
      await this.persistSources(nextDoc);
      this.sources = nextDoc;
      return this.install(id);
    }
    if (!url) fail("invalid_input", "请填写下载 URL。");
    const setting: ToolSourceSetting = {
      mode: "download",
      downloadUrl: url,
      ...(saved?.localPath ? { localPath: saved.localPath } : {}),
      updatedAt: new Date().toISOString(),
    };
    const nextDoc: ToolSourcesDocument = { schema: TOOL_SOURCES_SCHEMA, tools: { ...this.sources.tools, [id]: setting } };
    await this.persistSources(nextDoc);
    this.sources = nextDoc;
    const customName = id === "ffmpeg" ? "FFmpeg（自定义下载）" : id === "git" ? "Git（自定义下载）" : id;
    const result = this.installCustomUrl({
      id,
      name: customName,
      version: "custom",
      url,
      archive: "auto",
      ...(sha ? { sha256: sha } : {}),
    });
    return { started: result.started, state: this.stateOf(id) };
  }

  install(tool: unknown): { started: boolean; state: ToolState } {
    const id = parseToolId(tool);
    if (this.closed || this.parentSignal.aborted) fail("stopped", "工具管理已停用。");
    const existing = this.jobs.get(id) || this.customJobs.get(id);
    if (existing) return { started: false, state: this.stateOf(id) };
    const manifest = this.manifestOf(id);
    if (!manifest) {
      fail("unsupported_platform", `${TOOL_LABELS[id]} 在当前平台（${platformKey(this.platform, this.arch)}）暂无固定下载资源；请在工具管理填写自定义下载 URL 或使用本地路径，或在对应功能设置中填写本机工具路径。`);
    }
    const controller = new AbortController();
    const jobSignal = AbortSignal.any([this.parentSignal, controller.signal]);
    const internal: InternalState = {
      phase: "downloading",
      downloadedBytes: 0,
      totalBytes: manifestDownloadBytes(manifest),
      message: "正在下载…",
    };
    this.states.set(id, internal);
    const entry: Job = { controller, promise: Promise.resolve() };
    const running = this.runInstall(id, manifest, jobSignal, controller)
      .catch(() => undefined)
      .finally(() => {
        if (this.jobs.get(id) === entry) this.jobs.delete(id);
      });
    entry.promise = running;
    this.jobs.set(id, entry);
    return { started: true, state: this.stateOf(id) };
  }

  cancel(tool: unknown): ToolState {
    const id = parseToolId(tool);
    this.jobs.get(id)?.controller.abort();
    this.customJobs.get(id)?.controller.abort();
    return this.stateOf(id);
  }

  async wait(tool: unknown): Promise<ToolState> {
    const id = parseToolId(tool);
    await Promise.allSettled([this.jobs.get(id)?.promise, this.customJobs.get(id)?.promise].filter(Boolean));
    return this.stateOf(id);
  }

  async remove(tool: unknown): Promise<{ removed: boolean; state: ToolState }> {
    const id = parseToolId(tool);
    if (this.jobs.has(id) || this.customJobs.has(id) || this.customUploading.has(id)) fail("busy", "工具正在下载或安装中，无法删除。");
    let removed = false;
    const manifest = this.manifestOf(id);
    if (manifest) {
      const dir = toolInstallDir(manifest, this.root);
      const info = await lstat(dir).catch(() => null);
      if (info) {
        if (!info.isDirectory() || info.isSymbolicLink()) fail("unsafe_storage", "安装目录异常，拒绝删除。");
        const installed = inspectManagedTool(id, this.inspectOptions(manifest));
        if (!installed) fail("unsafe_storage", "安装记录异常或与清单不符，拒绝自动删除，请人工检查插件 data/tools 目录。");
        await rm(dir, { recursive: true, force: true });
        removed = true;
      }
    }
    // 也移除自定义下载/上传安装的同 id 版本（ffmpeg / git 可作为内置工具的自定义版本）。
    const customRemoved = await this.removeCustom(id);
    if (customRemoved.removed) removed = true;
    // 若当前选择的是本地路径，则清除该选择并回到下载模式。
    const saved = this.sources.tools[id];
    if (saved && (saved.mode === "local" || saved.localPath)) {
      const setting: ToolSourceSetting = {
        mode: "download",
        ...(saved.downloadUrl ? { downloadUrl: saved.downloadUrl } : {}),
        updatedAt: new Date().toISOString(),
      };
      const nextDoc: ToolSourcesDocument = { schema: TOOL_SOURCES_SCHEMA, tools: { ...this.sources.tools, [id]: setting } };
      await this.persistSources(nextDoc);
      this.sources = nextDoc;
      removed = true;
    }
    const internal = this.states.get(id)!;
    internal.phase = "idle";
    internal.downloadedBytes = 0;
    internal.totalBytes = 0;
    internal.message = "";
    delete internal.error;
    return { removed, state: this.stateOf(id) };
  }

  /* ================================ 自定义工具安装 / 管理 ================================ */

  installCustomUrl(input: CustomToolMetaInput): { started: boolean; state: CustomToolState } {
    if (this.closed || this.parentSignal.aborted) fail("stopped", "工具管理已停用。");
    const spec = parseCustomSpec(input, "url", this.platform, this.arch);
    if (this.customJobs.has(spec.id) || this.customUploading.has(spec.id)) fail("busy", "该自定义工具正在上传或安装中。");
    const controller = new AbortController();
    const jobSignal = AbortSignal.any([this.parentSignal, controller.signal]);
    const internal: InternalState = { phase: "downloading", downloadedBytes: 0, totalBytes: 0, message: "正在下载…" };
    this.customSpecs.set(spec.id, spec);
    this.customStates.set(spec.id, internal);
    const entry: CustomJob = { controller, promise: Promise.resolve(), spec };
    const running = this.runCustomJob(spec, { type: "url", url: spec.url! }, jobSignal, internal, controller)
      .catch(() => undefined)
      .finally(() => {
        if (this.customJobs.get(spec.id) === entry) this.customJobs.delete(spec.id);
      });
    entry.promise = running;
    this.customJobs.set(spec.id, entry);
    return { started: true, state: this.customStateOf(spec.id, spec) };
  }

  async uploadCustom(
    input: CustomToolMetaInput,
    stream: AsyncIterable<Uint8Array | Buffer | string>,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ started: boolean; state: CustomToolState }> {
    if (this.closed || this.parentSignal.aborted) fail("stopped", "工具管理已停用。");
    const spec = parseCustomSpec(input, "upload", this.platform, this.arch);
    if (this.customJobs.has(spec.id) || this.customUploading.has(spec.id)) fail("busy", "该自定义工具正在上传或安装中。");
    if (!stream || typeof (stream as any)[Symbol.asyncIterator] !== "function") fail("invalid_input", "缺少上传文件内容。");
    this.customUploading.add(spec.id);
    let tempPath = "";
    try {
      const workRoot = join(this.root, ".tmp");
      await this.init();
      await mkdir(workRoot, { recursive: true });
      const workInfo = await lstat(workRoot);
      if (!workInfo.isDirectory() || workInfo.isSymbolicLink()) fail("unsafe_storage", "临时目录异常（不能是符号链接）。");
      tempPath = join(workRoot, `custom-upload-${spec.id}-${randomUUID()}.part`);
      const uploadSignal = options.signal ? AbortSignal.any([this.parentSignal, options.signal]) : this.parentSignal;
      if (uploadSignal.aborted) fail("cancelled", "上传已取消。");
      const written = await this.writeUploaded(stream, tempPath, uploadSignal);
      if (spec.sha256 && written.sha256 !== spec.sha256) fail("checksum_mismatch", "上传文件校验失败（SHA-256 与填写的校验值不匹配）。");
      const controller = new AbortController();
      const jobSignal = AbortSignal.any([this.parentSignal, controller.signal]);
      const internal: InternalState = { phase: "extracting", downloadedBytes: written.bytes, totalBytes: written.bytes, message: "已上传，正在解压并校验…" };
      this.customSpecs.set(spec.id, spec);
      this.customStates.set(spec.id, internal);
      const source: CustomSourceJob = { type: "upload", tempPath, downloadBytes: written.bytes, sha256: written.sha256 };
      tempPath = "";
      const entry: CustomJob = { controller, promise: Promise.resolve(), spec };
      const running = this.runCustomJob(spec, source, jobSignal, internal, controller)
        .catch(() => undefined)
        .finally(() => {
          if (this.customJobs.get(spec.id) === entry) this.customJobs.delete(spec.id);
        });
      entry.promise = running;
      this.customJobs.set(spec.id, entry);
      return { started: true, state: this.customStateOf(spec.id, spec) };
    } catch (error) {
      if (tempPath) await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      this.customUploading.delete(spec.id);
    }
  }

  cancelCustom(idInput: unknown): CustomToolState {
    const id = normalizeCustomId(idInput);
    if (!isCustomToolId(id)) fail("invalid_input", "自定义工具 ID 无效。");
    this.customJobs.get(id)?.controller.abort();
    return this.customStateOf(id);
  }

  async waitCustom(idInput: unknown): Promise<CustomToolState> {
    const id = normalizeCustomId(idInput);
    if (!isCustomToolId(id)) fail("invalid_input", "自定义工具 ID 无效。");
    await this.customJobs.get(id)?.promise;
    return this.customStateOf(id);
  }

  async removeCustom(idInput: unknown): Promise<{ removed: boolean; state: CustomToolState }> {
    const id = normalizeCustomId(idInput);
    if (!isCustomToolId(id)) fail("invalid_input", "自定义工具 ID 无效。");
    if (this.customJobs.has(id) || this.customUploading.has(id)) fail("busy", "该自定义工具正在上传或安装中，无法删除。");
    const customBase = join(resolve(this.root), CUSTOM_TOOLS_DIRNAME, id);
    let removed = false;
    try {
      const entries = await readdir(customBase, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const full = join(customBase, entry.name);
        const info = await lstat(full).catch(() => null);
        if (!info || !info.isDirectory() || info.isSymbolicLink()) fail("unsafe_storage", "自定义工具安装目录异常，拒绝删除。");
        await rm(full, { recursive: true, force: true });
        removed = true;
      }
      if (removed) await rmdir(customBase).catch(() => undefined);
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
    }
    this.customStates.delete(id);
    this.customSpecs.delete(id);
    return { removed, state: this.customStateOf(id) };
  }

  private async writeUploaded(stream: AsyncIterable<Uint8Array | Buffer | string>, destPath: string, signal: AbortSignal): Promise<{ bytes: number; sha256: string }> {
    const hash = createHash("sha256");
    let bytes = 0;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        try {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buf.length;
          if (bytes > CUSTOM_TOOL_MAX_BYTES) return callback(new ToolboxError("size_limit", "上传文件超过 512 MiB 上限。"));
          hash.update(buf);
          callback(null, buf);
        } catch (error) {
          callback(error as Error);
        }
      },
    });
    try {
      await pipeline(Readable.from(stream as any), meter, createWriteStream(destPath, { flags: "wx", mode: 0o600 }), { signal });
    } catch (error) {
      await rm(destPath, { force: true }).catch(() => undefined);
      if (signal.aborted || (error as any)?.name === "AbortError") fail("cancelled", "上传已取消。");
      if (error instanceof ToolboxError) throw error;
      fail("upload_failed", "上传失败：" + messageOf(error));
    }
    if (bytes === 0) {
      await rm(destPath, { force: true }).catch(() => undefined);
      fail("invalid_input", "上传文件为空。");
    }
    return { bytes, sha256: hash.digest("hex") };
  }

  private async runCustomJob(
    spec: CustomSpec,
    source: CustomSourceJob,
    signal: AbortSignal,
    internal: InternalState,
    controller: AbortController,
  ): Promise<void> {
    const workRoot = join(this.root, ".tmp");
    const jobDir = join(workRoot, `custom-${spec.id}-${randomUUID()}`);
    let moved = false;
    let tempSourcePath = source.type === "upload" ? source.tempPath : "";
    try {
      await this.init();
      if (signal.aborted) fail("cancelled", "已取消。");
      await mkdir(workRoot, { recursive: true });
      const workInfo = await lstat(workRoot);
      if (!workInfo.isDirectory() || workInfo.isSymbolicLink()) fail("unsafe_storage", "临时目录异常（不能是符号链接）。");
      await mkdir(jobDir, { recursive: false });
      const downloadPath = join(jobDir, "download.part");
      let downloadedBytes = 0;
      let downloadSha = "";

      if (source.type === "url") {
        internal.phase = "downloading";
        internal.message = "正在下载…";
        internal.downloadedBytes = 0;
        internal.totalBytes = 0;
        const result = await downloadCustomFile(this.fetchImpl, source.url, downloadPath, {
          timeoutMs: this.timeoutMs,
          signal,
          expectedSha256: spec.sha256,
          progress: (downloaded, hint) => {
            internal.downloadedBytes = downloaded;
            if (hint) internal.totalBytes = hint;
          },
        });
        downloadedBytes = result.bytes;
        downloadSha = result.sha256;
        internal.downloadedBytes = downloadedBytes;
        internal.totalBytes = downloadedBytes;
      } else {
        if (signal.aborted) fail("cancelled", "已取消。");
        const info = await lstat(source.tempPath).catch(() => null);
        if (!info || !info.isFile() || info.isSymbolicLink()) fail("invalid_input", "上传的临时文件异常。");
        if (info.size < 1) fail("invalid_input", "上传文件为空。");
        if (info.size > CUSTOM_TOOL_MAX_BYTES) fail("size_limit", "上传文件超过 512 MiB 上限。");
        await rename(source.tempPath, downloadPath);
        tempSourcePath = "";
        downloadedBytes = source.downloadBytes;
        downloadSha = source.sha256;
        internal.phase = "extracting";
        internal.message = "正在解压并校验…";
        internal.downloadedBytes = downloadedBytes;
        internal.totalBytes = downloadedBytes;
      }
      signal.throwIfAborted();
      internal.phase = "extracting";
      internal.message = "正在解压并校验…";

      const kind: CustomToolArchive = spec.archive === "auto" ? await sniffArchiveKind(downloadPath) : spec.archive;
      let executableRel = "";
      let files = 0;
      let extractedBytes = 0;
      if (kind === "raw") {
        const chosen = suggestedCustomExecutable(spec, "raw");
        if (!chosen) fail("invalid_input", "无法确定可执行文件名，请填写「可执行文件路径」。");
        executableRel = safeRelativeParts(chosen, "可执行文件").join("/");
        const dest = safeDest(jobDir, executableRel);
        await mkdir(dirname(dest), { recursive: true });
        await rename(downloadPath, dest);
        files = 1;
        extractedBytes = downloadedBytes;
      } else if (kind === "gzip") {
        const chosen = suggestedCustomExecutable(spec, "gzip");
        if (!chosen) fail("invalid_input", "无法确定解压后的可执行文件名，请填写「可执行文件路径」。");
        executableRel = safeRelativeParts(chosen, "可执行文件").join("/");
        const artifact: Extract<ToolArtifact, { kind: "gzip-file" }> = {
          kind: "gzip-file", url: "", sha256: "", maxBytes: CUSTOM_TOOL_MAX_BYTES, file: executableRel,
        };
        const result = await extractGzipArtifact(downloadPath, jobDir, artifact, signal);
        await rm(downloadPath, { force: true }).catch(() => undefined);
        files = result.files;
        extractedBytes = result.bytes;
      } else {
        const entries = await readZipEntries(downloadPath);
        const chosen = pickZipExecutable(entries, spec);
        if (!chosen) fail("invalid_input", "ZIP 内未找到唯一可执行文件，请填写「可执行文件路径」（压缩包内相对路径，如 bin/ffmpeg）。");
        executableRel = safeRelativeParts(chosen, "可执行文件").join("/");
        const artifact: Extract<ToolArtifact, { kind: "zip" }> = {
          kind: "zip", url: "", sha256: "", maxBytes: CUSTOM_TOOL_MAX_BYTES,
          maxExpandedBytes: CUSTOM_TOOL_MAX_EXPANDED_BYTES, maxFiles: CUSTOM_TOOL_MAX_FILES, extract: "all",
        };
        const result = await extractZipArtifact(downloadPath, jobDir, artifact, signal);
        await rm(downloadPath, { force: true }).catch(() => undefined);
        files = result.files;
        extractedBytes = result.bytes;
      }
      signal.throwIfAborted();
      const execAbs = safeDest(jobDir, executableRel);
      const execInfo = await lstat(execAbs).catch(() => null);
      if (!execInfo || !execInfo.isFile() || execInfo.isSymbolicLink()) fail("verify_failed", `缺少可执行文件：${executableRel}`);
      if (execInfo.size <= 0) fail("verify_failed", `可执行文件为空：${executableRel}`);

      internal.phase = "verifying";
      internal.message = "正在校验可执行文件…";
      if (this.platform !== "win32") await chmod(execAbs, 0o755).catch(() => undefined);
      const execDigest = await sha256File(execAbs, signal);
      const execKey = customExecutableKey(spec.id);
      const executables: Record<string, { file: string; bytes: number; sha256: string }> = {
        [execKey]: { file: executableRel, bytes: execDigest.bytes, sha256: execDigest.sha256 },
      };
      if (spec.id === "ffmpeg") {
        const suffix = executableRel.toLowerCase().endsWith(".exe") ? ".exe" : "";
        const slash = executableRel.lastIndexOf("/");
        const probeRel = (slash >= 0 ? executableRel.slice(0, slash + 1) : "") + "ffprobe" + suffix;
        const probeAbs = safeDest(jobDir, probeRel);
        const probeInfo = await lstat(probeAbs).catch(() => null);
        if (probeInfo && probeInfo.isFile() && !probeInfo.isSymbolicLink() && probeInfo.size > 0) {
          const probeDigest = await sha256File(probeAbs, signal);
          executables.ffprobe = { file: probeRel, bytes: probeDigest.bytes, sha256: probeDigest.sha256 };
        }
      }

      const sourceRecord: CustomToolSource = source.type === "url"
        ? { type: "url", url: spec.url! }
        : { type: "upload", ...(spec.filename ? { filename: spec.filename } : {}) };
      const record: CustomToolInstallRecord = {
        schema: CUSTOM_TOOL_RECORD_SCHEMA,
        kind: "custom",
        id: spec.id,
        name: spec.name,
        version: spec.version,
        platform: this.platform,
        arch: this.arch,
        installedAt: new Date().toISOString(),
        source: sourceRecord,
        archive: kind,
        executable: executableRel,
        executables,
        sha256: downloadSha,
        downloadBytes: downloadedBytes,
        files,
        totalBytes: extractedBytes,
        license: spec.license,
        ...(spec.notes.length ? { notes: spec.notes } : {}),
      };
      await writeFile(join(jobDir, TOOL_RECORD_NAME), JSON.stringify(record, null, 2) + "\n", "utf8");

      internal.phase = "installing";
      internal.message = "正在安装…";
      const target = customToolInstallDir(spec.id, spec.version, this.platform, this.arch, this.root);
      const parent = dirname(target);
      await mkdir(parent, { recursive: true });
      const parentInfo = await lstat(parent);
      if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) fail("unsafe_storage", "自定义工具安装目录异常。");
      const existing = await lstat(target).catch(() => null);
      if (existing) {
        if (!existing.isDirectory() || existing.isSymbolicLink()) fail("unsafe_storage", "目标安装路径异常，拒绝覆盖。");
        await rm(target, { recursive: true, force: true });
      }
      await rename(jobDir, target);
      moved = true;
      // 只保留刚安装的版本，移除同一自定义工具的旧版本目录。
      try {
        const targetName = target.split(/[\\/]/).pop();
        for (const entry of await readdir(parent, { withFileTypes: true })) {
          if (entry.name === targetName || !entry.isDirectory() || entry.isSymbolicLink()) continue;
          await rm(join(parent, entry.name), { recursive: true, force: true }).catch(() => undefined);
        }
      } catch { /* 忽略旧版本清理失败 */ }

      internal.phase = "done";
      internal.downloadedBytes = downloadedBytes;
      internal.totalBytes = downloadedBytes;
      internal.message = "已安装并通过校验。";
      delete internal.error;
    } catch (error) {
      const wasCancelled = controller.signal.aborted || signal.aborted || this.closed || (error instanceof Error && error.name === "AbortError");
      const safe = error instanceof ToolboxError ? { code: error.code, error: error.message } : { code: "install_failed", error: messageOf(error) };
      if (wasCancelled || safe.code === "cancelled") {
        internal.phase = "cancelled";
        internal.message = "已取消。";
        delete internal.error;
      } else {
        internal.phase = "error";
        internal.message = "安装失败。";
        internal.error = safe;
      }
      internal.downloadedBytes = 0;
    } finally {
      if (!moved) await rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
      if (tempSourcePath) await rm(tempSourcePath, { force: true }).catch(() => undefined);
      await rmdir(workRoot).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const jobs = [...this.jobs.values()];
    const customJobs = [...this.customJobs.values()];
    for (const job of jobs) job.controller.abort();
    for (const job of customJobs) job.controller.abort();
    await Promise.allSettled([...jobs.map((job) => job.promise), ...customJobs.map((job) => job.promise)]);
  }

  private async runInstall(id: ToolId, manifest: ToolManifest, signal: AbortSignal, controller: AbortController): Promise<void> {
    const internal = this.states.get(id)!;
    const workRoot = join(this.root, ".tmp");
    const jobDir = join(workRoot, `${id}-${randomUUID()}`);
    let moved = false;
    try {
      await this.init();
      if (signal.aborted) fail("cancelled", "已取消。");
      await mkdir(workRoot, { recursive: true });
      const workInfo = await lstat(workRoot);
      if (!workInfo.isDirectory() || workInfo.isSymbolicLink()) fail("unsafe_storage", "临时目录异常（不能是符号链接）。");
      await mkdir(jobDir, { recursive: false });

      const plannedTotal = manifestDownloadBytes(manifest);
      let downloadedBase = 0;
      let files = 0;
      let totalBytes = 0;

      for (const [index, artifact] of manifest.artifacts.entries()) {
        signal.throwIfAborted();
        internal.phase = "downloading";
        internal.message = manifest.artifacts.length > 1 ? `正在下载（${index + 1}/${manifest.artifacts.length}）…` : "正在下载…";
        const tempFile = join(jobDir, `download-${index}.part`);
        const result = await downloadArtifact(this.fetchImpl, artifact, tempFile, this.timeoutMs, signal, (bytes, hint) => {
          internal.downloadedBytes = downloadedBase + bytes;
          if (plannedTotal <= 0 && hint) internal.totalBytes = downloadedBase + hint;
        });
        downloadedBase += result.bytes;
        internal.downloadedBytes = downloadedBase;

        if (artifact.kind === "raw-file") {
          const dest = safeDest(jobDir, artifact.file);
          await mkdir(dirname(dest), { recursive: true });
          await rename(tempFile, dest);
          files += 1;
          totalBytes += result.bytes;
        } else if (artifact.kind === "gzip-file") {
          internal.phase = "extracting";
          internal.message = "正在解压并校验…";
          const extracted = await extractGzipArtifact(tempFile, jobDir, artifact, signal);
          await rm(tempFile, { force: true });
          files += extracted.files;
          totalBytes += extracted.bytes;
        } else if (artifact.kind === "tar-gzip") {
          internal.phase = "extracting";
          internal.message = "正在解压并校验…";
          const extracted = await extractTarGzipArtifact(tempFile, jobDir, artifact, signal);
          await rm(tempFile, { force: true });
          files += extracted.files;
          totalBytes += extracted.bytes;
        } else {
          internal.phase = "extracting";
          internal.message = "正在解压并校验…";
          const extracted = await extractZipArtifact(tempFile, jobDir, artifact, signal);
          await rm(tempFile, { force: true });
          files += extracted.files;
          totalBytes += extracted.bytes;
        }
      }

      signal.throwIfAborted();
      internal.phase = "verifying";
      internal.message = "正在校验可执行文件…";
      const recordedExecutables: Record<string, { file: string; bytes: number }> = {};
      const executablePaths: Array<{ name: string; path: string; spec: { file: string; bytes?: number; sha256?: string } }> = [];
      for (const [name, spec] of Object.entries(manifest.executables)) {
        const full = safeDest(jobDir, spec.file);
        const info = await lstat(full).catch(() => null);
        if (!info || !info.isFile() || info.isSymbolicLink()) fail("verify_failed", `缺少可执行文件：${spec.file}`);
        const digest = await sha256File(full, signal);
        if (spec.bytes !== undefined && digest.bytes !== spec.bytes) fail("verify_failed", `可执行文件大小与清单不符：${spec.file}`);
        if (spec.sha256 && digest.sha256.toLowerCase() !== spec.sha256.toLowerCase()) {
          fail("checksum_mismatch", `可执行文件校验失败（SHA-256 不匹配）：${spec.file}`);
        }
        recordedExecutables[name] = { file: spec.file, bytes: digest.bytes };
        executablePaths.push({ name, path: full, spec });
      }
      if (!Object.keys(recordedExecutables).length) fail("verify_failed", "清单未定义任何可执行文件。");

      if (process.platform !== "win32") {
        for (const item of executablePaths) await chmod(item.path, 0o755).catch(() => undefined);
      }
      if (this.verifyEnabled && manifest.verify) {
        const first = executablePaths[0];
        const result = await runCommand(first.path, manifest.verify.args, { signal, timeoutMs: manifest.verify.timeoutMs ?? 20000 });
        if (result.timedOut) fail("verify_failed", "工具版本校验超时。");
        if (result.code !== 0) fail("verify_failed", `工具版本校验失败（退出码 ${result.code}）。`);
        if (!new RegExp(manifest.verify.pattern, "m").test(result.output)) {
          fail("verify_failed", `工具输出与清单版本不匹配（期望 ${manifest.version}）。`);
        }
      }

      const record: ToolInstallRecord = {
        schema: TOOL_RECORD_SCHEMA,
        id,
        version: manifest.version,
        platform: manifest.platform,
        arch: manifest.arch,
        installedAt: new Date().toISOString(),
        artifacts: manifest.artifacts.map((artifact) => ({
          url: artifact.url,
          sha256: artifact.sha256,
          bytes: artifact.bytes ?? 0,
        })),
        executables: recordedExecutables,
        files,
        totalBytes,
      };
      await writeFile(join(jobDir, TOOL_RECORD_NAME), JSON.stringify(record, null, 2) + "\n", "utf8");

      internal.phase = "installing";
      internal.message = "正在安装…";
      const target = toolInstallDir(manifest, this.root);
      await mkdir(dirname(target), { recursive: true });
      const parentInfo = await lstat(dirname(target));
      if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) fail("unsafe_storage", "安装父目录异常。");
      const existing = await lstat(target).catch(() => null);
      if (existing) {
        if (!existing.isDirectory() || existing.isSymbolicLink()) fail("unsafe_storage", "目标安装路径异常，拒绝覆盖。");
        await rm(target, { recursive: true, force: true });
      }
      await rename(jobDir, target);
      moved = true;

      internal.phase = "done";
      internal.downloadedBytes = internal.totalBytes > 0 ? internal.totalBytes : downloadedBase;
      internal.totalBytes = internal.downloadedBytes;
      internal.message = "已安装并通过校验。";
      delete internal.error;
    } catch (error) {
      const wasCancelled = controller.signal.aborted || signal.aborted || this.closed || error instanceof Error && error.name === "AbortError";
      const safe = error instanceof ToolboxError ? { code: error.code, error: error.message } : { code: "install_failed", error: messageOf(error) };
      if (wasCancelled) {
        internal.phase = "cancelled";
        internal.message = "已取消。";
        delete internal.error;
      } else {
        internal.phase = "error";
        internal.message = "安装失败。";
        internal.error = safe.code === "cancelled" ? { code: "cancelled", error: "已取消。" } : safe;
        if (safe.code === "cancelled") {
          internal.phase = "cancelled";
          internal.message = "已取消。";
          delete internal.error;
        }
      }
      internal.downloadedBytes = 0;
    } finally {
      if (!moved) await rm(jobDir, { recursive: true, force: true }).catch(() => undefined);
      // 并发安装另一个工具时 .tmp 非空，失败可忽略；空目录会被正常清理。
      await rmdir(workRoot).catch(() => undefined);
    }
  }
}
