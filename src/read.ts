/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 读：读图、视频、PDF 和文本；支持原生多模态图片块（主模型直接看）与远程 OpenAI 兼容模型两种模式。 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { detailOf, describeFetchError, errorMessage, isRecord, normalizeBaseUrl } from "../shared/http.ts";
import { transcribeRemoteAudio, type AsrConfig } from "../shared/asr.ts";
import { wavInfo } from "../shared/audio.ts";
import { resolveFfmpegExecutable } from "../shared/toolbox.ts";
import type { Settings } from "./config.ts";
import {
  extractVideoVisuals,
  parseFfmpegDuration,
  runBinary,
  validateCrop,
  type BinaryResult,
  type Crop,
  type VideoFrameMeta,
  type VideoVisualResult,
} from "./video.ts";

export { parseFfmpegDuration };

export type ReadKind = "image" | "video" | "pdf" | "text";

export type ReadSource = {
  bytes: Uint8Array;
  filename: string;
  localPath?: string;
};

export type ReadOptions = {
  workspaceRoot: string;
  signal?: AbortSignal;
  fetch?: (url: string, init?: any) => Promise<any>;
  /** true 时图片/视频不调用远程 readModel，而是把原生图片与文字资料交还调用方（主模型直接看）。 */
  native?: boolean;
};

export type ReadImage = {
  mime: string;
  base64: string;
  width?: number;
  height?: number;
  bytes?: number;
  detail?: "auto" | "low" | "high";
};

export type NativeReadPayload = {
  question?: string;
  text?: string;
  transcript?: string;
  images: ReadImage[];
  meta: Record<string, unknown>;
};

type FetchLike = (url: string, init?: any) => Promise<any>;

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const VIDEO_EXT = new Set([".mp4", ".webm", ".mov", ".m4v", ".mkv", ".avi", ".flv"]);
const TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".json", ".jsonc", ".yaml", ".yml", ".toml", ".xml", ".html", ".htm", ".css", ".scss",
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".go", ".rs",
  ".rb", ".php", ".sh", ".bash", ".ps1", ".bat", ".cmd", ".sql", ".csv", ".tsv", ".ini", ".cfg", ".conf", ".log", ".svg",
]);

function aborted(signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted);
}

export function sniffImageMime(bytes: Uint8Array, filename = ""): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && Buffer.from(bytes.subarray(0, 6)).toString("latin1").startsWith("GIF8")) return "image/gif";
  if (bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString("latin1") === "RIFF" && Buffer.from(bytes.subarray(8, 12)).toString("latin1") === "WEBP") return "image/webp";
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  const ext = extname(filename).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".bmp") return "image/bmp";
  return null;
}

