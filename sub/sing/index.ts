/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 唱歌子插件（「说」的派生插件）：支持自定义/OpenAI 兼容唱歌 API 与 whale-song-engine 外部翻唱引擎。 */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { PluginContext, ToolDefinitionLike } from "../../shared/context.ts";
import { errorMessage } from "../../shared/http.ts";
import { registerSubpage, mergeSecretInput, type SubField } from "../../shared/subpage.ts";
import { secondsOfWav, wavInfo } from "../../shared/audio.ts";
import { normalizeSingConfig, synthesizeSing, SING_DEFAULTS, parseExtraJson, type SingAudio, type SingConfig } from "./sing.ts";
import { synthesizeWhaleSongCover } from "./whale-song.ts";

const BASE = "/plugins/omni/sing/";
const CONFIG_FILE = "config.json";
const MAX_WHALE_SOURCE_BYTES = 256 * 1024 * 1024;

const FIELDS: SubField[] = [
  { key: "enabled", label: "启用唱歌子插件", type: "checkbox", hint: "主插件的「说」功能禁用时，本子插件也会自动隐藏工具。" },
  {
    key: "style",
    label: "接口风格",
    type: "select",
    options: [
      { value: "custom", label: "自定义 JSON 接口（POST path）" },
      { value: "openai", label: "OpenAI 兼容 /v1/audio/speech" },
      { value: "whale-song", label: "鲸鱼歌声引擎（whale-song-engine/v1，RVC 翻唱）" },
    ],
  },
  { key: "baseUrl", label: "唱歌服务地址", type: "text", placeholder: "例如 http://ace-step.lan:8001 或 http://192.168.1.11:9880" },
  { key: "apiKey", label: "API Key / 访问令牌", type: "password", secret: true, placeholder: "没有鉴权可留空" },
  { key: "path", label: "接口路径", type: "text", placeholder: "/v1/audio/singing", hint: "custom 默认 /v1/audio/singing；openai 默认 /v1/audio/speech；whale-song 固定调用 /v1/health、/v1/voices、/v1/cover-jobs，忽略此项" },
  { key: "model", label: "模型名", type: "text", placeholder: "可选，按远程服务要求" },
  { key: "voice", label: "默认音色/声线", type: "text", placeholder: "whale-song 填挂载声线 ID（留空自动选 dfy）" },
  { key: "language", label: "默认语言", type: "text", placeholder: "zh" },
  { key: "format", label: "音频格式", type: "text", placeholder: "wav", hint: "whale-song 可选 wav 或 mp3（mp3 不可用时回退 wav）" },
  { key: "maxChars", label: "歌词/文本最大字符数", type: "number", min: 20, max: 10000 },
  { key: "timeoutMs", label: "超时（毫秒）", type: "number", min: 5000, max: 3600000, hint: "whale-song 翻唱耗时较长，建议 600000–1800000" },
  { key: "keySemitones", label: "whale-song 默认升降调（半音，-12 至 12）", type: "number", min: -12, max: 12, step: 1 },
  { key: "keepHarmony", label: "whale-song 保留原曲和声", type: "checkbox" },
  { key: "eqDeblur", label: "whale-song EQ + 去伪影", type: "checkbox" },
  { key: "loudnessMatch", label: "whale-song 自动响度平衡", type: "checkbox" },
  { key: "instrumental", label: "whale-song 混入伴奏", type: "checkbox" },
  { key: "extraJson", label: "额外请求字段（JSON 对象，可选）", type: "textarea", placeholder: '{"guidance_scale": 7, "lyrics": "..."}', hint: "仅 custom/openai 合并进请求体；whale-song 使用固定协议字段。" },
];

function mimeExt(mime: string, fallback: string): string {
  if (/wav/i.test(mime)) return "wav";
  if (/mpeg|mp3/i.test(mime)) return "mp3";
  if (/ogg/i.test(mime)) return "ogg";
  if (/flac/i.test(mime)) return "flac";
  if (/mp4|m4a/i.test(mime)) return "m4a";
  return fallback || "wav";
}

