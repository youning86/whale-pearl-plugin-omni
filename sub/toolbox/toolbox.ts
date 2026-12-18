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
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { PassThrough, Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createInflateRaw } from "node:zlib";
import { describeFetchError, errorMessage } from "../../shared/http.ts";
import {
  inspectManagedTool,
  MANAGED_TOOLS_ROOT,
  manifestDownloadBytes,
  manifestFor,
  platformKey,
  supportedPlatforms,
  TOOL_IDS,
  TOOL_LABELS,
  TOOL_RECORD_NAME,
  TOOL_RECORD_SCHEMA,
  toolInstallDir,
  type InspectOptions,
  type InstalledTool,
  type ToolArtifact,
  type ToolId,
  type ToolInstallRecord,
  type ToolManifest,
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
  private closed = false;

  constructor(options: ToolboxManagerOptions = {}) {
    this.root = resolve(options.root ?? MANAGED_TOOLS_ROOT);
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
    const installed = this.installedOf(id);
    const internal = this.states.get(id)!;
    const job = this.jobs.get(id);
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
        ...(manifest.notes ? { notes: manifest.notes } : {}),
        downloadBytes: manifestDownloadBytes(manifest),
        executables: Object.keys(manifest.executables),
      } : {
        supportedPlatforms: supportedPlatforms(id),
      }),
      installed: Boolean(installed),
      ...(installed ? { installedVersion: installed.version, installedAt: installed.installedAt } : {}),
      busy: Boolean(job),
      phase: internal.phase,
      downloadedBytes: internal.downloadedBytes,
      totalBytes: internal.totalBytes,
      message: internal.message,
      ...(internal.error ? { error: internal.error } : {}),
    };
  }

  status(): { platform: string; tools: ToolState[] } {
    return {
      platform: platformKey(this.platform, this.arch),
      tools: TOOL_IDS.map((id) => this.stateOf(id)),
    };
  }

  async init(): Promise<void> {
    if (this.closed) fail("stopped", "工具管理已停用。");
    await mkdir(this.root, { recursive: true });
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink()) fail("unsafe_storage", "工具安装目录异常（不能是符号链接）。");
  }

  install(tool: unknown): { started: boolean; state: ToolState } {
    const id = parseToolId(tool);
    if (this.closed || this.parentSignal.aborted) fail("stopped", "工具管理已停用。");
    const existing = this.jobs.get(id);
    if (existing) return { started: false, state: this.stateOf(id) };
    const manifest = this.manifestOf(id);
    if (!manifest) {
      fail("unsupported_platform", `${TOOL_LABELS[id]} 在当前平台（${platformKey(this.platform, this.arch)}）暂无固定下载资源；可使用内置/系统实现或在对应功能设置中填写本机工具路径。`);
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
    return this.stateOf(id);
  }

  async wait(tool: unknown): Promise<ToolState> {
    const id = parseToolId(tool);
    await this.jobs.get(id)?.promise;
    return this.stateOf(id);
  }

  async remove(tool: unknown): Promise<{ removed: boolean; state: ToolState }> {
    const id = parseToolId(tool);
    if (this.jobs.has(id)) fail("busy", "工具正在下载或安装中，无法删除。");
    const manifest = this.manifestOf(id);
    if (!manifest) {
      const removedNothing = this.stateOf(id);
      return { removed: false, state: removedNothing };
    }
    const dir = toolInstallDir(manifest, this.root);
    const info = await lstat(dir).catch(() => null);
    if (!info) {
      const state = this.stateOf(id);
      return { removed: false, state };
    }
    if (!info.isDirectory() || info.isSymbolicLink()) fail("unsafe_storage", "安装目录异常，拒绝删除。");
    const installed = inspectManagedTool(id, this.inspectOptions(manifest));
    if (!installed) fail("unsafe_storage", "安装记录异常或与清单不符，拒绝自动删除，请人工检查插件 data/tools 目录。");
    await rm(dir, { recursive: true, force: true });
    const internal = this.states.get(id)!;
    internal.phase = "idle";
    internal.downloadedBytes = 0;
    internal.totalBytes = 0;
    internal.message = "";
    delete internal.error;
    return { removed: true, state: this.stateOf(id) };
  }

  async close(): Promise<void> {
    this.closed = true;
    const jobs = [...this.jobs.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled(jobs.map((job) => job.promise));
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
