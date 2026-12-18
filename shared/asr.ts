/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 远程 ASR 客户端：ZONOS 本地 / OpenAI 兼容 /v1/audio/transcriptions 与 DeepSeek /v1/tools/asr。 */
import { detailOf, describeFetchError, errorMessage, normalizeBaseUrl } from "./http.ts";
import {
  decodeSilkToWav,
  isOggOpus,
  isSilk,
  rejectDeepSeekAudio,
  transcodeToWav,
  wavInfo,
} from "./audio.ts";

export const ASR_STYLES = ["zonos", "openai", "deepseek"] as const;
export type AsrStyle = (typeof ASR_STYLES)[number];
export const ASR_LANGUAGE_CODES = ["auto", "zh", "en", "ja", "ko", "yue"] as const;

export type AsrConfig = {
  style: AsrStyle;
  baseUrl: string;
  apiKey: string;
  model: string;
  language: string;
  timeoutMs: number;
  ffmpegPath: string;
};

export type AsrTranscript = {
  text: string;
  durationMs: number;
  requestId: string;
  engine: AsrStyle;
};

export type FetchLike = (url: string, init?: any) => Promise<any>;

export function normalizeAsrStyle(value: unknown): AsrStyle {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (raw === "deepseek") return "deepseek";
  if (raw === "zonos" || raw === "zonos3" || raw === "zonos3-mini") return "zonos";
  return "openai";
}

export function normalizeAsrLanguage(value: unknown, fallback = "auto"): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase().replace(/_/g, "-") : "";
  if (!raw) return fallback;
  const aliases: Record<string, string> = {
    cmn: "zh", "zh-cn": "zh", "zh-sg": "zh", "zh-tw": "zh", "zh-hant": "zh", "zh-hans": "zh",
    chinese: "zh", english: "en", japanese: "ja", korean: "ko",
    "yue-hk": "yue", "yue-hant": "yue", cantonese: "yue",
  };
  const code = aliases[raw] ?? raw;
  return (ASR_LANGUAGE_CODES as readonly string[]).includes(code) ? code : fallback;
}

async function readError(response: any): Promise<string> {
  const raw = await response.text?.().catch?.(() => "") ?? "";
  let body: any = raw;
  try { body = raw ? JSON.parse(raw) : null; } catch { /* keep raw */ }
  return detailOf(body);
}

function fileMeta(bytes: Uint8Array, options: { filename?: string; mime?: string }): { filename: string; mime: string } {
  const info = wavInfo(bytes);
  let filename = options.filename?.trim() || "";
  let mime = options.mime?.trim() || "";
  if (!filename) filename = isOggOpus(bytes) ? "speech.ogg" : info ? "speech.wav" : "speech.bin";
  if (!mime) mime = isOggOpus(bytes) ? "audio/ogg" : info ? "audio/wav" : "application/octet-stream";
  return { filename, mime };
}

