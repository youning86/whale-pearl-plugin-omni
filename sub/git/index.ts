/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** Git 仓库子插件（写 的派生插件）：管理本地 Git 仓库，支持本机 git CLI 与内置纯 Node 实现两种后端。 */
import type { PluginContext, ToolDefinitionLike } from "../../shared/context.ts";
import { errorMessage } from "../../shared/http.ts";
import { registerSubpage, type SubField } from "../../shared/subpage.ts";
import {
  gitAdd,
  gitBranch,
  gitClone,
  gitCommit,
  gitDiff,
  gitInit,
  gitLog,
  gitRemote,
  gitShow,
  gitStatus,
  gitSwitch,
  gitSync,
  GIT_DEFAULTS,
  normalizeGitConfig,
  resolveRepoRoot,
  validateBranchName,
  type BackendContext,
  type GitConfig,
} from "./git.ts";

const BASE = "/plugins/omni/git/";
const CONFIG_FILE = "config.json";

const FIELDS: SubField[] = [
  { key: "enabled", label: "启用 Git 子插件", type: "checkbox", hint: "主插件的「写」功能禁用时，本子插件也会自动隐藏工具。" },
  {
    key: "backend",
    label: "Git 后端",
    type: "select",
    options: [
      { value: "auto", label: "自动（优先本机 Git，不可用时回退内置）" },
      { value: "system", label: "仅本机 Git（使用 git 可执行文件）" },
      { value: "builtin", label: "仅内置 Git（纯 Node，无需安装 git）" },
    ],
    hint: "内置后端支持本地 init/status/add/commit/log/diff/show/branch/switch/remote；网络操作（fetch/pull/push/clone）需要本机 Git。",
  },
  { key: "gitPath", label: "git 可执行文件路径（可选）", type: "text", placeholder: "留空：优先使用「工具管理」下载的 git；也可填 git / 绝对路径", hint: "Git 不预置在插件内：留空时优先使用宿主「工具管理」子插件下载安装的 Git；未安装时回退 PATH 的 git，auto 后端找不到则回退内置 Git。可填绝对路径覆盖；填 git 表示使用 PATH。" },
  { key: "repoRoot", label: "仓库根目录", type: "text", placeholder: "留空使用主插件工作区根目录", hint: "所有仓库路径都必须位于此目录内；留空=主插件工作区，相对路径相对主插件工作区，也可填绝对路径。" },
  { key: "defaultRepo", label: "默认仓库", type: "text", placeholder: ".", hint: "调用工具未传 repo 时使用，相对于仓库根目录；默认 . 表示根目录本身。" },
  { key: "defaultBranch", label: "默认分支名", type: "text", placeholder: "main" },
  { key: "authorName", label: "提交作者名", type: "text", placeholder: "WhaleLife" },
  { key: "authorEmail", label: "提交作者邮箱", type: "text", placeholder: "whalelife@local" },
  { key: "timeoutMs", label: "本地命令超时（毫秒）", type: "number", min: 1000, max: 600000 },
  { key: "networkTimeoutMs", label: "网络操作超时（毫秒）", type: "number", min: 5000, max: 3600000, hint: "fetch / pull / push / clone 使用；不会弹出交互式凭据输入。" },
  { key: "maxDiffChars", label: "diff / show 最大字符数", type: "number", min: 1000, max: 500000 },
  { key: "maxOutputChars", label: "同步命令输出最大字符数", type: "number", min: 500, max: 100000 },
];

const REPO_PROP = { type: "string", description: "仓库路径（相对仓库根目录，或位于根目录内的绝对路径）；留空用设置里的默认仓库" };

