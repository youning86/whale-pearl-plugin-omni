/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 鲸鱼歌声外部引擎客户端（whale-song-engine/v1）：翻唱与挂载声线。 */
import { createHash, randomUUID } from "node:crypto";
import { wavInfo } from "../../shared/audio.ts";
import {
  describeFetchError,
  detailOf,
  errorMessage,
  isRecord,
  normalizeBaseUrl,
} from "../../shared/http.ts";
import type { SingAudio, SingConfig, SingFetch } from "./sing.ts";

export const WHALE_SONG_PROTOCOL = "whale-song-engine/v1";
const DEFAULT_POLL_MS = 1000;
const HEALTH_TIMEOUT_MS = 15000;
const MAX_RESULT_BYTES = 256 * 1024 * 1024;

export type WhaleSongHealth = {
  protocol: typeof WHALE_SONG_PROTOCOL;
  status: "ok" | "ready";
  version: string;
  capabilities: { cover: boolean; training: boolean; harmony?: boolean };
  limits: { maxUploadBytes: number; maxDurationSec?: number };
};

export type WhaleSongMountedFile = {
  filename: string;
  sizeBytes: number;
  sha256: string;
};

export type WhaleSongVoice = {
  id: string;
  name?: string;
  model: WhaleSongMountedFile;
  index?: WhaleSongMountedFile;
};

export type WhaleSongCoverInput = {
  sourceBytes: Uint8Array;
  sourceName: string;
  sourceMime?: string;
  voice?: string;
  keySemitones?: number;
  keepHarmony?: boolean;
  eqDeblur?: boolean;
  loudnessMatch?: boolean;
  instrumental?: boolean;
  clipStartSec?: number;
  clipDurationSec?: number;
  jobId?: string;
  onProgress?: (progress: { status: string; stage: string | undefined; progress: number }) => void;
};

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function safeId(value: unknown, max = 128): string | undefined {
  return typeof value === "string" && value.length <= max && /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value) ? value : undefined;
}

