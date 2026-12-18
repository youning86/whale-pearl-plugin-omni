/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 短期媒体引用存储（会话绑定、TTL、单文件/总量配额、并发限制）：
 * 来源插件通过父插件 omni 服务的 offerMedia 把原始字节交入，取得不透明引用 mediaRef；
 * 模型/调用方只传 mediaRef，不直接传路径、URL 或 base64。过期、释放、停用或应用新设置后引用失效。
 */
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const MEDIA_ROOT = resolve(fileURLToPath(new URL("../data/media/", import.meta.url)));
export const MEDIA_REF_PATTERN = /^omni_[a-f0-9]{48}$/;
const OWN_FILE = /^omni_[a-f0-9]{48}\.media$/;

export type MediaInfo = { mime: string; bytes: number; filename?: string };
export type MediaOfferResult = { mediaRef: string; expiresAt: string; info: MediaInfo };
export type MediaStoreConfig = {
  ttlSeconds: number;
  maxMediaBytes: number;
  maxTotalBytes: number;
  maxRefsPerSession?: number;
  maxRefsGlobal?: number;
  maxConcurrent?: number;
};

export class MediaStoreError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MediaStoreError";
    this.code = code;
  }
}

function fail(code: string, message: string): never {
  throw new MediaStoreError(code, message);
}

function checkSession(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\x00-\x1f\x7f]/.test(value)) {
    fail("invalid_session", "需要固定的有效会话 ID。");
  }
  return value.trim();
}

function checkRef(value: unknown): string {
  if (typeof value !== "string" || !MEDIA_REF_PATTERN.test(value)) {
    fail("media_unavailable", "媒体引用无效、已过期或不属于本会话。");
  }
  return value;
}

function cleanMime(value: unknown): string {
  if (value === undefined || value === null || value === "") return "application/octet-stream";
  if (typeof value !== "string" || value.length > 120 || /[\x00-\x20\x7f]/.test(value) || !/^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(value)) {
    fail("invalid_input", "媒体 MIME 类型无效。");
  }
  return value.toLowerCase();
}

function cleanFilename(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > 200 || /[\x00-\x1f\x7f\\/]/.test(value)) {
    fail("invalid_input", "媒体文件名无效（不能包含路径分隔符或控制字符）。");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") fail("invalid_input", "媒体文件名无效。");
  return trimmed;
}

type Entry = {
  ref: string;
  session: string;
  path: string;
  size: number;
  expires: number;
  info: MediaInfo;
  pins: number;
  removed: boolean;
};

export type MediaStoreOptions = {
  root?: string;
  config: MediaStoreConfig;
  now?: () => number;
  sweepIntervalMs?: number;
};

export class MediaStore {
  readonly root: string;
  config: MediaStoreConfig;
  private readonly now: () => number;
  private readonly sweepIntervalMs: number;
  private entries = new Map<string, Entry>();
  private reservedBytes = 0;
  private reservedCount = 0;
  private reservedBySession = new Map<string, number>();
  private activeOps = 0;
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;

  constructor(options: MediaStoreOptions) {
    this.root = resolve(options.root ?? MEDIA_ROOT);
    this.config = { ...options.config };
    this.now = options.now ?? Date.now;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 30000;
  }

  configure(config: MediaStoreConfig): void {
    this.config = { ...this.config, ...config };
  }