export async function transcribeRemoteAudio(
  config: AsrConfig,
  bytes: Uint8Array,
  options: { filename?: string; mime?: string; language?: string; signal?: AbortSignal; fetch?: FetchLike } = {},
): Promise<AsrTranscript> {
  const base = normalizeBaseUrl(config.baseUrl);
  if (!base) throw new Error("ASR 地址无效：请填写 http(s):// 主机或地址");
  if (!bytes.length) throw new Error("音频为空");
  const isZonos = config.style === "zonos";
  const isDeepSeek = config.style === "deepseek";
  const label = isZonos ? "ZONOS ASR" : "ASR";
  let upload = bytes;
  let filename = options.filename?.trim() || "";
  let mime = options.mime?.trim() || "";
  // QQ / 微信语音是 SILK v3：先用内置 WASM 解成 WAV 再上传（ZONOS / OpenAI / DeepSeek 都适用）。
  if (isSilk(upload)) {
    upload = await decodeSilkToWav(upload);
    filename = "speech.wav";
    mime = "audio/wav";
  }
  // ZONOS 服务端自带 ffmpeg 解码，非 WAV 无需本地转码；DeepSeek 仅接受 16 位 WAV / Ogg Opus。
  if (isDeepSeek && !wavInfo(upload) && !isOggOpus(upload)) {
    if (!config.ffmpegPath) throw new Error("DeepSeek ASR 只支持 16 位 PCM WAV 或 Ogg Opus；请配置 ffmpegPath 转码");
    upload = await transcodeToWav(config.ffmpegPath, upload, Math.min(config.timeoutMs, 60000), options.signal);
    filename = "speech.wav";
    mime = "audio/wav";
  }
  if (isDeepSeek) {
    const reason = rejectDeepSeekAudio(upload);
    if (reason) throw new Error(reason);
  }
  const meta = fileMeta(upload, { filename, mime });
  const copy = new ArrayBuffer(upload.byteLength);
  new Uint8Array(copy).set(upload);
  const form = new FormData();
  form.append("file", new Blob([copy], { type: meta.mime }), meta.filename);
  const headers: Record<string, string> = { Accept: "application/json" };
  // ZONOS 本地 ASR 不需要鉴权；只有 OpenAI 兼容 / DeepSeek 才发送已配置的 Bearer Key。
  if (!isZonos && config.apiKey.trim()) headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  let url: string;
  if (isDeepSeek) {
    url = `${base}/v1/tools/asr`;
  } else {
    url = `${base}/v1/audio/transcriptions`;
    form.append("model", config.model.trim() || "sensevoice");
    const language = normalizeAsrLanguage(options.language ?? config.language);
    if (isZonos) {
      // 与 ZONOS 旧插件一致：SenseVoice + language（auto 也传）+ verbose_json（带 duration 秒数）。
      form.append("language", language);
      form.append("response_format", "verbose_json");
    } else {
      if (language !== "auto") form.append("language", language);
      form.append("response_format", "json");
    }
  }

  const timeout = AbortSignal.timeout(Math.max(1000, config.timeoutMs));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  let response: any;
  try {
    response = await fetchImpl(url, { method: "POST", headers, body: form, signal });
  } catch (error) {
    if (options.signal?.aborted) throw new Error("已取消");
    if (timeout.aborted) throw new Error(`${label} 请求超时（${Math.round(config.timeoutMs / 1000)} 秒）`);
    throw new Error(`${label} 请求失败：` + describeFetchError(error));
  }
  if (!response.ok) {
    const status = Number(response.status ?? 0);
    const detail = await readError(response);
    const hint = status === 401 || status === 403
      ? (isZonos ? "鉴权失败（ZONOS 无需 Key，请检查 baseUrl 是否指向了需要鉴权的服务）" : "鉴权失败（检查 API Key）")
      : status === 404
        ? (isZonos ? "接口不存在（旧版镜像或 --only tts 模式没有 ASR）" : "接口不存在（检查 baseUrl / style / 服务端是否支持该接口）")
        : status === 413
          ? (isZonos ? "音频超过上传上限" : "音频超过上传大小上限")
          : status === 429 ? "请求过多或额度不足"
            : status === 503
              ? (isZonos ? "服务端 ASR 未启用或模型未找到" : "服务端 ASR 未启用或繁忙")
              : status === 504 ? "服务端识别超时"
                : status === 400 ? "请求参数或音频格式无效"
                  : "";
    throw new Error(`${label} 失败（HTTP ${status}）${hint ? `：${hint}` : ""}${detail ? `；${detail}` : ""}`);
  }
  const raw = await response.text?.().catch?.(() => "") ?? "";
  let body: any = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
  const text = typeof body.text === "string" ? body.text
    : typeof body.transcription === "string" ? body.transcription
    : typeof body.data?.text === "string" ? body.data.text
    : "";
  if (!text && !body.text && !body.transcription) {
    if (raw && !raw.trimStart().startsWith("{")) throw new Error("ASR 服务返回了非 JSON 响应：" + raw.slice(0, 120));
    throw new Error("ASR 响应中没有 text 字段");
  }
  const durationSeconds = Number(body.duration ?? 0);
  const durationMs = Number.isFinite(Number(body.duration_ms))
    ? Number(body.duration_ms)
    : Number.isFinite(durationSeconds) && durationSeconds > 0
      ? Math.round(durationSeconds * 1000)
      : 0;
  return {
    text: String(text).trim(),
    durationMs,
    requestId: String(body.request_id ?? body.id ?? ""),
    engine: config.style,
  };
}

export function asrLabel(config: Pick<AsrConfig, "style" | "baseUrl" | "model">): string {
  if (!normalizeBaseUrl(config.baseUrl)) return "未配置";
  if (config.style === "deepseek") return `DeepSeek（${config.baseUrl}）`;
  if (config.style === "zonos") return `ZONOS 本地（${config.model || "sensevoice"} · ${config.baseUrl}）`;
  return `OpenAI 兼容（${config.model || "sensevoice"} · ${config.baseUrl}）`;
}

export { errorMessage };