function normalizeSha(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const sha = value.trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(sha) ? sha : undefined;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function engineBaseUrl(config: Pick<SingConfig, "baseUrl" | "path">): string {
  const configured = normalizeBaseUrl(config.baseUrl);
  if (configured) return configured;
  if (/^https?:\/\//i.test(config.path)) {
    const fromPath = normalizeBaseUrl(config.path);
    if (fromPath) return fromPath;
  }
  throw new Error("鲸鱼歌声引擎地址未配置：请填写 baseUrl（例如 http://192.168.1.11:9880 或 http://whale-song-engine:9881）");
}

export function whaleSongBaseUrl(config: Pick<SingConfig, "baseUrl" | "path">): string {
  return engineBaseUrl(config);
}

export function parseWhaleSongHealth(raw: unknown): WhaleSongHealth {
  if (!isRecord(raw)) throw new Error("鲸鱼歌声引擎健康检查返回格式无效");
  if (raw.protocol !== WHALE_SONG_PROTOCOL) throw new Error("鲸鱼歌声引擎协议不匹配（需要 whale-song-engine/v1）");
  if (raw.status !== "ok" && raw.status !== "ready") throw new Error("鲸鱼歌声引擎尚未就绪");
  const version = safeId(raw.version, 80);
  if (!version) throw new Error("鲸鱼歌声引擎健康检查缺少有效版本号");
  if (!isRecord(raw.capabilities) || typeof raw.capabilities.cover !== "boolean") {
    throw new Error("鲸鱼歌声引擎健康检查缺少 capabilities.cover");
  }
  if (raw.capabilities.training !== undefined && typeof raw.capabilities.training !== "boolean") {
    throw new Error("鲸鱼歌声引擎健康检查 capabilities.training 无效");
  }
  if (raw.capabilities.harmony !== undefined && typeof raw.capabilities.harmony !== "boolean") {
    throw new Error("鲸鱼歌声引擎健康检查 capabilities.harmony 无效");
  }
  if (!isRecord(raw.limits)) throw new Error("鲸鱼歌声引擎健康检查缺少 limits");
  const maxUploadBytes = positiveInteger(raw.limits.maxUploadBytes ?? raw.limits.max_upload_bytes);
  if (!maxUploadBytes) throw new Error("鲸鱼歌声引擎健康检查缺少 limits.maxUploadBytes");
  const maxDurationSec = positiveFinite(raw.limits.maxDurationSec ?? raw.limits.max_duration_sec);
  return {
    protocol: WHALE_SONG_PROTOCOL,
    status: raw.status,
    version,
    capabilities: {
      cover: raw.capabilities.cover,
      training: raw.capabilities.training === true,
      ...(typeof raw.capabilities.harmony === "boolean" ? { harmony: raw.capabilities.harmony } : {}),
    },
    limits: {
      maxUploadBytes,
      ...(maxDurationSec !== undefined ? { maxDurationSec } : {}),
    },
  };
}

function parseMountedFile(raw: unknown, required: boolean): WhaleSongMountedFile | undefined {
  if (!isRecord(raw)) {
    if (required) throw new Error("鲸鱼歌声引擎挂载声线缺少模型文件描述");
    return undefined;
  }
  const filename = typeof raw.filename === "string" && raw.filename.trim() && raw.filename.trim().length <= 255 ? raw.filename.trim() : undefined;
  const sizeBytes = positiveInteger(raw.sizeBytes ?? raw.size_bytes);
  const sha256 = normalizeSha(raw.sha256 ?? raw.hash);
  if (!filename || !sizeBytes || !sha256) {
    throw new Error("鲸鱼歌声引擎挂载声线文件描述无效");
  }
  return { filename, sizeBytes, sha256 };
}

export function parseWhaleSongVoices(raw: unknown): WhaleSongVoice[] {
  if (!isRecord(raw) || !Array.isArray(raw.voices)) throw new Error("鲸鱼歌声引擎 /v1/voices 返回格式无效");
  const voices: WhaleSongVoice[] = [];
  for (const item of raw.voices) {
    if (!isRecord(item)) throw new Error("鲸鱼歌声引擎挂载声线列表格式无效");
    const id = typeof item.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(item.id) ? item.id : undefined;
    if (!id) throw new Error("鲸鱼歌声引擎挂载声线 ID 无效");
    const model = parseMountedFile(item.model, true)!;
    const index = parseMountedFile(item.index, false);
    const name = typeof item.name === "string" && item.name.trim() && item.name.trim().length <= 120 ? item.name.trim() : undefined;
    voices.push({ id, ...(name ? { name } : {}), model, ...(index ? { index } : {}) });
  }
  return voices;
}

export function selectWhaleSongVoice(voices: WhaleSongVoice[], requested?: string): WhaleSongVoice {
  if (!voices.length) {
    throw new Error("鲸鱼歌声引擎没有已挂载声线：请把大肥鱼等 RVC 模型放到引擎宿主机 models/voices/<id>/ 并重启引擎");
  }
  const wanted = String(requested ?? "").trim();
  if (wanted) {
    const byId = voices.find((voice) => voice.id === wanted);
    if (byId) return byId;
    const byName = voices.find((voice) => voice.name === wanted);
    if (byName) return byName;
    throw new Error(`鲸鱼歌声引擎未找到声线“${wanted}”；可用声线：${voices.map((voice) => voice.id).join("、")}`);
  }
  return voices.find((voice) => voice.id === "dfy") ?? voices[0]!;
}

function cleanFilename(value: string, fallback = "source.mp3"): string {
  const base = String(value ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f"\\]/g, "_").trim().slice(0, 120);
  return cleaned || fallback;
}

function mimeForSource(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase();
  return ({
    wav: "audio/wav",
    mp3: "audio/mpeg",
    flac: "audio/flac",
    ogg: "audio/ogg",
    m4a: "audio/mp4",
    aac: "audio/aac",
    opus: "audio/opus",
  } as Record<string, string>)[ext ?? ""] ?? "application/octet-stream";
}

function errorHint(status: number): string {
  if (status === 401 || status === 403) return "鉴权失败（检查 API Key / WHALE_SONG_TOKEN）";
  if (status === 404) return "接口或任务不存在";
  if (status === 409) return "任务状态冲突";
  if (status === 413) return "上传内容超过引擎大小上限";
  if (status === 400 || status === 422) return "请求参数无效";
  if (status === 503) return "引擎繁忙或尚未就绪";
  return "";
}

async function readErrorDetail(response: any): Promise<string> {
  const raw = await response.text?.().catch?.(() => "") ?? "";
  if (!raw) return "";
  try {
    return detailOf(JSON.parse(raw));
  } catch {
    return detailOf(raw);
  }
}

async function requestJson(
  fetchImpl: SingFetch,
  url: string,
  init: Record<string, unknown>,
  timeoutSignal: AbortSignal,
  outerSignal?: AbortSignal,
): Promise<any> {
  const signal = outerSignal ? AbortSignal.any([outerSignal, timeoutSignal]) : timeoutSignal;
  let response: any;
  try {
    response = await fetchImpl(url, { ...init, signal });
  } catch (error) {
    if (outerSignal?.aborted) throw new Error("已取消");
    if (timeoutSignal.aborted) throw new Error("鲸鱼歌声引擎请求超时");
    throw new Error("鲸鱼歌声引擎请求失败：" + describeFetchError(error));
  }
  if (!response.ok) {
    const status = Number(response.status ?? 0);
    const detail = await readErrorDetail(response);
    const hint = errorHint(status);
    throw new Error(`鲸鱼歌声引擎请求失败（HTTP ${status}）${hint ? `：${hint}` : ""}${detail ? `；${detail}` : ""}`);
  }
  const raw = await response.text();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("鲸鱼歌声引擎返回了非法 JSON");
  }
}

function parseJobId(raw: unknown): string {
  if (!isRecord(raw)) throw new Error("鲸鱼歌声引擎提交响应格式无效");
  const nested = isRecord(raw.job) ? raw.job : undefined;
  const id = safeId(raw.jobId) ?? safeId(raw.id) ?? safeId(nested?.id);
  if (!id || id === "." || id === "..") throw new Error("鲸鱼歌声引擎提交响应缺少有效任务 ID");
  return id;
}

type ArtifactDescriptor = { sizeBytes?: number; sha256?: string; durationSec?: number };

function descriptorOf(raw: unknown): ArtifactDescriptor | undefined {
  if (!isRecord(raw)) return undefined;
  const sizeBytes = positiveInteger(raw.sizeBytes ?? raw.size_bytes);
  const sha256 = normalizeSha(raw.sha256 ?? raw.hash);
  const durationSec = positiveFinite(raw.durationSec ?? raw.duration_sec ?? raw.duration);
  if (!sizeBytes && !sha256 && !durationSec) return undefined;
  return { ...(sizeBytes ? { sizeBytes } : {}), ...(sha256 ? { sha256 } : {}), ...(durationSec ? { durationSec } : {}) };
}

function artifactFromJob(raw: unknown, kind: "wav" | "mp3"): ArtifactDescriptor | undefined {
  if (!isRecord(raw)) return undefined;
  const result = isRecord(raw.result) ? raw.result : isRecord(raw.output) ? raw.output : undefined;
  const artifacts = isRecord(raw.artifacts) ? raw.artifacts : isRecord(raw.files) ? raw.files : undefined;
  if (kind === "wav") return descriptorOf(raw.wav) ?? descriptorOf(result?.wav) ?? descriptorOf(artifacts?.wav);
  return descriptorOf(raw.mp3) ?? descriptorOf(result?.mp3) ?? descriptorOf(artifacts?.mp3);
}

function parseJobStatus(raw: unknown, expectedId: string): { status: string; progress: number; stage?: string; wav?: ArtifactDescriptor; mp3?: ArtifactDescriptor; error?: string } {
  if (!isRecord(raw)) throw new Error("鲸鱼歌声引擎任务状态格式无效");
  const status = String(raw.status ?? "");
  if (!["queued", "running", "completed", "failed", "cancelled"].includes(status)) {
    throw new Error("鲸鱼歌声引擎任务状态无效");
  }
  if (typeof raw.progress !== "number" || !Number.isFinite(raw.progress) || raw.progress < 0 || raw.progress > 100) {
    throw new Error("鲸鱼歌声引擎任务进度无效");
  }
  if (raw.id !== undefined && String(raw.id) !== expectedId) {
    throw new Error("鲸鱼歌声引擎返回了不匹配的任务 ID");
  }
  const stage = typeof raw.stage === "string" && raw.stage.length <= 80 ? raw.stage : undefined;
  let error: string | undefined;
  if (status === "failed") {
    if (isRecord(raw.error)) {
      const code = typeof raw.error.code === "string" ? raw.error.code.slice(0, 80) : "engine_error";
      const message = typeof raw.error.message === "string" ? raw.error.message.slice(0, 300) : "外部引擎翻唱失败";
      error = `${code}：${message}`;
    } else {
      error = "外部引擎翻唱失败";
    }
  }
  return {
    status,
    progress: raw.progress,
    ...(stage ? { stage } : {}),
    wav: artifactFromJob(raw, "wav"),
    mp3: artifactFromJob(raw, "mp3"),
    ...(error ? { error } : {}),
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("已取消"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new Error("已取消"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function artifactFromHeaders(headers: any): ArtifactDescriptor {
  const pick = (name: string): string | null => {
    try { return headers?.get?.(name) ?? null; } catch { return null; }
  };
  const sizeRaw = pick("x-whale-size-bytes") ?? pick("content-length");
  const sizeNumber = sizeRaw !== null && /^\d+$/.test(sizeRaw.trim()) ? Number(sizeRaw.trim()) : undefined;
  const sha256 = normalizeSha(pick("x-whale-sha256"));
  const durationRaw = pick("x-whale-duration-sec");
  const durationSec = durationRaw !== null && Number.isFinite(Number(durationRaw)) && Number(durationRaw) > 0 ? Number(durationRaw) : undefined;
  return {
    ...(sizeNumber && Number.isSafeInteger(sizeNumber) && sizeNumber > 0 ? { sizeBytes: sizeNumber } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(durationSec ? { durationSec } : {}),
  };
}

async function downloadArtifact(
  fetchImpl: SingFetch,
  baseUrl: string,
  config: SingConfig,
  jobId: string,
  kind: "wav" | "mp3",
  expected: ArtifactDescriptor | undefined,
  signal: AbortSignal,
): Promise<{ bytes: Buffer; headers: ArtifactDescriptor } | null> {
  const url = `${baseUrl}/v1/cover-jobs/${encodeURIComponent(jobId)}/${kind}`;
  const headers: Record<string, string> = { Accept: kind === "wav" ? "audio/wav" : "audio/mpeg" };
  if (config.apiKey.trim()) headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  let response: any;
  try {
    response = await fetchImpl(url, { method: "GET", headers, signal });
  } catch (error) {
    if (signal.aborted) throw new Error("已取消");
    throw new Error(`下载鲸鱼歌声成品失败：${describeFetchError(error)}`);
  }
  if (kind === "mp3" && (response.status === 404 || response.status === 409)) return null;
  if (!response.ok) {
    const status = Number(response.status ?? 0);
    const detail = await readErrorDetail(response);
    throw new Error(`下载鲸鱼歌声成品失败（HTTP ${status}）${errorHint(status) ? `：${errorHint(status)}` : ""}${detail ? `；${detail}` : ""}`);
  }
  const headerInfo = artifactFromHeaders(response.headers);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error("鲸鱼歌声引擎返回的成品为空");
  if (bytes.length > MAX_RESULT_BYTES) throw new Error("鲸鱼歌声引擎返回的成品超过大小上限");
  const actualSha = sha256Hex(bytes);
  for (const [label, declared] of [
    ["任务状态", expected],
    ["响应头", headerInfo],
  ] as const) {
    if (declared?.sizeBytes && declared.sizeBytes !== bytes.length) {
      throw new Error(`鲸鱼歌声成品大小与${label}不一致`);
    }
    if (declared?.sha256 && declared.sha256 !== actualSha) {
      throw new Error(`鲸鱼歌声成品 SHA-256 与${label}不一致`);
    }
  }
  if (kind === "wav") {
    if (!wavInfo(new Uint8Array(bytes))) throw new Error("鲸鱼歌声引擎返回的 WAV 无效");
  } else if (bytes.length < 4 || (bytes.subarray(0, 3).toString("latin1") !== "ID3" && bytes[0] !== 0xff)) {
    throw new Error("鲸鱼歌声引擎返回的 MP3 无效");
  }
  return { bytes, headers: headerInfo };
}

export async function probeWhaleSongEngine(
  config: SingConfig,
  options: { signal?: AbortSignal; fetch?: SingFetch } = {},
): Promise<{ health: WhaleSongHealth; voices: WhaleSongVoice[] }> {
  const baseUrl = engineBaseUrl(config);
  const fetchImpl: SingFetch = options.fetch ?? ((target, init) => fetch(target, init));
  const timeout = AbortSignal.timeout(HEALTH_TIMEOUT_MS);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (config.apiKey.trim()) headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  const [healthRaw, voicesRaw] = await Promise.all([
    requestJson(fetchImpl, `${baseUrl}/v1/health`, { method: "GET", headers }, timeout, options.signal),
    requestJson(fetchImpl, `${baseUrl}/v1/voices`, { method: "GET", headers }, timeout, options.signal),
  ]);
  const health = parseWhaleSongHealth(healthRaw);
  if (!health.capabilities.cover) throw new Error("鲸鱼歌声引擎未声明翻唱能力（capabilities.cover）");
  return { health, voices: parseWhaleSongVoices(voicesRaw) };
}

export async function synthesizeWhaleSongCover(
  config: SingConfig,
  input: WhaleSongCoverInput,
  options: { signal?: AbortSignal; fetch?: SingFetch; pollIntervalMs?: number } = {},
): Promise<SingAudio> {
  const sourceBytes = Buffer.from(input.sourceBytes);
  if (!sourceBytes.length) throw new Error("原曲音频为空");
  const sourceName = cleanFilename(input.sourceName);
  const sourceMime = input.sourceMime || mimeForSource(sourceName);
  const sourceSha = sha256Hex(sourceBytes);
  const baseUrl = engineBaseUrl(config);
  const fetchImpl: SingFetch = options.fetch ?? ((target, init) => fetch(target, init));
  const timeoutMs = Math.max(1000, config.timeoutMs);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const fail = (error: unknown): never => {
    if (options.signal?.aborted) throw new Error("已取消");
    if (timeout.aborted) throw new Error(`鲸鱼歌声翻唱超时（${Math.round(timeoutMs / 1000)} 秒）`);
    throw error instanceof Error ? error : new Error(errorMessage(error));
  };
  let health: WhaleSongHealth;
  let voices: WhaleSongVoice[];
  try {
    const probed = await probeWhaleSongEngine(config, { fetch: fetchImpl, signal });
    health = probed.health;
    voices = probed.voices;
  } catch (error) {
    fail(error);
  }
  health = health!;
  voices = voices!;
  if (sourceBytes.length > health.limits.maxUploadBytes) {
    throw new Error(`原曲文件 ${sourceBytes.length} 字节，超过引擎上限 ${health.limits.maxUploadBytes} 字节`);
  }
  const voice = selectWhaleSongVoice(voices, input.voice ?? config.voice);
  const keySemitones = Math.max(-12, Math.min(12, Math.round(Number.isFinite(Number(input.keySemitones)) ? Number(input.keySemitones) : config.keySemitones)));
  const clipDuration = Number(input.clipDurationSec);
  const hasClip = Number.isFinite(clipDuration) && clipDuration > 0;
  const clipStart = Math.max(0, Number.isFinite(Number(input.clipStartSec)) ? Number(input.clipStartSec) : 0);
  const selection = hasClip
    ? { kind: "clip" as const, startSec: Math.round(clipStart * 10) / 10, durationSec: Math.max(5, Math.min(600, Math.round(clipDuration))) }
    : { kind: "full" as const };
  const outputKind = hasClip ? "clip" : "full";
  const jobId = input.jobId ?? randomUUID();
  const request = {
    protocol: WHALE_SONG_PROTOCOL,
    jobId,
    outputKind,
    selection,
    source: {
      filename: sourceName,
      mimeType: sourceMime,
      sizeBytes: sourceBytes.length,
      sha256: sourceSha,
    },
    voice: {
      kind: "rvc",
      id: voice.id,
      name: voice.name ?? voice.id,
      fingerprint: `mounted:${voice.id}`,
      mountedId: voice.id,
      modelSha256: voice.model.sha256,
      ...(voice.index ? { indexSha256: voice.index.sha256 } : {}),
    },
    processing: {
      keySemitones,
      keepHarmony: input.keepHarmony ?? config.keepHarmony,
      eqAndDeartifact: input.eqDeblur ?? config.eqDeblur,
      loudnessTarget: input.loudnessMatch ?? config.loudnessMatch,
      instrumental: input.instrumental ?? config.instrumental,
    },
  };
  const form = new FormData();
  form.append("request", JSON.stringify(request));
  form.append("source", new Blob([sourceBytes], { type: sourceMime }), sourceName);
  const headers: Record<string, string> = { Accept: "application/json", "Idempotency-Key": jobId };
  if (config.apiKey.trim()) headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  let remoteJobId: string;
  try {
    const submitted = await requestJson(fetchImpl, `${baseUrl}/v1/cover-jobs`, { method: "POST", headers, body: form }, timeout, options.signal);
    remoteJobId = parseJobId(submitted);
  } catch (error) {
    fail(error);
  }
  remoteJobId = remoteJobId!;
  let wavDescriptor: ArtifactDescriptor | undefined;
  let mp3Descriptor: ArtifactDescriptor | undefined;
  const pollIntervalMs = Math.max(10, Math.min(10000, options.pollIntervalMs ?? DEFAULT_POLL_MS));
  for (;;) {
    let state: ReturnType<typeof parseJobStatus>;
    try {
      const statusHeaders: Record<string, string> = { Accept: "application/json" };
      if (config.apiKey.trim()) statusHeaders.Authorization = `Bearer ${config.apiKey.trim()}`;
      const rawStatus = await requestJson(fetchImpl, `${baseUrl}/v1/cover-jobs/${encodeURIComponent(remoteJobId)}`, { method: "GET", headers: statusHeaders }, timeout, options.signal);
      state = parseJobStatus(rawStatus, remoteJobId);
    } catch (error) {
      fail(error);
    }
    state = state!;
    input.onProgress?.({ status: state.status, stage: state.stage, progress: state.progress });
    if (state.status === "completed") {
      wavDescriptor = state.wav;
      mp3Descriptor = state.mp3;
      break;
    }
    if (state.status === "failed") throw new Error(`鲸鱼歌声翻唱失败（${state.error ?? "engine_error"}）`);
    if (state.status === "cancelled") throw new Error("鲸鱼歌声翻唱任务已在外部引擎取消");
    try {
      await sleep(pollIntervalMs, signal);
    } catch (error) {
      fail(error);
    }
  }
  const preferMp3 = config.format.trim().toLowerCase() === "mp3";
  let downloaded: { bytes: Buffer; headers: ArtifactDescriptor } | null = null;
  let kind: "wav" | "mp3" = preferMp3 ? "mp3" : "wav";
  try {
    downloaded = preferMp3
      ? await downloadArtifact(fetchImpl, baseUrl, config, remoteJobId, "mp3", mp3Descriptor, signal)
      : null;
    if (!downloaded) {
      kind = "wav";
      downloaded = await downloadArtifact(fetchImpl, baseUrl, config, remoteJobId, "wav", wavDescriptor, signal);
    }
  } catch (error) {
    fail(error);
  }
  if (!downloaded) throw new Error("鲸鱼歌声引擎没有返回可用成品");
  const info = kind === "wav" ? wavInfo(new Uint8Array(downloaded.bytes)) : null;
  const durationSec = kind === "wav"
    ? (wavDescriptor?.durationSec ?? downloaded.headers.durationSec ?? info?.seconds)
    : undefined;
  return {
    mime: kind === "mp3" ? "audio/mpeg" : "audio/wav",
    base64: downloaded.bytes.toString("base64"),
    bytes: downloaded.bytes.length,
    sampleRate: info?.rate ?? 0,
    voice: voice.name ?? voice.id,
    engine: "whale-song",
    style: "whale-song",
    voiceId: voice.id,
    remoteJobId,
    ...(durationSec ? { seconds: durationSec } : {}),
  };
}
