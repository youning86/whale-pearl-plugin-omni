/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 听说读写插件配置：四大功能各有独立开关，其余为各功能的远程服务参数。 */
import { bool, normalizeBaseUrl, text, whole } from "../shared/http.ts";
import { normalizeAsrLanguage, normalizeAsrStyle, type AsrStyle } from "../shared/asr.ts";
import { normalizeTtsStyle, type TtsStyle } from "../shared/tts.ts";

export type FeatureKey = "listen" | "speak" | "read" | "write";
export const FEATURE_KEYS: readonly FeatureKey[] = ["listen", "speak", "read", "write"] as const;
export const FEATURE_LABELS: Record<FeatureKey, string> = {
  listen: "听（ASR 语音识别）",
  speak: "说（TTS 语音合成 + 唱歌）",
  read: "读（图片 / 视频 / PDF / 文本）",
  write: "写（文件 / Shell + SVG / ComfyUI）",
};

export type Settings = {
  // 四大功能独立开关
  listenEnabled: boolean;
  speakEnabled: boolean;
  readEnabled: boolean;
  writeEnabled: boolean;

  // 听：远程 ASR
  asrStyle: AsrStyle;
  asrBaseUrl: string;
  asrApiKey: string;
  asrModel: string;
  asrLanguage: string;
  asrTimeoutMs: number;
  ffmpegPath: string;

  // 说：远程 TTS
  ttsStyle: TtsStyle;
  ttsBaseUrl: string;
  ttsApiKey: string;
  ttsModel: string;
  ttsVoice: string;
  ttsLanguage: string;
  ttsSeed: number;
  ttsMaxChars: number;
  ttsTimeoutMs: number;
  defaultPeer: string;
  keepAudio: boolean;

  // 读：图片 / 视频理解模式与画面准备
  readMode: "auto" | "remote" | "native";
  readDetail: "auto" | "overview" | "detail";
  readLayout: "frames" | "sheet";
  readFocus: "whole" | "auto";
  readSampleFps: number;
  // 读：远程多模态模型（OpenAI 兼容 /v1/chat/completions）
  readBaseUrl: string;
  readApiKey: string;
  readModel: string;
  readTimeoutMs: number;
  readMaxBytes: number;
  readMaxInlineBytes: number;
  readMaxFrames: number;
  readMaxChars: number;

  // 短期媒体引用（omni 服务 offerMedia/mediaRef：会话绑定、TTL、容量）
  mediaTtlSeconds: number;
  mediaMaxMiB: number;
  mediaTotalMiB: number;

  // 写：工作区与 Shell
  workspaceRoot: string;
  fileReadMaxBytes: number;
  shellTimeoutMs: number;
  shellMaxOutputChars: number;
};

export const CONFIG_FILE = "config.json";

export const DEFAULTS: Settings = {
  listenEnabled: true,
  speakEnabled: true,
  readEnabled: true,
  writeEnabled: true,

  asrStyle: "zonos",
  asrBaseUrl: "http://zonos3.lan",
  asrApiKey: "",
  asrModel: "sensevoice",
  asrLanguage: "auto",
  asrTimeoutMs: 60000,
  ffmpegPath: "",

  ttsStyle: "zonos",
  ttsBaseUrl: "http://zonos3.lan",
  ttsApiKey: "",
  ttsModel: "tts-1",
  ttsVoice: "",
  ttsLanguage: "cmn",
  ttsSeed: 12345,
  ttsMaxChars: 500,
  ttsTimeoutMs: 180000,
  defaultPeer: "",
  keepAudio: false,

  readMode: "auto",
  readDetail: "auto",
  readLayout: "frames",
  readFocus: "whole",
  readSampleFps: 2,
  readBaseUrl: "",
  readApiKey: "",
  readModel: "gpt-4o-mini",
  readTimeoutMs: 120000,
  readMaxBytes: 64 * 1024 * 1024,
  readMaxInlineBytes: 12 * 1024 * 1024,
  readMaxFrames: 8,
  readMaxChars: 50000,
  mediaTtlSeconds: 1800,
  mediaMaxMiB: 64,
  mediaTotalMiB: 256,

  workspaceRoot: "",
  fileReadMaxBytes: 1024 * 1024,
  shellTimeoutMs: 60000,
  shellMaxOutputChars: 20000,
};

