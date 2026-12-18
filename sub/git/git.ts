/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** Git 子插件高层操作：校验参数、解析仓库路径、选择本机/内置后端并分发。 */
import * as builtin from "./builtin.ts";
import * as system from "./system.ts";
import { resolveGitExecutable } from "../../shared/toolbox.ts";
import {
  chooseBackend,
  normalizeRepoRelativePath,
  resolveRepoInside,
  resolveRepoRoot,
  validateBranchName,
  validateRemoteName,
  validateRemoteUrl,
  type BackendContext,
  type ResolvedBackend,
  type RepoLocation,
} from "./common.ts";
import type { BranchListResult, BranchMutation, StatusResult } from "./types.ts";

export * from "./common.ts";
export type { BranchListResult, LogCommit, StatusResult } from "./types.ts";
export type { CommitResult as GitCommitResult } from "./builtin.ts";

const BUILTIN_NETWORK_ERROR = "当前使用内置 Git 后端（或本机未找到 Git），不支持 fetch / pull / push / clone 等网络操作；请在「工具管理」子插件中下载安装 Git、检查 gitPath，或将后端设为 auto / system";

type RepoRuntime = { root: string; location: RepoLocation; backend: ResolvedBackend; sys: system.SystemRuntime };

async function prepareRepo(ctx: BackendContext, args: any, options: { requireExisting?: boolean } = {}): Promise<RepoRuntime> {
  const root = resolveRepoRoot(ctx.workspaceRoot, ctx.config.repoRoot);
  const location = resolveRepoInside(root, args?.repo, ctx.config.defaultRepo);
  const backend = await chooseBackend(ctx);
  if (options.requireExisting !== false && backend === "builtin") {
    const kind = await builtin.isBuiltinRepoDirectory(location.full);
    if (kind === "none") throw new Error(`不是 Git 仓库：${location.relativePath}（缺少 .git）；可先调用 omni_git_init 初始化`);
    if (kind === "file") throw new Error("内置 Git 不支持 .git 为文件的仓库（worktree / 子模块），请使用 system 或 auto 后端");
  }
  // 本机 Git 后端优先使用「工具管理」子插件下载安装的 Git；自定义 gitPath 为显式覆盖，未安装时回退 PATH 的 git。
  const gitPath = backend === "system" ? resolveGitExecutable(ctx.config.gitPath).path : ctx.config.gitPath;
  return { root, location, backend, sys: system.runtimeFromConfig({ ...ctx.config, gitPath }, ctx.signal) };
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`缺少参数 ${label}`);
  return value.trim();
}

/* ================================ status ================================ */

export async function gitStatus(args: any, ctx: BackendContext): Promise<StatusResult & { backend: ResolvedBackend; repo: string }> {
  const rt = await prepareRepo(ctx, args);
  const result = rt.backend === "builtin"
    ? await builtin.builtinStatus(rt.location.full)
    : await system.systemStatus(rt.sys, rt.location.full);
  return { ...result, backend: rt.backend, repo: rt.location.relativePath };
}

/* ================================ init ================================ */

export async function gitInit(args: any, ctx: BackendContext): Promise<Record<string, unknown>> {
  const rt = await prepareRepo(ctx, args, { requireExisting: false });
  const branch = args?.defaultBranch !== undefined && args.defaultBranch !== ""
    ? validateBranchName(args.defaultBranch, "defaultBranch")
    : ctx.config.defaultBranch;
  const result = rt.backend === "builtin"
    ? await builtin.builtinInit(rt.location.full, branch)
    : await system.systemInit(rt.sys, rt.location.full, branch);
  return { ...result, backend: rt.backend, repo: rt.location.relativePath, path: rt.location.relativePath, full: rt.location.full };
}

/* ================================ add ================================ */

export async function gitAdd(args: any, ctx: BackendContext): Promise<Record<string, unknown>> {
  if (!Array.isArray(args?.paths) || args.paths.length === 0) throw new Error("缺少参数 paths（要暂存的仓库内路径数组，可用 [\".\"] 表示全部）");
  const mapped: string[] = args.paths.map((value: unknown, index: number) => normalizeRepoRelativePath(value, { allowDot: true, label: `paths[${index}]` }));
  const paths: string[] = [...new Set<string>(mapped)];
  const rt = await prepareRepo(ctx, args);
  const result = rt.backend === "builtin"
    ? await builtin.builtinAdd(rt.location.full, paths)
    : await system.systemAdd(rt.sys, rt.location.full, paths);
  return { ...result, paths, backend: rt.backend, repo: rt.location.relativePath };
}

/* ================================ commit ================================ */