export async function apply(ctx: PluginContext): Promise<void> {
  let cfg: SingConfig = SING_DEFAULTS;
  try {
    cfg = normalizeSingConfig(await ctx.config.read<Partial<SingConfig>>(CONFIG_FILE));
  } catch (error) {
    ctx.logger.warn("读取唱歌子插件配置失败，使用默认值", { error: errorMessage(error) });
  }
  const parent = ctx.get<any>("omni", false);
  let parentSpeakEnabled = true;
  try {
    if (parent?.getFeatures) {
      const features = await parent.getFeatures();
      if (features && typeof features.speak === "boolean") parentSpeakEnabled = features.speak;
    }
  } catch {
    /* 父插件服务暂不可用时默认启用，后续事件会同步 */
  }

  let dispose: (() => void) | undefined;
  const unregister = () => {
    if (!dispose) return;
    try { dispose(); } catch { /* 忽略 */ }
    dispose = undefined;
  };
  const loadWhaleSource = async (args: any) => {
    const rawPath = typeof args?.path === "string" ? args.path.trim() : "";
    const rawBase64 = typeof args?.base64 === "string" ? args.base64.trim() : "";
    if (rawPath && rawBase64) throw new Error("path 与 base64 只能二选一");
    const suggestedName = typeof args?.filename === "string" && args.filename.trim() ? args.filename.trim() : "";
    if (rawPath) {
      if (!parent?.resolveWorkspacePath) throw new Error("缺少父插件 omni 服务，无法解析工作区路径");
      const resolved = await parent.resolveWorkspacePath(rawPath);
      const info = await stat(resolved.full).catch((error: any) => {
        throw new Error(`读取原曲失败：${rawPath}（${error?.code === "ENOENT" ? "文件不存在" : errorMessage(error)}）`);
      });
      if (!info.isFile()) throw new Error(`读取原曲失败：${rawPath} 不是文件`);
      if (info.size <= 0) throw new Error("原曲音频为空");
      if (info.size > MAX_WHALE_SOURCE_BYTES) throw new Error(`原曲文件 ${info.size} 字节超过本工具上限 ${MAX_WHALE_SOURCE_BYTES} 字节`);
      const bytes = await readFile(resolved.full);
      return { bytes, filename: suggestedName || basename(resolved.full), relativePath: resolved.relativePath };
    }
    if (rawBase64) {
      const bytes = Buffer.from(rawBase64.replace(/^data:[^,]+,/, ""), "base64");
      if (!bytes.length) throw new Error("原曲音频为空");
      if (bytes.length > MAX_WHALE_SOURCE_BYTES) throw new Error(`原曲文件 ${bytes.length} 字节超过本工具上限 ${MAX_WHALE_SOURCE_BYTES} 字节`);
      return { bytes, filename: suggestedName || "source.mp3", relativePath: "" };
    }
    throw new Error("鲸鱼歌声模式需要提供原曲音频：path（工作区文件）或 base64");
  };

  const tool: ToolDefinitionLike = {
    name: "omni_sing",
    description:
      "说 · 唱歌子插件：custom/openai 模式调用远程唱歌/歌声合成 API；whale-song 模式调用 youning86/whale-song-engine:cuda12（RVC 翻唱外部引擎，支持挂载声线）。音频保存到工作区 audio/sing-* 并返回路径、MIME、字节数、时长与资产 ID，供 agent 或其它工具调用。",
    schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "custom/openai 模式必填：要唱的歌词或文本；whale-song 模式可选，用作标题/说明" },
        path: { type: "string", description: "whale-song 模式原曲音频路径（工作区相对路径或工作区内绝对路径）" },
        base64: { type: "string", description: "whale-song 模式原曲音频 Base64（与 path 二选一）" },
        filename: { type: "string", description: "whale-song 模式原曲文件名（可选，base64 时用于识别格式）" },
        voice: { type: "string", description: "custom/openai：音色/声音；whale-song：引擎挂载声线 ID（留空自动选 dfy）" },
        language: { type: "string", description: "语言（custom/openai 可选）" },
        model: { type: "string", description: "模型名（custom/openai 可选）" },
        keySemitones: { type: "integer", minimum: -12, maximum: 12, description: "whale-song 升降调半音（可选，默认取配置）" },
        keepHarmony: { type: "boolean", description: "whale-song 保留原曲和声（可选）" },
        eqDeblur: { type: "boolean", description: "whale-song EQ + 去伪影（可选）" },
        loudnessMatch: { type: "boolean", description: "whale-song 自动响度平衡（可选）" },
        instrumental: { type: "boolean", description: "whale-song 混入伴奏（可选）" },
      },
      additionalProperties: false,
    },
    danger: "safe",
    async run(args: any, session?: any) {
      try {
        if (!cfg.enabled) return { status: "error", error: "唱歌子插件已停用" };
        if (parent?.featureEnabled) {
          try {
            const enabled = await parent.featureEnabled("speak");
            if (enabled === false) return { status: "error", error: "主插件的「说」功能已禁用" };
          } catch { /* 忽略服务查询失败 */ }
        }
        if (!parentSpeakEnabled) return { status: "error", error: "主插件的「说」功能已禁用" };
        const signal = session?.signal ?? ctx.signal;
        const textValue = String(args?.text ?? "").trim();
        let audio: SingAudio;
        let titleBase = textValue;
        let promptBase = textValue;
        let sourceFile = "";
        let sourcePath = "";
        if (cfg.style === "whale-song") {
          const source = await loadWhaleSource(args);
          sourceFile = source.filename;
          sourcePath = source.relativePath;
          titleBase = textValue || source.filename.replace(/\.[^.]+$/, "");
          promptBase = textValue || `翻唱原曲：${source.filename}`;
          audio = await synthesizeWhaleSongCover(cfg, {
            sourceBytes: source.bytes,
            sourceName: source.filename,
            voice: typeof args?.voice === "string" && args.voice.trim() ? args.voice.trim() : undefined,
            ...(typeof args?.keySemitones === "number" ? { keySemitones: args.keySemitones } : {}),
            ...(typeof args?.keepHarmony === "boolean" ? { keepHarmony: args.keepHarmony } : {}),
            ...(typeof args?.eqDeblur === "boolean" ? { eqDeblur: args.eqDeblur } : {}),
            ...(typeof args?.loudnessMatch === "boolean" ? { loudnessMatch: args.loudnessMatch } : {}),
            ...(typeof args?.instrumental === "boolean" ? { instrumental: args.instrumental } : {}),
          }, { signal });
        } else {
          if (!textValue) return { status: "error", error: "没有要唱的内容" };
          // 提前校验 extraJson，避免请求发出后才报错
          parseExtraJson(cfg.extraJson);
          audio = await synthesizeSing(cfg, {
            text: textValue,
            voice: typeof args?.voice === "string" && args.voice.trim() ? args.voice.trim() : undefined,
            language: typeof args?.language === "string" && args.language.trim() ? args.language.trim() : undefined,
            model: typeof args?.model === "string" && args.model.trim() ? args.model.trim() : undefined,
          }, { signal });
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const suffix = Math.random().toString(36).slice(2, 8);
        const fallbackFormat = cfg.style === "whale-song" ? (cfg.format === "mp3" ? "mp3" : "wav") : cfg.format;
        const target = `audio/sing-${stamp}-${suffix}.${mimeExt(audio.mime, fallbackFormat)}`;
        let fullPath: string;
        let relativePath: string;
        if (parent?.resolveWorkspacePath) {
          const resolved = await parent.resolveWorkspacePath(target);
          fullPath = resolved.full;
          relativePath = resolved.relativePath;
        } else {
          throw new Error("缺少父插件 omni 服务，无法解析工作区路径");
        }
        const outputBytes = Buffer.from(audio.base64, "base64");
        await mkdir(dirname(fullPath), { recursive: true });
        await writeFile(fullPath, outputBytes);
        const info = wavInfo(new Uint8Array(outputBytes));
        const seconds = audio.seconds ?? (info ? secondsOfWav(audio.bytes, info.rate) : undefined);
        const assetTitle = cfg.style === "whale-song" ? `翻唱 · ${titleBase.slice(0, 40)}` : `演唱 · ${textValue.slice(0, 40)}`;
        let assetId: string | undefined;
        const assetService = ctx.get<any>("omni-assets", false);
        if (assetService && typeof assetService.autoRegister === "function") {
          try {
            const record = await assetService.autoRegister({
              path: relativePath,
              source: "sing",
              kind: "audio",
              title: assetTitle,
              prompt: promptBase,
              ...(typeof session?.entityId === "string" && session.entityId.trim() ? { entityId: session.entityId.trim() } : {}),
                ...(typeof session?.personaId === "string" && session.personaId.trim() ? { personaId: session.personaId.trim() } : {}),
              metadata: {
                engine: audio.engine,
                style: audio.style,
                voice: audio.voice,
                mime: audio.mime,
                bytes: audio.bytes,
                ...(seconds !== undefined ? { seconds } : {}),
                ...(audio.voiceId ? { voiceId: audio.voiceId } : {}),
                ...(audio.remoteJobId ? { remoteJobId: audio.remoteJobId } : {}),
                ...(sourceFile ? { source: sourceFile } : {}),
                ...(sourcePath ? { sourcePath } : {}),
              },
            });
            if (record && typeof record.id === "string") assetId = record.id;
          } catch { /* 资产库自动收录失败不影响唱歌结果 */ }
        }
        return {
          status: "ok",
          mode: "file",
          path: relativePath,
          engine: audio.engine,
          style: audio.style,
          voice: audio.voice,
          ...(audio.voiceId ? { voiceId: audio.voiceId } : {}),
          ...(audio.remoteJobId ? { remoteJobId: audio.remoteJobId } : {}),
          mime: audio.mime,
          bytes: audio.bytes,
          ...(seconds !== undefined ? { seconds } : {}),
          ...(assetId ? { assetId } : {}),
        };
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
    },
  };

  const syncTools = () => {
    const want = cfg.enabled && parentSpeakEnabled;
    if (want && !dispose) {
      try { dispose = ctx.tools.register(tool); } catch (error) { ctx.logger.warn("注册 omni_sing 工具失败", { error: errorMessage(error) }); }
    } else if (!want) {
      unregister();
    }
  };

  ctx.on?.("plugin:omni:settings-changed", (payload: any) => {
    if (payload?.features && typeof payload.features.speak === "boolean") {
      parentSpeakEnabled = payload.features.speak;
      syncTools();
    }
  });

  const save = async (input: Record<string, any>) => {
    const merged = mergeSecretInput(cfg as unknown as Record<string, any>, input, FIELDS);
    const next = normalizeSingConfig(merged);
    parseExtraJson(next.extraJson);
    if (next.enabled && !next.path) throw new Error("请填写接口路径");
    await ctx.config.save(CONFIG_FILE, next);
    cfg = next;
    syncTools();
  };

  const styleLabel = (style: SingConfig["style"]) => style === "openai" ? "OpenAI 兼容" : style === "whale-song" ? "鲸鱼歌声引擎 whale-song-engine/v1" : "自定义";
  const endpointLabel = cfg.style === "whale-song"
    ? (cfg.baseUrl || "未配置地址")
    : `${cfg.baseUrl || "未配置地址"}${cfg.path}`;
  registerSubpage(ctx, {
    basePath: BASE,
    title: "唱歌（omni/sing）",
    intro: "「说」的派生插件：支持自定义/OpenAI 兼容唱歌 API，以及 youning86/whale-song-engine:cuda12（RVC 翻唱，可检测宿主机挂载声线）。主插件「说」禁用时自动隐藏工具；本子插件也可单独停用。",
    fields: FIELDS,
    note: "鲸鱼歌声引擎部署：docker pull youning86/whale-song-engine:cuda12；挂载宿主机 models 目录（msst/、rvc/、voices/dfy/）到 /models:ro，数据目录到 /data；同机 Docker 网络填 http://whale-song-engine:9881，同机直连填 http://127.0.0.1:9881，跨机填 http://<宿主机IP>:9880（若引擎设置 WHALE_SONG_TOKEN，则在 API Key/访问令牌填相同值）。镜像不含权重与声线，需单独下载并挂载，下载命令、目录结构和固定 SHA-256 见插件 README。",
    snapshot: async () => ({
      config: cfg as unknown as Record<string, any>,
      status: `功能状态：${cfg.enabled && parentSpeakEnabled ? "已启用" : cfg.enabled ? "等待主插件「说」启用" : "已停用"} · 接口：${styleLabel(cfg.style)} · ${endpointLabel}`,
    }),
    save,
  });

  syncTools();
  ctx.effect?.(() => () => unregister());
  ctx.logger.info("唱歌子插件已启动", { enabled: cfg.enabled, baseUrl: cfg.baseUrl, style: cfg.style });
}
