/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** ComfyUI 子插件（写 的派生插件）：状态查询 + 文生图/自定义 workflow 生成并保存图片到工作区。 */
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { PluginContext, ToolDefinitionLike } from "../../shared/context.ts";
import { errorMessage, isRecord } from "../../shared/http.ts";
import { registerSubpage, mergeSecretInput, type SubField } from "../../shared/subpage.ts";
import { comfyGenerate, comfyStatus, COMFY_DEFAULTS, normalizeComfyConfig, type ComfyConfig } from "./comfy.ts";
import { assetTargetFromSession } from "../../shared/file-type.ts";

const BASE = "/plugins/omni/comfy/";
const CONFIG_FILE = "config.json";

const FIELDS: SubField[] = [
  { key: "enabled", label: "启用 ComfyUI 子插件", type: "checkbox", hint: "主插件的「写」功能禁用时，本子插件也会自动隐藏工具。" },
  { key: "baseUrl", label: "ComfyUI 地址", type: "text", placeholder: "http://192.168.1.4:8188" },
  { key: "apiKey", label: "API Key / Bearer（可选）", type: "password", secret: true, placeholder: "ComfyUI 直连通常留空" },
  { key: "checkpoint", label: "默认 checkpoint", type: "text", placeholder: "留空时生成前自动查询 /object_info", hint: "例如 v1-5-pruned-emaonly.safetensors 或你的模型文件名" },
  { key: "width", label: "默认宽度", type: "number", min: 64, max: 2048 },
  { key: "height", label: "默认高度", type: "number", min: 64, max: 2048 },
  { key: "steps", label: "默认步数", type: "number", min: 1, max: 100 },
  { key: "cfg", label: "默认 CFG", type: "number", min: 0, max: 30, step: 0.5 },
  { key: "sampler", label: "默认采样器", type: "text", placeholder: "euler" },
  { key: "scheduler", label: "默认调度器", type: "text", placeholder: "normal" },
  { key: "negativePrompt", label: "默认负面提示词", type: "textarea", placeholder: "low quality, blurry..." },
  { key: "timeoutMs", label: "生成超时（毫秒）", type: "number", min: 5000, max: 3600000 },
  { key: "pollIntervalMs", label: "轮询间隔（毫秒）", type: "number", min: 200, max: 10000 },
  { key: "outputDir", label: "工作区内的输出目录", type: "text", placeholder: "comfy", hint: "相对于主插件配置的工作区根目录，不能包含 .. 或盘符。" },
  { key: "clientId", label: "client_id", type: "text", placeholder: "whalelife-omni" },
];

function safeFilename(name: string, fallback: string): string {
  const base = basename(name || fallback).replace(/[^A-Za-z0-9._-]/g, "_");
  if (!base || base === "." || base === ".." || /^\.+$/.test(base)) return fallback;
  return base;
}

