/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 设置页「测试连接」：按当前填写的风格、地址与令牌探测模型名称与音色名称。
 * 使用尽力而为策略：
 *   - ZONOS：模型 GET /v1/models，音色 GET /v2/speakers；ASR 模型固定 SenseVoice。
 *   - OpenAI 兼容：模型 GET /v1/models（或 /models）；音色先尝试常见 voices 接口，失败时回退内置常见音色。
 *   - DeepSeek：模型 GET /models（兼容 /v1/models）；音色固定 stella / tide。
 * 返回的标签来自外部服务，页面必须用 textContent 渲染；这里限制数量与长度。
 */
import { detailOf, describeFetchError, normalizeBaseUrl } from "../shared/http.ts";
import { normalizeAsrStyle } from "../shared/asr.ts";
import { normalizeTtsStyle } from "../shared/tts.ts";

export type ProbeKind = "asr" | "tts";
export type ProbeOption = { id: string; label?: string };
export type ProbeInput = {
  kind: ProbeKind;
  style?: string;
  baseUrl?: string;
  apiKey?: string;
  clearKey?: boolean;
};
export type ProbeResult = {
  ok: boolean;
  kind: ProbeKind;
  style: string;
  baseUrl?: string;
  models: ProbeOption[];
  voices: ProbeOption[];
  notes?: string[];
  warnings?: string[];
  error?: string;
};
export type ProbeRequest = {
  kind: ProbeKind;
  style: string;
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetch?: (url: string, init?: any) => Promise<any>;
};

const MAX_OPTIONS = 200;
const MAX_BODY_CHARS = 2 * 1024 * 1024;
const MAX_LABEL_CHARS = 160;

export const OPENAI_TTS_VOICES: ProbeOption[] = [
  "alloy", "ash", "ballad", "coral", "echo", "fable", "marin", "nova", "onyx", "sage", "shimmer", "verse", "cedar",
].map((id) => ({ id }));
export const DEEPSEEK_TTS_VOICES: ProbeOption[] = [
  { id: "stella", label: "海星·女" },
  { id: "tide", label: "暗潮·男" },
];
export const ZONOS_ASR_MODELS: ProbeOption[] = [
  { id: "sensevoice", label: "SenseVoice（ZONOS 本地 ASR）" },
];

type Attempt =
  | { ok: true; url: string; status: number; body: any }
  | { ok: false; url: string; status: number; body: any; error: string; aborted?: boolean; network?: boolean };

type TryResult = { ok: boolean; items: ProbeOption[]; attempt?: Attempt };

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, "") + path;
}

function modelUrls(base: string): string[] {
  const b = base.replace(/\/+$/, "");
  if (/\/v1$/i.test(b)) return uniqueStrings([`${b}/models`, `${b.slice(0, -3)}/models`, `${b.slice(0, -3)}/v1/models`]);
  return uniqueStrings([`${b}/v1/models`, `${b}/models`]);
}

function voiceUrls(base: string): string[] {
  const b = base.replace(/\/+$/i, "");
  const suffix = ["/audio/voices", "/voices", "/tts/voices", "/audio/speech/voices"];
  if (/\/v1$/i.test(b)) return suffix.flatMap((item) => [`${b}${item}`, `${b.slice(0, -3)}${item}`]).filter((v, i, a) => a.indexOf(v) === i);
  return suffix.flatMap((item) => [`${b}/v1${item}`, `${b}${item}`]).filter((v, i, a) => a.indexOf(v) === i);
}

function cleanText(value: unknown, max = MAX_LABEL_CHARS): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, max);
}

function normalizeOptions(raw: unknown, kind: "model" | "voice"): ProbeOption[] {
  let list: unknown[];
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === "object") {
    const source = raw as any;
    const candidates = kind === "voice"
      ? [source.speakers, source.voices, source.data?.speakers, source.data?.voices, source.data, source.items, source.result?.data]
      : [source.data, source.models, source.data?.models, source.items, source.result?.data];
    list = candidates.find((value) => Array.isArray(value)) ?? [];
  } else list = [];
  const out: ProbeOption[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (out.length >= MAX_OPTIONS) break;
    let id = "";
    let label = "";
    if (typeof item === "string") id = cleanText(item);
    else if (item && typeof item === "object") {
      const entry = item as any;
      id = kind === "voice"
        ? cleanText(entry.id ?? entry.voice_id ?? entry.voice ?? entry.name ?? entry.value)
        : cleanText(entry.id ?? entry.name ?? entry.model);
      label = cleanText(entry.label ?? entry.display_name ?? entry.title ?? entry.original_name ?? entry.name);
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(label && label !== id ? { id, label } : { id });
  }
  return out;
}

