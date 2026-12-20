/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 唱歌子插件核心：调用远程唱歌/歌声合成 API（支持 OpenAI 兼容 / 自定义 JSON 接口）。 */
import { detailOf, describeFetchError, errorMessage, isRecord, normalizeBaseUrl, text, whole, bool } from "../../shared/http.ts";
import { wavInfo } from "../../shared/audio.ts";

export type SingStyle = "custom" | "openai" | "whale-song";
export type SingConfig = {
  enabled: boolean;
  style: SingStyle;
  baseUrl: string;
  apiKey: string;
  path: string;
  model: string;
  voice: string;
  language: string;
  format: string;
  timeoutMs: number;
  maxChars: number;
  extraJson: string;
  keySemitones: number;
  keepHarmony: boolean;
  eqDeblur: boolean;
  loudnessMatch: boolean;
  instrumental: boolean;
};

export const SING_DEFAULTS: SingConfig = {
  enabled: true,
  style: "custom",
  baseUrl: "",
  apiKey: "",
  path: "/v1/audio/singing",
  model: "",
  voice: "",
  language: "zh",
  format: "wav",
  timeoutMs: 600000,
  maxChars: 1000,
  extraJson: "",
  keySemitones: 0,
  keepHarmony: false,
  eqDeblur: true,
  loudnessMatch: true,
  instrumental: true,
};