export async function apply(ctx: PluginContext): Promise<void> {
  let cfg: ComfyConfig = COMFY_DEFAULTS;
  try {
    cfg = normalizeComfyConfig(await ctx.config.read<Partial<ComfyConfig>>(CONFIG_FILE));
  } catch (error) {
    ctx.logger.warn("读取 ComfyUI 子插件配置失败，使用默认值", { error: errorMessage(error) });
  }
  const parent = ctx.get<any>("omni", false);
  let parentWriteEnabled = true;
  try {
    if (parent?.getFeatures) {
      const features = await parent.getFeatures();
      if (features && typeof features.write === "boolean") parentWriteEnabled = features.write;
    }
  } catch { /* 忽略 */ }

  const disposers = new Map<string, () => void>();

  const statusTool: ToolDefinitionLike = {
    name: "omni_comfy_status",
    description: "写 · ComfyUI 子插件：检查 ComfyUI 服务是否在线，并返回 system_stats 与队列摘要。",
    schema: { type: "object", properties: {}, additionalProperties: false },
    danger: "safe",
    async run(_args: any, session?: any) {
      try {
        if (!cfg.enabled) return { status: "error", error: "ComfyUI 子插件已停用" };
        if (!parentWriteEnabled) return { status: "error", error: "主插件的「写」功能已禁用" };
        const result = await comfyStatus(cfg, { signal: session?.signal ?? ctx.signal });
        return {
          status: result.online ? "ok" : "error",
          online: result.online,
          detail: result.detail,
          ...(result.system ? { system: result.system } : {}),
          ...(result.queue ? { queue: result.queue } : {}),
        };
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
    },
  };

  const generateTool: ToolDefinitionLike = {
    name: "omni_comfy_generate",
    description:
      "写 · ComfyUI 子插件：提交文生图任务（默认标准 Checkpoint+KSampler 工作流，也可直接传自定义 workflow 对象），等待完成并把输出图片保存到工作区，返回图片路径。",
    schema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "正向提示词；传 workflow 时可省略" },
        negativePrompt: { type: "string", description: "负面提示词（可选，默认用设置）" },
        width: { type: "integer", minimum: 64, maximum: 2048, description: "宽度（可选）" },
        height: { type: "integer", minimum: 64, maximum: 2048, description: "高度（可选）" },
        steps: { type: "integer", minimum: 1, maximum: 100, description: "采样步数（可选）" },
        cfg: { type: "number", description: "CFG（可选）" },
        sampler: { type: "string", description: "采样器名（可选）" },
        scheduler: { type: "string", description: "调度器名（可选）" },
        seed: { type: "integer", description: "随机种子（可选，不传随机）" },
        checkpoint: { type: "string", description: "checkpoint 名称（可选，默认用设置/自动检测）" },
        workflow: { type: "object", description: "可选：自定义 ComfyUI API 格式 workflow 对象（会直接提交）" },
      },
      additionalProperties: false,
    },
    danger: "ask",
    async run(args: any, session?: any) {
      try {
        if (!cfg.enabled) return { status: "error", error: "ComfyUI 子插件已停用" };
        if (!parentWriteEnabled) return { status: "error", error: "主插件的「写」功能已禁用" };
        const imageSafety = typeof ctx.get === "function" ? ctx.get<any>("imageSafety", false) : null;
        if (typeof parent?.featureEnabled === "function") {
          try {
            const enabled = await parent.featureEnabled("write");
            if (enabled === false) return { status: "error", error: "主插件的「写」功能已禁用" };
          } catch { /* 忽略 */ }
        }
        if (!parent?.resolveWorkspacePath) return { status: "error", error: "缺少父插件 omni 服务，无法解析工作区路径" };
        const signal = session?.signal ?? ctx.signal;
        const input = isRecord(args) ? args : {};
        const result = await comfyGenerate(cfg, input, { signal });
        const promptText = typeof input.prompt === "string" ? input.prompt.trim() : "";
        const negativeText = typeof input.negativePrompt === "string" ? input.negativePrompt.trim() : cfg.negativePrompt;
        const numberOr = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
        const saved: Array<{ path: string; filename: string; bytes: number; assetId?: string; safetyStatus?: string }> = [];
        for (const image of result.images) {
          const name = safeFilename(image.filename, "comfy.png");
          const relative = `${cfg.outputDir.replace(/\/+$/, "")}/${name}`;
          const resolved = await parent.resolveWorkspacePath(relative);
          await mkdir(dirname(resolved.full), { recursive: true });
          await writeFile(resolved.full, Buffer.from(image.bytes));
          let assetId: string | undefined;
          if (ctx.assets && typeof ctx.assets.registerFile === "function") {
            try {
              const record = await ctx.assets.registerFile({
                ...assetTargetFromSession(session),
                path: resolved.full,
                source: "comfyui",
                kind: "image",
                title: promptText ? promptText.slice(0, 60) : name.replace(/\.[^.]+$/, ""),
                prompt: promptText,
                metadata: {
                  imageOrigin: "generated",
                  promptId: result.promptId,
                  seed: result.seed,
                  checkpoint: result.checkpoint,
                  filename: image.filename,
                  subfolder: image.subfolder,
                  negativePrompt: negativeText,
                  width: numberOr(input.width, cfg.width),
                  height: numberOr(input.height, cfg.height),
                  steps: numberOr(input.steps, cfg.steps),
                  cfg: numberOr(input.cfg, cfg.cfg),
                  sampler: typeof input.sampler === "string" && input.sampler.trim() ? input.sampler.trim() : cfg.sampler,
                  scheduler: typeof input.scheduler === "string" && input.scheduler.trim() ? input.scheduler.trim() : cfg.scheduler,
                },
              });
              if (record && typeof record.id === "string") assetId = record.id;
            } catch { /* 内核资产登记失败不影响生图结果 */ }
          }
          let safetyStatus: string | undefined;
          if (assetId && imageSafety && typeof imageSafety.annotateAsset === "function") {
            try {
              const annotated = await imageSafety.annotateAsset(assetId);
              if (annotated?.safety?.status) safetyStatus = String(annotated.safety.status);
            } catch { /* 安全标注失败不阻塞生图 */ }
          }
          saved.push({ path: resolved.relativePath, filename: image.filename, bytes: image.bytes.length, ...(assetId ? { assetId } : {}), ...(safetyStatus ? { safetyStatus } : {}) });
        }
        return {
          status: "ok",
          promptId: result.promptId,
          seed: result.seed,
          ...(result.checkpoint ? { checkpoint: result.checkpoint } : {}),
          images: saved,
        };
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
    },
  };

  const unregister = (name: string) => {
    const dispose = disposers.get(name);
    if (!dispose) return;
    try { dispose(); } catch { /* 忽略 */ }
    disposers.delete(name);
  };
  const syncTools = () => {
    const wanted: ToolDefinitionLike[] = cfg.enabled && parentWriteEnabled ? [statusTool, generateTool] : [];
    const names = new Set(wanted.map((tool) => tool.name));
    for (const name of [...disposers.keys()]) if (!names.has(name)) unregister(name);
    for (const tool of wanted) {
      if (disposers.has(tool.name)) continue;
      try { disposers.set(tool.name, ctx.tools.register(tool)); } catch (error) { ctx.logger.warn("注册 ComfyUI 工具失败", { name: tool.name, error: errorMessage(error) }); }
    }
  };

  ctx.on?.("plugin:omni:settings-changed", (payload: any) => {
    if (payload?.features && typeof payload.features.write === "boolean") {
      parentWriteEnabled = payload.features.write;
      syncTools();
    }
  });

  const save = async (input: Record<string, any>) => {
    const merged = mergeSecretInput(cfg as unknown as Record<string, any>, input, FIELDS);
    const next = normalizeComfyConfig(merged);
    await ctx.config.save(CONFIG_FILE, next);
    cfg = next;
    syncTools();
  };

  registerSubpage(ctx, {
    basePath: BASE,
    title: "ComfyUI（omni/comfy）",
    intro: "「写」的派生插件：检查 ComfyUI 状态，提交文生图工作流（或自定义 workflow），把输出图片保存到工作区。主插件「写」禁用时自动隐藏工具。",
    fields: FIELDS,
    snapshot: async () => ({
      config: cfg as unknown as Record<string, any>,
      status: `功能状态：${cfg.enabled && parentWriteEnabled ? "已启用" : cfg.enabled ? "等待主插件「写」启用" : "已停用"} · 地址：${cfg.baseUrl || "未配置"}`,
    }),
    save,
  });

  syncTools();
  ctx.effect?.(() => () => {
    for (const name of [...disposers.keys()]) unregister(name);
  });
  ctx.logger.info("ComfyUI 子插件已启动", { enabled: cfg.enabled, baseUrl: cfg.baseUrl });
}
