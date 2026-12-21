/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * WhaleLife「听说读写」全能插件父插件入口。
 * 四大功能独立开关：
 *   听 listen：远程 ASR
 *   说 speak：远程 TTS（子插件 sing 提供唱歌）
 *   读 read：图片 / 视频 / PDF / 文本（原生多模态或远程模型）
 *   写 write：工作区文件、Shell（子插件 svg / comfy / git / toolbox）
 */
import { createHash } from "node:crypto";
import type { PluginContext } from "./shared/context.ts";
import {
  CONFIG_FILE,
  DEFAULTS,
  featureEnabled,
  featureFlags,
  mergeSettings,
  redacted,
  sanitize,
  type FeatureKey,
  type Settings,
} from "./src/config.ts";
import { normalizeTtsStyle, synthesizeTts } from "./shared/tts.ts";
import { normalizeAsrStyle, transcribeRemoteAudio } from "./shared/asr.ts";
import { probeProvider, type ProbeInput, type ProbeResult } from "./src/probe.ts";
import { readMedia, type ReadKind, type ReadResult } from "./src/read.ts";
import { resolveWorkspacePath, workspaceRoot, workspaceRootOf } from "./src/write.ts";
import { registerOmniTools, type Deps } from "./src/tools.ts";
import { registerSettingsPage } from "./src/page.ts";
import { ToolScope } from "./src/scope.ts";
import { MediaStore, type MediaStoreConfig } from "./src/media-store.ts";
import { errorMessage, isRecord } from "./shared/http.ts";
import { resolveFfmpegExecutable } from "./shared/toolbox.ts";

function currentWorkspace(settings: Settings): string {
  return workspaceRoot(settings) || workspaceRootOf(settings.workspaceRoot);
}

function revisionOf(settings: Settings): string {
  return createHash("sha256").update(JSON.stringify(settings)).digest("hex");
}

function mediaConfigOf(settings: Settings): MediaStoreConfig {
  return {
    ttlSeconds: settings.mediaTtlSeconds,
    maxMediaBytes: settings.mediaMaxMiB * 1024 * 1024,
    maxTotalBytes: settings.mediaTotalMiB * 1024 * 1024,
    maxRefsPerSession: 16,
    maxRefsGlobal: 64,
    maxConcurrent: 2,
  };
}

