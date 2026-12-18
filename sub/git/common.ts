/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** Git 子插件公共部分：配置归一化、名称/路径校验、仓库根目录解析、本机 git 探测。 */
import { spawn } from "node:child_process";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { bool, isRecord, text, whole } from "../../shared/http.ts";
import { resolveGitExecutable } from "../../shared/toolbox.ts";

export type GitBackendSetting = "auto" | "system" | "builtin";
export type ResolvedBackend = "system" | "builtin";

export type GitConfig = {
  enabled: boolean;
  backend: GitBackendSetting;
  gitPath: string;
  repoRoot: string;
  defaultRepo: string;
  defaultBranch: string;
  authorName: string;
  authorEmail: string;
  timeoutMs: number;
  networkTimeoutMs: number;
  maxDiffChars: number;
  maxOutputChars: number;
};

export const GIT_DEFAULTS: GitConfig = {
  enabled: true,
  backend: "auto",
  gitPath: "",
  repoRoot: "",
  defaultRepo: ".",
  defaultBranch: "main",
  authorName: "WhaleLife",
  authorEmail: "whalelife@local",
  timeoutMs: 60000,
  networkTimeoutMs: 120000,
  maxDiffChars: 30000,
  maxOutputChars: 8000,
};

/** 分支/标签等短名合法性（遵循 git check-ref-format 的主要规则，允许中文等 Unicode）。 */
export function validateBranchName(input: unknown, label = "branch"): string {
  const name = typeof input === "string" ? input.trim() : "";
  if (!name) throw new Error(`缺少 ${label}`);
  if (name.length > 200) throw new Error(`${label} 过长：${name.slice(0, 40)}…`);
  if (name.startsWith("-")) throw new Error(`${label} 不能以 - 开头：${name}`);
  if (/[\x00-\x20\x7f~^:?*\[\\]/.test(name)) throw new Error(`${label} 包含非法字符：${name}`);
  if (name === "@" || name.includes("..") || name.includes("@{")) throw new Error(`${label} 格式无效：${name}`);
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) throw new Error(`${label} 格式无效：${name}`);
  for (const part of name.split("/")) {
    if (!part || part.startsWith(".") || part.endsWith(".lock")) throw new Error(`${label} 格式无效：${name}`);
  }
  return name;
}

/** 校验工具传入的引用/提交参数：禁止以 - 开头或含空白控制字符（避免被 CLI 当成选项）。 */
export function validateRefArg(input: unknown, fallback = "HEAD"): string {
  const ref = typeof input === "string" && input.trim() ? input.trim() : fallback;
  if (ref.startsWith("-")) throw new Error(`引用名不能以 - 开头：${ref}`);
  if (/[\x00-\x20\x7f]/.test(ref)) throw new Error(`引用名包含非法字符：${ref}`);
  if (ref.length > 300) throw new Error("引用名过长");
  return ref;
}

export function validateRemoteName(input: unknown): string {
  const name = typeof input === "string" ? input.trim() : "";
  if (!name) throw new Error("缺少 remote 名称");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(name)) throw new Error(`remote 名称无效：${name}（只允许字母、数字、点、下划线、短横线，且以字母或数字开头）`);
  return name;
}

export function validateRemoteUrl(input: unknown): string {
  const url = typeof input === "string" ? input.trim() : "";
  if (!url) throw new Error("缺少远程仓库地址 url");
  if (url.length > 2000) throw new Error("远程仓库地址过长");
  if (/[\x00-\x1f\x7f]/.test(url)) throw new Error("远程仓库地址包含控制字符");
  if (url.startsWith("-")) throw new Error("远程仓库地址不能以 - 开头");
  return url;
}

/** 规范化仓库内相对路径为 POSIX 形式；拒绝绝对路径、.. 越界与空字节。 */
export function normalizeRepoRelativePath(input: unknown, options: { allowDot?: boolean; label?: string } = {}): string {
  const label = options.label ?? "path";
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw) {
    if (options.allowDot) return ".";
    throw new Error(`缺少 ${label}`);
  }
  if (raw.includes("\0")) throw new Error(`${label} 路径非法`);
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw) || isAbsolute(raw)) {
    throw new Error(`${label} 必须是仓库内相对路径：${raw}`);
  }
  const pieces = raw.replace(/\\/g, "/").split("/");
  const parts: string[] = [];
  for (const piece of pieces) {
    if (!piece || piece === ".") continue;
    if (piece === "..") throw new Error(`${label} 不能包含 ..：${raw}`);
    if (piece.includes(":")) throw new Error(`${label} 包含非法字符：${raw}`);
    parts.push(piece);
  }
  if (!parts.length) {
    if (options.allowDot) return ".";
    throw new Error(`${label} 不能为空`);
  }
  return parts.join("/");
}

function sanitizeDefaultRepo(value: unknown): string {
  try {
    return normalizeRepoRelativePath(text(value, ".", 500).trim() || ".", { allowDot: true, label: "defaultRepo" });
  } catch {
    return ".";
  }
}

function cleanIdentity(value: unknown, fallback: string, max: number, forbidden: RegExp): string {
  return text(value, fallback, max).replace(forbidden, "").trim() || fallback;
}

