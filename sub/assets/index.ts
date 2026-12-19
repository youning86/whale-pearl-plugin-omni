/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 资产库子插件：统一管理图片（ComfyUI / SVG / Agent 保存）、音频（唱歌）与文档（Agent 编辑）。 */
import type { PluginContext, ToolDefinitionLike } from "../../shared/context.ts";
import { errorMessage, isRecord } from "../../shared/http.ts";
import {
  ACCEPTED_ASSET_EXTENSIONS,
  AssetLibrary,
  fileTypeOf,
  normalizeAssetConfig,
  normalizeAssetSource,
  type AssetConfig,
  type AssetPersona,
} from "./assets.ts";
import { BASE, registerAssetsPage } from "./page.ts";

const CONFIG_FILE = "config.json";

export async function apply(ctx: PluginContext): Promise<void> {
  let cfg: AssetConfig = normalizeAssetConfig(undefined);
  try {
    cfg = normalizeAssetConfig(await ctx.config.read<Partial<AssetConfig>>(CONFIG_FILE));
  } catch (error) {
    ctx.logger.warn("读取资产库子插件配置失败，使用默认值", { error: errorMessage(error) });
  }
  const parent = ctx.get<any>("omni", false);
  const library = new AssetLibrary({
    root: async () => {
      if (!parent?.workspaceRoot) throw new Error("缺少父插件 omni 服务，无法解析工作区路径");
      return await parent.workspaceRoot();
    },
    config: () => cfg,
  });

  const disposers = new Map<string, () => void>();

  /**
   * 解析宿主当前会话所属人格：用 personaId 定位唯一文件夹后缀，向宿主人格列表查询显示名。
   * 查不到或旧宿主不提供列表时回退 personaId 作为名字；没有 personaId 视为公共资产。
   */
  const resolvePersona = async (sessionOrId: any, explicitName?: unknown): Promise<AssetPersona | null> => {
    const id = typeof sessionOrId === "string"
      ? sessionOrId.trim()
      : (typeof sessionOrId?.personaId === "string" ? sessionOrId.personaId.trim() : "");
    if (!id) return null;
    let name = typeof explicitName === "string" ? explicitName.trim()
      : (typeof sessionOrId?.personaName === "string" ? sessionOrId.personaName.trim() : "");
    if (!name) {
      try {
        const personas = (ctx as any).personas ?? (typeof ctx.get === "function" ? ctx.get("personas", false) : undefined);
        if (personas && typeof personas.list === "function") {
          const list = await Promise.resolve(personas.list.call(personas));
          if (Array.isArray(list)) {
            const matched = list.find((item: any) => item && item.id === id);
            if (typeof matched?.name === "string" && matched.name.trim()) name = matched.name.trim();
          }
        }
      } catch { /* 查询人格名失败时回退 personaId */ }
    }
    return { id, name: name || id };
  };

  const autoRegister = async (input: any): Promise<any | null> => {
    if (!cfg.enabled || !isRecord(input)) return null;
    const source = String(input.source ?? "").trim().toLowerCase();
    const allowed =
      (source === "comfyui" && cfg.autoComfy) ||
      (source === "svg" && cfg.autoSvg) ||
      (source === "sing" && cfg.autoSing) ||
      (source === "document" && cfg.autoDocuments);
    if (!allowed) return null;
    const path = typeof input.path === "string" ? input.path.trim() : "";
    if (!path) return null;
    const type = fileTypeOf(path);
    if (!type) return null;
    if (source === "document" && type.kind !== "document") return null;
    if ((source === "comfyui" || source === "svg") && type.kind !== "image") return null;
    if (source === "sing" && type.kind !== "audio") return null;
    try {
      const persona = await resolvePersona(input.personaId ?? "", input.personaName);
      return await library.registerFile({
        path,
        source,
        kind: input.kind,
        title: input.title,
        tags: input.tags,
        note: input.note,
        prompt: input.prompt,
        metadata: isRecord(input.metadata) ? input.metadata : undefined,
        ...(persona ? { persona } : {}),
      });
    } catch (error) {
      ctx.logger.warn("资产库自动收录失败", { source, path, error: errorMessage(error) });
      return null;
    }
  };

  const cleanBase64 = (raw: string): string => {
    const textValue = raw.trim();
    const dataUrl = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/is.exec(textValue);
    const body = (dataUrl ? dataUrl[2] : textValue).replace(/\s+/g, "");
    if (!body) throw new Error("base64 内容为空");
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(body)) throw new Error("base64 内容格式无效");
    return body.replace(/-/g, "+").replace(/_/g, "/");
  };

  const saveFromArgs = async (args: any, session?: any): Promise<Record<string, unknown>> => {
    if (!cfg.enabled) return { status: "error", error: "资产库子插件已停用" };
    if (!parent?.workspaceRoot) return { status: "error", error: "缺少父插件 omni 服务，无法解析工作区路径" };
    if (!isRecord(args)) return { status: "error", error: "参数必须是对象" };
    const persona = await resolvePersona(session);
    const path = typeof args.path === "string" ? args.path.trim() : "";
    const base64 = typeof args.base64 === "string" ? args.base64.trim() : "";
    const hasContent = typeof args.content === "string";
    const provided = [Boolean(path), Boolean(base64), hasContent].filter(Boolean).length;
    if (provided !== 1) return { status: "error", error: "path、base64、content 必须且只能提供一个" };
    const kind = args.kind === "image" || args.kind === "audio" || args.kind === "document" ? args.kind : undefined;
    if (args.kind !== undefined && args.kind !== null && args.kind !== "" && !kind) return { status: "error", error: "kind 只支持 image / audio / document" };
    const source = normalizeAssetSource(args.source, "agent");
    const common = {
      source,
      title: typeof args.title === "string" ? args.title : undefined,
      tags: args.tags,
      note: args.note,
      prompt: args.prompt,
      favorite: args.favorite === true,
      metadata: isRecord(args.metadata) ? args.metadata : undefined,
    };
    let record;
    if (path) {
      record = await library.registerFile({ ...common, path, kind, replaceMeta: true, ...(persona ? { persona } : {}) });
    } else if (base64) {
      const dataUrlMime = /^data:([^;,]+)?(?:;[^,]*)?;base64,/i.exec(base64)?.[1];
      const bytes = Buffer.from(cleanBase64(base64), "base64");
      if (!bytes.length) return { status: "error", error: "base64 内容为空" };
      record = await library.saveBytes({
        ...common,
        bytes,
        filename: typeof args.filename === "string" ? args.filename : undefined,
        mime: typeof args.mime === "string" && args.mime.trim() ? args.mime : dataUrlMime,
        kind,
        ...(persona ? { persona } : {}),
      });
    } else {
      const bytes = Buffer.from(String(args.content), "utf8");
      if (!bytes.length) return { status: "error", error: "content 内容为空" };
      record = await library.saveBytes({
        ...common,
        bytes,
        filename: typeof args.filename === "string" && args.filename.trim() ? args.filename : "未命名.md",
        mime: typeof args.mime === "string" ? args.mime : undefined,
        kind,
        ...(persona ? { persona } : {}),
      });
    }
    return { status: "ok", asset: record };
  };

  const saveTool: ToolDefinitionLike = {
    name: "omni_asset_save",
    description:
      "资产库：保存/登记资产（图片、音频、文档）。path 登记工作区已有文件（在人格会话中会把文件复制进该人格专属文件夹并托管；无 personaId 的公共服务调用保持按路径引用）；base64 保存文件字节（适合 Agent 保存图片/音频）；content 保存文本为文档。人格上下文由宿主会话自动带入：该人格首次保存时在资产库目录自动创建「人格名-唯一后缀」文件夹，后续该人格的资产都保存到同一文件夹；无 personaId 视为公共资产，放在 files/ 下。自动识别类型（图片 png/jpg/webp/gif/bmp/avif/svg，音频 wav/mp3/ogg/opus/flac/m4a/aac，文档 md/markdown/txt/rst/html/json/csv/tsv/pdf/docx/doc），支持标题、标签、备注、提示词/歌词、收藏与 metadata。",
    schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "工作区内已有文件路径（与 base64/content 三选一，直接登记引用）" },
        base64: { type: "string", description: "文件字节 base64（可带 data:...;base64, 前缀；与 path/content 三选一）" },
        content: { type: "string", description: "文本内容（保存为文档，filename 留空默认 未命名.md；与 path/base64 三选一）" },
        filename: { type: "string", description: "文件名（含扩展名，用于确定类型与默认标题；base64 时若无法由 mime 判断类型则必填）" },
        mime: { type: "string", description: "MIME 类型（可选，filename 未带扩展名时用于识别类型）" },
        kind: { type: "string", enum: ["image", "audio", "document"], description: "资产类型（可选，自动按扩展名识别）" },
        source: { type: "string", description: "来源标识（默认 agent，可选 comfyui/svg/sing/document/upload/import 等）" },
        title: { type: "string", description: "标题（可选）" },
        tags: { type: "array", items: { type: "string" }, description: "标签数组（可选）" },
        note: { type: "string", description: "备注（可选）" },
        prompt: { type: "string", description: "提示词 / 歌词 / 摘要（可选）" },
        favorite: { type: "boolean", description: "是否收藏（可选）" },
        metadata: { type: "object", description: "额外元数据（可选）" },
      },
      additionalProperties: false,
    },
    danger: "ask",
    async run(args: any, session?: any) {
      try {
        return await saveFromArgs(args, session);
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
    },
  };

  const listTool: ToolDefinitionLike = {
    name: "omni_asset_list",
    description: "资产库：列出/搜索资产（图片、音频、文档），支持按类型、来源、标签、关键词、收藏筛选与分页，返回统计信息与文件缺失标记。",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["image", "audio", "document"], description: "按类型筛选（可选）" },
        source: { type: "string", description: "按来源筛选，如 comfyui/svg/sing/document/agent/upload/import（可选）" },
        tag: { type: "string", description: "按标签精确筛选（可选）" },
        q: { type: "string", description: "关键词搜索标题/标签/备注/提示词/路径（可选）" },
        favorite: { type: "boolean", description: "true 时只返回收藏（可选）" },
        sort: { type: "string", enum: ["newest", "oldest", "updated", "title", "size"], description: "排序，默认 newest" },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "返回数量上限（默认 120）" },
        offset: { type: "integer", minimum: 0, description: "分页偏移（默认 0）" },
      },
      additionalProperties: false,
    },
    danger: "safe",
    async run(args: any) {
      try {
        if (!cfg.enabled) return { status: "error", error: "资产库子插件已停用" };
        const input = isRecord(args) ? args : {};
        const result = await library.list({
          kind: typeof input.kind === "string" ? input.kind : undefined,
          source: typeof input.source === "string" ? input.source : undefined,
          tag: typeof input.tag === "string" ? input.tag : undefined,
          q: typeof input.q === "string" ? input.q : undefined,
          favorite: input.favorite === true ? true : undefined,
          sort: typeof input.sort === "string" ? input.sort : undefined,
          limit: typeof input.limit === "number" ? input.limit : undefined,
          offset: typeof input.offset === "number" ? input.offset : undefined,
        });
        return { status: "ok", total: result.total, count: result.assets.length, stats: result.stats, assets: result.assets };
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
    },
  };

  const getTool: ToolDefinitionLike = {
    name: "omni_asset_get",
    description: "资产库：按资产 id 获取完整元数据（含工作区路径、缺失标记），可将 path 交给 omni_read / omni_file_read 查看内容。",
    schema: {
      type: "object",
      properties: { id: { type: "string", description: "资产 id" } },
      required: ["id"],
      additionalProperties: false,
    },
    danger: "safe",
    async run(args: any) {
      try {
        if (!cfg.enabled) return { status: "error", error: "资产库子插件已停用" };
        const id = isRecord(args) && typeof args.id === "string" ? args.id.trim() : "";
        if (!id) return { status: "error", error: "缺少参数 id" };
        const asset = await library.get(id);
        if (!asset) return { status: "error", error: `资产不存在：${id}` };
        return { status: "ok", asset };
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
    },
  };

  const updateTool: ToolDefinitionLike = {
    name: "omni_asset_update",
    description: "资产库：修改资产的标题、标签、备注、提示词/歌词、收藏或 metadata（不改变文件内容与路径）。",
    schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "资产 id" },
        title: { type: "string", description: "新标题（可选）" },
        tags: { type: "array", items: { type: "string" }, description: "新标签数组（可选，整体替换）" },
        note: { type: "string", description: "新备注（可选）" },
        prompt: { type: "string", description: "新提示词/歌词/摘要（可选）" },
        favorite: { type: "boolean", description: "是否收藏（可选）" },
        metadata: { type: "object", description: "合并到现有 metadata 的字段（可选）" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    danger: "ask",
    async run(args: any) {
      try {
        if (!cfg.enabled) return { status: "error", error: "资产库子插件已停用" };
        if (!isRecord(args) || typeof args.id !== "string" || !args.id.trim()) return { status: "error", error: "缺少参数 id" };
        const patch: Record<string, unknown> = {};
        for (const key of ["title", "tags", "note", "prompt", "favorite", "metadata"]) {
          if (Object.prototype.hasOwnProperty.call(args, key)) patch[key] = args[key];
        }
        if (!Object.keys(patch).length) return { status: "error", error: "没有要修改的字段" };
        const asset = await library.update(args.id.trim(), patch);
        return { status: "ok", asset };
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
    },
  };

  const deleteTool: ToolDefinitionLike = {
    name: "omni_asset_delete",
    description: "资产库：删除资产记录。资产库托管文件（Agent 保存/页面上传）会一并删除；引用的工作区已有文件默认保留，传 deleteFile=true 才同时删除源文件。",
    schema: {
      type: "object",
      properties: {
        id: { type: "string", description: "资产 id" },
        deleteFile: { type: "boolean", description: "是否同时删除工作区源文件（仅对非托管引用有效，默认 false）" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    danger: "ask",
    async run(args: any) {
      try {
        if (!cfg.enabled) return { status: "error", error: "资产库子插件已停用" };
        const id = isRecord(args) && typeof args.id === "string" ? args.id.trim() : "";
        if (!id) return { status: "error", error: "缺少参数 id" };
        const result = await library.remove(id, { deleteFile: isRecord(args) && args.deleteFile === true });
        if (!result.removed) return { status: "error", error: `资产不存在：${id}` };
        return { status: "ok", id, removed: true, fileDeleted: result.fileDeleted };
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
    },
  };

  const allTools = [saveTool, listTool, getTool, updateTool, deleteTool];

  const unregister = (name: string) => {
    const dispose = disposers.get(name);
    if (!dispose) return;
    try { dispose(); } catch { /* 忽略 */ }
    disposers.delete(name);
  };
  const syncTools = () => {
    const wanted = cfg.enabled ? allTools : [];
    const names = new Set(wanted.map((tool) => tool.name));
    for (const name of [...disposers.keys()]) if (!names.has(name)) unregister(name);
    for (const tool of wanted) {
      if (disposers.has(tool.name)) continue;
      try {
        disposers.set(tool.name, ctx.tools.register(tool));
      } catch (error) {
        ctx.logger.warn("注册资产库工具失败", { name: tool.name, error: errorMessage(error) });
      }
    }
  };

  const status = () =>
    `功能状态：${cfg.enabled ? "已启用" : "已停用"} · 资产目录：工作区/${cfg.libraryDir} · 自动收录：ComfyUI ${cfg.autoComfy ? "开" : "关"} / SVG ${cfg.autoSvg ? "开" : "关"} / 唱歌 ${cfg.autoSing ? "开" : "关"} / 文档 ${cfg.autoDocuments ? "开" : "关"} · 单文件上限 ${cfg.maxFileMiB} MiB`;

  registerAssetsPage(ctx, {
    library,
    config: () => ({ ...cfg }),
    saveConfig: async (patch) => {
      const next = normalizeAssetConfig({ ...cfg, ...patch });
      await ctx.config.save(CONFIG_FILE, next);
      cfg = next;
      syncTools();
      return next;
    },
    status,
  });

  // 对 ComfyUI / SVG / 唱歌 / 文档写入提供自动收录服务；其它子插件按需调用，失败不影响主流程。
  ctx.provide("omni-assets", {
    apiVersion: "1.0.0",
    isEnabled: () => cfg.enabled,
    getConfig: () => ({ ...cfg }),
    extensions: ACCEPTED_ASSET_EXTENSIONS,
    autoRegister,
    registerFile: async (input: any) => library.registerFile(input),
    saveBytes: async (input: any) => library.saveBytes(input),
    list: async (query: any) => library.list(isRecord(query) ? query : {}),
    get: async (id: any) => library.get(id),
    update: async (id: any, patch: any) => library.update(id, patch),
    remove: async (id: any, options?: any) => library.remove(id, isRecord(options) ? options : {}),
  });

  syncTools();
  ctx.effect?.(() => () => {
    for (const name of [...disposers.keys()]) unregister(name);
  });
  ctx.logger.info("资产库子插件已启动", { enabled: cfg.enabled, libraryDir: cfg.libraryDir });
}

export { BASE };