function urlOr(value: unknown, fallback: string): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return fallback;
  return normalizeBaseUrl(raw) || fallback;
}

function oneOf<T extends string>(value: unknown, options: readonly T[], fallback: T): T {
  return typeof value === "string" && (options as readonly string[]).includes(value) ? value as T : fallback;
}

export function sanitize(raw: unknown): Settings {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const peer = text(source.defaultPeer, DEFAULTS.defaultPeer, 40).trim();
  const mediaMaxMiB = whole(source.mediaMaxMiB, DEFAULTS.mediaMaxMiB, 1, 256);
  const mediaTotalMiB = Math.max(mediaMaxMiB, whole(source.mediaTotalMiB, DEFAULTS.mediaTotalMiB, 1, 1024));
  const sampleFpsRaw = Number(source.readSampleFps ?? DEFAULTS.readSampleFps);
  return {
    listenEnabled: bool(source.listenEnabled, DEFAULTS.listenEnabled),
    speakEnabled: bool(source.speakEnabled, DEFAULTS.speakEnabled),
    readEnabled: bool(source.readEnabled, DEFAULTS.readEnabled),
    writeEnabled: bool(source.writeEnabled, DEFAULTS.writeEnabled),

    asrStyle: normalizeAsrStyle(source.asrStyle ?? DEFAULTS.asrStyle),
    asrBaseUrl: urlOr(source.asrBaseUrl, DEFAULTS.asrBaseUrl),
    asrApiKey: text(source.asrApiKey, DEFAULTS.asrApiKey, 500).trim(),
    asrModel: text(source.asrModel, DEFAULTS.asrModel, 120).trim() || DEFAULTS.asrModel,
    asrLanguage: normalizeAsrLanguage(source.asrLanguage, DEFAULTS.asrLanguage),
    asrTimeoutMs: whole(source.asrTimeoutMs, DEFAULTS.asrTimeoutMs, 5000, 600000),
    ffmpegPath: text(source.ffmpegPath, DEFAULTS.ffmpegPath, 300).trim(),

    ttsStyle: normalizeTtsStyle(source.ttsStyle ?? DEFAULTS.ttsStyle),
    ttsBaseUrl: urlOr(source.ttsBaseUrl, DEFAULTS.ttsBaseUrl),
    ttsApiKey: text(source.ttsApiKey, DEFAULTS.ttsApiKey, 500).trim(),
    ttsModel: text(source.ttsModel, DEFAULTS.ttsModel, 120).trim() || DEFAULTS.ttsModel,
    ttsVoice: text(source.ttsVoice, DEFAULTS.ttsVoice, 120).trim(),
    ttsLanguage: text(source.ttsLanguage, DEFAULTS.ttsLanguage, 16).trim() || DEFAULTS.ttsLanguage,
    ttsSeed: whole(source.ttsSeed, DEFAULTS.ttsSeed, 0, 2147483647),
    ttsMaxChars: whole(source.ttsMaxChars, DEFAULTS.ttsMaxChars, 20, 10000),
    ttsTimeoutMs: whole(source.ttsTimeoutMs, DEFAULTS.ttsTimeoutMs, 5000, 600000),
    defaultPeer: /^(private|group):\d{1,20}(:\d{1,20})?$/.test(peer) ? peer : "",
    keepAudio: bool(source.keepAudio, DEFAULTS.keepAudio),

    readMode: oneOf(source.readMode, ["auto", "remote", "native"] as const, DEFAULTS.readMode),
    readDetail: oneOf(source.readDetail, ["auto", "overview", "detail"] as const, DEFAULTS.readDetail),
    readLayout: oneOf(source.readLayout, ["frames", "sheet"] as const, DEFAULTS.readLayout),
    readFocus: oneOf(source.readFocus, ["whole", "auto"] as const, DEFAULTS.readFocus),
    readSampleFps: [1, 2, 4, 6].includes(sampleFpsRaw) ? sampleFpsRaw : DEFAULTS.readSampleFps,
    readBaseUrl: urlOr(source.readBaseUrl, DEFAULTS.readBaseUrl),
    readApiKey: text(source.readApiKey, DEFAULTS.readApiKey, 500).trim(),
    readModel: text(source.readModel, DEFAULTS.readModel, 120).trim() || DEFAULTS.readModel,
    readTimeoutMs: whole(source.readTimeoutMs, DEFAULTS.readTimeoutMs, 5000, 600000),
    readMaxBytes: whole(source.readMaxBytes, DEFAULTS.readMaxBytes, 1024, 500 * 1024 * 1024),
    readMaxInlineBytes: whole(source.readMaxInlineBytes, DEFAULTS.readMaxInlineBytes, 1024, 100 * 1024 * 1024),
    readMaxFrames: whole(source.readMaxFrames, DEFAULTS.readMaxFrames, 2, 8),
    readMaxChars: whole(source.readMaxChars, DEFAULTS.readMaxChars, 500, 500000),
    mediaTtlSeconds: whole(source.mediaTtlSeconds, DEFAULTS.mediaTtlSeconds, 30, 7200),
    mediaMaxMiB,
    mediaTotalMiB,

    workspaceRoot: text(source.workspaceRoot, DEFAULTS.workspaceRoot, 1000).trim(),
    fileReadMaxBytes: whole(source.fileReadMaxBytes, DEFAULTS.fileReadMaxBytes, 1024, 50 * 1024 * 1024),
    shellTimeoutMs: whole(source.shellTimeoutMs, DEFAULTS.shellTimeoutMs, 1000, 600000),
    shellMaxOutputChars: whole(source.shellMaxOutputChars, DEFAULTS.shellMaxOutputChars, 1000, 200000),
  };
}