export async function gitCommit(args: any, ctx: BackendContext): Promise<Record<string, unknown>> {
  const message = requireString(args?.message, "message");
  const authorName = (typeof args?.authorName === "string" && args.authorName.trim() ? args.authorName : ctx.config.authorName).replace(/[<>\r\n]/g, "").trim() || ctx.config.authorName;
  const authorEmail = (typeof args?.authorEmail === "string" && args.authorEmail.trim() ? args.authorEmail : ctx.config.authorEmail).replace(/[<>\s]/g, "").trim() || ctx.config.authorEmail;
  const rt = await prepareRepo(ctx, args);
  const result = rt.backend === "builtin"
    ? await builtin.builtinCommit(rt.location.full, { message, authorName, authorEmail })
    : await system.systemCommit(rt.sys, rt.location.full, { message, authorName, authorEmail });
  return { ...result, backend: rt.backend, repo: rt.location.relativePath };
}

/* ================================ log ================================ */

export async function gitLog(args: any, ctx: BackendContext): Promise<Record<string, unknown>> {
  const limitRaw = args?.limit === undefined ? 10 : Number(args.limit);
  if (!Number.isFinite(limitRaw)) throw new Error("limit 必须是 1–100 的整数");
  const limit = Math.min(100, Math.max(1, Math.trunc(limitRaw)));
  const ref = args?.ref !== undefined && args.ref !== null && String(args.ref).trim() ? system.validateRefArg(args.ref, "HEAD") : undefined;
  const rt = await prepareRepo(ctx, args);
  const result = rt.backend === "builtin"
    ? await builtin.builtinLog(rt.location.full, { limit, ref })
    : await system.systemLog(rt.sys, rt.location.full, { limit, ref });
  return { ...result, limit, ...(ref ? { ref } : {}), backend: rt.backend, repo: rt.location.relativePath };
}

/* ================================ diff ================================ */

export async function gitDiff(args: any, ctx: BackendContext): Promise<Record<string, unknown>> {
  const staged = args?.staged === true;
  const path = args?.path !== undefined && args.path !== null && String(args.path).trim()
    ? normalizeRepoRelativePath(args.path, { allowDot: true, label: "path" })
    : ".";
  const rt = await prepareRepo(ctx, args);
  const result = rt.backend === "builtin"
    ? await builtin.builtinDiff(rt.location.full, { staged, path, maxChars: ctx.config.maxDiffChars })
    : await system.systemDiff(rt.sys, rt.location.full, { staged, path, maxChars: ctx.config.maxDiffChars });
  return { ...result, staged, path, backend: rt.backend, repo: rt.location.relativePath };
}

/* ================================ show ================================ */

export async function gitShow(args: any, ctx: BackendContext): Promise<Record<string, unknown>> {
  const path = normalizeRepoRelativePath(args?.path, { label: "path" });
  const ref = args?.ref !== undefined && args.ref !== null && String(args.ref).trim() ? system.validateRefArg(args.ref, "HEAD") : "HEAD";
  const rt = await prepareRepo(ctx, args);
  const result = rt.backend === "builtin"
    ? await builtin.builtinShow(rt.location.full, { ref, path, maxChars: ctx.config.maxDiffChars })
    : await system.systemShow(rt.sys, rt.location.full, { ref, path, maxChars: ctx.config.maxDiffChars });
  return { ...result, backend: rt.backend, repo: rt.location.relativePath };
}

/* ================================ branch ================================ */

export async function gitBranch(args: any, ctx: BackendContext): Promise<Record<string, unknown>> {
  const action = String(args?.action ?? "list").trim().toLowerCase();
  if (!["list", "create", "delete", "rename"].includes(action)) throw new Error("action 只支持 list / create / delete / rename");
  const rt = await prepareRepo(ctx, args);
  let result: any;
  if (action === "list") {
    if (rt.backend === "builtin") {
      result = await builtin.builtinBranchList(rt.location.full);
    } else {
      result = await system.systemBranch(rt.sys, rt.location.full, { action: "list" });
    }
    const list = result as BranchListResult;
    return { action: "list", current: list.current, detached: list.detached, branches: list.branches, backend: rt.backend, repo: rt.location.relativePath };
  }
  const mutation: BranchMutation = { action: action as BranchMutation["action"] };
  if (action === "create") {
    mutation.name = validateBranchName(args?.name, "分支名");
    if (args?.startPoint !== undefined && args.startPoint !== null && String(args.startPoint).trim()) {
      mutation.startPoint = system.validateRefArg(args.startPoint, "HEAD");
    }
  } else if (action === "delete") {
    mutation.name = validateBranchName(args?.name, "分支名");
    mutation.force = args?.force === true;
  } else {
    mutation.name = validateBranchName(args?.name, "旧分支名");
    mutation.newName = validateBranchName(args?.newName, "新分支名");
  }
  result = rt.backend === "builtin"
    ? await builtin.builtinBranchMutate(rt.location.full, mutation)
    : await system.systemBranch(rt.sys, rt.location.full, mutation);
  return { ...result, backend: rt.backend, repo: rt.location.relativePath };
}