export function guessReadKind(filename: string, bytes: Uint8Array): ReadKind {
  const ext = extname(filename).toLowerCase();
  if (bytes.length >= 5 && Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-") return "pdf";
  if (IMAGE_EXT.has(ext) || sniffImageMime(bytes, filename)) return "image";
  if (VIDEO_EXT.has(ext)) return "video";
  if (ext === ".pdf") return "pdf";
  if (TEXT_EXT.has(ext)) return "text";
  if (bytes.length >= 12 && Buffer.from(bytes.subarray(4, 8)).toString("latin1") === "ftyp") return "video";
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "video";
  // 没有扩展名/魔数：无法判断具体媒体类型时按文本处理（二进制内容会在 text 分支被拒绝）。
  return "text";
}

export async function loadReadSource(
  input: { path?: unknown; url?: unknown; base64?: unknown; filename?: unknown },
  options: { workspaceRoot: string; maxBytes: number; signal?: AbortSignal; fetch?: FetchLike },
): Promise<ReadSource> {
  const signal = options.signal;
  const workspaceRoot = resolve(options.workspaceRoot);
  const base64 = typeof input.base64 === "string" ? input.base64.trim() : "";
  if (base64) {
    const clean = base64.startsWith("data:") ? base64.slice(base64.indexOf(",") + 1) : base64;
    const bytes = new Uint8Array(Buffer.from(clean.replace(/\s+/g, ""), "base64"));
    if (!bytes.length) throw new Error("base64 内容为空");
    if (bytes.length > options.maxBytes) throw new Error(`内容 ${bytes.length} 字节，超过读取上限 ${options.maxBytes} 字节`);
    const filename = typeof input.filename === "string" && input.filename.trim() && !/[\x00-\x1f\x7f]/.test(input.filename) ? input.filename.trim().slice(0, 200) : "input.bin";
    return { bytes, filename };
  }
  const url = typeof input.url === "string" ? input.url.trim() : "";
  if (url) {
    if (!/^https?:\/\//i.test(url)) throw new Error("url 只支持 http/https");
    const fetchImpl: FetchLike = options.fetch ?? ((target, init) => fetch(target, init));
    const timeout = AbortSignal.timeout(120000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: any;
    try {
      response = await fetchImpl(url, { signal: combined, redirect: "follow" });
    } catch (error) {
      throw new Error("下载失败：" + describeFetchError(error));
    }
    if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`);
    const length = Number(response.headers?.get?.("content-length") ?? NaN);
    if (Number.isFinite(length) && length > options.maxBytes) throw new Error(`远程文件 ${length} 字节，超过读取上限 ${options.maxBytes} 字节`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > options.maxBytes) throw new Error(`下载内容 ${bytes.length} 字节，超过读取上限 ${options.maxBytes} 字节`);
    const name = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() || "download");
    return { bytes, filename: name };
  }
  const rawPath = typeof input.path === "string" ? input.path.trim() : "";
  if (!rawPath) throw new Error("缺少 path、url 或 base64");
  if (rawPath.includes("\0")) throw new Error("路径非法");
  const full = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceRoot, rawPath);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(full, { signal }));
  } catch (error) {
    throw new Error(`读取文件失败（${full}）：${errorMessage(error)}`);
  }
  if (bytes.length > options.maxBytes) throw new Error(`文件 ${bytes.length} 字节，超过读取上限 ${options.maxBytes} 字节`);
  return { bytes, filename: full.split(/[\\/]/).pop() || "file", localPath: full };
}

/* ================================ PDF ================================ */

function decodePdfBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return Buffer.from(bytes).toString("latin1");
  }
}

function parsePdfLiteral(content: string, start: number): { bytes: Uint8Array; next: number } {
  const out: number[] = [];
  let depth = 1;
  let index = start;
  while (index < content.length && depth > 0) {
    const ch = content[index++];
    if (ch === "\\") {
      const next = content[index++];
      if (next === undefined) break;
      if (next === "n") out.push(10);
      else if (next === "r") out.push(13);
      else if (next === "t") out.push(9);
      else if (next === "b") out.push(8);
      else if (next === "f") out.push(12);
      else if (next === "(" || next === ")" || next === "\\") out.push(next.charCodeAt(0));
      else if (next === "\r") { if (content[index] === "\n") index += 1; }
      else if (next === "\n") { /* 续行 */ }
      else if (next >= "0" && next <= "7") {
        let oct = next;
        for (let k = 0; k < 2 && content[index] >= "0" && content[index] <= "7"; k += 1) oct += content[index++];
        out.push(parseInt(oct, 8) & 0xff);
      } else out.push(next.charCodeAt(0) & 0xff);
    } else if (ch === "(") {
      depth += 1;
      out.push(40);
    } else if (ch === ")") {
      depth -= 1;
      if (depth > 0) out.push(41);
    } else {
      out.push(ch.charCodeAt(0) & 0xff);
    }
  }
  return { bytes: Uint8Array.from(out), next: index };
}

function parsePdfHex(content: string, start: number): { bytes: Uint8Array; next: number } {
  let hex = "";
  let index = start;
  while (index < content.length && content[index] !== ">") {
    const ch = content[index++];
    if (/[0-9a-fA-F]/.test(ch)) hex += ch;
  }
  if (index < content.length) index += 1;
  if (hex.length % 2 === 1) hex += "0";
  return { bytes: Uint8Array.from(Buffer.from(hex, "hex")), next: index };
}

function extractTextFromContent(content: string): string {
  let out = "";
  let pending: string[] = [];
  const arrays: string[][] = [];
  let index = 0;
  const flush = () => {
    if (pending.length) {
      out += pending.join("");
      pending = [];
    }
  };
  const pushString = (value: string) => {
    if (arrays.length) arrays[arrays.length - 1].push(value);
    else pending.push(value);
  };
  while (index < content.length) {
    const ch = content[index];
    if (ch === "(") {
      const parsed = parsePdfLiteral(content, index + 1);
      index = parsed.next;
      pushString(decodePdfBytes(parsed.bytes));
      continue;
    }
    if (ch === "<") {
      if (content[index + 1] === "<") { index += 2; continue; }
      const parsed = parsePdfHex(content, index + 1);
      index = parsed.next;
      pushString(decodePdfBytes(parsed.bytes));
      continue;
    }
    if (ch === "[") { arrays.push([]); index += 1; continue; }
    if (ch === "]") {
      const arr = arrays.pop() ?? [];
      if (arrays.length) arrays[arrays.length - 1].push(arr.join(""));
      else { flush(); out += arr.join(""); }
      index += 1;
      continue;
    }
    if (/[A-Za-z*'"]/.test(ch)) {
      let op = "";
      while (index < content.length && /[A-Za-z*'"]/.test(content[index])) op += content[index++];
      if (op === "Tj" || op === "'" || op === '"' || op === "TJ") flush();
      else if (op === "Td" || op === "TD" || op === "T*" || op === "ET" || op === "BT") {
        flush();
        if (!out.endsWith("\n")) out += "\n";
      }
      continue;
    }
    index += 1;
  }
  flush();
  return out;
}

/** 从文本型 PDF 提取文字（支持未压缩与 FlateDecode 内容流；扫描件需要 OCR）。 */
export function extractPdfText(bytes: Uint8Array): string {
  const latin = Buffer.from(bytes).toString("latin1");
  const chunks: string[] = [];
  const streamPattern = /stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = streamPattern.exec(latin))) {
    const start = streamPattern.lastIndex;
    const end = latin.indexOf("endstream", start);
    if (end < 0) break;
    let rawEnd = end;
    while (rawEnd > start && (latin[rawEnd - 1] === "\n" || latin[rawEnd - 1] === "\r")) rawEnd -= 1;
    const dict = latin.slice(Math.max(0, match.index - 500), match.index);
    let data = Buffer.from(bytes.subarray(start, rawEnd));
    if (/\/FlateDecode\b/.test(dict)) {
      try {
        data = inflateSync(data);
      } catch {
        continue;
      }
    }
    const content = data.toString("latin1");
    if (/\b(?:Tj|TJ)\b/.test(content) || content.includes("BT")) {
      chunks.push(extractTextFromContent(content));
    }
  }
  return chunks
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/* ================================ 多模态聊天 ================================ */

export async function callReadModel(
  settings: Pick<Settings, "readBaseUrl" | "readApiKey" | "readModel" | "readTimeoutMs">,
  messages: Array<{ role: string; content: unknown }>,
  options: { signal?: AbortSignal; fetch?: FetchLike } = {},
): Promise<string> {
  const base = normalizeBaseUrl(settings.readBaseUrl);
  if (!base) throw new Error("未配置读模型：请在「读」设置里填写远端模型地址（readBaseUrl）");
  const model = settings.readModel.trim();
  if (!model) throw new Error("未配置读模型名称（readModel）");
  const fetchImpl: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const timeout = AbortSignal.timeout(Math.max(1000, settings.readTimeoutMs));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  if (settings.readApiKey.trim()) headers.Authorization = `Bearer ${settings.readApiKey.trim()}`;
  let response: any;
  try {
    response = await fetchImpl(`${base}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, messages, stream: false }),
      signal,
    });
  } catch (error) {
    if (options.signal?.aborted) throw new Error("已取消");
    if (timeout.aborted) throw new Error(`读模型请求超时（${Math.round(settings.readTimeoutMs / 1000)} 秒）`);
    throw new Error("读模型请求失败：" + describeFetchError(error));
  }
  const raw = await response.text?.().catch?.(() => "") ?? "";
  let body: any = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
  if (!response.ok) {
    throw new Error(`读模型失败（HTTP ${response.status}）：${detailOf(body) || raw.slice(0, 200)}`);
  }
  const message = body?.choices?.[0]?.message ?? body?.message ?? {};
  const content = message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    const text = content.map((part: any) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : "")).join("").trim();
    if (text) return text;
  }
  const alt = typeof body?.output_text === "string" ? body.output_text : typeof body?.text === "string" ? body.text : "";
  if (alt.trim()) return alt.trim();
  throw new Error("读模型响应中没有文本内容");
}

