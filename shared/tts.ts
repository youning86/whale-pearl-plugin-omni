/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 远程 TTS 客户端：支持 ZONOS 原生 /v2/generate、OpenAI 兼容 /v1/audio/speech、DeepSeek /v1/tools/tts。 */
import { detailOf, describeFetchError, errorMessage, normalizeBaseUrl } from "./http.ts";
import { wavInfo } from "./audio.ts";

export const TTS_STYLES = ["zonos", "openai", "deepseek"] as const;
export type TtsStyle = (typeof TTS_STYLES)[number];

export type TtsConfig = {
  style: TtsStyle;
  baseUrl: string;
  apiKey: string;
  model: string;
  voice: string;
  language: string;
  seed: number;
  timeoutMs: number;
  maxChars: number;
};

export type TtsAudio = {
  mime: string;
  base64: string;
  bytes: number;
  sampleRate: number;
  voice: string;
  engine: TtsStyle;
};

export type FetchLike = (url: string, init?: any) => Promise<any>;

export function normalizeTtsStyle(value: unknown): TtsStyle {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (TTS_STYLES as readonly string[]).includes(raw) ? (raw as TtsStyle) : "zonos";
}

export function billingChars(text: string): number {
  let total = 0;
  for (const char of text) total += /\p{Script=Han}/u.test(char) ? 2 : 1;
  return total;
}

function requestSignal(timeoutMs: number, signal?: AbortSignal): { signal: AbortSignal; timedOut: () => boolean } {
  const timeout = AbortSignal.timeout(Math.max(1000, timeoutMs));
  return {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    timedOut: () => timeout.aborted && !signal?.aborted,
  };
}

async function readError(response: any): Promise<string> {
  const raw = await response.text?.().catch?.(() => "") ?? "";
  let body: any = raw;
  try { body = raw ? JSON.parse(raw) : null; } catch { /* keep raw */ }
  return detailOf(body);
}

