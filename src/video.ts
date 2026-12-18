/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 视频画面准备：ffmpeg 采样、场景切换/运动/兜底选帧、时间分段、裁剪、自动变化细节与拼图。 */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorMessage } from "../shared/http.ts";

export type Crop = { x: number; y: number; width: number; height: number };
export type DetailLevel = "overview" | "detail";
export type LayoutMode = "frames" | "sheet";
export type FocusMode = "whole" | "auto";

export type BinaryResult = { code: number | null; stdout: Buffer; stderr: string; timedOut: boolean };

export function runBinary(
  command: string,
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal; maxStdout?: number },
): Promise<BinaryResult> {
  return new Promise((resolveRun, rejectRun) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      rejectRun(new Error(`启动失败（${command}）：${errorMessage(error)}`));
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;
    let timedOut = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      try { child.kill("SIGKILL"); } catch { /* 忽略 */ }
      done(() => rejectRun(new Error("已取消")));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* 忽略 */ }
      done(() => resolveRun({ code: null, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString("utf8"), timedOut: true }));
    }, options.timeoutMs);
    timer.unref?.();
    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const maxStdout = options.maxStdout ?? 64 * 1024 * 1024;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= maxStdout) return;
      const room = maxStdout - stdoutBytes;
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
      stdout.push(Buffer.from(piece));
      stdoutBytes += piece.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 64) stderr.push(Buffer.from(chunk));
    });
    child.on("error", (error) => done(() => rejectRun(new Error(`运行 ${command} 失败：${error.message}`))));
    child.on("close", (code) => {
      done(() => resolveRun({
        code,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
      }));
    });
  });
}

export function parseFfmpegDuration(stderr: string): number | null {
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  if (!match) return null;
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

export function jpegSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 < buffer.length) {
    if (buffer[at] !== 0xff) {
      at += 1;
      continue;
    }
    const marker = buffer[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    const length = buffer.readUInt16BE(at + 2);
    if (length < 2) break;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (at + 9 >= buffer.length) return null;
      return { height: buffer.readUInt16BE(at + 5), width: buffer.readUInt16BE(at + 7) };
    }
    at += 2 + length;
  }
  return null;
}

/* ================================ 参数解析与校验 ================================ */

export function validateCrop(value: unknown): Crop | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("crop 必须是 {x,y,width,height} 对象");
  const source = value as Record<string, unknown>;
  const read = (key: string, min: number, max: number): number => {
    const raw = source[key];
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < min || raw > max) throw new Error(`crop.${key} 超出允许范围`);
    return raw;
  };
  const crop: Crop = { x: read("x", 0, 1), y: read("y", 0, 1), width: read("width", 0.001, 1), height: read("height", 0.001, 1) };
  if (crop.x + crop.width > 1 + 1e-9 || crop.y + crop.height > 1 + 1e-9) throw new Error("crop 区域超出画面范围");
  return crop;
}

export type VideoRange = { fromSeconds: number; toSeconds: number; atSeconds?: number };

export function resolveVideoRange(input: { fromSeconds?: unknown; toSeconds?: unknown; atSeconds?: unknown }, duration: number): VideoRange {
  const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const atRaw = input.atSeconds;
  if (atRaw !== undefined && atRaw !== null) {
    if (!isNum(atRaw)) throw new Error("atSeconds 必须是数字");
    if (input.fromSeconds !== undefined && input.fromSeconds !== null || input.toSeconds !== undefined && input.toSeconds !== null) {
      throw new Error("atSeconds 不能与 fromSeconds / toSeconds 同时使用");
    }
    if (atRaw < 0 || atRaw >= duration) throw new Error(`atSeconds 超出视频时长（0–${duration.toFixed(2)} 秒）`);
    return { fromSeconds: atRaw, toSeconds: atRaw, atSeconds: atRaw };
  }
  let from = 0;
  if (input.fromSeconds !== undefined && input.fromSeconds !== null) {
    if (!isNum(input.fromSeconds) || input.fromSeconds < 0) throw new Error("fromSeconds 必须是非负数字");
    if (input.fromSeconds >= duration) throw new Error(`fromSeconds 超出视频时长（0–${duration.toFixed(2)} 秒）`);
    from = input.fromSeconds;
  }
  let to = duration;
  if (input.toSeconds !== undefined && input.toSeconds !== null) {
    if (!isNum(input.toSeconds) || input.toSeconds <= 0) throw new Error("toSeconds 必须是正数");
    to = Math.min(input.toSeconds, duration);
  }
  to = Math.min(to, duration, from + 60);
  if (!(to > from)) throw new Error("时间段无效：toSeconds 必须大于 fromSeconds");
  if (input.toSeconds === undefined || input.toSeconds === null) to = Math.min(to, from + 30);
  if (!(to > from)) throw new Error("时间段无效");
  return { fromSeconds: Math.round(from * 1000) / 1000, toSeconds: Math.round(to * 1000) / 1000 };
}