function dataUrl(mime: string, base64: string): string {
  return `data:${mime};base64,${base64}`;
}

/* ================================ 视频抽帧 ================================ */

function makeAsrConfig(settings: Settings, ffmpegPath: string): AsrConfig {
  return {
    style: settings.asrStyle,
    baseUrl: settings.asrBaseUrl,
    apiKey: settings.asrApiKey,
    model: settings.asrModel,
    language: settings.asrLanguage,
    timeoutMs: settings.asrTimeoutMs,
    ffmpegPath,
  };
}

export type VideoAnalysis = {
  text: string;
  transcript?: string;
  frames: number;
  images?: ReadImage[];
  durationSeconds: number;
  modelText?: string;
  audioError?: string;
  notes?: string[];
  coverage?: VideoVisualResult["coverage"];
  detail?: VideoVisualResult["detail"];
  layout?: VideoVisualResult["layout"];
  focus?: VideoVisualResult["focus"];
  crop?: Crop | null;
  sheet?: { width: number; height: number; cols: number; rows: number };
  framesMeta?: VideoFrameMeta[];
  native?: NativeReadPayload;
};

export type VideoReadOptions = ReadOptions & {
  maxFrames?: number;
  fromSeconds?: unknown;
  toSeconds?: unknown;
  atSeconds?: unknown;
  detail?: unknown;
  layout?: unknown;
  focus?: unknown;
  sampleFps?: unknown;
  crop?: unknown;
};