export async function apply(ctx: PluginContext): Promise<void> {
  let raw: unknown = DEFAULTS;
  try {
    raw = await ctx.config.read<Partial<Settings>>(CONFIG_FILE);
  } catch (error) {
    ctx.logger.info("尚未保存过配置，使用默认值", { error: errorMessage(error) });
  }
  let savedSettings: Settings = sanitize(raw);
  let savedRevision = revisionOf(savedSettings);
  let settings: Settings = savedSettings;
  let appliedRevision: string | undefined;
  let applying = false;
  let pendingReload = true;
  let applyError: { code: string; error: string } | undefined;
  let saving: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = saving.then(task, task);
    saving = result.then(() => undefined, () => undefined);
    return result;
  };

  const mediaStore = new MediaStore({ config: mediaConfigOf(savedSettings) });
  let mediaInitialized = false;
  let currentScope = new ToolScope(ctx.signal);
  let toolsApi: ReturnType<typeof registerOmniTools> | undefined;
  let disposed = false;

  const makeTtsConfig = (s: Settings) => ({
    style: s.ttsStyle,
    baseUrl: s.ttsBaseUrl,
    apiKey: s.ttsApiKey,
    model: s.ttsModel,
    voice: s.ttsVoice,
    language: s.ttsLanguage,
    seed: s.ttsSeed,
    timeoutMs: s.ttsTimeoutMs,
    maxChars: s.ttsMaxChars,
  });

  const makeAsrConfig = (s: Settings) => ({
    style: s.asrStyle,
    baseUrl: s.asrBaseUrl,
    apiKey: s.asrApiKey,
    model: s.asrModel,
    language: s.asrLanguage,
    timeoutMs: s.asrTimeoutMs,
    // FFmpeg 默认由「工具管理」子插件下载管理；自定义路径仅作显式覆盖。
    ffmpegPath: resolveFfmpegExecutable(s.ffmpegPath).path,
  });

  const synthesize = async (
    input: { text: string; voice?: string; language?: string; seed?: number },
    signal?: AbortSignal,
  ) => {
    const current = settings;
    if (!current.speakEnabled) throw new Error("「说」（TTS）功能已禁用");
    return await synthesizeTts(makeTtsConfig(current), input, { signal });
  };

  const transcribe = async (
    bytes: Uint8Array,
    options: { filename?: string; mime?: string; language?: string; signal?: AbortSignal },
  ) => {
    const current = settings;
    if (!current.listenEnabled) throw new Error("「听」（ASR）功能已禁用");
    return await transcribeRemoteAudio(makeAsrConfig(current), bytes, options);
  };

  const read = async (
    input: any,
    signal?: AbortSignal,
    sessionId?: string,
    native = false,
    allowInputSession = false,
  ): Promise<ReadResult> => {
    const current = settings;
    if (!current.readEnabled) throw new Error("「读」功能已禁用");
    if (!isRecord(input)) throw new Error("读取参数必须是对象");
    const mediaRefRaw = input.mediaRef;
    if (mediaRefRaw !== undefined && mediaRefRaw !== null && typeof mediaRefRaw !== "string") throw new Error("mediaRef 必须是字符串");
    const mediaRef = typeof mediaRefRaw === "string" ? mediaRefRaw.trim() : "";
    if (mediaRef) {
      const hasOther = [input.path, input.url, input.base64].some((value) => typeof value === "string" && value.trim());
      if (hasOther) throw new Error("mediaRef 不能与 path / url / base64 同时使用");
      // 工具调用只信任宿主传入的 session.id；仅 omni 服务读取允许显式 input.sessionId / options.sessionId。
      const trustedSession = typeof sessionId === "string" && sessionId.trim()
        ? sessionId.trim()
        : (allowInputSession && typeof input.sessionId === "string" && input.sessionId.trim() ? input.sessionId.trim() : undefined);
      if (!trustedSession) throw new Error("使用 mediaRef 需要可信会话 ID（只能在带会话的工具上下文中调用，或由服务调用方提供 sessionId）");
      const stored = await mediaStore.read(trustedSession, mediaRef, { signal });
      const { mediaRef: _mediaRef, sessionId: _sessionId, ...rest } = input;
      const requestedKind = typeof rest.kind === "string" ? rest.kind.trim().toLowerCase() : "auto";
      const mime = stored.info.mime;
      const kindHint: ReadKind | undefined = mime === "application/pdf"
        ? "pdf"
        : mime.startsWith("image/") ? "image"
        : mime.startsWith("video/") ? "video"
        : (mime.startsWith("text/") || mime === "application/json" || mime.endsWith("+json") || mime.endsWith("+xml")) ? "text"
        : undefined;
      return await readMedia(
        {
          ...rest,
          ...(stored.info.filename ? { filename: stored.info.filename } : {}),
          ...(kindHint && !["image", "video", "pdf", "text"].includes(requestedKind) ? { kind: kindHint } : {}),
          base64: stored.bytes.toString("base64"),
        } as any,
        current,
        { workspaceRoot: currentWorkspace(current), signal, native },
      );
    }
    const { sessionId: _ignoredSessionId, ...cleanInput } = input;
    return await readMedia(cleanInput, current, { workspaceRoot: currentWorkspace(current), signal, native });
  };

  const deps: Deps = {
    settings: () => settings,
    workspaceRoot: () => currentWorkspace(settings),
    synthesize,
    transcribe,
    read,
    nativeReadAvailable: () => typeof (ctx.tools as any).registerMultimodal === "function",
    mediaSummary: () => mediaStore.summary(),
    assetService: () => {
      try { return ctx.get<any>("omni-assets", false); } catch { return undefined; }
    },
  };

  toolsApi = registerOmniTools(ctx, deps, currentScope);

  const isStopped = () => disposed || ctx.signal.aborted;

  // 应用已保存设置：串行执行；先撤销旧工具入口、取消并等待在途调用，再清理旧媒体引用并注册新工具。
  const applyRuntime = async (): Promise<void> => {
    applying = true;
    applyError = undefined;
    try {
      if (isStopped()) throw new Error("插件已停用");
      await currentScope.close();
      if (isStopped()) throw new Error("插件已停用");
      toolsApi?.disposeAll();
      if (!mediaInitialized) {
        await mediaStore.init();
        if (isStopped()) throw new Error("插件已停用");
        mediaInitialized = true;
        mediaStore.start();
      } else {
        await mediaStore.clear();
        if (isStopped()) throw new Error("插件已停用");
      }
      mediaStore.configure(mediaConfigOf(savedSettings));
      settings = savedSettings;
      const nextScope = new ToolScope(ctx.signal);
      currentScope = nextScope;
      if (isStopped()) throw new Error("插件已停用");
      toolsApi?.syncTools(nextScope);
      if (isStopped()) throw new Error("插件已停用");
      appliedRevision = savedRevision;
      pendingReload = false;
      applyError = undefined;
      try {
        ctx.emit?.("plugin:omni:settings-changed", { features: featureFlags(settings) });
      } catch (error) {
        ctx.logger.warn("广播设置变更失败", { error: errorMessage(error) });
      }
    } catch (error) {
      pendingReload = true;
      appliedRevision = undefined;
      applyError = { code: isStopped() ? "stopped" : "apply_failed", error: errorMessage(error) };
      try { toolsApi?.disposeAll(); } catch { /* 清理失败不覆盖原因 */ }
      await currentScope.close().catch(() => undefined);
      throw error;
    } finally {
      applying = false;
    }
  };

  const conflictResult = () => ({
    ok: false,
    saved: false,
    applied: false,
    reloadRequired: pendingReload,
    code: "conflict",
    error: "设置已被修改，请刷新后再保存。",
    revision: savedRevision,
  });

  const stoppedResult = () => ({
    ok: false,
    saved: false,
    applied: false,
    reloadRequired: true,
    code: "stopped",
    error: "插件已停用，未执行保存或应用。",
    revision: savedRevision,
  });

  const saveAndApply = (patch: unknown, options: { revision?: string; apply?: boolean } = {}) =>
    enqueue(async () => {
      if (isStopped()) return stoppedResult();
      if (typeof options.revision === "string" && options.revision !== savedRevision) return conflictResult();
      let next: Settings;
      try {
        next = mergeSettings(savedSettings, patch);
      } catch (error) {
        return { ok: false, saved: false, applied: false, reloadRequired: pendingReload, code: "invalid_config", error: errorMessage(error), revision: savedRevision };
      }
      try {
        await ctx.config.save(CONFIG_FILE, next);
      } catch (error) {
        return { ok: false, saved: false, applied: false, reloadRequired: pendingReload, code: "save_failed", error: "保存配置失败：" + errorMessage(error), revision: savedRevision };
      }
      savedSettings = next;
      savedRevision = revisionOf(next);
      if (options.apply === false) {
        pendingReload = appliedRevision !== savedRevision;
        return { ok: true, saved: true, applied: false, reloadRequired: pendingReload, revision: savedRevision };
      }
      if (appliedRevision === savedRevision && !pendingReload && !applyError) {
        return { ok: true, saved: true, applied: true, reloadRequired: false, revision: savedRevision };
      }
      try {
        await applyRuntime();
        return { ok: true, saved: true, applied: true, reloadRequired: false, revision: savedRevision };
      } catch (error) {
        return { ok: false, saved: true, applied: false, reloadRequired: true, code: applyError?.code ?? "apply_failed", error: applyError?.error ?? errorMessage(error), revision: savedRevision };
      }
    });

  const retryApply = (revision?: string) =>
    enqueue(async () => {
      if (isStopped()) return stoppedResult();
      if (typeof revision === "string" && revision !== savedRevision) return conflictResult();
      if (appliedRevision === savedRevision && !pendingReload && !applyError) {
        return { ok: true, saved: true, applied: true, reloadRequired: false, revision: savedRevision };
      }
      try {
        await applyRuntime();
        return { ok: true, saved: true, applied: true, reloadRequired: false, revision: savedRevision };
      } catch (error) {
        return { ok: false, saved: true, applied: false, reloadRequired: true, code: applyError?.code ?? "apply_failed", error: applyError?.error ?? errorMessage(error), revision: savedRevision };
      }
    });

  // 只有功能开关开启且检测到有效配置（地址/模型或宿主原生多模态能力）时才视为就绪；工具注册与服务查询共用。
  const featureReadyFlags = (s: Settings) => ({
    listen: s.listenEnabled && Boolean(s.asrBaseUrl.trim()),
    speak: s.speakEnabled && Boolean(s.ttsBaseUrl.trim()),
    read: s.readEnabled && ((s.readUseMainModel && deps.nativeReadAvailable()) || Boolean(s.readBaseUrl.trim() && s.readModel.trim())),
    write: s.writeEnabled,
  });

  const snapshot = async () => ({
    config: redacted(savedSettings),
    workspaceRoot: currentWorkspace(savedSettings),
    meta: {
      revision: savedRevision,
      appliedRevision: appliedRevision ?? null,
      applying,
      pendingReload,
      applyError: applyError ?? null,
    },
  });

  // 父插件对外服务：四大功能开关、工作区路径、短期媒体引用，以及可用工具调用。
  ctx.provide("omni", {
    apiVersion: "1.0.0",
    config: () => redacted(settings),
    getFeatures: async () => featureFlags(settings),
    featureEnabled: async (feature: string) => featureEnabled(settings, feature as FeatureKey),
    workspaceRoot: async () => currentWorkspace(settings),
    resolveWorkspacePath: async (target: string) => resolveWorkspacePath(settings.workspaceRoot, target),
    offerMedia: async (
      input: { sessionId?: string; base64?: string; mime?: string; filename?: string },
      options?: { signal?: AbortSignal },
    ) => await mediaStore.offer(input?.sessionId, { base64: input?.base64, mime: input?.mime, filename: input?.filename }, { signal: options?.signal ?? ctx.signal }),
    describeMedia: async (input: { sessionId?: string; mediaRef?: string }) => mediaStore.describe(input?.sessionId, input?.mediaRef),
    releaseMedia: async (input: { sessionId?: string; mediaRef?: string }) => await mediaStore.release(input?.sessionId, input?.mediaRef),
    mediaStatus: () => ({ ...mediaStore.summary(), ttlSeconds: settings.mediaTtlSeconds, maxMiB: settings.mediaMaxMiB, totalMiB: settings.mediaTotalMiB }),
    synthesize: async (input: { text: string; voice?: string; language?: string; seed?: number }, options?: { signal?: AbortSignal }) =>
      await synthesize(input, options?.signal ?? ctx.signal),
    read: async (input: any, options?: { signal?: AbortSignal; sessionId?: string; native?: boolean }) => {
      const sessionId = typeof options?.sessionId === "string"
        ? options.sessionId
        : (isRecord(input) && typeof input.sessionId === "string" ? input.sessionId : undefined);
      // 调用方（如消息渠道中心）可请求原生多模态资料（视频抽帧等），由调用方把图片块交给主模型；
      // 仍需尊重「优先用主模型读图」开关：未勾选时回退远端读模型。
      const native = options?.native === true && settings.readUseMainModel === true;
      return await read(input, options?.signal ?? ctx.signal, sessionId, native, true);
    },
    transcribe: async (input: { base64: string; mime?: string; filename?: string; language?: string }, options?: { signal?: AbortSignal }) => {
      const bytes = new Uint8Array(Buffer.from(String(input?.base64 ?? ""), "base64"));
      return await transcribe(bytes, {
        mime: input?.mime,
        filename: input?.filename,
        language: input?.language,
        signal: options?.signal ?? ctx.signal,
      });
    },
  });

  // 设置页「测试连接」：使用当前表单里尚未保存的风格/地址/令牌（留空令牌时回退已保存的 Key）探测模型与音色。
  const probe = async (input: ProbeInput, options?: { signal?: AbortSignal }): Promise<ProbeResult> => {
    if (!isRecord(input)) throw new Error("探测请求必须是 JSON 对象");
    const kind = input.kind === "tts" || input.kind === "asr" ? input.kind : null;
    if (!kind) throw new Error("kind 必须是 asr 或 tts");
    const saved = savedSettings;
    const rawStyle = typeof input.style === "string" && input.style.trim()
      ? input.style.trim()
      : (kind === "tts" ? saved.ttsStyle : saved.asrStyle);
    const style = kind === "tts" ? normalizeTtsStyle(rawStyle) : normalizeAsrStyle(rawStyle);
    const rawBase = typeof input.baseUrl === "string"
      ? input.baseUrl
      : (kind === "tts" ? saved.ttsBaseUrl : saved.asrBaseUrl);
    const enteredKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    const savedKey = kind === "tts" ? saved.ttsApiKey : saved.asrApiKey;
    const apiKey = input.clearKey === true ? "" : (enteredKey || savedKey);
    const configuredTimeout = kind === "tts" ? saved.ttsTimeoutMs : saved.asrTimeoutMs;
    const timeoutMs = Math.min(15000, Math.max(3000, configuredTimeout || 10000));
    return await probeProvider({ kind, style, baseUrl: rawBase, apiKey, timeoutMs, signal: options?.signal });
  };

  registerSettingsPage(ctx, { snapshot, save: saveAndApply, retryApply, probe });

  ctx.effect?.(() => async () => {
    // 停用时先同步撤销工具入口并取消在途调用，再等待串行保存/应用队列收尾，最后清理媒体临时文件。
    disposed = true;
    try { toolsApi?.disposeAll(); } catch { /* 忽略 */ }
    const firstScope = currentScope;
    const closingFirst = firstScope.close().catch(() => undefined);
    await saving.catch(() => undefined);
    if (currentScope !== firstScope) await currentScope.close().catch(() => undefined);
    await closingFirst;
    await mediaStore.stop().catch(() => undefined);
  });

  // 首次应用已保存设置（同样进入串行队列，避免与启动期间的保存/重试请求并发）；
  // 失败时保留配置和页面，可在设置页「重试应用已保存设置」。
  try {
    await enqueue(() => applyRuntime());
  } catch (error) {
    ctx.logger.warn("初始化插件运行时失败；已保存设置待应用，可在设置页重试", { error: applyError?.error ?? errorMessage(error) });
  }

  ctx.logger.info("听说读写插件已启动", {
    features: featureFlags(settings),
    readUseMainModel: savedSettings.readUseMainModel,
    tts: settings.ttsStyle,
    asr: settings.asrStyle,
    workspaceRoot: currentWorkspace(settings),
    ...(applyError ? { applyError: applyError.error } : {}),
  });
}