  private async checkRoot(): Promise<void> {
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink()) fail("unsafe_storage", "媒体临时目录异常（不能是符号链接）。");
    const normalize = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
    if (normalize(await realpath(this.root)) !== normalize(this.root)) fail("unsafe_storage", "媒体临时目录解析异常。");
  }

  private async removeFile(path: string): Promise<void> {
    await this.checkRoot();
    const base = path.split(/[\\/]/).pop() ?? "";
    if (dirname(resolve(path)) !== resolve(this.root) || !OWN_FILE.test(base)) {
      fail("unsafe_storage", "拒绝清理媒体临时目录之外的文件。");
    }
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) fail("unsafe_storage", "拒绝操作异常临时文件。");
      await unlink(path);
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await this.checkRoot();
    // 只清理本插件确切命名的遗留暂存文件，未知文件保持不动。
    for (const name of await readdir(this.root)) {
      if (OWN_FILE.test(name)) await this.removeFile(join(this.root, name)).catch(() => undefined);
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.sweep().catch(() => undefined); }, this.sweepIntervalMs);
    this.timer.unref?.();
  }

  private summaryOfEntries() {
    let bytes = 0;
    for (const entry of this.entries.values()) bytes += entry.size;
    return { items: this.entries.size, bytes };
  }

  summary() {
    return this.summaryOfEntries();
  }

  private checkActive(signal?: AbortSignal): void {
    if (this.stopped) fail("stopped", "媒体服务已停用。");
    if (signal?.aborted) fail("cancelled", "已取消。");
  }

  private async operation<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.checkActive(signal);
    const limit = Math.max(1, this.config.maxConcurrent ?? 2);
    if (this.activeOps >= limit) fail("busy", "媒体处理繁忙，请稍后重试。");
    this.activeOps += 1;
    try {
      return await fn();
    } finally {
      this.activeOps -= 1;
    }
  }

  private publicInfo(entry: Entry): MediaInfo {
    return { ...entry.info };
  }

  private publicOffer(entry: Entry): MediaOfferResult {
    return { mediaRef: entry.ref, expiresAt: new Date(entry.expires).toISOString(), info: this.publicInfo(entry) };
  }

  async offer(
    sessionInput: unknown,
    input: { base64?: unknown; mime?: unknown; filename?: unknown },
    options: { signal?: AbortSignal } = {},
  ): Promise<MediaOfferResult> {
    const session = checkSession(sessionInput);
    const mime = cleanMime(input?.mime);
    const filename = cleanFilename(input?.filename);
    const rawBase64 = typeof input?.base64 === "string" ? input.base64 : "";
    if (!rawBase64) fail("invalid_encoding", "媒体必须提供非空的标准 base64 内容。");
    const maxBytes = Math.max(1, Math.floor(this.config.maxMediaBytes));
    if (rawBase64.length > Math.ceil(maxBytes / 3) * 4) fail("media_size", "媒体字节超过单文件容量限制。");
    if (rawBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(rawBase64)) {
      fail("invalid_encoding", "媒体必须使用标准 base64 编码。");
    }
    // 校验未使用的填充位必须为 0（拒绝非规范但可被宽松解码器接受的 base64）。
    const padding = rawBase64.endsWith("==") ? 2 : rawBase64.endsWith("=") ? 1 : 0;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    if (padding && alphabet.indexOf(rawBase64[rawBase64.length - padding - 1]) % (padding === 2 ? 16 : 4) !== 0) {
      fail("invalid_encoding", "媒体必须使用标准 base64 编码。");
    }
    const bytes = Buffer.from(rawBase64, "base64");
    if (!bytes.length) fail("media_size", "媒体字节为空。");
    if (bytes.length > maxBytes) fail("media_size", "媒体字节超过单文件容量限制。");
    return await this.operation(async () => {
      this.checkActive(options.signal);
      // 先清理已过期引用，避免过期条目在定时清理前继续占用配额。
      await this.sweep();
      this.checkActive(options.signal);
      const used = this.summaryOfEntries();
      const own = [...this.entries.values()].filter((entry) => entry.session === session).length;
      if (used.bytes + this.reservedBytes + bytes.length > this.config.maxTotalBytes) {
        fail("quota", "媒体临时容量已满，请释放旧引用或等待过期。");
      }
      if (used.items + this.reservedCount >= (this.config.maxRefsGlobal ?? 64)) fail("quota", "媒体引用数量已达上限，请释放旧引用或等待过期。");
      if (own + (this.reservedBySession.get(session) ?? 0) >= (this.config.maxRefsPerSession ?? 16)) {
        fail("quota", "当前会话的媒体引用数量已达上限，请释放旧引用。");
      }
      this.reservedBytes += bytes.length;
      this.reservedCount += 1;
      this.reservedBySession.set(session, (this.reservedBySession.get(session) ?? 0) + 1);
      const ref = "omni_" + randomBytes(24).toString("hex");
      const path = join(this.root, `${ref}.media`);
      let retained = false;
      try {
        await this.checkRoot();
        this.checkActive(options.signal);
        await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
        this.checkActive(options.signal);
        const info: MediaInfo = { mime, bytes: bytes.length, ...(filename ? { filename } : {}) };
        const expires = this.now() + Math.max(1, Math.floor(this.config.ttlSeconds)) * 1000;
        const entry: Entry = { ref, session, path, size: bytes.length, expires, info, pins: 0, removed: false };
        this.entries.set(ref, entry);
        retained = true;
        return this.publicOffer(entry);
      } finally {
        this.reservedBytes -= bytes.length;
        this.reservedCount -= 1;
        const remaining = (this.reservedBySession.get(session) ?? 1) - 1;
        if (remaining > 0) this.reservedBySession.set(session, remaining);
        else this.reservedBySession.delete(session);
        if (!retained) await this.removeFile(path).catch(() => undefined);
      }
    }, options.signal);
  }

  private lookup(sessionInput: unknown, refInput: unknown): Entry {
    const session = checkSession(sessionInput);
    const ref = checkRef(refInput);
    const entry = this.entries.get(ref);
    if (this.stopped || !entry || entry.session !== session || entry.removed || entry.expires <= this.now()) {
      fail("media_unavailable", "媒体引用无效、已过期或不属于本会话。");
    }
    return entry;
  }

  describe(sessionInput: unknown, refInput: unknown): MediaOfferResult {
    const entry = this.lookup(sessionInput, refInput);
    return this.publicOffer(entry);
  }

  async use<T>(
    sessionInput: unknown,
    refInput: unknown,
    fn: (path: string, info: MediaInfo) => Promise<T>,
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    return await this.operation(async () => {
      this.checkActive(options.signal);
      const entry = this.lookup(sessionInput, refInput);
      entry.pins += 1;
      try {
        await this.checkRoot();
        this.checkActive(options.signal);
        const info = await lstat(entry.path);
        if (!info.isFile() || info.isSymbolicLink() || info.size !== entry.size) fail("unsafe_storage", "临时媒体文件已改变。");
        const result = await fn(entry.path, this.publicInfo(entry));
        this.checkActive(options.signal);
        this.lookup(sessionInput, refInput);
        return result;
      } finally {
        entry.pins -= 1;
        if (entry.removed && entry.pins === 0) {
          await this.removeFile(entry.path).catch(() => undefined);
          if (this.entries.get(entry.ref) === entry) this.entries.delete(entry.ref);
        }
      }
    }, options.signal);
  }

  async read(
    sessionInput: unknown,
    refInput: unknown,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ mediaRef: string; info: MediaInfo; bytes: Buffer }> {
    const result = await this.use(sessionInput, refInput, async (path, info) => {
      const bytes = await readFile(path, options.signal ? { signal: options.signal } : undefined);
      return { mediaRef: String(refInput), info, bytes };
    }, options);
    return result;
  }

  async release(sessionInput: unknown, refInput: unknown): Promise<{ released: true }> {
    const entry = this.lookup(sessionInput, refInput);
    entry.removed = true;
    if (entry.pins === 0) {
      await this.removeFile(entry.path);
      if (this.entries.get(entry.ref) === entry) this.entries.delete(entry.ref);
    }
    return { released: true };
  }

  async sweep(): Promise<void> {
    const now = this.now();
    for (const entry of [...this.entries.values()]) {
      if (entry.expires <= now || entry.removed || this.stopped) {
        entry.removed = true;
        if (entry.pins === 0) {
          await this.removeFile(entry.path).catch(() => undefined);
          if (this.entries.get(entry.ref) === entry) this.entries.delete(entry.ref);
        }
      }
    }
  }

  /** 应用新设置时调用：立即让所有旧引用失效，不再被 pin 的条目连同文件一起清理。 */
  async clear(): Promise<void> {
    for (const entry of [...this.entries.values()]) {
      entry.removed = true;
      if (entry.pins === 0) {
        await this.removeFile(entry.path).catch(() => undefined);
        if (this.entries.get(entry.ref) === entry) this.entries.delete(entry.ref);
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.clear();
  }
}