/* ================================ 采样与自动聚焦 ================================ */

const GRID_W = 64;
const GRID_H = 36;
const GRID_BYTES = GRID_W * GRID_H * 3;

export type Sample = { atSeconds: number; reason: "first" | "cut" | "motion" | "floor" | "last"; score: number };

export function gridDifference(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length || !a.length) throw new Error("采样网格无效");
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
  return sum / a.length / 255;
}

/** 独立采样器：场景切换（cut）+ 累计运动（motion）+ 最长时间兜底（floor），首尾保留并按时间分桶限流。 */
export function selectFrameSamples(grids: Uint8Array[], times: number[], maxFrames: number): { samples: Sample[]; omittedCandidates: number } {
  if (grids.length !== times.length || !Number.isInteger(maxFrames) || maxFrames < 2 || times.some((time, i) => !Number.isFinite(time) || (i > 0 && time <= times[i - 1]))) {
    throw new Error("采样参数无效");
  }
  if (!grids.length) return { samples: [], omittedCandidates: 0 };
  const candidates: Sample[] = [];
  let motion = 0;
  let lastTime = -Infinity;
  for (let i = 0; i < grids.length; i += 1) {
    const score = i ? gridDifference(grids[i - 1], grids[i]) : 1;
    const dt = i ? Math.max(0, times[i] - times[i - 1]) : 0;
    motion += score * dt;
    let reason: Sample["reason"] | undefined;
    if (!i) reason = "first";
    else if (score >= 0.18) reason = "cut";
    else if (motion >= 0.24 && times[i] - lastTime >= 1) reason = "motion";
    else if (times[i] - lastTime >= 8) reason = "floor";
    if (reason) {
      candidates.push({ atSeconds: times[i], reason, score });
      lastTime = times[i];
      motion = 0;
    }
  }
  if (times.length > 1 && lastTime !== times[times.length - 1]) {
    candidates.push({ atSeconds: times[times.length - 1], reason: "last", score: 0 });
  }
  if (candidates.length <= maxFrames) return { samples: candidates, omittedCandidates: 0 };
  const selected: Sample[] = [candidates[0]];
  const first = times[0];
  const last = times[times.length - 1];
  for (let bucket = 0; bucket < maxFrames - 2; bucket += 1) {
    const lo = first + (last - first) * bucket / (maxFrames - 2);
    const hi = first + (last - first) * (bucket + 1) / (maxFrames - 2);
    // 左闭右开，避免恰好落在桶边界的候选被相邻两个桶重复选中。
    const part = candidates.slice(1, -1).filter((c) => c.atSeconds >= lo && c.atSeconds < hi);
    part.sort((a, b) => (b.reason === "cut" ? 1 : 0) - (a.reason === "cut" ? 1 : 0) || b.score - a.score || a.atSeconds - b.atSeconds);
    if (part[0]) selected.push(part[0]);
  }
  selected.push(candidates[candidates.length - 1]);
  selected.sort((a, b) => a.atSeconds - b.atSeconds);
  return { samples: selected, omittedCandidates: Math.max(0, candidates.length - selected.length) };
}

