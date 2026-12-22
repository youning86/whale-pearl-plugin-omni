/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** SVG 绘画子插件（写 的派生插件）：模型生成 SVG 后由本子插件校验并保存到工作区。 */
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PluginContext, ToolDefinitionLike } from "../../shared/context.ts";
import { errorMessage } from "../../shared/http.ts";
import { assetTargetFromSession } from "../../shared/file-type.ts";
import { registerSubpage, type SubField } from "../../shared/subpage.ts";
import { normalizeSvgConfig, safeSvgFilename, SVG_DEFAULTS, validateSvg, type SvgConfig } from "./svg.ts";

const BASE = "/plugins/omni/svg/";
const CONFIG_FILE = "config.json";

const FIELDS: SubField[] = [
  { key: "enabled", label: "启用 SVG 绘画子插件", type: "checkbox", hint: "主插件的「写」功能禁用时，本子插件也会自动隐藏工具。" },
  { key: "outputDir", label: "工作区内的输出目录", type: "text", placeholder: "svg", hint: "相对于主插件配置的工作区根目录，不能包含 .. 或盘符。" },
  { key: "maxBytes", label: "SVG 最大字节数", type: "number", min: 1024, max: 20971520 },
];

export async function apply(ctx: PluginContext): Promise<void> {
  let cfg: SvgConfig = SVG_DEFAULTS;
  try {
    cfg = normalizeSvgConfig(await ctx.config.read<Partial<SvgConfig>>(CONFIG_FILE));
  } catch (error) {
    ctx.logger.warn("读取 SVG 子插件配置失败，使用默认值", { error: errorMessage(error) });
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
  const drawTool: ToolDefinitionLike = {
    name: "omni_svg_draw",
    description:
      "写 · SVG 绘画子插件：把模型生成的完整 SVG 代码校验后保存为工作区内的 .svg 文件。需要完整 SVG 标记（<svg ...>...</svg>）；不允许 script/事件属性/javascript:。",
    schema: {
      type: "object",
      properties: {
        svg: { type: "string", description: "完整的 SVG 文本内容" },
        filename: { type: "string", description: "可选文件名（不含路径，自动补 .svg）；留空自动生成" },
      },
      required: ["svg"],
      additionalProperties: false,
    },
    danger: "ask",
    async run(args: any, session?: any) {
      try {
        if (!cfg.enabled) return { status: "error", error: "SVG 子插件已停用" };
        if (!parentWriteEnabled) return { status: "error", error: "主插件的「写」功能已禁用" };
        if (typeof parent?.featureEnabled === "function") {
          try {
            const enabled = await parent.featureEnabled("write");
            if (enabled === false) return { status: "error", error: "主插件的「写」功能已禁用" };
          } catch { /* 忽略 */ }
        }
        if (!parent?.resolveWorkspacePath) return { status: "error", error: "缺少父插件 omni 服务，无法解析工作区路径" };
        const { svg, info } = validateSvg(args?.svg, cfg.maxBytes);
        const filename = safeSvgFilename(args?.filename);
        const relative = `${cfg.outputDir.replace(/\/+$/, "")}/${filename}`;
        const resolved = await parent.resolveWorkspacePath(relative);
        await mkdir(dirname(resolved.full), { recursive: true });
        await writeFile(resolved.full, svg, "utf8");
        let assetId: string | undefined;
        if (ctx.assets && typeof ctx.assets.registerFile === "function") {
          try {
            const record = await ctx.assets.registerFile({
              ...assetTargetFromSession(session),
              path: resolved.full,
              source: "svg",
              kind: "image",
              title: filename.replace(/\.svg$/i, ""),
              metadata: {
                imageOrigin: "generated",
                filename,
                ...(info.width ? { width: info.width } : {}),
                ...(info.height ? { height: info.height } : {}),
                ...(info.viewBox ? { viewBox: info.viewBox } : {}),
              },
            });
            if (record && typeof record.id === "string") assetId = record.id;
            if (assetId && typeof ctx.get === "function") {
              const imageSafety = ctx.get<any>("imageSafety", false);
              if (imageSafety && typeof imageSafety.annotateAsset === "function") {
                try { await imageSafety.annotateAsset(assetId); } catch { /* 安全标注失败不阻塞画图 */ }
              }
            }
          } catch { /* 内核资产登记失败不影响画图结果 */ }
        }
        return { status: "ok", path: resolved.relativePath, bytes: info.bytes, ...(info.width ? { width: info.width } : {}), ...(info.height ? { height: info.height } : {}), ...(info.viewBox ? { viewBox: info.viewBox } : {}), ...(assetId ? { assetId } : {}) };
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
    },
  };

  const listTool: ToolDefinitionLike = {
    name: "omni_svg_list",
    description: "写 · SVG 绘画子插件：列出工作区输出目录里已有的 .svg 文件。",
    schema: { type: "object", properties: {}, additionalProperties: false },
    danger: "safe",
    async run() {
      try {
        if (!cfg.enabled) return { status: "error", error: "SVG 子插件已停用" };
        if (!parentWriteEnabled) return { status: "error", error: "主插件的「写」功能已禁用" };
        if (!parent?.resolveWorkspacePath) return { status: "error", error: "缺少父插件 omni 服务" };
        const resolved = await parent.resolveWorkspacePath(cfg.outputDir);
        let names: string[] = [];
        try {
          names = await readdir(resolved.full);
        } catch {
          return { status: "ok", path: resolved.relativePath, files: [] };
        }
        const files: Array<{ name: string; path: string; size: number }> = [];
        for (const name of names.sort()) {
          if (!name.toLowerCase().endsWith(".svg")) continue;
          const item = `${cfg.outputDir.replace(/\/+$/, "")}/${name}`;
          const info = await stat(`${resolved.full}/${name}`).catch(() => null);
          files.push({ name, path: item, size: info?.size ?? 0 });
        }
        return { status: "ok", path: resolved.relativePath, files };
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
    const wanted: ToolDefinitionLike[] = cfg.enabled && parentWriteEnabled ? [drawTool, listTool] : [];
    const names = new Set(wanted.map((tool) => tool.name));
    for (const name of [...disposers.keys()]) if (!names.has(name)) unregister(name);
    for (const tool of wanted) {
      if (disposers.has(tool.name)) continue;
      try { disposers.set(tool.name, ctx.tools.register(tool)); } catch (error) { ctx.logger.warn("注册 SVG 工具失败", { name: tool.name, error: errorMessage(error) }); }
    }
  };

  ctx.on?.("plugin:omni:settings-changed", (payload: any) => {
    if (payload?.features && typeof payload.features.write === "boolean") {
      parentWriteEnabled = payload.features.write;
      syncTools();
    }
  });

  const save = async (input: Record<string, any>) => {
    const next = normalizeSvgConfig({ ...cfg, ...input });
    await ctx.config.save(CONFIG_FILE, next);
    cfg = next;
    syncTools();
  };

  registerSubpage(ctx, {
    basePath: BASE,
    title: "SVG 绘画（omni/svg）",
    intro: "「写」的派生插件：接收模型生成的 SVG 文本，校验并保存到工作区。主插件「写」禁用时自动隐藏工具。",
    fields: FIELDS,
    snapshot: async () => ({
      config: cfg as unknown as Record<string, any>,
      status: `功能状态：${cfg.enabled && parentWriteEnabled ? "已启用" : cfg.enabled ? "等待主插件「写」启用" : "已停用"} · 输出目录：工作区/${cfg.outputDir}`,
    }),
    save,
  });

  syncTools();
  ctx.effect?.(() => () => {
    for (const name of [...disposers.keys()]) unregister(name);
  });
  ctx.logger.info("SVG 子插件已启动", { enabled: cfg.enabled, outputDir: cfg.outputDir });
}