export type RedactedSettings = Settings & {
  hasAsrKey: boolean;
  hasTtsKey: boolean;
  hasReadKey: boolean;
};

export function redacted(settings: Settings): RedactedSettings {
  return {
    ...settings,
    asrApiKey: "",
    ttsApiKey: "",
    readApiKey: "",
    hasAsrKey: Boolean(settings.asrApiKey),
    hasTtsKey: Boolean(settings.ttsApiKey),
    hasReadKey: Boolean(settings.readApiKey),
  };
}

export function featureFlags(settings: Settings): Record<FeatureKey, boolean> {
  return {
    listen: settings.listenEnabled,
    speak: settings.speakEnabled,
    read: settings.readEnabled,
    write: settings.writeEnabled,
  };
}

export function featureEnabled(settings: Settings, feature: FeatureKey): boolean {
  if (feature === "listen") return settings.listenEnabled;
  if (feature === "speak") return settings.speakEnabled;
  if (feature === "read") return settings.readEnabled;
  return settings.writeEnabled;
}

/** 合并设置更新：密码输入留空时保留原 Key，勾选 clearXxxKey 才清除。 */
export function mergeSettings(current: Settings, patch: unknown): Settings {
  const input = patch && typeof patch === "object" && !Array.isArray(patch) ? { ...(patch as Record<string, unknown>) } : {};
  for (const key of ["asrApiKey", "ttsApiKey", "readApiKey"] as const) {
    const clearKey = `clear${key[0].toUpperCase()}${key.slice(1)}`;
    const raw = input[key];
    if (input[clearKey] === true) {
      input[key] = "";
    } else if (typeof raw !== "string" || !raw.trim()) {
      input[key] = current[key];
    }
    delete input[clearKey];
  }
  return sanitize({ ...current, ...input });
}