export type FocusDecision = { suggestion?: { crop: Crop; atSeconds: number }; reason: string };

/** 保守的持续局部变化区域估计（基于低分辨率网格热区，不当作语义识别或置信度）。 */
export function suggestFocus(grids: Uint8Array[], times: number[]): FocusDecision {
  if (grids.length !== times.length || grids.some((g) => g.length !== GRID_BYTES)) throw new Error("Invalid focus grid");
  if (grids.length < 3) return { reason: "变化样本不足，保留全景。" };
  const heat = new Uint16Array(GRID_W * GRID_H);
  const useful: number[] = [];
  const delta = (i: number, pixel: number): number => {
    const at = pixel * 3;
    const a = grids[i - 1];
    const b = grids[i];
    return (Math.abs(a[at] - b[at]) + Math.abs(a[at + 1] - b[at + 1]) + Math.abs(a[at + 2] - b[at + 2])) / 3;
  };
  const totalPixels = GRID_W * GRID_H;
  for (let i = 1; i < grids.length; i += 1) {
    let changed = 0;
    for (let p = 0; p < totalPixels; p += 1) if (delta(i, p) >= 18) changed += 1;
    // 整体切换、淡入淡出或镜头大幅运动不是局部区域证据
    if (!changed || changed / totalPixels >= 0.65) continue;
    useful.push(i);
    for (let p = 0; p < totalPixels; p += 1) if (delta(i, p) >= 18) heat[p] += 1;
  }
  if (useful.length < 2) return { reason: "没有足够的持续局部变化，保留全景。" };
  const minimumHits = Math.max(2, Math.ceil(useful.length * 0.25));
  const visited = new Uint8Array(totalPixels);
  const components: Array<{ weight: number; count: number; x0: number; y0: number; x1: number; y1: number }> = [];
  for (let start = 0; start < totalPixels; start += 1) {
    if (visited[start] || heat[start] < minimumHits) continue;
    const queue = [start];
    visited[start] = 1;
    let count = 0, weight = 0, x0 = GRID_W, x1 = 0, y0 = GRID_H, y1 = 0;
    for (let head = 0; head < queue.length; head += 1) {
      const p = queue[head];
      const px = p % GRID_W;
      const py = Math.floor(p / GRID_W);
      count += 1;
      weight += heat[p];
      x0 = Math.min(x0, px); x1 = Math.max(x1, px + 1);
      y0 = Math.min(y0, py); y1 = Math.max(y1, py + 1);
      for (const [nx, ny] of [[px - 1, py], [px + 1, py], [px, py - 1], [px, py + 1]]) {
        if (nx < 0 || nx >= GRID_W || ny < 0 || ny >= GRID_H) continue;
        const n = ny * GRID_W + nx;
        if (!visited[n] && heat[n] >= minimumHits) {
          visited[n] = 1;
          queue.push(n);
        }
      }
    }
    if (count >= Math.max(6, Math.ceil(totalPixels * 0.005))) components.push({ weight, count, x0, y0, x1, y1 });
  }
  components.sort((a, b) => b.weight - a.weight || b.count - a.count);
  const main = components[0];
  if (!main) return { reason: "变化过于细小或零散，保留全景。" };
  const totalWeight = components.reduce((sum, part) => sum + part.weight, 0);
  if (main.weight / totalWeight < 0.65) return { reason: "存在多个分散变化区域，保留全景，未合并成大裁剪框。" };
  const rawArea = (main.x1 - main.x0) * (main.y1 - main.y0) / totalPixels;
  if (rawArea < 0.01 || rawArea > 0.6 || main.count / ((main.x1 - main.x0) * (main.y1 - main.y0)) < 0.2) {
    return { reason: "变化区域不适合局部放大，保留全景。" };
  }
  // 向外扩一格网格，容忍缩放/取整误差；裁剪比例保持 0–1。
  const x0 = Math.max(0, main.x0 - 1);
  const x1 = Math.min(GRID_W, main.x1 + 1);
  const y0 = Math.max(0, main.y0 - 1);
  const y1 = Math.min(GRID_H, main.y1 + 1);
  const crop: Crop = { x: x0 / GRID_W, y: y0 / GRID_H, width: (x1 - x0) / GRID_W, height: (y1 - y0) / GRID_H };
  let selected = useful[0];
  let strongest = -1;
  for (const i of useful) {
    let score = 0;
    for (let y = main.y0; y < main.y1; y += 1) {
      for (let x = main.x0; x < main.x1; x += 1) score += delta(i, y * GRID_W + x);
    }
    if (score >= strongest) {
      strongest = score;
      selected = i;
    }
  }
  return {
    suggestion: { crop, atSeconds: times[selected] },
    reason: "根据持续局部变化追加一张细节图；全景仍保留，变化不代表内容重要性。",
  };
}

