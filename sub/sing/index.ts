/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 唱歌子插件（we 说 的派生插件）：调用远程唱歌 API，可经 SnowLuma 作为 QQ 语音发出。 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PluginContext, ToolDefinitionLike } from "../../shared/context.ts";
import { errorMessage } from "../../shared/http.ts";
import { registerSubpage, mergeSecretInput, type SubField } from "../../shared/subpage.ts";
import { secondsOfWav, wavInfo } from "../../shared/audio.ts";
import { normalizeSingConfig, synthesizeSing, SING_DEFAULTS, parseExtraJson, type SingConfig } from "./sing.ts";

const BASE = "/plugins/omni/sing/";
const CONFIG_FILE = "config.json";
const PEER = /^(private|group):\d{1,20}(:\d{1,20})?$/;

const FIELDS: SubField[] = [
  { key: "enabled", label: "启用唱歌子插件", type: "checkbox", hint: "主插件的「说」功能禁用时，本子插件也会自动隐藏工具。" },
  { key: "style", label: "接口风格", type: "select", options: [{ value: "custom", label: "自定义 JSON 接口（POST path）" }, { value: "openai", label: "OpenAI 兼容 /v1/audio/speech" }] },
  { key: "baseUrl", label: "唱歌服务地址", type: "text", placeholder: "例如 http://ace-step.lan:8001 或 https://api.example.com" },
  { key: "apiKey", label: "API Key", type: "password", secret: true, placeholder: "没有鉴权可留空" },
  { key: "path", label: "接口路径", type: "text", placeholder: "/v1/audio/singing", hint: "custom 默认 /v1/audio/singing；openai 默认 /v1/audio/speech；可填完整 http(s) URL" },
  { key: "model", label: "模型名", type: "text", placeholder: "可选，按远程服务要求" },
  { key: "voice", label: "默认音色/声音", type: "text", placeholder: "可选" },
  { key: "language", label: "默认语言", type: "text", placeholder: "zh" },
  { key: "format", label: "音频格式", type: "text", placeholder: "wav" },
  { key: "maxChars", label: "歌词/文本最大字符数", type: "number", min: 20, max: 10000 },
  { key: "timeoutMs", label: "超时（毫秒）", type: "number", min: 5000, max: 600000 },
  { key: "defaultPeer", label: "默认 QQ 发送目标", type: "text", placeholder: "private:<QQ号> 或 group:<群号>" },
  { key: "keepAudio", label: "发送 QQ 语音时也保留音频到工作区", type: "checkbox" },
  { key: "extraJson", label: "额外请求字段（JSON 对象，可选）", type: "textarea", placeholder: '{"guidance_scale": 7, "lyrics": "..."}', hint: "合并进自定义请求体，可覆盖/补充远程接口需要的字段。" },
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
  const tool: ToolDefinitionLike = {
    name: "omni_sing",
    description:
      "说 · 唱歌子插件：调用配置的远程唱歌/歌声合成 API，把歌词或文本合成歌声。传 peer 或配置了默认目标时经 SnowLuma 作为 QQ 语音发出；否则保存音频到工作区 audio/ 并返回路径。",
    schema: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 1, description: "要唱的歌词或文本" },
        voice: { type: "string", description: "音色/声音（按远程服务要求，可选）" },
        language: { type: "string", description: "语言（可选）" },
        model: { type: "string", description: "模型名（可选）" },
        peer: { type: "string", description: "QQ 发送目标：private:<QQ号> 或 group:<群号>；留空用默认目标" },
      },
      required: ["text"],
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
        if (!textValue) return { status: "error", error: "没有要唱的内容" };
        // 提前校验 extraJson，避免请求发出后才报错
        parseExtraJson(cfg.extraJson);
        const audio = await synthesizeSing(cfg, {
          text: textValue,
          voice: typeof args?.voice === "string" && args.voice.trim() ? args.voice.trim() : undefined,
          language: typeof args?.language === "string" && args.language.trim() ? args.language.trim() : undefined,
          model: typeof args?.model === "string" && args.model.trim() ? args.model.trim() : undefined,
        }, { signal });
        const peer = typeof args?.peer === "string" && args.peer.trim() ? args.peer.trim() : cfg.defaultPeer;
        const snowluma = (ctx as any).get("snowluma", false);
        const canSend = Boolean(peer && snowluma?.sendMediaToPeer);
        let messageId = "";
        if (peer && !PEER.test(peer)) return { status: "error", error: "peer 格式无效，应为 private:<QQ号> 或 group:<群号>" };
        if (peer && !canSend) return { status: "error", error: "SnowLuma 插件未接入或不可用，无法发送 QQ 语音" };
        if (canSend) {
          const receipt = await snowluma.sendMediaToPeer({
            peer,
            sender: String(session?.sender ?? ""),
            replyPeer: String(session?.peer ?? ""),
            actionId: "omni-sing-" + audio.base64.slice(0, 16) + "-" + audio.bytes,
            parts: [{ type: "voice", mime: audio.mime, base64: audio.base64 }],
          }, { signal });
          messageId = receipt?.messageId ?? "";
        }
        let savedPath = "";
        if (!canSend || cfg.keepAudio) {
          const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
          const suffix = Math.random().toString(36).slice(2, 8);
          const target = `audio/sing-${stamp}-${suffix}.${mimeExt(audio.mime, cfg.format)}`;
          let fullPath: string;
          let relativePath: string;
          if (parent?.resolveWorkspacePath) {
            const resolved = await parent.resolveWorkspacePath(target);
            fullPath = resolved.full;
            relativePath = resolved.relativePath;
          } else {
            throw new Error("缺少父插件 omni 服务，无法解析工作区路径");
          }
          await mkdir(dirname(fullPath), { recursive: true });
          await writeFile(fullPath, Buffer.from(audio.base64, "base64"));
          savedPath = relativePath;
        }
        const info = wavInfo(new Uint8Array(Buffer.from(audio.base64, "base64")));
        return {
          status: "ok",
          mode: canSend ? "voice" : "file",
          ...(canSend ? { peer, messageId } : {}),
          ...(savedPath ? { path: savedPath } : {}),
          engine: audio.engine,
          style: audio.style,
          voice: audio.voice,
          mime: audio.mime,
          bytes: audio.bytes,
          ...(info ? { seconds: secondsOfWav(audio.bytes, info.rate) } : {}),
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

  registerSubpage(ctx, {
    basePath: BASE,
    title: "唱歌（omni/sing）",
    intro: "「说」的派生插件：调用远程唱歌/歌声合成 API。主插件「说」禁用时自动隐藏工具；本子插件也可单独停用。",
    fields: FIELDS,
    snapshot: async () => ({
      config: cfg as unknown as Record<string, any>,
      status: `功能状态：${cfg.enabled && parentSpeakEnabled ? "已启用" : cfg.enabled ? "等待主插件「说」启用" : "已停用"} · 接口：${cfg.style === "openai" ? "OpenAI 兼容" : "自定义"} · ${cfg.baseUrl || "未配置地址"}${cfg.path}`,
    }),
    save,
  });

  syncTools();
  ctx.effect?.(() => () => unregister());
  ctx.logger.info("唱歌子插件已启动", { enabled: cfg.enabled, baseUrl: cfg.baseUrl, style: cfg.style });
}