export async function analyzeVideo(
  source: ReadSource,
  settings: Settings,
  prompt: string,
  options: VideoReadOptions,
): Promise<VideoAnalysis> {
  // FFmpeg 由「工具管理」子插件按需下载管理（不预置在插件包内）；自定义 ffmpegPath 作为显式覆盖。
  const resolvedFfmpeg = resolveFfmpegExecutable(settings.ffmpegPath);
  const ffmpeg = resolvedFfmpeg.path;
  if (!ffmpeg) throw new Error("未找到 ffmpeg：请在「工具管理」子插件中手动下载安装，或在设置里填写 ffmpeg 路径");
  if (options.crop !== undefined) validateCrop(options.crop);
  const temp = await mkdtemp(join(tmpdir(), "omni-video-"));
  try {
    let inputPath = source.localPath || "";
    if (!inputPath) {
      const ext = source.filename.includes(".") ? extname(source.filename) : ".mp4";
      inputPath = join(temp, `input${ext || ".mp4"}`);
      await writeFile(inputPath, source.bytes);
    }
    let probe: BinaryResult;
    try {
      probe = await runBinary(ffmpeg, ["-hide_banner", "-i", inputPath], { timeoutMs: 20000, signal: options.signal });
    } catch (error) {
      const hint = resolvedFfmpeg.source === "system"
        ? "（未找到可用的 ffmpeg：请在「工具管理」子插件中手动下载安装，或在设置里填写 ffmpeg 路径）"
        : "";
      throw new Error(`读取视频信息失败：${errorMessage(error)}${hint}`);
    }
    const duration = parseFfmpegDuration(probe.stderr);
    if (!duration) {
      const tail = probe.stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(" | ").slice(0, 240);
      throw new Error(`无法解析视频时长（ffmpeg 不支持该格式或文件损坏）${tail ? `：${tail}` : ""}`);
    }

    // 视频画面准备：时间分段、智能选帧、全景+局部变化细节、裁剪与拼图。
    let visual: VideoVisualResult;
    try {
      visual = await extractVideoVisuals(ffmpeg, inputPath, duration, {
        fromSeconds: options.fromSeconds,
        toSeconds: options.toSeconds,
        atSeconds: options.atSeconds,
        detail: options.detail !== undefined && options.detail !== null ? options.detail : settings.readDetail,
        layout: options.layout !== undefined && options.layout !== null ? options.layout : settings.readLayout,
        focus: options.focus !== undefined && options.focus !== null ? options.focus : settings.readFocus,
        maxFrames: options.maxFrames !== undefined && options.maxFrames !== null ? options.maxFrames : settings.readMaxFrames,
        sampleFps: options.sampleFps !== undefined && options.sampleFps !== null ? options.sampleFps : settings.readSampleFps,
        crop: options.crop,
        signal: options.signal,
      });
    } catch (error) {
      if (aborted(options.signal)) throw error;
      throw new Error(`视频画面准备失败：${errorMessage(error)}`);
    }
    const totalImageBytes = visual.images.reduce((sum, image) => sum + image.bytes, 0);
    if (totalImageBytes > settings.readMaxInlineBytes) {
      throw new Error(`画面图片合计 ${totalImageBytes} 字节，超过内联上限 ${settings.readMaxInlineBytes} 字节`);
    }
    const images: ReadImage[] = visual.images.map((image) => ({
      mime: image.mime,
      base64: image.base64,
      width: image.width,
      height: image.height,
      bytes: image.bytes,
    }));
    const round1 = Math.round(duration * 10) / 10;
    const notes: string[] = [];

    // 声音：只对时间段内的音频转写；单帧查看（atSeconds）不处理声音。
    let transcript = "";
    let audioError = "";
    if (!visual.coverage.sampled) {
      notes.push("单帧查看（atSeconds）不处理音频转写");
    } else if (settings.listenEnabled && normalizeBaseUrl(settings.asrBaseUrl)) {
      try {
        const span = Math.max(0.05, visual.coverage.toSeconds - visual.coverage.fromSeconds);
        const audio = await runBinary(ffmpeg, [
          "-hide_banner", "-loglevel", "error",
          "-ss", visual.coverage.fromSeconds.toFixed(3), "-t", span.toFixed(3),
          "-i", inputPath, "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", "pipe:1",
        ], { timeoutMs: 60000, signal: options.signal, maxStdout: 32 * 1024 * 1024 });
        if (audio.code === 0 && audio.stdout.length > 44 && wavInfo(new Uint8Array(audio.stdout))) {
          const result = await transcribeRemoteAudio(makeAsrConfig(settings, ffmpeg), new Uint8Array(audio.stdout), {
            filename: "video-audio.wav",
            mime: "audio/wav",
            signal: options.signal,
            fetch: options.fetch,
          });
          transcript = result.text;
        } else {
          notes.push("视频没有可转写的音轨或音频提取失败");
        }
      } catch (error) {
        if (aborted(options.signal)) throw error;
        audioError = errorMessage(error);
      }
    } else {
      notes.push("听（ASR）未启用或未配置，跳过音频转写");
    }

    const shared = {
      frames: visual.frames.length,
      durationSeconds: round1,
      coverage: visual.coverage,
      detail: visual.detail,
      layout: visual.layout,
      focus: visual.focus,
      crop: visual.crop,
      ...(visual.sheet ? { sheet: visual.sheet } : {}),
      framesMeta: visual.frames,
      ...(transcript ? { transcript } : {}),
      ...(audioError ? { audioError } : {}),
      ...(notes.length ? { notes } : {}),
    };

    if (options.native) {
      const question = prompt.trim() || "请根据本次提供的画面（可能为独立帧或拼图，含采样时间/裁剪元数据）与音频转写回答；未覆盖或未转写的部分不要臆测。";
      const nativeImages: ReadImage[] = images.map((image, index) => ({
        ...image,
        detail: visual.layout === "frames" && (visual.detail === "detail" || visual.frames[index]?.role === "focus") ? "high" : "auto",
      }));
      return {
        ...shared,
        text: "",
        images: nativeImages,
        native: {
          question,
          ...(transcript ? { transcript } : {}),
          images: nativeImages,
          meta: {
            kind: "video",
            filename: source.filename,
            durationSeconds: round1,
            coverage: visual.coverage,
            detail: visual.detail,
            layout: visual.layout,
            focus: visual.focus,
            crop: visual.crop,
            ...(visual.sheet ? { sheet: visual.sheet } : {}),
            frames: visual.frames,
          },
        },
      };
    }

    const modelReady = Boolean(normalizeBaseUrl(settings.readBaseUrl) && settings.readModel.trim());
    if (!modelReady) {
      if (!transcript) throw new Error("未配置读模型，且视频没有可用的音频转写结果");
      return {
        ...shared,
        text: transcript,
        ...(transcript ? { transcript } : {}),
        notes: [...notes, "未配置读模型，仅返回音频转写"],
      };
    }

    const question = prompt.trim() || "请概括这个视频的内容：场景、主要对象、关键动作和变化。";
    const metaNote = `\n\n画面采样说明（采样可能遗漏快速动作，timelineComplete=false）：${JSON.stringify({
      coverage: visual.coverage, detail: visual.detail, layout: visual.layout, focus: visual.focus, crop: visual.crop,
      frames: visual.frames.map((frame) => ({ index: frame.index, atSeconds: frame.atSeconds, role: frame.role, crop: frame.crop, rect: frame.rect })),
    })}`;
    const textPart = (transcript
      ? `${question}\n\n视频音频转写（${visual.coverage.fromSeconds}–${visual.coverage.toSeconds} 秒，可能不完整，仅供参考）：\n${transcript}`
      : question) + metaNote;
    let modelText: string;
    try {
      modelText = await callReadModel(
        settings,
        [{
          role: "user",
          content: [
            { type: "text", text: textPart },
            ...images.map((image) => ({ type: "image_url", image_url: { url: dataUrl(image.mime, image.base64) } })),
          ],
        }],
        { signal: options.signal, fetch: options.fetch },
      );
    } catch (error) {
      if (aborted(options.signal)) throw error;
      if (transcript) {
        return {
          ...shared,
          text: transcript,
          transcript,
          notes: [...notes, `读模型失败：${errorMessage(error)}；仅返回音频转写`],
        };
      }
      throw error;
    }
    return {
      ...shared,
      text: modelText,
      modelText,
    };
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/* ================================ 统一读取 ================================ */

export type ReadResult = {
  kind: ReadKind;
  text: string;
  filename: string;
  chars?: number;
  truncated?: boolean;
  frames?: number;
  durationSeconds?: number;
  transcript?: string;
  notes?: string[];
  audioError?: string;
  coverage?: VideoVisualResult["coverage"];
  detail?: VideoVisualResult["detail"];
  layout?: VideoVisualResult["layout"];
  focus?: VideoVisualResult["focus"];
  crop?: Crop | null;
  sheet?: { width: number; height: number; cols: number; rows: number };
  framesMeta?: VideoFrameMeta[];
  native?: NativeReadPayload;
};

function pickVisualOption(value: unknown): unknown {
  return value === undefined ? undefined : value;
}

export async function readMedia(
  input: {
    path?: unknown; url?: unknown; base64?: unknown; filename?: unknown; kind?: unknown; prompt?: unknown; maxFrames?: unknown;
    fromSeconds?: unknown; toSeconds?: unknown; atSeconds?: unknown; detail?: unknown; layout?: unknown; focus?: unknown; sampleFps?: unknown; crop?: unknown;
  },
  settings: Settings,
  options: ReadOptions,
): Promise<ReadResult> {
  const source = await loadReadSource(input, {
    workspaceRoot: options.workspaceRoot,
    maxBytes: settings.readMaxBytes,
    signal: options.signal,
    fetch: options.fetch,
  });
  const requested = typeof input.kind === "string" ? input.kind.trim().toLowerCase() : "auto";
  const kind: ReadKind = requested === "image" || requested === "video" || requested === "pdf" || requested === "text"
    ? requested
    : guessReadKind(source.filename, source.bytes);
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  const maxFrames = Number.isInteger(Number(input.maxFrames)) && Number(input.maxFrames) > 0 ? Number(input.maxFrames) : undefined;
  const native = options.native === true;

  if (kind === "image") {
    const mime = sniffImageMime(source.bytes, source.filename);
    if (!mime) throw new Error("不支持的图片格式（支持 PNG/JPEG/GIF/WebP/BMP）");
    if (source.bytes.length > settings.readMaxInlineBytes) {
      throw new Error(`图片 ${source.bytes.length} 字节，超过内联上限 ${settings.readMaxInlineBytes} 字节`);
    }
    const question = prompt || "请详细描述这张图片的内容；如果图中有文字，请一并转写。";
    const base64 = Buffer.from(source.bytes).toString("base64");
    if (native) {
      if (!["image/png", "image/jpeg", "image/webp"].includes(mime)) {
        throw new Error("原生多模态模式仅支持 PNG / JPEG / WebP 图片；GIF / BMP 请先转成 PNG/JPEG，或改用 remote 模式");
      }
      if (source.bytes.length > 4 * 1024 * 1024) {
        throw new Error("图片超过原生多模态单张 4 MiB 上限，请压缩后重试或改用 remote 模式");
      }
      const image: ReadImage = { mime, base64, bytes: source.bytes.length, detail: "auto" };
      return {
        kind,
        text: "",
        filename: source.filename,
        native: {
          question,
          images: [image],
          meta: { kind: "image", filename: source.filename, mime, bytes: source.bytes.length },
        },
      };
    }
    const text = await callReadModel(
      settings,
      [{
        role: "user",
        content: [
          { type: "text", text: question },
          { type: "image_url", image_url: { url: dataUrl(mime, base64) } },
        ],
      }],
      { signal: options.signal, fetch: options.fetch },
    );
    return { kind, text, filename: source.filename };
  }

  if (kind === "video") {
    const result = await analyzeVideo(source, settings, prompt, {
      ...options,
      maxFrames,
      fromSeconds: pickVisualOption(input.fromSeconds),
      toSeconds: pickVisualOption(input.toSeconds),
      atSeconds: pickVisualOption(input.atSeconds),
      detail: pickVisualOption(input.detail),
      layout: pickVisualOption(input.layout),
      focus: pickVisualOption(input.focus),
      sampleFps: pickVisualOption(input.sampleFps),
      crop: pickVisualOption(input.crop),
    });
    return {
      kind,
      text: result.text,
      filename: source.filename,
      frames: result.frames,
      durationSeconds: result.durationSeconds,
      ...(result.transcript ? { transcript: result.transcript } : {}),
      ...(result.audioError ? { audioError: result.audioError } : {}),
      ...(result.notes ? { notes: result.notes } : {}),
      ...(result.coverage ? { coverage: result.coverage } : {}),
      ...(result.detail ? { detail: result.detail } : {}),
      ...(result.layout ? { layout: result.layout } : {}),
      ...(result.focus ? { focus: result.focus } : {}),
      ...(result.crop !== undefined ? { crop: result.crop } : {}),
      ...(result.sheet ? { sheet: result.sheet } : {}),
      ...(result.framesMeta ? { framesMeta: result.framesMeta } : {}),
      ...(result.native ? { native: result.native } : {}),
    };
  }

  if (kind === "pdf") {
    const extracted = extractPdfText(source.bytes);
    if (!extracted) throw new Error("PDF 中没有提取到文本（可能是扫描件，需要 OCR 或转成图片读取）");
    const truncated = extracted.length > settings.readMaxChars;
    const content = truncated ? extracted.slice(0, settings.readMaxChars) : extracted;
    if (native) {
      return {
        kind,
        text: content,
        filename: source.filename,
        chars: extracted.length,
        truncated,
        native: {
          ...(prompt ? { question: prompt } : {}),
          text: content,
          images: [],
          meta: { kind: "pdf", filename: source.filename, chars: extracted.length, truncated },
        },
      };
    }
    if (prompt) {
      const text = await callReadModel(
        settings,
        [{
          role: "user",
          content: `${prompt}\n\n以下是 PDF 提取的文本${truncated ? "（已截断）" : ""}：\n${content}`,
        }],
        { signal: options.signal, fetch: options.fetch },
      );
      return { kind, text, filename: source.filename, chars: extracted.length, truncated };
    }
    return {
      kind,
      text: content,
      filename: source.filename,
      chars: extracted.length,
      truncated,
    };
  }

  // text
  const buffer = Buffer.from(source.bytes);
  if (buffer.includes(0)) throw new Error("看起来是二进制文件，不是文本；请用对应的图片/视频/PDF 读取");
  let decoded = buffer.toString("utf8");
  if (decoded.includes("\uFFFD")) {
    try {
      decoded = new TextDecoder("gb18030").decode(buffer);
    } catch {
      /* 保留 utf8 */
    }
  }
  const truncated = decoded.length > settings.readMaxChars;
  const content = truncated ? decoded.slice(0, settings.readMaxChars) : decoded;
  if (native) {
    return {
      kind,
      text: content,
      filename: source.filename,
      chars: decoded.length,
      truncated,
      native: {
        ...(prompt ? { question: prompt } : {}),
        text: content,
        images: [],
        meta: { kind: "text", filename: source.filename, chars: decoded.length, truncated },
      },
    };
  }
  if (prompt) {
    const text = await callReadModel(
      settings,
      [{
        role: "user",
        content: `${prompt}\n\n以下是文件内容${truncated ? "（已截断）" : ""}：\n${content}`,
      }],
      { signal: options.signal, fetch: options.fetch },
    );
    return { kind, text, filename: source.filename, chars: decoded.length, truncated };
  }
  return {
    kind,
    text: content,
    filename: source.filename,
    chars: decoded.length,
    truncated,
  };
}

export { isRecord };