/* ================================ 画面提取 ================================ */

async function extractGrids(
  ffmpeg: string,
  inputPath: string,
  fromSeconds: number,
  toSeconds: number,
  sampleFps: number,
  signal?: AbortSignal,
): Promise<{ grids: Uint8Array[]; times: number[] }> {
  const duration = toSeconds - fromSeconds;
  const result = await runBinary(ffmpeg, [
    "-hide_banner", "-loglevel", "error",
    "-ss", fromSeconds.toFixed(3), "-t", Math.max(0.05, duration).toFixed(3), "-i", inputPath,
    "-vf", `fps=${sampleFps},scale=${GRID_W}:${GRID_H}`,
    "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
  ], { timeoutMs: 120000, signal, maxStdout: 32 * 1024 * 1024 });
  if (result.timedOut) throw new Error("视频采样超时");
  if (result.code !== 0 && result.stdout.length === 0) {
    const tail = result.stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(" | ").slice(0, 200);
    throw new Error(`视频采样失败${tail ? `：${tail}` : ""}`);
  }
  const count = Math.floor(result.stdout.length / GRID_BYTES);
  const grids: Uint8Array[] = [];
  const times: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const at = fromSeconds + i / sampleFps;
    if (at >= toSeconds && i > 0) break;
    grids.push(new Uint8Array(result.stdout.subarray(i * GRID_BYTES, (i + 1) * GRID_BYTES)));
    times.push(Math.min(toSeconds, at));
  }
  return { grids, times };
}

async function extractFrameBuffer(
  ffmpeg: string,
  inputPath: string,
  atSeconds: number,
  maxSide: number,
  crop: Crop | undefined,
  signal?: AbortSignal,
): Promise<{ buffer: Buffer; width: number; height: number }> {
  const filters: string[] = [];
  if (crop) {
    const num = (value: number) => value.toFixed(4);
    filters.push(`crop=w=trunc(iw*${num(crop.width)}/2)*2:h=trunc(ih*${num(crop.height)}/2)*2:x=trunc(iw*${num(crop.x)}/2)*2:y=trunc(ih*${num(crop.y)}/2)*2`);
  }
  filters.push(`scale=${maxSide}:${maxSide}:force_original_aspect_ratio=decrease:force_divisible_by=2`);
  const result = await runBinary(ffmpeg, [
    "-hide_banner", "-loglevel", "error",
    "-ss", Math.max(0, atSeconds).toFixed(3), "-i", inputPath,
    "-frames:v", "1", "-vf", filters.join(","),
    "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "4", "pipe:1",
  ], { timeoutMs: 60000, signal, maxStdout: 8 * 1024 * 1024 });
  if (result.timedOut) throw new Error("视频抽帧超时");
  if (!result.stdout.length) {
    const tail = result.stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(" | ").slice(0, 200);
    throw new Error(`视频抽帧失败：没有得到画面${tail ? `（${tail}）` : ""}`);
  }
  const size = jpegSize(result.stdout);
  if (!size) throw new Error("视频抽帧失败：返回的图片无效");
  return { buffer: result.stdout, width: size.width, height: size.height };
}

function evenCeil(value: number): number {
  return value % 2 === 0 ? value : value + 1;
}