export function normalizeGitConfig(raw: unknown): GitConfig {
  const source = isRecord(raw) ? raw : {};
  const backendRaw = typeof source.backend === "string" ? source.backend.trim().toLowerCase() : "";
  const backend: GitBackendSetting = backendRaw === "system" || backendRaw === "builtin" || backendRaw === "auto" ? backendRaw : "auto";
  let defaultBranch: string;
  try {
    defaultBranch = validateBranchName(text(source.defaultBranch, GIT_DEFAULTS.defaultBranch, 120).trim() || GIT_DEFAULTS.defaultBranch, "defaultBranch");
  } catch {
    defaultBranch = GIT_DEFAULTS.defaultBranch;
  }
  return {
    enabled: bool(source.enabled, GIT_DEFAULTS.enabled),
    backend,
    gitPath: text(source.gitPath, GIT_DEFAULTS.gitPath, 500).trim(),
    repoRoot: text(source.repoRoot, GIT_DEFAULTS.repoRoot, 1000).trim(),
    defaultRepo: sanitizeDefaultRepo(source.defaultRepo),
    defaultBranch,
    authorName: cleanIdentity(source.authorName, GIT_DEFAULTS.authorName, 120, /[<>\r\n]/g),
    authorEmail: cleanIdentity(source.authorEmail, GIT_DEFAULTS.authorEmail, 200, /[<>\s]/g),
    timeoutMs: whole(source.timeoutMs, GIT_DEFAULTS.timeoutMs, 1000, 600000),
    networkTimeoutMs: whole(source.networkTimeoutMs, GIT_DEFAULTS.networkTimeoutMs, 5000, 3600000),
    maxDiffChars: whole(source.maxDiffChars, GIT_DEFAULTS.maxDiffChars, 1000, 500000),
    maxOutputChars: whole(source.maxOutputChars, GIT_DEFAULTS.maxOutputChars, 500, 100000),
  };
}

export function resolveRepoRoot(workspaceRoot: string, configured: string): string {
  const base = workspaceRoot && workspaceRoot.trim() ? resolve(workspaceRoot) : resolve(".");
  const raw = String(configured ?? "").trim();
  if (!raw) return base;
  return isAbsolute(raw) ? resolve(raw) : resolve(base, raw);
}

export type RepoLocation = { root: string; full: string; relativePath: string };

/** 把仓库路径（相对仓库根目录或位于根目录内的绝对路径）解析为绝对路径；越界抛错。 */
export function resolveRepoInside(root: string, requested: unknown, defaultRepo: string): RepoLocation {
  const raw = typeof requested === "string" && requested.trim() ? requested.trim() : (defaultRepo || ".");
  if (raw.includes("\0")) throw new Error("仓库路径非法");
  const full = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  const rel = relative(root, full);
  if (rel === ".." || rel.startsWith(".." + sep) || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error(`仓库路径越界：${raw} 不在仓库根目录 ${root} 内`);
  }
  return { root, full, relativePath: rel === "" ? "." : rel.split(sep).join("/") };
}

export type SystemProbe = { ok: boolean; version?: string; error?: string };

/** 运行 `git --version` 探测本机 Git。 */
export function detectSystemGit(gitPath: string, signal?: AbortSignal): Promise<SystemProbe> {
  return new Promise((resolveProbe) => {
    if (signal?.aborted) {
      resolveProbe({ ok: false, error: "已取消" });
      return;
    }
    const command = gitPath && gitPath.trim() ? gitPath.trim() : "git";
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, ["--version"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error: any) {
      resolveProbe({ ok: false, error: String(error?.message ?? error) });
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      try { child.kill(); } catch { /* 忽略 */ }
      finish({ ok: false, error: "已取消" });
    };
    const finish = (result: SystemProbe) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolveProbe(result);
    };
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* 忽略 */ }
      finish({ ok: false, error: "git --version 超时" });
    }, 5000);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
    child.on("error", (error: Error) => finish({ ok: false, error: error.message }));
    child.on("close", (code: number | null) => {
      const out = Buffer.concat(stdout).toString("utf8").trim();
      const err = Buffer.concat(stderr).toString("utf8").trim();
      if (code === 0) finish({ ok: true, version: out || "git" });
      else finish({ ok: false, error: err || out || `exit ${code}` });
    });
  });
}

export type BackendContext = {
  config: GitConfig;
  workspaceRoot: string;
  signal?: AbortSignal;
  /** 测试可注入；默认调用 detectSystemGit。 */
  probe?: (gitPath: string, signal?: AbortSignal) => Promise<SystemProbe>;
};

/** 解析实际用于本机 Git 后端的可执行文件：自定义路径覆盖 > 「工具管理」下载的 Git > PATH 的 git。 */
export function effectiveGitPath(configured: unknown): string {
  return resolveGitExecutable(configured).path;
}

/** 选择后端：builtin 直接用内置实现；system 要求本机 Git 可用；auto 优先本机 Git（含工具管理下载的 Git），否则回退内置实现。 */
export async function chooseBackend(ctx: BackendContext): Promise<ResolvedBackend> {
  const config = ctx.config;
  if (config.backend === "builtin") return "builtin";
  if (ctx.signal?.aborted) throw new Error("已取消");
  const gitPath = effectiveGitPath(config.gitPath);
  const probe = await (ctx.probe ?? detectSystemGit)(gitPath, ctx.signal);
  if (ctx.signal?.aborted) throw new Error("已取消");
  if (probe.ok) return "system";
  if (config.backend === "system") {
    throw new Error(`本机 Git 不可用（${gitPath}）：${probe.error || "未找到"}。请在「工具管理」子插件中下载安装 Git，或填写 gitPath / 改用内置 Git 后端（builtin / auto）`);
  }
  return "builtin";
}

export type RunOptions = {
  config: GitConfig;
  workspaceRoot: string;
  backend: ResolvedBackend;
  location: RepoLocation;
  signal?: AbortSignal;
};

export function runtimeOf(ctx: BackendContext, backend: ResolvedBackend, location: RepoLocation): RunOptions {
  return { config: ctx.config, workspaceRoot: ctx.workspaceRoot, backend, location, signal: ctx.signal };
}