function httpHint(status: number, isZonos: boolean): string {
  if (status === 401 || status === 403) {
    return isZonos ? "鉴权失败（ZONOS 通常无需令牌，请检查地址是否指向了需要鉴权的服务）" : "鉴权失败（检查令牌 / API Key）";
  }
  if (status === 404 || status === 405) return "接口不存在（检查服务地址或接口风格）";
  if (status === 429) return "请求过多或额度不足";
  if (status >= 500) return "服务端错误或暂不可用";
  return "";
}

function attemptMessage(attempt: Attempt | undefined, isZonos: boolean): string {
  if (!attempt) return "无法获取列表";
  if (attempt.ok) return "";
  if (attempt.network || attempt.status === 0) return attempt.error;
  const hint = httpHint(attempt.status, isZonos);
  return `${attempt.error}${hint ? `；${hint}` : ""}`;
}

function makeError(kind: ProbeKind, style: string, base: string | undefined, error: string): ProbeResult {
  return { ok: false, kind, style, ...(base ? { baseUrl: base } : {}), models: [], voices: [], error };
}

export async function probeProvider(request: ProbeRequest): Promise<ProbeResult> {
  const kind: ProbeKind = request.kind === "tts" ? "tts" : "asr";
  const style = kind === "tts" ? normalizeTtsStyle(request.style) : normalizeAsrStyle(request.style);
  const base = normalizeBaseUrl(request.baseUrl);
  if (!base) return makeError(kind, style, undefined, "请先填写有效的服务地址（IP:端口、域名或 http(s):// URL）");
  const isZonos = style === "zonos";
  const apiKey = typeof request.apiKey === "string" ? request.apiKey.trim() : "";
  const timeoutMs = Math.max(1000, Math.floor(request.timeoutMs ?? 10000));
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  const fetchImpl = request.fetch ?? ((url: string, init?: any) => fetch(url, init));
  const headers: Record<string, string> = { Accept: "application/json" };
  if (!isZonos && apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const abortedAttempt = (url: string): Attempt => {
    const message = request.signal?.aborted
      ? "测试连接已取消"
      : `测试连接超时（${Math.round(timeoutMs / 1000)} 秒）`;
    return { ok: false, url, status: 0, body: null, error: message, aborted: true };
  };

  const getJson = async (url: string): Promise<Attempt> => {
    if (signal.aborted) return abortedAttempt(url);
    let response: any;
    try {
      response = await fetchImpl(url, { method: "GET", headers, signal });
    } catch (error) {
      if (signal.aborted) return abortedAttempt(url);
      return { ok: false, url, status: 0, body: null, error: "连接失败：" + describeFetchError(error), network: true };
    }
    let raw = "";
    try {
      raw = typeof response.text === "function" ? await response.text() : "";
    } catch (error) {
      if (signal.aborted) return abortedAttempt(url);
      return { ok: false, url, status: 0, body: null, error: "读取响应失败：" + describeFetchError(error), network: true };
    }
    if (raw.length > MAX_BODY_CHARS) raw = raw.slice(0, MAX_BODY_CHARS);
    let body: any = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    const status = Number(response.status ?? 0);
    if (!response.ok) {
      const detail = detailOf(body ?? raw.slice(0, 300));
      return { ok: false, url, status, body, error: `HTTP ${status}${detail ? `：${detail}` : ""}` };
    }
    return { ok: true, url, status, body };
  };

  const tryUrls = async (urls: string[], parse: (body: any) => ProbeOption[]): Promise<TryResult> => {
    let last: Attempt | undefined;
    for (const url of urls) {
      const attempt = await getJson(url);
      if (attempt.ok) {
        const items = parse(attempt.body);
        if (items.length) return { ok: true, items, attempt };
        last = { ok: false, url, status: attempt.status, body: attempt.body, error: "HTTP 200：返回的列表为空" };
        continue;
      }
      last = attempt;
      if (attempt.aborted || attempt.network || attempt.status === 401 || attempt.status === 403) break;
    }
    return { ok: false, items: [], attempt: last };
  };

  const notes: string[] = [];
  const warnings: string[] = [];
  const finish = (models: ProbeOption[], voices: ProbeOption[]): ProbeResult => ({
    ok: true,
    kind,
    style,
    baseUrl: base,
    models,
    voices,
    ...(notes.length ? { notes } : {}),
    ...(warnings.length ? { warnings } : {}),
  });

  if (isZonos) {
    // ZONOS 本地：/v1/models（TTS 模型）+ /v2/speakers（默认音色）；ASR 模型固定 SenseVoice。
    const modelsProbe = await tryUrls(modelUrls(base), (body) => normalizeOptions(body, "model"));
    if (modelsProbe.attempt && (modelsProbe.attempt as any).aborted) return makeError(kind, style, base, attemptMessage(modelsProbe.attempt, true));
    let healthAttempt: Attempt | undefined;
    let healthOk = false;
    if (!modelsProbe.ok) {
      healthAttempt = await getJson(joinUrl(base, "/v2/health"));
      healthOk = healthAttempt.ok;
      if (healthAttempt.ok === false && (healthAttempt as any).aborted) return makeError(kind, style, base, attemptMessage(healthAttempt, true));
    }
    if (kind === "asr") {
      if (!modelsProbe.ok && !healthOk) {
        return makeError(kind, style, base, attemptMessage(healthAttempt ?? modelsProbe.attempt, true));
      }
      notes.push("ZONOS 本地 ASR 模型固定为 SenseVoice（/v1/models 返回的是 TTS 模型）");
      return finish(ZONOS_ASR_MODELS, []);
    }
    const voicesProbe = await tryUrls([joinUrl(base, "/v2/speakers")], (body) => normalizeOptions(body, "voice"));
    if (voicesProbe.attempt && (voicesProbe.attempt as any).aborted) return makeError(kind, style, base, attemptMessage(voicesProbe.attempt, true));
    if (!modelsProbe.ok && !voicesProbe.ok) {
      return makeError(kind, style, base, attemptMessage(voicesProbe.attempt ?? healthAttempt ?? modelsProbe.attempt, true));
    }
    if (modelsProbe.ok) notes.push("模型来自 /v1/models");
    else warnings.push(`模型列表获取失败：${attemptMessage(modelsProbe.attempt ?? healthAttempt, true)}`);
    if (voicesProbe.ok) {
      notes.push("音色来自 /v2/speakers");
      if (!voicesProbe.items.length) warnings.push("服务返回了空的音色列表（未挂载默认音色时可用 seed 固定随机音色）");
    } else if (modelsProbe.ok) {
      warnings.push(`音色列表获取失败：${attemptMessage(voicesProbe.attempt, true)}`);
    }
    return finish(modelsProbe.items, voicesProbe.items);
  }

  // OpenAI / DeepSeek：先取模型列表（同时验证地址与令牌）。
  const modelsProbe = await tryUrls(modelUrls(base), (body) => normalizeOptions(body, "model"));
  if (modelsProbe.attempt && (modelsProbe.attempt as any).aborted) {
    return makeError(kind, style, base, attemptMessage(modelsProbe.attempt, false));
  }

  if (style === "deepseek") {
    if (!modelsProbe.ok) return makeError(kind, style, base, attemptMessage(modelsProbe.attempt, false));
    notes.push("模型来自 /models 或 /v1/models");
    if (kind === "asr") return finish(modelsProbe.items, []);
    notes.push("DeepSeek TTS 音色为内置固定列表（stella / tide）");
    return finish(modelsProbe.items, DEEPSEEK_TTS_VOICES);
  }

  // OpenAI 兼容：模型列表必须可用，或至少音色接口可用（部分 TTS 网关不暴露 /v1/models）。
  if (kind === "asr") {
    if (!modelsProbe.ok) return makeError(kind, style, base, attemptMessage(modelsProbe.attempt, false));
    notes.push("模型来自 /v1/models 或 /models");
    return finish(modelsProbe.items, []);
  }

  const voicesProbe = await tryUrls(voiceUrls(base), (body) => normalizeOptions(body, "voice"));
  if (voicesProbe.attempt && (voicesProbe.attempt as any).aborted) {
    return makeError(kind, style, base, attemptMessage(voicesProbe.attempt, false));
  }
  const voiceApiOk = voicesProbe.ok && voicesProbe.items.length > 0;
  if (!modelsProbe.ok && !voiceApiOk) {
    return makeError(kind, style, base, attemptMessage(modelsProbe.attempt ?? voicesProbe.attempt, false));
  }
  let voices: ProbeOption[];
  if (voiceApiOk) {
    voices = voicesProbe.items;
    notes.push("音色来自服务端音色列表接口");
  } else {
    voices = OPENAI_TTS_VOICES;
    warnings.push("服务未提供可用的音色列表接口，已回退 OpenAI 兼容内置音色列表（以服务端实际支持为准）");
  }
  if (modelsProbe.ok) {
    notes.push("模型来自 /v1/models 或 /models");
    if (!modelsProbe.items.length) warnings.push("服务返回了空的模型列表");
  } else {
    warnings.push(`模型列表获取失败：${attemptMessage(modelsProbe.attempt, false)}`);
  }
  return finish(modelsProbe.items, voices);
}