export async function composeSheet(
  ffmpeg: string,
  images: Array<{ buffer: Buffer; width: number; height: number }>,
  signal?: AbortSignal,
): Promise<{ buffer: Buffer; width: number; height: number; cols: number; rows: number; cellWidth: number; cellHeight: number }> {
  const count = images.length;
  const cellWidth = evenCeil(Math.max(...images.map((image) => image.width)));
  const cellHeight = evenCeil(Math.max(...images.map((image) => image.height)));
  const cols = Math.min(3, Math.ceil(Math.sqrt(count)));
  const rows = Math.ceil(count / cols);
  const temp = await mkdtemp(join(tmpdir(), "omni-sheet-"));
  try {
    const files: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const file = join(temp, `frame-${i}.jpg`);
      await writeFile(file, images[i].buffer);
      files.push(file);
    }
    const inputs = files.flatMap((file) => ["-i", file]);
    const filters: string[] = [];
    for (let i = 0; i < count; i += 1) {
      filters.push(`[${i}:v]scale=${cellWidth}:${cellHeight}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${cellWidth}:${cellHeight}:(ow-iw)/2:(oh-ih)/2:black[v${i}]`);
    }
    const layout = Array.from({ length: count }, (_, i) => `${(i % cols) * cellWidth}_${Math.floor(i / cols) * cellHeight}`).join("|");
    const graph = `${filters.join(";")};${Array.from({ length: count }, (_, i) => `[v${i}]`).join("")}xstack=inputs=${count}:layout=${layout}:fill=black[out]`;
    const result = await runBinary(ffmpeg, [
      "-hide_banner", "-loglevel", "error", ...inputs,
      "-filter_complex", graph, "-map", "[out]", "-frames:v", "1", "-q:v", "5",
      "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
    ], { timeoutMs: 120000, signal, maxStdout: 8 * 1024 * 1024 });
    if (result.timedOut) throw new Error("生成拼图超时");
    if (!result.stdout.length) {
      const tail = result.stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(" | ").slice(0, 200);
      throw new Error(`生成拼图失败${tail ? `：${tail}` : ""}`);
    }
    const size = jpegSize(result.stdout);
    if (!size) throw new Error("生成拼图失败：返回的图片无效");
    return { buffer: result.stdout, width: size.width, height: size.height, cols, rows, cellWidth, cellHeight };
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => undefined);
  }
}

export type VideoFrameMeta = {
  index: number;
  atSeconds: number | null;
  reason: string;
  role: "overview" | "focus";
  crop?: Crop;
  rect?: { x: number; y: number; width: number; height: number };
  width: number;
  height: number;
};

export type VideoImage = { mime: "image/jpeg"; base64: string; width: number; height: number; bytes: number };

export type VideoVisualResult = {
  durationSeconds: number;
  images: VideoImage[];
  frames: VideoFrameMeta[];
  coverage: {
    fromSeconds: number;
    toSeconds: number;
    nextFromSeconds: number | null;
    sampled: boolean;
    sampleIntervalSeconds: number | null;
    selectedTimes: number[];
    omittedCandidates: number;
    timelineComplete: false;
    audioIncluded: false;
  };
  detail: DetailLevel;
  layout: LayoutMode;
  focus: { mode: FocusMode; applied: boolean; reason: string };
  crop: Crop | null;
  sheet?: { width: number; height: number; cols: number; rows: number };
};

export type VideoVisualOptions = {
  fromSeconds?: unknown;
  toSeconds?: unknown;
  atSeconds?: unknown;
  detail?: unknown;
  layout?: unknown;
  focus?: unknown;
  maxFrames?: unknown;
  sampleFps?: unknown;
  crop?: unknown;
  signal?: AbortSignal;
};

const MAX_SINGLE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 16 * 1024 * 1024;