const TOOL_DEFS: Array<{ name: string; description: string; schema: Record<string, unknown>; danger: "safe" | "ask"; run: (args: any, session: any, exec: (args: any, session: any) => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>> }> = [
  {
    name: "omni_git_status",
    description: "写 · Git：查看本地仓库当前分支、HEAD、暂存区（staged）与工作区（unstaged）改动、未跟踪文件与冲突文件；返回 backend（system/builtin）与 repo。",
    schema: { type: "object", properties: { repo: REPO_PROP }, additionalProperties: false },
    danger: "safe",
    run: (args, session, exec) => exec(args, session),
  },
  {
    name: "omni_git_init",
    description: "写 · Git：在仓库根目录内的指定路径初始化一个新的本地 Git 仓库（默认分支用设置值，默认 main）；已存在 .git 时幂等返回当前分支。",
    schema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "要初始化的目录（相对仓库根目录或根目录内的绝对路径）；留空用默认仓库" },
        defaultBranch: { type: "string", description: "初始分支名（可选，默认用设置里的 defaultBranch）" },
      },
      additionalProperties: false,
    },
    danger: "ask",
    run: (args, session, exec) => exec(args, session),
  },
  {
    name: "omni_git_add",
    description: "写 · Git：把工作区文件加入暂存区。paths 为仓库内相对路径数组（文件或目录），传 [\".\"] 暂存全部改动（包括已删除的跟踪文件）；内置后端不支持通配符 glob，支持 . 与具体路径/目录。",
    schema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        paths: { type: "array", items: { type: "string" }, minItems: 1, description: "仓库内相对路径数组，例如 [\".\"] 或 [\"src/index.ts\", \"README.md\"]" },
      },
      required: ["paths"],
      additionalProperties: false,
    },
    danger: "ask",
    run: (args, session, exec) => exec(args, session),
  },
  {
    name: "omni_git_commit",
    description: "写 · Git：把暂存区内容提交为新 commit（提交信息 message 必填）。没有已暂存改动时返回错误；作者默认用设置里的 authorName / authorEmail，可用参数覆盖。",
    schema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        message: { type: "string", minLength: 1, description: "提交信息（可多行）" },
        authorName: { type: "string", description: "可选：提交作者名" },
        authorEmail: { type: "string", description: "可选：提交作者邮箱" },
      },
      required: ["message"],
      additionalProperties: false,
    },
    danger: "ask",
    run: (args, session, exec) => exec(args, session),
  },
  {
    name: "omni_git_log",
    description: "写 · Git：查看提交历史（默认从 HEAD 开始，新到旧）。ref 可选（内置后端支持 HEAD、分支名、标签名、完整或短提交哈希；本机 git 后端还支持 HEAD~1 等 rev 语法）；内置后端不做按路径过滤。",
    schema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        limit: { type: "integer", minimum: 1, maximum: 100, description: "最多返回多少条提交，默认 10" },
        ref: { type: "string", description: "可选：起始引用/提交，默认 HEAD" },
      },
      additionalProperties: false,
    },
    danger: "safe",
    run: (args, session, exec) => exec(args, session),
  },
  {
    name: "omni_git_diff",
    description: "写 · Git：查看统一格式 diff。默认看工作区相对暂存区的未暂存改动（unstaged）；staged=true 看暂存区相对 HEAD 的已暂存改动；path 可限定仓库内某个文件或目录。输出过长会截断并标记 truncated。",
    schema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        staged: { type: "boolean", description: "true 查看已暂存的改动（--cached），默认 false 查看未暂存改动" },
        path: { type: "string", description: "可选：限定仓库内相对路径" },
      },
      additionalProperties: false,
    },
    danger: "safe",
    run: (args, session, exec) => exec(args, session),
  },
  {
    name: "omni_git_show",
    description: "写 · Git：读取某个提交/引用中指定文件的内容（文本，二进制文件会报错；过长截断并标记 truncated）。ref 默认 HEAD；path 为仓库内相对路径。",
    schema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        ref: { type: "string", description: "可选：分支/标签/提交哈希，默认 HEAD" },
        path: { type: "string", description: "文件在仓库内的相对路径" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    danger: "safe",
    run: (args, session, exec) => exec(args, session),
  },
  {
    name: "omni_git_branch",
    description: "写 · Git：管理分支。action=list 列出所有本地分支及当前分支；create 用 name 新建分支（startPoint 可选，默认 HEAD）；delete 删除 name（未合并分支需 force=true；不能删除当前分支）；rename 把 name 改名为 newName。",
    schema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        action: { type: "string", enum: ["list", "create", "delete", "rename"], description: "要执行的分支操作" },
        name: { type: "string", description: "分支名（create / delete / rename 时必填；rename 时是旧名）" },
        newName: { type: "string", description: "新分支名（rename 时必填）" },
        startPoint: { type: "string", description: "可选：create 的起点（默认 HEAD）" },
        force: { type: "boolean", description: "可选：delete 时强制删除未合并分支" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    danger: "ask",
    run: (args, session, exec) => exec(args, session),
  },
  {
    name: "omni_git_switch",
    description: "写 · Git：切换到已存在的本地分支 branch；create=true 时基于当前 HEAD 新建并切换到该分支。工作区有未提交的已跟踪改动或会覆盖未跟踪文件时拒绝切换。",
    schema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        branch: { type: "string", description: "目标分支名" },
        create: { type: "boolean", description: "可选：true 表示新建并切换（相当于 switch -c）" },
      },
      required: ["branch"],
      additionalProperties: false,
    },
    danger: "ask",
    run: (args, session, exec) => exec(args, session),
  },
  {
    name: "omni_git_remote",
    description: "写 · Git：管理远程仓库配置。action=list 列出 remote 与 URL；add 添加 name + url；remove 移除 name。内置后端只读写 .git/config 中的本地配置，不做网络访问。",
    schema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        action: { type: "string", enum: ["list", "add", "remove"], description: "要执行的 remote 操作" },
        name: { type: "string", description: "remote 名称（add / remove 时必填）" },
        url: { type: "string", description: "远程仓库地址（add 时必填）" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    danger: "ask",
    run: (args, session, exec) => exec(args, session),
  },
  {
    name: "omni_git_sync",
    description: "写 · Git（仅本机 git 后端）：执行 fetch / pull / push。remote 与 branch 可选（push 时 setUpstream=true 需要 remote，相当于 push -u）；不会弹出交互式凭据输入，非交互环境鉴权失败会返回错误。内置 Git 后端不支持网络操作。",
    schema: {
      type: "object",
      properties: {
        repo: REPO_PROP,
        action: { type: "string", enum: ["fetch", "pull", "push"], description: "同步动作" },
        remote: { type: "string", description: "可选：remote 名称（如 origin）" },
        branch: { type: "string", description: "可选：分支名" },
        setUpstream: { type: "boolean", description: "可选：push 时设置上游（仅 push 可用，且需要 remote）" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    danger: "ask",
    run: (args, session, exec) => exec(args, session),
  },
  {
    name: "omni_git_clone",
    description: "写 · Git（仅本机 git 后端）：把远程仓库克隆到仓库根目录内尚未占用的目标目录 repo（目录存在时必须为空）。可选 branch 与 depth（浅克隆深度 1–1000）。内置 Git 后端不支持网络操作。",
    schema: {
      type: "object",
      properties: {
        url: { type: "string", description: "远程仓库地址（http(s) / ssh / 本地裸仓库路径等）" },
        repo: { type: "string", description: "目标目录（相对仓库根目录或根目录内的绝对路径，不能是已有非空目录）" },
        branch: { type: "string", description: "可选：要检出的分支" },
        depth: { type: "integer", minimum: 1, maximum: 1000, description: "可选：浅克隆深度" },
      },
      required: ["url", "repo"],
      additionalProperties: false,
    },
    danger: "ask",
    run: (args, session, exec) => exec(args, session),
  },
];

export async function apply(ctx: PluginContext): Promise<void> {
  let cfg: GitConfig = GIT_DEFAULTS;
  try {
    cfg = normalizeGitConfig(await ctx.config.read<Partial<GitConfig>>(CONFIG_FILE));
  } catch (error) {
    ctx.logger.warn("读取 Git 子插件配置失败，使用默认值", { error: errorMessage(error) });
  }
  const parent = ctx.get<any>("omni", false);
  let parentWriteEnabled = true;
  try {
    if (parent?.getFeatures) {
      const features = await parent.getFeatures();
      if (features && typeof features.write === "boolean") parentWriteEnabled = features.write;
    }
  } catch { /* 父插件服务暂不可用时默认启用，后续事件会同步 */ }

  const disposers = new Map<string, () => void>();
  const backendCtx = async (session: any): Promise<BackendContext> => {
    if (typeof parent?.workspaceRoot !== "function") throw new Error("缺少父插件 omni 服务，无法解析工作区路径");
    const workspaceRoot = await parent.workspaceRoot();
    return { config: cfg, workspaceRoot, signal: session?.signal ?? ctx.signal };
  };
  const runTool = async (fn: (args: any, session: any) => Promise<Record<string, unknown>>, args: any, session: any): Promise<Record<string, unknown>> => {
    try {
      if (!cfg.enabled) return { status: "error", error: "Git 子插件已停用" };
      if (!parentWriteEnabled) return { status: "error", error: "主插件的「写」功能已禁用" };
      if (typeof parent?.featureEnabled === "function") {
        try {
          const enabled = await parent.featureEnabled("write");
          if (enabled === false) return { status: "error", error: "主插件的「写」功能已禁用" };
        } catch { /* 忽略父服务查询失败 */ }
      }
      const value = await fn(args ?? {}, session);
      return { status: "ok", ...value };
    } catch (error) {
      return { status: "error", error: errorMessage(error) };
    }
  };

  const ops: Record<string, (args: any, bctx: BackendContext) => Promise<Record<string, unknown>>> = {
    omni_git_status: gitStatus,
    omni_git_init: gitInit,
    omni_git_add: gitAdd,
    omni_git_commit: gitCommit,
    omni_git_log: gitLog,
    omni_git_diff: gitDiff,
    omni_git_show: gitShow,
    omni_git_branch: gitBranch,
    omni_git_switch: gitSwitch,
    omni_git_remote: gitRemote,
    omni_git_sync: gitSync,
    omni_git_clone: gitClone,
  };

  const tools: ToolDefinitionLike[] = TOOL_DEFS.map((def) => ({
    name: def.name,
    description: def.description,
    schema: def.schema,
    danger: def.danger,
    async run(args: any, session?: any) {
      return await runTool(async (input, currentSession) => {
        const op = ops[def.name];
        return await op(input, await backendCtx(currentSession));
      }, args, session);
    },
  }));

  const unregister = (name: string) => {
    const dispose = disposers.get(name);
    if (!dispose) return;
    try { dispose(); } catch { /* 忽略 */ }
    disposers.delete(name);
  };
  const syncTools = () => {
    const wanted = cfg.enabled && parentWriteEnabled ? tools : [];
    const names = new Set(wanted.map((tool) => tool.name));
    for (const name of [...disposers.keys()]) if (!names.has(name)) unregister(name);
    for (const tool of wanted) {
      if (disposers.has(tool.name)) continue;
      try { disposers.set(tool.name, ctx.tools.register(tool)); } catch (error) { ctx.logger.warn("注册 Git 工具失败", { name: tool.name, error: errorMessage(error) }); }
    }
  };

  ctx.on?.("plugin:omni:settings-changed", (payload: any) => {
    if (payload?.features && typeof payload.features.write === "boolean") {
      parentWriteEnabled = payload.features.write;
      syncTools();
    }
  });

  const save = async (input: Record<string, any>) => {
    if (typeof input?.defaultBranch === "string" && input.defaultBranch.trim()) {
      validateBranchName(input.defaultBranch, "默认分支名");
    }
    const next = normalizeGitConfig({ ...cfg, ...input });
    await ctx.config.save(CONFIG_FILE, next);
    cfg = next;
    syncTools();
  };

  registerSubpage(ctx, {
    basePath: BASE,
    title: "Git 仓库（omni/git）",
    intro: "「写」的派生插件：修改和管理本地 Git 仓库。可使用本机已有的 Git（git CLI），也可切换到内置的纯 Node Git 实现（无需安装 git）。主插件「写」禁用时自动隐藏工具。",
    fields: FIELDS,
    note: "所有仓库路径都必须位于「仓库根目录」内，越界会被拒绝。内置后端支持本地 init/status/add/commit/log/diff/show/branch/switch/remote，不支持 packfile、merge/rebase 与网络操作（fetch/pull/push/clone 需要本机 Git）。",
    snapshot: async () => {
      let rootText = cfg.repoRoot || "(主插件工作区根目录)";
      try {
        if (typeof parent?.workspaceRoot === "function") rootText = resolveRepoRoot(await parent.workspaceRoot(), cfg.repoRoot);
      } catch { /* 父服务暂不可用时显示配置值 */ }
      const backendLabel = cfg.backend === "auto" ? "自动（优先本机 Git，不可用时回退内置）" : cfg.backend === "system" ? "仅本机 Git" : "仅内置 Git";
      const stateText = cfg.enabled && parentWriteEnabled ? "已启用" : cfg.enabled ? "等待主插件「写」启用" : "已停用";
      return {
        config: cfg as unknown as Record<string, any>,
        status: `功能状态：${stateText} · 后端：${backendLabel} · 仓库根目录：${rootText} · 默认仓库：${cfg.defaultRepo}`,
      };
    },
    save,
  });

  syncTools();
  ctx.effect?.(() => () => {
    for (const name of [...disposers.keys()]) unregister(name);
  });
  ctx.logger.info("Git 子插件已启动", { enabled: cfg.enabled, backend: cfg.backend, gitPath: cfg.gitPath, defaultRepo: cfg.defaultRepo });
}