/* ================================ switch ================================ */

export async function gitSwitch(args: any, ctx: BackendContext): Promise<Record<string, unknown>> {
  const branch = validateBranchName(args?.branch, "分支名");
  const create = args?.create === true;
  const rt = await prepareRepo(ctx, args);
  const result = rt.backend === "builtin"
    ? await builtin.builtinSwitch(rt.location.full, { branch, create })
    : await system.systemSwitch(rt.sys, rt.location.full, { branch, create });
  return { ...result, create, backend: rt.backend, repo: rt.location.relativePath };
}

/* ================================ remote ================================ */

export async function gitRemote(args: any, ctx: BackendContext): Promise<Record<string, unknown>> {
  const action = String(args?.action ?? "list").trim().toLowerCase();
  if (!["list", "add", "remove"].includes(action)) throw new Error("action 只支持 list / add / remove");
  const rt = await prepareRepo(ctx, args);
  let input: { action: "list" | "add" | "remove"; name?: string; url?: string } = { action: action as "list" | "add" | "remove" };
  if (action === "add") {
    input = { action: "add", name: validateRemoteName(args?.name), url: validateRemoteUrl(args?.url) };
  } else if (action === "remove") {
    input = { action: "remove", name: validateRemoteName(args?.name) };
  }
  const result = rt.backend === "builtin"
    ? await builtin.builtinRemoteMutate(rt.location.full, input)
    : await system.systemRemoteMutate(rt.sys, rt.location.full, input);
  return { ...result, ...(action === "list" ? { action: "list" } : {}), backend: rt.backend, repo: rt.location.relativePath };
}

/* ================================ sync（仅本机 git） ================================ */

export async function gitSync(args: any, ctx: BackendContext): Promise<Record<string, unknown>> {
  const action = String(args?.action ?? "").trim().toLowerCase();
  if (!["fetch", "pull", "push"].includes(action)) throw new Error("action 只支持 fetch / pull / push");
  const remote = args?.remote !== undefined && args.remote !== null && String(args.remote).trim() ? validateRemoteName(args.remote) : undefined;
  const branch = args?.branch !== undefined && args.branch !== null && String(args.branch).trim() ? validateBranchName(args.branch, "分支名") : undefined;
  const setUpstream = args?.setUpstream === true;
  if (setUpstream && action !== "push") throw new Error("setUpstream 只适用于 push");
  if (setUpstream && !remote) throw new Error("setUpstream 需要同时指定 remote");
  const rt = await prepareRepo(ctx, args);
  if (rt.backend !== "system") throw new Error(BUILTIN_NETWORK_ERROR);
  const result = await system.systemSync(rt.sys, rt.location.full, {
    action: action as "fetch" | "pull" | "push",
    remote,
    branch,
    setUpstream,
  });
  return { ...result, backend: "system", repo: rt.location.relativePath };
}

/* ================================ clone（仅本机 git） ================================ */

export async function gitClone(args: any, ctx: BackendContext): Promise<Record<string, unknown>> {
  const url = validateRemoteUrl(args?.url);
  const rawTarget = requireString(args?.repo, "repo");
  const root = resolveRepoRoot(ctx.workspaceRoot, ctx.config.repoRoot);
  const location = resolveRepoInside(root, rawTarget, ".");
  if (args?.branch !== undefined && args.branch !== null && String(args.branch).trim()) {
    validateBranchName(args.branch, "分支名");
  }
  if (args?.depth !== undefined && args.depth !== null && args.depth !== "") {
    const depth = Number(args.depth);
    if (!Number.isFinite(depth) || depth < 1 || depth > 1000) throw new Error("depth 必须是 1–1000 的整数");
  }
  const backend = await chooseBackend(ctx);
  if (backend !== "system") throw new Error(BUILTIN_NETWORK_ERROR);
  const sys = system.runtimeFromConfig({ ...ctx.config, gitPath: resolveGitExecutable(ctx.config.gitPath).path }, ctx.signal);
  const result = await system.systemClone(sys, {
    repoRoot: root,
    url,
    targetDir: location.full,
    relativePath: location.relativePath,
    branch: args?.branch ? String(args.branch).trim() : undefined,
    depth: args?.depth !== undefined && args.depth !== null && args.depth !== "" ? Number(args.depth) : undefined,
  });
  return { ...result, backend: "system", repo: location.relativePath };
}