export async function extractVideoVisuals(
  ffmpeg: string,
  inputPath: string,
  durationSeconds: number,
  options: VideoVisualOptions = {},
): Promise<VideoVisualResult> {
  const range = resolveVideoRange(options, durationSeconds);
  const requestedDetail = options.detail === "overview" || options.detail === "detail" ? options.detail : "auto";
  const detail: DetailLevel = requestedDetail === "detail" ? "detail" : requestedDetail === "overview" ? "overview" : (range.atSeconds !== undefined ? "detail" : "overview");
  const requestedLayout: LayoutMode = options.layout === "sheet" ? "sheet" : "frames";
  const focusMode: FocusMode = options.focus === "auto" ? "auto" : "whole";
  const rawFrames = options.maxFrames === undefined || options.maxFrames === null ? 8 : Number(options.maxFrames);
  const maxFrames = Math.min(8, Math.max(2, Math.round(Number.isFinite(rawFrames) ? rawFrames : 8)));
  const sampleRaw = options.sampleFps === undefined || options.sampleFps === null ? 2 : Number(options.sampleFps);
  const sampleFps = [1, 2, 4, 6].includes(sampleRaw) ? sampleRaw : 2;
  const manualCrop = validateCrop(options.crop);
  const signal = options.signal;

  type PlannedFrame = { atSeconds: number; reason: string; role: "overview" | "focus"; crop?: Crop };
  let planned: PlannedFrame[];
  let coverage: VideoVisualResult["coverage"];
  let focus: VideoVisualResult["focus"];

  if (range.atSeconds !== undefined) {
    planned = [{ atSeconds: range.atSeconds, reason: "at", role: "overview", ...(manualCrop ? { crop: manualCrop } : {}) }];
    coverage = {
      fromSeconds: range.fromSeconds,
      toSeconds: range.toSeconds,
      nextFromSeconds: null,
      sampled: false,
      sampleIntervalSeconds: null,
      selectedTimes: [range.atSeconds],
      omittedCandidates: 0,
      timelineComplete: false,
      audioIncluded: false,
    };
    focus = { mode: focusMode, applied: false, reason: "单帧查看不应用自动变化细节。" };
  } else {
    const { grids, times } = await extractGrids(ffmpeg, inputPath, range.fromSeconds, range.toSeconds, sampleFps, signal);
    signal?.throwIfAborted();
    if (!grids.length) {
      // 极短视频或解码器没产出采样帧：退化为区间起点单帧。
      planned = [{ atSeconds: range.fromSeconds, reason: "first", role: "overview", ...(manualCrop ? { crop: manualCrop } : {}) }];
      coverage = {
        fromSeconds: range.fromSeconds,
        toSeconds: range.toSeconds,
        nextFromSeconds: range.toSeconds < durationSeconds - 0.01 ? range.toSeconds : null,
        sampled: true,
        sampleIntervalSeconds: 1 / sampleFps,
        selectedTimes: [range.fromSeconds],
        omittedCandidates: 0,
        timelineComplete: false,
        audioIncluded: false,
      };
      focus = { mode: focusMode, applied: false, reason: "没有可用采样帧，未应用自动变化细节。" };
    } else {
      let decision: FocusDecision;
      if (focusMode !== "auto") decision = { reason: "未请求自动聚焦。" };
      else if (manualCrop) decision = { reason: "已指定手动裁剪，优先使用手动裁剪。" };
      else decision = suggestFocus(grids, times);
      if (decision.suggestion && maxFrames < 3) {
        delete decision.suggestion;
        decision.reason = "本次帧数预算优先保留首尾全景，没有追加局部图。";
      }
      const hasFocus = Boolean(decision.suggestion);
      const overviewBudget = maxFrames - (hasFocus ? 1 : 0);
      const overview = selectFrameSamples(grids, times, overviewBudget);
      planned = overview.samples.map((sample) => ({
        atSeconds: sample.atSeconds,
        reason: sample.reason,
        role: "overview" as const,
        ...(manualCrop ? { crop: manualCrop } : {}),
      }));
      if (decision.suggestion) {
        planned.push({ atSeconds: decision.suggestion.atSeconds, reason: "focus", role: "focus", crop: decision.suggestion.crop });
        // 按时间排序仅用于展示；细节图保留 role=focus 与 crop 来源。
        planned.sort((a, b) => a.atSeconds - b.atSeconds || (a.role === "focus" ? 1 : 0) - (b.role === "focus" ? 1 : 0));
      }
      coverage = {
        fromSeconds: range.fromSeconds,
        toSeconds: range.toSeconds,
        nextFromSeconds: range.toSeconds < durationSeconds - 0.01 ? range.toSeconds : null,
        sampled: true,
        sampleIntervalSeconds: 1 / sampleFps,
        selectedTimes: planned.map((item) => item.atSeconds),
        omittedCandidates: overview.omittedCandidates,
        timelineComplete: false,
        audioIncluded: false,
      };
      focus = { mode: focusMode, applied: hasFocus, reason: decision.reason };
    }
  }

  const effectiveLayout: LayoutMode = requestedLayout === "sheet" && planned.length > 1 ? "sheet" : "frames";
  const extracted: Array<{ buffer: Buffer; width: number; height: number; plan: PlannedFrame; maxSide: number }> = [];
  let totalBytes = 0;
  for (const plan of planned) {
    signal?.throwIfAborted();
    const role = plan.role;
    let maxSide = role === "focus" || detail === "detail" ? 1280 : 640;
    if (effectiveLayout === "sheet") maxSide = Math.min(maxSide, 640);
    const frame = await extractFrameBuffer(ffmpeg, inputPath, plan.atSeconds, maxSide, plan.crop, signal);
    if (frame.buffer.length > MAX_SINGLE_IMAGE_BYTES) {
      throw new Error(`抽帧图片 ${(frame.buffer.length / 1024 / 1024).toFixed(1)} MiB，超过单张 4 MiB 上限`);
    }
    totalBytes += frame.buffer.length;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) throw new Error("抽帧图片总量超过 16 MiB 上限，请减少帧数或使用 overview 画质");
    extracted.push({ ...frame, plan, maxSide });
  }
  if (!extracted.length) throw new Error("视频抽帧失败：没有得到任何画面");

  let images: VideoImage[];
  let frames: VideoFrameMeta[];
  let sheet: VideoVisualResult["sheet"];
  if (effectiveLayout === "sheet") {
    const composed = await composeSheet(ffmpeg, extracted, signal);
    if (composed.buffer.length > MAX_SINGLE_IMAGE_BYTES) {
      throw new Error("拼图超过单张 4 MiB 上限，请改用独立画面（layout=frames）或减少帧数");
    }
    images = [{ mime: "image/jpeg", base64: composed.buffer.toString("base64"), width: composed.width, height: composed.height, bytes: composed.buffer.length }];
    frames = extracted.map((frame, index) => ({
      index,
      atSeconds: frame.plan.atSeconds,
      reason: frame.plan.reason,
      role: frame.plan.role,
      ...(frame.plan.crop ? { crop: frame.plan.crop } : {}),
      rect: {
        x: (index % composed.cols) * composed.cellWidth,
        y: Math.floor(index / composed.cols) * composed.cellHeight,
        width: composed.cellWidth,
        height: composed.cellHeight,
      },
      width: frame.width,
      height: frame.height,
    }));
    sheet = { width: composed.width, height: composed.height, cols: composed.cols, rows: composed.rows };
  } else {
    images = extracted.map((frame) => ({
      mime: "image/jpeg" as const,
      base64: frame.buffer.toString("base64"),
      width: frame.width,
      height: frame.height,
      bytes: frame.buffer.length,
    }));
    frames = extracted.map((frame, index) => ({
      index,
      atSeconds: frame.plan.atSeconds,
      reason: frame.plan.reason,
      role: frame.plan.role,
      ...(frame.plan.crop ? { crop: frame.plan.crop } : {}),
      width: frame.width,
      height: frame.height,
    }));
  }

  return {
    durationSeconds,
    images,
    frames,
    coverage,
    detail,
    layout: effectiveLayout,
    focus,
    crop: manualCrop ?? null,
    ...(sheet ? { sheet } : {}),
  };
}