export function normalizeSingConfig(raw: unknown): SingConfig {
  const source = isRecord(raw) ? raw : {};
  const style: SingStyle = source.style === "openai" ? "openai" : source.style === "whale-song" ? "whale-song" : "custom";
  const rawPath = text(source.path, SING_DEFAULTS.path, 500).trim();
  const defaultPath = style === "openai" ? "/v1/audio/speech" : "/v1/audio/singing";
  let path = rawPath || defaultPath;
  if (!/^https?:\/\//i.test(path) && !path.startsWith("/")) path = "/" + path;
  const format = text(source.format, "wav", 20).trim().toLowerCase() || "wav";
  const semitones = Number(source.keySemitones);
  return {
    enabled: bool(source.enabled, SING_DEFAULTS.enabled),
    style,
    baseUrl: normalizeBaseUrl(source.baseUrl),
    apiKey: text(source.apiKey, "", 500).trim(),
    path,
    model: text(source.model, "", 120).trim(),
    voice: text(source.voice, "", 120).trim(),
    language: text(source.language, SING_DEFAULTS.language, 16).trim() || SING_DEFAULTS.language,
    format,
    timeoutMs: whole(source.timeoutMs, SING_DEFAULTS.timeoutMs, 5000, 3600000),
    maxChars: whole(source.maxChars, SING_DEFAULTS.maxChars, 20, 10000),
    extraJson: text(source.extraJson, "", 8000),
    keySemitones: Number.isFinite(semitones) ? Math.max(-12, Math.min(12, Math.round(semitones))) : SING_DEFAULTS.keySemitones,
    keepHarmony: bool(source.keepHarmony, SING_DEFAULTS.keepHarmony),
    eqDeblur: bool(source.eqDeblur, SING_DEFAULTS.eqDeblur),
    loudnessMatch: bool(source.loudnessMatch, SING_DEFAULTS.loudnessMatch),
    instrumental: bool(source.instrumental, SING_DEFAULTS.instrumental),
  };
}

export type SingAudio = {
  mime: string;
  base64: string;
  bytes: number;
  sampleRate: number;
  voice: string;
  engine: "sing" | "whale-song";
  style: SingStyle;
  voiceId?: string;
  remoteJobId?: string;
  seconds?: number;
};

export type SingFetch = (url: string, init?: any) => Promise<any>;

export function endpointOf(config: Pick<SingConfig, "baseUrl" | "path">): string {
  if (/^https?:\/\//i.test(config.path)) return config.path;
  const base = normalizeBaseUrl(config.baseUrl);
  if (!base) throw new Error("唱歌服务地址未配置：请填写 baseUrl 或完整 URL path");
  return `${base}${config.path.startsWith("/") ? config.path : "/" + config.path}`;
}

export function parseExtraJson(raw: string): Record<string, unknown> {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error("extraJson 不是合法 JSON：" + errorMessage(error));
  }
  if (!isRecord(parsed)) throw new Error("extraJson 必须是 JSON 对象");
  return parsed;
}

async function fetchAudioFromUrl(url: string, headers: Record<string, string>, signal: AbortSignal, fetchImpl: SingFetch): Promise<{ bytes: Buffer; mime: string }> {
  let response: any;
  try {
    response = await fetchImpl(url, { method: "GET", headers, signal });
  } catch (error) {
    throw new Error("下载唱歌服务返回的音频地址失败：" + describeFetchError(error));
  }
  if (!response.ok) throw new Error(`下载唱歌音频失败：HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const mime = String(response.headers?.get?.("content-type") ?? "").split(";")[0].trim() || "audio/wav";
  return { bytes, mime };
}

export async function synthesizeSing(
  config: SingConfig,
  input: { text: string; voice?: string; language?: string; model?: string },
  options: { signal?: AbortSignal; fetch?: SingFetch } = {},
): Promise<SingAudio> {
  const url = endpointOf(config);
  const textValue = String(input?.text ?? "").trim();
  if (!textValue) throw new Error("没有要唱的内容");
  const length = Array.from(textValue).length;
  if (length > config.maxChars) throw new Error(`歌词/文本 ${length} 字，超过上限 ${config.maxChars} 字`);
  const extra = parseExtraJson(config.extraJson);
  const voice = String(input?.voice ?? "").trim() || config.voice;
  const language = String(input?.language ?? "").trim() || config.language;
  const model = String(input?.model ?? "").trim() || config.model;
  const format = config.format || "wav";
  let body: Record<string, unknown>;
  if (config.style === "openai") {
    body = {
      model: model || "tts-1",
      input: textValue,
      voice: voice || "alloy",
      response_format: format,
      ...extra,
    };
  } else {
    body = {
      text: textValue,
      ...(voice ? { voice } : {}),
      ...(model ? { model } : {}),
      ...(language ? { language } : {}),
      format,
      ...extra,
    };
  }
  const payload = JSON.stringify(body);
  if (Buffer.byteLength(payload, "utf8") > 1024 * 1024) throw new Error("唱歌请求体超过 1 MiB 上限");
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "audio/*, application/json" };
  if (config.apiKey.trim()) headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  const fetchImpl: SingFetch = options.fetch ?? ((target, init) => fetch(target, init));
  const timeout = AbortSignal.timeout(Math.max(1000, config.timeoutMs));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: any;
  try {
    response = await fetchImpl(url, { method: "POST", headers, body: payload, signal });
  } catch (error) {
    if (options.signal?.aborted) throw new Error("已取消");
    if (timeout.aborted) throw new Error(`唱歌请求超时（${Math.round(config.timeoutMs / 1000)} 秒）`);
    throw new Error("唱歌请求失败：" + describeFetchError(error));
  }
  if (!response.ok) {
    const raw = await response.text?.().catch?.(() => "") ?? "";
    let parsed: any = raw;
    try { parsed = raw ? JSON.parse(raw) : null; } catch { /* keep raw */ }
    const status = Number(response.status ?? 0);
    const hint = status === 401 || status === 403 ? "鉴权失败（检查 API Key）"
      : status === 404 ? "接口不存在（检查 baseUrl / path / style）"
      : status === 429 ? "请求过多或额度不足"
      : status === 503 ? "服务繁忙"
      : status === 504 ? "服务端合成超时"
      : status === 400 ? "参数无效或文本未通过审核"
      : "";
    throw new Error(`唱歌失败（HTTP ${status}）${hint ? `：${hint}` : ""}${detailOf(parsed) ? `；${detailOf(parsed)}` : ""}`);
  }
  const contentType = String(response.headers?.get?.("content-type") ?? "").toLowerCase();
  let bytes: Buffer;
  let mime: string;
  if (contentType.includes("application/json")) {
    const raw = await response.text();
    let parsed: any;
    try { parsed = JSON.parse(raw); } catch { throw new Error("唱歌服务返回了非法 JSON"); }
    const candidate = parsed?.audio_base64 ?? parsed?.audioBase64 ?? parsed?.audio ?? parsed?.data?.audio ?? parsed?.data;
    if (typeof candidate === "string" && candidate) {
      const clean = candidate.replace(/^data:[^,]+,/, "");
      bytes = Buffer.from(clean, "base64");
      mime = /wav/i.test(format) ? "audio/wav" : `audio/${format}`;
    } else if (typeof parsed?.url === "string" && /^https?:\/\//i.test(parsed.url)) {
      const downloaded = await fetchAudioFromUrl(parsed.url, config.apiKey.trim() ? { Authorization: `Bearer ${config.apiKey.trim()}` } : {}, signal, fetchImpl);
      bytes = downloaded.bytes;
      mime = downloaded.mime;
    } else {
      throw new Error("唱歌服务返回 JSON，但没有 audio_base64/audio/url 字段");
    }
  } else {
    bytes = Buffer.from(await response.arrayBuffer());
    mime = contentType && !contentType.includes("octet-stream") ? contentType.split(";")[0].trim() : (/wav/i.test(format) ? "audio/wav" : `audio/${format}`);
  }
  if (!bytes.length) throw new Error("唱歌返回的音频为空");
  const info = wavInfo(new Uint8Array(bytes));
  return {
    mime,
    base64: bytes.toString("base64"),
    bytes: bytes.length,
    sampleRate: info?.rate ?? 0,
    voice: voice || (config.style === "openai" ? "alloy" : "(默认)"),
    engine: "sing",
    style: config.style,
  };
}

export { SING_DEFAULTS as DEFAULTS };
