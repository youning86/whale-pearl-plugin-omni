/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 资产库子插件：内核 ctx.assets 的 omni 控制台入口与工具适配层。 */
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { PluginContext, ToolDefinitionLike } from "../../shared/context.ts";
import { errorMessage, isRecord } from "../../shared/http.ts";
import {
  ACCEPTED_ASSET_EXTENSIONS,
  fileTypeOf,
  normalizeAssetConfig,
  normalizeAssetSource,
  type AssetConfig,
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
  const assets = ctx.assets;
  if (!assets) throw new Error("宿主未提供内核资产库接口 ctx.assets");

  const disposers = new Map<string, () => void>();

  const resolveWorkspaceAbs = async (raw: string): Promise<string> => {
    const textValue = String(raw ?? "").trim();
    if (!textValue) throw new Error("缺少 path");
    if (isAbsolute(textValue)) return resolve(textValue);
    if (parent?.resolveWorkspacePath) {
      const resolved = await parent.resolveWorkspacePath(textValue);
      return resolved.full;
    }
    const rootRaw = parent?.workspaceRoot;
    const root = typeof rootRaw === "function" ? await rootRaw() : rootRaw;
    if (!root) throw new Error("缺少父插件 omni 服务，无法解析工作区路径");
    const rootAbs = resolve(String(root));
    const full = resolve(rootAbs, textValue);
    const rel = relative(rootAbs, full);
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || rel.startsWith("../") || isAbsolute(rel)) {
      throw new Error(`路径越界：${textValue} 不在工作区内`);
    }
    return full;
  };

  const targetFromSession = (session: any): Record<string, unknown> => {
    const entityId = typeof session?.entityId === "string" ? session.entityId.trim() : "";
    if (entityId) return { scope: "entity", entityId };
    return { scope: "plugin" };
  };

  const targetFromAutoInput = (input: any): Record<string, unknown> => {
    const entityId = typeof input?.entityId === "string" ? input.entityId.trim() : "";
    if (entityId) return { scope: "entity", entityId };
    const personaId = typeof input?.personaId === "string" ? input.personaId.trim() : "";
    if (/^ent_[A-Za-z0-9_-]+$/.test(personaId)) return { scope: "entity", entityId: personaId };
    if (input?.scope === "temporary") {
      return {
        scope: "temporary",
        ...(typeof input.ttlSeconds === "number" ? { ttlSeconds: input.ttlSeconds } : {}),
        ...(typeof input.expiresAt === "string" ? { expiresAt: input.expiresAt } : {}),
      };
    }
    return { scope: "plugin" };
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
    const pathInput = typeof input.path === "string" ? input.path.trim() : "";
    if (!pathInput) return null;
    const type = fileTypeOf(pathInput);
    if (!type) return null;
    if (source === "document" && type.kind !== "document") return null;
    if ((source === "comfyui" || source === "svg") && type.kind !== "image") return null;
    if (source === "sing" && type.kind !== "audio") return null;
    try {
      const full = await resolveWorkspaceAbs(pathInput);
      return await assets.registerFile({
        ...targetFromAutoInput(input),
        path: full,
        source,
        kind: input.kind,
        title: input.title,
        tags: input.tags,
        note: input.note,
        prompt: input.prompt,
        metadata: isRecord(input.metadata) ? input.metadata : undefined,
      });
    } catch (error) {
      ctx.logger.warn("资产库自动收录失败", { source, path: pathInput, error: errorMessage(error) });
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
    if (!isRecord(args)) return { status: "error", error: "参数必须是对象" };
    const target = targetFromSession(session);
    const path = typeof args.path === "string" ? args.path.trim() : "";
    const base64 = typeof args.base64 === "string" ? args.base64.trim() : "";
    const hasContent = typeof args.content === "string";
    const provided = [Boolean(path), Boolean(base64), hasContent].filter(Boolean).length;
    if (provided !== 1) return { status: "error", error: "path、base64、content 必须且只能提供一个" };
    const kind = args.kind === "image" || args.kind === "audio" || args.kind === "document" ? args.kind : undefined;
    if (args.kind !== undefined && args.kind !== null && args.kind !== "" && !kind) return { status: "error", error: "kind 只支持 image / audio / document" };
    const source = normalizeAssetSource(args.source, "agent");
    const common = {
      ...target,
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
      const full = await resolveWorkspaceAbs(path);
      record = await assets.registerFile({ ...common, path: full, kind, replaceMeta: true });
    } else if (base64) {
      const dataUrlMime = /^data:([^;,]+)?(?:;[^,]*)?;base64,/i.exec(base64)?.[1];
      const bytes = Buffer.from(cleanBase64(base64), "base64");
      if (!bytes.length) return { status: "error", error: "base64 内容为空" };
      record = await assets.saveBytes({
        ...common,
        bytes,
        filename: typeof args.filename === "string" ? args.filename : undefined,
        mime: typeof args.mime === "string" && args.mime.trim() ? args.mime : dataUrlMime,
        kind,
      });
    } else {
      const content = String(args.content ?? "");
      if (!Buffer.byteLength(content, "utf8")) return { status: "error", error: "content 内容为空" };
      record = await assets.saveText({
        ...common,
        content,
        filename: typeof args.filename === "string" && args.filename.trim() ? args.filename : "未命名.md",
        mime: typeof args.mime === "string" ? args.mime : undefined,
        kind,
      });
    }
    return { status: "ok", asset: record };
  };

  const saveTool: ToolDefinitionLike = {
    name: "omni_asset_save",
    description:
      "资产库：保存/登记资产（图片、音频、文档）。path 登记工作区已有文件（由内核资产库索引路径引用）；base64 保存文件字节；content 保存文本为文档。内核按来源分域管理：角色实体会话自动写入该实体的角色资产，其他会话写入 omni 插件资产。自动识别类型（图片 png/jpg/webp/gif/bmp/avif/svg，音频 wav/mp3/ogg/opus/flac/m4a/aac，文档 md/markdown/txt/rst/html/json/csv/tsv/pdf/docx/doc），支持标题、标签、备注、提示词/歌词、收藏与 metadata。",
    schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "工作区内已有文件路径（与 base64/content 三选一，登记引用）" },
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
    description: "资产库：列出/搜索内核资产库资产（图片、音频、文档），支持按类型、来源、标签、关键词、收藏筛选与分页。角色实体会话默认查询该实体的角色资产；公共/临时/插件资产可按 scope 指定。",
    schema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["entity", "plugin", "public", "temporary"], description: "资产归属（可选；角色会话默认 entity，其它默认 plugin）" },
        entityId: { type: "string", description: "scope=entity 时的角色实体 ID（可选，默认当前会话实体）" },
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
    async run(args: any, session?: any) {
      try {
        if (!cfg.enabled) return { status: "error", error: "资产库子插件已停用" };
        const input = isRecord(args) ? args : {};
        const defaultScope = typeof session?.entityId === "string" && session.entityId ? "entity" : "plugin";
        const scope = input.scope === "entity" || input.scope === "plugin" || input.scope === "public" || input.scope === "temporary"
          ? input.scope : defaultScope;
        const entityId = typeof input.entityId === "string" && input.entityId.trim()
          ? input.entityId.trim()
          : (scope === "entity" && typeof session?.entityId === "string" ? session.entityId : undefined);
        if (scope === "entity" && !entityId) return { status: "error", error: "scope=entity 需要提供 entityId" };
        const result = await assets.list({
          ...(scope ? { scope } : {}),
          ...(entityId ? { entityId } : {}),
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
    description: "资产库：按资产 id 获取完整元数据（含内核路径、归属、缺失标记与核验），可将 path 交给 omni_read / omni_file_read 查看内容（仅工作区内文件）。",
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
        const asset = await assets.get(id);
        if (!asset) return { status: "error", error: `资产不存在：${id}` };
        return { status: "ok", asset };
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
    },
  };

  const updateTool: ToolDefinitionLike = {
    name: "omni_asset_update",
    description: "资产库：修改资产的标题、标签、备注、提示词/歌词、收藏或 metadata（不改变文件内容与路径；公共资产只能由内核控制台修改）。",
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
        const asset = await assets.update(args.id.trim(), patch);
        return { status: "ok", asset };
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
    },
  };

  const deleteTool: ToolDefinitionLike = {
    name: "omni_asset_delete",
    description: "资产库：删除资产记录。内核托管文件（saveBytes/saveText 保存）会一并删除；登记引用的外部文件默认保留，传 deleteFile=true 才同时删除源文件。公共资产只能由内核控制台删除。",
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
        const result = await assets.remove(id, { deleteFile: isRecord(args) && args.deleteFile === true });
        if (result && result.removed === false) return { status: "error", error: `资产不存在：${id}` };
        return { status: "ok", id, removed: true, fileDeleted: Boolean(result?.fileDeleted) };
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
    `功能状态：${cfg.enabled ? "已启用" : "已停用"} · 存储：内核资产库（公共 / 角色 / 插件 / 临时） · 自动收录：ComfyUI ${cfg.autoComfy ? "开" : "关"} / SVG ${cfg.autoSvg ? "开" : "关"} / 唱歌 ${cfg.autoSing ? "开" : "关"} / 文档 ${cfg.autoDocuments ? "开" : "关"}`;

  registerAssetsPage(ctx, {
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

  // 对 ComfyUI / SVG / 唱歌 / 文档写入提供自动收录服务；实际写入内核资产库。
  ctx.provide("omni-assets", {
    apiVersion: "1.0.0",
    isEnabled: () => cfg.enabled,
    getConfig: () => ({ ...cfg }),
    extensions: ACCEPTED_ASSET_EXTENSIONS,
    autoRegister,
    registerFile: async (input: any) => {
      const full = await resolveWorkspaceAbs(String(input?.path ?? ""));
      return await assets.registerFile({ ...input, ...targetFromAutoInput(input), path: full });
    },
    saveBytes: async (input: any) => await assets.saveBytes({ ...input, ...targetFromAutoInput(input) }),
    list: async (query: any) => await assets.list(isRecord(query) ? query : {}),
    get: async (id: any) => await assets.get(String(id ?? "")),
    update: async (id: any, patch: any) => await assets.update(String(id ?? ""), isRecord(patch) ? patch : {}),
    remove: async (id: any, options?: any) => await assets.remove(String(id ?? ""), isRecord(options) ? options : {}),
  });

  syncTools();
  ctx.effect?.(() => () => {
    for (const name of [...disposers.keys()]) unregister(name);
  });
  ctx.logger.info("资产库子插件已启动（内核 ctx.assets）", { enabled: cfg.enabled });
}

export { BASE };