export async function synthesizeTts(
  config: TtsConfig,
  input: { text: string; voice?: string; language?: string; seed?: number },
  options: { signal?: AbortSignal; fetch?: FetchLike } = {},
): Promise<TtsAudio> {
  const base = normalizeBaseUrl(config.baseUrl);
  if (!base) throw new Error("TTS 地址无效：请填写 http(s):// 主机或地址");
  const text = String(input?.text ?? "").trim();
  if (!text) throw new Error("没有要朗读的文本");
  const length = Array.from(text).length;
  if (length > config.maxChars) throw new Error(`文本 ${length} 字，超过上限 ${config.maxChars} 字`);
  const fetchImpl: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const { signal, timedOut } = requestSignal(config.timeoutMs, options.signal);
  const voice = String(input.voice ?? "").trim() || config.voice.trim();
  const language = String(input.language ?? "").trim() || config.language.trim() || "cmn";
  const seed = Number.isFinite(input.seed) ? Number(input.seed) : config.seed;
  let effectiveVoice = voice;

  let url: string;
  let method = "POST";
  let headers: Record<string, string>;
  let body: string | undefined;
  let accept = "audio/wav, application/json";

  if (config.style === "zonos") {
    url = `${base}/v2/generate`;
    headers = { "Content-Type": "application/json", Accept: accept };
    const payload: Record<string, unknown> = { text, language, format: "wav", stream: false };
    if (voice) payload.speaker_embedding_id = voice;
    if (Number.isFinite(seed) && seed >= 0) payload.seed = seed;
    body = JSON.stringify(payload);
  } else if (config.style === "openai") {
    url = `${base}/v1/audio/speech`;
    headers = { "Content-Type": "application/json", Accept: accept };
    if (config.apiKey.trim()) headers.Authorization = `Bearer ${config.apiKey.trim()}`;
    body = JSON.stringify({
      model: config.model.trim() || "tts-1",
      input: text,
      voice: voice || "alloy",
      response_format: "wav",
    });
  } else {
    url = `${base}/v1/tools/tts`;
    if (config.apiKey.trim()) headers = { Authorization: `Bearer ${config.apiKey.trim()}`, "Content-Type": "application/json", Accept: accept };
    else headers = { "Content-Type": "application/json", Accept: accept };
    const bills = billingChars(text);
    if (bills > 10000) throw new Error(`文本 ${bills} 个计费字符，超过 DeepSeek TTS 的 10000 上限`);
    const chosen = voice === "tide" || voice === "stella" ? voice : "stella";
    effectiveVoice = chosen;
    const payload = JSON.stringify({ text, voice_id: chosen, format: "wav", filter_markdown: true });
    if (Buffer.byteLength(payload, "utf8") > 64 * 1024) throw new Error("请求体超过 DeepSeek TTS 的 64 KiB 上限");
    body = payload;
  }

  let response: any;
  try {
    response = await fetchImpl(url, { method, headers, body, signal });
  } catch (error) {
    if (options.signal?.aborted) throw new Error("已取消");
    if (timedOut()) throw new Error(`TTS 请求超时（${Math.round(config.timeoutMs / 1000)} 秒）`);
    throw new Error("TTS 请求失败：" + describeFetchError(error));
  }
  if (!response.ok) {
    const status = Number(response.status ?? 0);
    const detail = await readError(response);
    const isZonos = config.style === "zonos";
    const hint = status === 401 || status === 403 ? "鉴权失败（检查 API Key 或接口权限）"
      : status === 404 ? "接口不存在（检查 baseUrl / style / 服务端版本）"
      : status === 429 ? "请求过多或额度不足"
      : status === 503 ? "服务繁忙"
      : status === 504 ? "服务端合成超时"
      : status === 400 ? (isZonos ? "参数无效（检查音色 id、语言或种子）或文本未通过审核" : "参数无效或文本未通过审核")
      : status === 422 ? "参数无效（请求字段校验失败，检查音色 id、语言或种子）"
      : "";
    throw new Error(`TTS 失败（HTTP ${status}）${hint ? `：${hint}` : ""}${detail ? `；${detail}` : ""}`);
  }
  const contentType = String(response.headers?.get?.("content-type") ?? "").toLowerCase();
  let bytes: Buffer;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new Error("读取 TTS 响应失败：" + errorMessage(error));
  }
  if (contentType.includes("application/json")) {
    // 个别 OpenAI 兼容服务以 JSON 返回 base64 音频。
    const parsed = JSON.parse(bytes.toString("utf8") || "{}");
    const encoded = parsed?.audio_base64 ?? parsed?.audioBase64 ?? parsed?.audio ?? parsed?.data?.audio ?? parsed?.data;
    if (typeof encoded !== "string" || !encoded) throw new Error("TTS 服务返回 JSON，但没有音频数据");
    const clean = encoded.replace(/^data:[^,]+,/, "");
    bytes = Buffer.from(clean, "base64");
  }
  // ZONOS /v2/generate 在 format:"wav", stream:false 下必须返回完整 WAV；短包不是可播放音频。
  if (config.style === "zonos" && bytes.length < 44) throw new Error(`ZONOS 返回的音频为空（${bytes.length} 字节）`);
  if (bytes.length === 0) throw new Error("TTS 返回的音频为空");
  const info = wavInfo(new Uint8Array(bytes));
  const mime = contentType.includes("application/json") || contentType.includes("octet-stream") || !contentType
    ? (info ? "audio/wav" : "audio/wav")
    : contentType.split(";")[0].trim();
  if (config.style === "zonos" && !info) throw new Error("ZONOS TTS 返回的不是合法 WAV（响应可能不完整）");
  if (config.style === "deepseek" && !info) throw new Error("DeepSeek TTS 返回的不是合法 WAV（响应可能不完整）");
  return {
    mime,
    base64: bytes.toString("base64"),
    bytes: bytes.length,
    sampleRate: info?.rate ?? (Number(response.headers?.get?.("x-audio-sample-rate")) || 0),
    voice: config.style === "deepseek" ? `deepseek:${effectiveVoice || "stella"}` : (voice || (config.style === "openai" ? "alloy" : `seed:${seed}`)),
    engine: config.style,
  };
}

export type TtsLabelConfig = Pick<TtsConfig, "style" | "baseUrl" | "model" | "voice">;

export function ttsLabel(config: TtsLabelConfig): string {
  if (!normalizeBaseUrl(config.baseUrl)) return "未配置";
  if (config.style === "zonos") return `ZONOS 原生（${config.baseUrl}）`;
  if (config.style === "openai") return `OpenAI 兼容（${config.model || "tts-1"} · ${config.voice || "alloy"}）`;
  return `DeepSeek（${config.voice || "stella"}）`;
}
