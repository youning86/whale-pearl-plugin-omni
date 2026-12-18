/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 本机 Git 后端：通过 git CLI（spawn，不经过 shell）执行本地与远程仓库操作。 */
import { spawn, spawnSync } from "node:child_process";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  validateBranchName,
  validateRefArg,
  validateRemoteName,
  validateRemoteUrl,
  type GitConfig,
} from "./common.ts";

export { validateRefArg };
import type { BranchListResult, FileStatus, LogCommit, StatusResult } from "./types.ts";

export type SystemRuntime = {
  gitPath: string;
  timeoutMs: number;
  networkTimeoutMs: number;
  maxDiffChars: number;
  maxOutputChars: number;
  authorName: string;
  authorEmail: string;
  signal?: AbortSignal;
};

export function runtimeFromConfig(config: GitConfig, signal?: AbortSignal): SystemRuntime {
  return {
    gitPath: config.gitPath,
    timeoutMs: config.timeoutMs,
    networkTimeoutMs: config.networkTimeoutMs,
    maxDiffChars: config.maxDiffChars,
    maxOutputChars: config.maxOutputChars,
    authorName: config.authorName,
    authorEmail: config.authorEmail,
    signal,
  };
}

function killTree(pid: number | undefined, child: any): void {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 3000 });
    } catch {
      try { child.kill(); } catch { /* 忽略 */ }
    }
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* 忽略 */ } }
}

type RunResult = { code: number | null; stdout: Buffer; stderr: string; timedOut: boolean; truncated: boolean };

type RunOptions = {
  repoDir?: string;
  cwd?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
  maxBytes?: number;
};

function runGit(gitPath: string, args: string[], options: RunOptions): Promise<RunResult> {
  return new Promise((resolveRun, rejectRun) => {
    if (options.signal?.aborted) {
      rejectRun(new Error("已取消"));
      return;
    }
    const fullArgs = options.repoDir ? ["-C", options.repoDir, ...args] : args;
    const cwd = options.cwd ?? options.repoDir ?? process.cwd();
    let child: any;
    try {
      child = spawn(gitPath || "git", fullArgs, {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          ...(options.env ?? {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error: any) {
      rejectRun(new Error(`启动 Git 失败（${gitPath}）：${error?.message ?? error}`));
      return;
    }
    const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      killTree(child.pid, child);
      done(() => rejectRun(new Error("已取消")));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, child);
    }, Math.max(500, options.timeoutMs));
    timer.unref?.();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const room = maxBytes - outBytes;
      if (chunk.length > room) {
        truncated = true;
        out.push(Buffer.from(chunk.subarray(0, room)));
        outBytes += room;
      } else {
        out.push(Buffer.from(chunk));
        outBytes += chunk.length;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const limit = 256 * 1024;
      if (errBytes >= limit) return;
      const room = limit - errBytes;
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
      err.push(Buffer.from(piece));
      errBytes += piece.length;
    });
    child.on("error", (error: Error) => done(() => rejectRun(new Error(`运行 Git 失败（${gitPath}）：${error.message}`))));
    child.on("close", (code: number | null) => {
      done(() => resolveRun({
        code,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
        truncated,
      }));
    });
  });
}

function clipped(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}

function detailOf(result: RunResult, max = 1200): string {
  const combined = [result.stderr.trim(), result.stdout.toString("utf8").trim()].filter(Boolean).join("\n");
  if (!combined) return result.code === null ? "进程被终止" : `exit ${result.code}`;
  return combined.length > max ? combined.slice(-max) : combined;
}

async function gitOrThrow(gitPath: string, args: string[], options: RunOptions, action: string): Promise<{ stdout: string; stdoutBuffer: Buffer; stderr: string; truncated: boolean }> {
  const result = await runGit(gitPath, args, options);
  if (result.timedOut) {
    throw new Error(`${action}超时（${Math.round(options.timeoutMs / 1000)} 秒）`);
  }
  if (result.code !== 0) {
    throw new Error(`${action}失败：${detailOf(result)}`);
  }
  return { stdout: result.stdout.toString("utf8"), stdoutBuffer: result.stdout, stderr: result.stderr, truncated: result.truncated };
}

async function ensureRepo(git: SystemRuntime, repoDir: string): Promise<void> {
  const info = await lstat(join(repoDir, ".git")).catch(() => null);
  // 工作树/子模块的 .git 是文件，也要允许；仍用 rev-parse 兜底确认。
  const result = await runGit(git.gitPath, ["-C", repoDir, "rev-parse", "--git-dir"], { timeoutMs: git.timeoutMs, signal: git.signal });
  if (result.timedOut) throw new Error("检查 Git 仓库超时");
  if (result.code !== 0) {
    const detail = detailOf(result, 300);
    throw new Error(`不是 Git 仓库：${repoDir}${info ? "" : "（缺少 .git）"}${detail ? `：${detail}` : ""}`);
  }
}

/* ================================ init ================================ */

export async function systemInit(git: SystemRuntime, repoDir: string, defaultBranch: string): Promise<{ branch: string; alreadyInitialized: boolean }> {
  const branch = validateBranchName(defaultBranch, "defaultBranch");
  const existing = await lstat(join(repoDir, ".git")).catch(() => null);
  if (existing) {
    let current = branch;
    try {
      const out = await gitOrThrow(git.gitPath, ["-C", repoDir, "symbolic-ref", "--short", "HEAD"], { timeoutMs: git.timeoutMs, signal: git.signal }, "读取当前分支");
      if (out.stdout.trim()) current = out.stdout.trim();
    } catch {
      try {
        const out = await gitOrThrow(git.gitPath, ["-C", repoDir, "rev-parse", "--abbrev-ref", "HEAD"], { timeoutMs: git.timeoutMs, signal: git.signal }, "读取当前分支");
        if (out.stdout.trim()) current = out.stdout.trim();
      } catch { /* 保留传入分支名 */ }
    }
    return { branch: current, alreadyInitialized: true };
  }
  await mkdir(repoDir, { recursive: true });
  const init = await runGit(git.gitPath, ["init", "-b", branch], { cwd: repoDir, timeoutMs: git.timeoutMs, signal: git.signal });
  if (init.timedOut) throw new Error("git init 超时");
  if (init.code !== 0) {
    // 旧版 Git 不支持 init -b：退回 init 后设置 HEAD
    const detail = detailOf(init);
    const fallback = await runGit(git.gitPath, ["init"], { cwd: repoDir, timeoutMs: git.timeoutMs, signal: git.signal });
    if (fallback.timedOut) throw new Error("git init 超时");
    if (fallback.code !== 0) throw new Error(`git init 失败：${detail || detailOf(fallback)}`);
    const setHead = await runGit(git.gitPath, ["symbolic-ref", "HEAD", `refs/heads/${branch}`], { cwd: repoDir, timeoutMs: git.timeoutMs, signal: git.signal });
    if (setHead.code !== 0) throw new Error(`初始化默认分支失败：${detailOf(setHead)}`);
  }
  return { branch, alreadyInitialized: false };
}

/* ================================ status ================================ */

function parseBranchHeader(header: string): { branch: string | null; detached: boolean; unborn: boolean; upstream?: string; ahead?: number; behind?: number } {
  let rest = header.replace(/^##\s*/, "").trim();
  if (rest.startsWith("No commits yet on ")) return { branch: rest.slice("No commits yet on ".length).trim() || null, detached: false, unborn: true };
  if (rest.startsWith("Initial commit on ")) return { branch: rest.slice("Initial commit on ".length).trim() || null, detached: false, unborn: true };
  if (rest === "HEAD (no branch)") return { branch: null, detached: true, unborn: false };
  const state: { branch: string | null; detached: boolean; unborn: boolean; upstream?: string; ahead?: number; behind?: number } = {
    branch: null,
    detached: false,
    unborn: false,
  };
  let gone = false;
  const bracket = rest.lastIndexOf(" [");
  if (bracket >= 0 && rest.endsWith("]")) {
    const info = rest.slice(bracket + 2, -1);
    rest = rest.slice(0, bracket);
    if (/^gone$/i.test(info.trim())) gone = true;
    const ahead = /ahead (\d+)/.exec(info);
    const behind = /behind (\d+)/.exec(info);
    if (ahead) state.ahead = Number(ahead[1]);
    if (behind) state.behind = Number(behind[1]);
  }
  const dots = rest.indexOf("...");
  if (dots >= 0) {
    state.upstream = rest.slice(dots + 3);
    rest = rest.slice(0, dots);
  }
  state.branch = rest.trim() || null;
  if (state.upstream && !gone) {
    // git status 在领先/落后为 0 时省略对应标记；这里补成 0 方便调用方判断
    if (state.ahead === undefined) state.ahead = 0;
    if (state.behind === undefined) state.behind = 0;
  }
  return state;
}

function mapStatusCode(code: string): string {
  if (code === "A") return "added";
  if (code === "D") return "deleted";
  if (code === "R") return "renamed";
  if (code === "C") return "copied";
  return "modified";
}

export function parsePorcelainStatus(raw: string): StatusResult {
  const tokens = raw.split("\0");
  let header: ReturnType<typeof parseBranchHeader> | null = null;
  const staged: FileStatus[] = [];
  const unstaged: FileStatus[] = [];
  const untracked: string[] = [];
  const conflicted: string[] = [];
  let index = 0;
  if (tokens.length && tokens[0].startsWith("## ")) {
    header = parseBranchHeader(tokens[0]);
    index = 1;
  }
  for (; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    const xy = token.slice(0, 2);
    const path = token.slice(3);
    if (xy === "??") {
      untracked.push(path);
      continue;
    }
    if (xy === "!!") continue;
    if (["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(xy)) {
      conflicted.push(path);
      continue;
    }
    const x = xy[0];
    const y = xy[1];
    // 重命名/复制条目后面紧跟原路径 token，跳过它（我们通常加 --no-renames，这里做兼容）。
    if (x === "R" || x === "C" || y === "R" || y === "C") index += 1;
    if (x !== " ") staged.push({ path, state: mapStatusCode(x) });
    if (y !== " ") unstaged.push({ path, state: y === "D" ? "deleted" : "modified" });
  }
  const state = header ?? { branch: null, detached: false, unborn: false };
  const sortedStaged = staged.sort((a, b) => a.path.localeCompare(b.path));
  const sortedUnstaged = unstaged.sort((a, b) => a.path.localeCompare(b.path));
  untracked.sort();
  conflicted.sort();
  return {
    branch: state.branch,
    detached: state.detached,
    unborn: state.unborn,
    head: null,
    ...(state.upstream ? { upstream: state.upstream } : {}),
    ...(state.ahead !== undefined ? { ahead: state.ahead } : {}),
    ...(state.behind !== undefined ? { behind: state.behind } : {}),
    staged: sortedStaged,
    unstaged: sortedUnstaged,
    untracked,
    conflicted,
    clean: sortedStaged.length === 0 && sortedUnstaged.length === 0 && untracked.length === 0 && conflicted.length === 0,
  };
}

export async function systemStatus(git: SystemRuntime, repoDir: string): Promise<StatusResult> {
  await ensureRepo(git, repoDir);
  const out = await gitOrThrow(
    git.gitPath,
    ["-C", repoDir, "-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all", "--no-renames"],
    { timeoutMs: git.timeoutMs, signal: git.signal },
    "git status ",
  );
  const status = parsePorcelainStatus(out.stdout);
  if (!status.detached) {
    const headResult = await runGit(git.gitPath, ["-C", repoDir, "rev-parse", "--verify", "-q", "HEAD"], { timeoutMs: git.timeoutMs, signal: git.signal });
    if (headResult.code === 0) status.head = headResult.stdout.toString("utf8").trim() || null;
  } else {
    const headResult = await runGit(git.gitPath, ["-C", repoDir, "rev-parse", "--verify", "-q", "HEAD"], { timeoutMs: git.timeoutMs, signal: git.signal });
    if (headResult.code === 0) status.head = headResult.stdout.toString("utf8").trim() || null;
  }
  return status;
}

/* ================================ add ================================ */

export async function systemAdd(git: SystemRuntime, repoDir: string, paths: string[]): Promise<{ paths: string[] }> {
  await ensureRepo(git, repoDir);
  await gitOrThrow(git.gitPath, ["-C", repoDir, "add", "--", ...paths], { timeoutMs: git.timeoutMs, signal: git.signal }, "git add ");
  return { paths };
}

/* ================================ commit ================================ */

export function parseNameStatusZ(raw: string): Array<{ status: string; path: string }> {
  const tokens = raw.split("\0");
  const files: Array<{ status: string; path: string }> = [];
  for (let i = 0; i < tokens.length; i += 1) {
    let token = tokens[i];
    if (!token) continue;
    if (token.includes("\t")) {
      const [status, ...rest] = token.split("\t");
      const path = rest.join("\t");
      if (path) files.push({ status, path });
      continue;
    }
    const next = tokens[i + 1];
    if (next !== undefined && next !== "") {
      files.push({ status: token, path: next });
      i += 1;
    }
  }
  return files;
}

export async function systemCommit(
  git: SystemRuntime,
  repoDir: string,
  options: { message: string; authorName: string; authorEmail: string },
): Promise<{
  hash: string;
  shortHash: string;
  branch: string | null;
  detached: boolean;
  message: string;
  author: { name: string; email: string };
  date: string;
  changes: { added: number; modified: number; deleted: number };
  files: Array<{ status: "added" | "modified" | "deleted"; path: string }>;
}> {
  await ensureRepo(git, repoDir);
  const message = String(options.message ?? "").trim();
  if (!message) throw new Error("缺少提交信息 message");
  const authorName = String(options.authorName ?? "").replace(/[<>\r\n]/g, "").trim() || "WhaleLife";
  const authorEmail = String(options.authorEmail ?? "").replace(/[<>\s]/g, "").trim() || "whalelife@local";
  const env = {
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: authorName,
    GIT_COMMITTER_EMAIL: authorEmail,
  };
  try {
    await gitOrThrow(git.gitPath, ["-C", repoDir, "commit", "-m", message], { timeoutMs: git.timeoutMs, signal: git.signal, env }, "git commit ");
  } catch (error: any) {
    const text = String(error?.message ?? error);
    if (/nothing to commit|nothing added to commit|no changes added to commit/i.test(text)) {
      throw new Error("没有已暂存的改动可提交（nothing to commit）；请先调用 omni_git_add 暂存文件");
    }
    throw error;
  }
  const hashOut = await gitOrThrow(git.gitPath, ["-C", repoDir, "rev-parse", "HEAD"], { timeoutMs: git.timeoutMs, signal: git.signal }, "读取提交哈希");
  const hash = hashOut.stdout.trim();
  let branch: string | null = null;
  const branchResult = await runGit(git.gitPath, ["-C", repoDir, "symbolic-ref", "--short", "-q", "HEAD"], { timeoutMs: git.timeoutMs, signal: git.signal });
  if (branchResult.code === 0) branch = branchResult.stdout.toString("utf8").trim() || null;
  let date = new Date().toISOString();
  const dateResult = await runGit(git.gitPath, ["-C", repoDir, "show", "-s", "--format=%cI", "HEAD"], { timeoutMs: git.timeoutMs, signal: git.signal });
  if (dateResult.code === 0) {
    const raw = dateResult.stdout.toString("utf8").trim();
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) date = parsed.toISOString();
  }
  const files: Array<{ status: "added" | "modified" | "deleted"; path: string }> = [];
  const diffResult = await runGit(
    git.gitPath,
    ["-C", repoDir, "diff-tree", "--no-commit-id", "--name-status", "-r", "--root", "--no-renames", "-z", "HEAD"],
    { timeoutMs: git.timeoutMs, signal: git.signal },
  );
  if (diffResult.code === 0) {
    for (const item of parseNameStatusZ(diffResult.stdout.toString("utf8"))) {
      const code = item.status[0];
      const status = code === "A" ? "added" : code === "D" ? "deleted" : "modified";
      files.push({ status, path: item.path });
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const changes = { added: 0, modified: 0, deleted: 0 };
  for (const file of files) changes[file.status] += 1;
  return {
    hash,
    shortHash: hash.slice(0, 7),
    branch,
    detached: branch === null,
    message,
    author: { name: authorName, email: authorEmail },
    date,
    changes,
    files,
  };
}

/* ================================ log ================================ */

async function headSummary(git: SystemRuntime, repoDir: string): Promise<{ branch: string | null; detached: boolean; unborn: boolean; head: string | null }> {
  const headResult = await runGit(git.gitPath, ["-C", repoDir, "rev-parse", "--verify", "-q", "HEAD"], { timeoutMs: git.timeoutMs, signal: git.signal });
  const head = headResult.code === 0 ? headResult.stdout.toString("utf8").trim() || null : null;
  const branchResult = await runGit(git.gitPath, ["-C", repoDir, "symbolic-ref", "--short", "-q", "HEAD"], { timeoutMs: git.timeoutMs, signal: git.signal });
  const branch = branchResult.code === 0 ? branchResult.stdout.toString("utf8").trim() || null : null;
  return { branch, detached: branch === null, unborn: head === null && branch !== null, head };
}

export async function systemLog(
  git: SystemRuntime,
  repoDir: string,
  options: { limit?: number; ref?: string } = {},
): Promise<{ commits: LogCommit[]; branch: string | null; detached: boolean; unborn: boolean; head: string | null }> {
  await ensureRepo(git, repoDir);
  const limit = Math.min(100, Math.max(1, Math.round(options.limit ?? 10)));
  const ref = options.ref?.trim() || "HEAD";
  const summary = await headSummary(git, repoDir);
  if (ref === "HEAD" && !summary.head) {
    return { commits: [], branch: summary.branch, detached: false, unborn: true, head: null };
  }
  validateRefArg(ref);
  const result = await runGit(
    git.gitPath,
    ["-C", repoDir, "log", "-n", String(limit), "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%b%x1e", ref],
    { timeoutMs: git.timeoutMs, signal: git.signal },
  );
  if (result.timedOut) throw new Error("git log 超时");
  if (result.code !== 0) {
    const detail = detailOf(result);
    if (ref === "HEAD" && /does not have any commits yet|unknown revision|ambiguous argument/i.test(detail)) {
      return { commits: [], branch: summary.branch, detached: summary.detached, unborn: true, head: null };
    }
    throw new Error(`git log 失败：${detail}`);
  }
  const commits: LogCommit[] = [];
  for (const recordRaw of result.stdout.toString("utf8").split("\x1e")) {
    const record = recordRaw.replace(/^\r?\n/, "");
    if (!record.trim()) continue;
    const fields = record.split("\x1f");
    if (fields.length < 6) continue;
    const [hash, parentsRaw, authorName, authorEmail, at, subject, ...bodyParts] = fields;
    const body = bodyParts.join("\x1f").trim();
    commits.push({
      hash: hash.trim(),
      shortHash: hash.trim().slice(0, 7),
      parents: parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [],
      author: { name: authorName, email: authorEmail },
      date: new Date(Number(at) * 1000).toISOString(),
      subject,
      body,
      message: body ? `${subject}\n\n${body}` : subject,
    });
  }
  return { commits, branch: summary.branch, detached: summary.detached, unborn: false, head: summary.head };
}

/* ================================ diff ================================ */

export async function systemDiff(
  git: SystemRuntime,
  repoDir: string,
  options: { staged?: boolean; path?: string; maxChars: number },
): Promise<{ patch: string; truncated: boolean; files: string[]; staged: boolean }> {
  await ensureRepo(git, repoDir);
  const staged = options.staged === true;
  const args = ["-C", repoDir, "-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "--no-renames"];
  if (staged) args.push("--cached");
  if (options.path && options.path !== ".") args.push("--", options.path);
  const result = await runGit(git.gitPath, args, { timeoutMs: git.timeoutMs, signal: git.signal });
  if (result.timedOut) throw new Error("git diff 超时");
  let patch = result.stdout.toString("utf8");
  if (result.code !== 0) {
    const detail = detailOf(result);
    // 无任何提交的空仓库执行 `diff --cached` 可能报 ambiguous HEAD：改用空树比较
    if (staged && /ambiguous argument 'HEAD'|unknown revision/i.test(detail)) {
      const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
      const fallbackArgs = ["-C", repoDir, "-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "--no-renames", "--cached", emptyTree];
      if (options.path && options.path !== ".") fallbackArgs.push("--", options.path);
      const fallback = await gitOrThrow(git.gitPath, fallbackArgs, { timeoutMs: git.timeoutMs, signal: git.signal }, "git diff ");
      patch = fallback.stdout;
    } else {
      throw new Error(`git diff 失败：${detail}`);
    }
  }
  const files: string[] = [];
  for (const line of patch.split("\n")) {
    const match = /^diff --git a\/.* b\/(.*)$/.exec(line);
    if (match) files.push(match[1]);
  }
  const cut = clipped(patch, options.maxChars);
  return { patch: cut.text, truncated: cut.truncated || result.truncated, files, staged };
}

/* ================================ show ================================ */

export async function systemShow(
  git: SystemRuntime,
  repoDir: string,
  options: { ref?: string; path: string; maxChars: number },
): Promise<{ ref: string; path: string; sha: string; content: string; bytes: number; truncated: boolean }> {
  await ensureRepo(git, repoDir);
  const ref = validateRefArg(options.ref, "HEAD");
  const spec = `${ref}:${options.path}`;
  const result = await runGit(git.gitPath, ["-C", repoDir, "show", "--no-color", spec], { timeoutMs: git.timeoutMs, signal: git.signal, maxBytes: 32 * 1024 * 1024 });
  if (result.timedOut) throw new Error("git show 超时");
  if (result.code !== 0) throw new Error(`git show 失败：${detailOf(result)}`);
  const blob = result.stdout;
  const limit = Math.min(blob.length, 8000);
  for (let i = 0; i < limit; i += 1) {
    if (blob[i] === 0) throw new Error(`文件是二进制内容，无法以文本显示：${options.path}`);
  }
  const text = blob.toString("utf8");
  const cut = clipped(text, options.maxChars);
  let sha = "";
  const shaResult = await runGit(git.gitPath, ["-C", repoDir, "rev-parse", "--verify", "--quiet", spec], { timeoutMs: git.timeoutMs, signal: git.signal });
  if (shaResult.code === 0) sha = shaResult.stdout.toString("utf8").trim();
  return { ref, path: options.path, sha, content: cut.text, bytes: blob.length, truncated: cut.truncated };
}

/* ================================ branch ================================ */

export async function systemBranch(
  git: SystemRuntime,
  repoDir: string,
  input: { action: "list" | "create" | "delete" | "rename"; name?: string; newName?: string; startPoint?: string; force?: boolean },
): Promise<any> {
  await ensureRepo(git, repoDir);
  if (input.action === "list") {
    const out = await gitOrThrow(
      git.gitPath,
      ["-C", repoDir, "for-each-ref", "--format=%(refname:short)%09%(objectname)%09%(HEAD)", "refs/heads"],
      { timeoutMs: git.timeoutMs, signal: git.signal },
      "git for-each-ref ",
    );
    const branches: Array<{ name: string; hash: string | null; current: boolean }> = [];
    for (const line of out.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [name, hash, head] = line.split("\t");
      if (!name) continue;
      branches.push({ name, hash: hash || null, current: head === "*" });
    }
    const summary = await headSummary(git, repoDir);
    const list: BranchListResult = { current: summary.branch, detached: summary.detached, branches };
    return list;
  }
  if (input.action === "create") {
    const name = validateBranchName(input.name, "分支名");
    const args = ["-C", repoDir, "branch", name];
    if (input.startPoint && input.startPoint.trim()) args.push(validateRefArg(input.startPoint.trim()));
    await gitOrThrow(git.gitPath, args, { timeoutMs: git.timeoutMs, signal: git.signal }, "git branch ");
    return { action: "create", branch: name };
  }
  if (input.action === "delete") {
    const name = validateBranchName(input.name, "分支名");
    try {
      await gitOrThrow(git.gitPath, ["-C", repoDir, "branch", input.force ? "-D" : "-d", name], { timeoutMs: git.timeoutMs, signal: git.signal }, "git branch ");
    } catch (error: any) {
      const message = String(error?.message ?? error);
      if (!input.force && /not fully merged/i.test(message)) {
        throw new Error(`分支 ${name} 尚未合并，未删除；确认要删除请传 force=true`);
      }
      throw error;
    }
    return { action: "delete", branch: name, deleted: true };
  }
  if (input.action === "rename") {
    const oldName = validateBranchName(input.name, "旧分支名");
    const newName = validateBranchName(input.newName, "新分支名");
    if (oldName === newName) throw new Error("新旧分支名相同");
    await gitOrThrow(git.gitPath, ["-C", repoDir, "branch", "-m", oldName, newName], { timeoutMs: git.timeoutMs, signal: git.signal }, "git branch ");
    return { action: "rename", from: oldName, to: newName };
  }
  throw new Error("不支持的分支操作");
}

/* ================================ switch ================================ */

export async function systemSwitch(
  git: SystemRuntime,
  repoDir: string,
  options: { branch: string; create?: boolean },
): Promise<{ branch: string; previous: string | null; created: boolean; head?: string | null; changed?: { added: number; modified: number; deleted: number } }> {
  await ensureRepo(git, repoDir);
  const name = validateBranchName(options.branch, "分支名");
  const before = await headSummary(git, repoDir);
  const args = ["-C", repoDir, "switch"];
  if (options.create) args.push("-c");
  args.push(name);
  await gitOrThrow(git.gitPath, args, { timeoutMs: git.timeoutMs, signal: git.signal }, "git switch ");
  const after = await headSummary(git, repoDir);
  return { branch: name, previous: before.branch, created: options.create === true, head: after.head };
}

/* ================================ remote ================================ */

export async function systemRemotes(git: SystemRuntime, repoDir: string): Promise<Array<{ name: string; url: string }>> {
  const namesOut = await gitOrThrow(git.gitPath, ["-C", repoDir, "remote"], { timeoutMs: git.timeoutMs, signal: git.signal }, "git remote ");
  const remotes: Array<{ name: string; url: string }> = [];
  for (const name of namesOut.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
    const urlResult = await runGit(git.gitPath, ["-C", repoDir, "remote", "get-url", name], { timeoutMs: git.timeoutMs, signal: git.signal });
    remotes.push({ name, url: urlResult.code === 0 ? urlResult.stdout.toString("utf8").trim() : "" });
  }
  return remotes;
}

export async function systemRemoteMutate(
  git: SystemRuntime,
  repoDir: string,
  input: { action: "list" | "add" | "remove"; name?: string; url?: string },
): Promise<{ action: string; remotes: Array<{ name: string; url: string }>; name?: string; url?: string }> {
  await ensureRepo(git, repoDir);
  if (input.action === "list") return { action: "list", remotes: await systemRemotes(git, repoDir) };
  if (input.action === "add") {
    const name = validateRemoteName(input.name);
    const url = validateRemoteUrl(input.url);
    await gitOrThrow(git.gitPath, ["-C", repoDir, "remote", "add", name, url], { timeoutMs: git.timeoutMs, signal: git.signal }, "git remote add ");
    return { action: "add", name, url, remotes: await systemRemotes(git, repoDir) };
  }
  if (input.action === "remove") {
    const name = validateRemoteName(input.name);
    await gitOrThrow(git.gitPath, ["-C", repoDir, "remote", "remove", name], { timeoutMs: git.timeoutMs, signal: git.signal }, "git remote remove ");
    return { action: "remove", name, remotes: await systemRemotes(git, repoDir) };
  }
  throw new Error("不支持的 remote 操作");
}

/* ================================ sync（仅本机 git） ================================ */

export async function systemSync(
  git: SystemRuntime,
  repoDir: string,
  input: { action: "fetch" | "pull" | "push"; remote?: string; branch?: string; setUpstream?: boolean },
): Promise<{ action: string; remote?: string; branch?: string; output: string; truncated: boolean }> {
  await ensureRepo(git, repoDir);
  const action = input.action;
  if (action !== "fetch" && action !== "pull" && action !== "push") throw new Error("action 只支持 fetch / pull / push");
  const remote = input.remote && input.remote.trim() ? validateRemoteName(input.remote) : undefined;
  const branch = input.branch && input.branch.trim() ? validateBranchName(input.branch, "分支名") : undefined;
  if (input.setUpstream && action !== "push") throw new Error("setUpstream 只适用于 push");
  if (input.setUpstream && !remote) throw new Error("setUpstream 需要同时指定 remote");
  const args = ["-C", repoDir, action];
  if (action === "pull") args.push("--no-edit");
  if (action === "push" && input.setUpstream) args.push("-u");
  if (remote) args.push(remote);
  if (branch) args.push(branch);
  const env = {
    GIT_AUTHOR_NAME: git.authorName,
    GIT_AUTHOR_EMAIL: git.authorEmail,
    GIT_COMMITTER_NAME: git.authorName,
    GIT_COMMITTER_EMAIL: git.authorEmail,
  };
  const result = await runGit(git.gitPath, args, {
    timeoutMs: git.networkTimeoutMs,
    signal: git.signal,
    env,
    maxBytes: 4 * 1024 * 1024,
  });
  if (result.timedOut) throw new Error(`git ${action} 超时（${Math.round(git.networkTimeoutMs / 1000)} 秒）`);
  const combined = [result.stdout.toString("utf8").trim(), result.stderr.trim()].filter(Boolean).join("\n");
  if (result.code !== 0) throw new Error(`git ${action} 失败：${detailOf(result)}`);
  const cut = clipped(combined, git.maxOutputChars);
  return {
    action,
    ...(remote ? { remote } : {}),
    ...(branch ? { branch } : {}),
    output: cut.text,
    truncated: cut.truncated,
  };
}

/* ================================ clone（仅本机 git） ================================ */

export async function systemClone(
  git: SystemRuntime,
  options: { repoRoot: string; url: string; targetDir: string; relativePath: string; branch?: string; depth?: number },
): Promise<{ path: string; full: string; url: string; branch: string; output: string; truncated: boolean }> {
  const url = validateRemoteUrl(options.url);
  const branch = options.branch && options.branch.trim() ? validateBranchName(options.branch, "分支名") : undefined;
  const depth = options.depth !== undefined && Number.isFinite(Number(options.depth))
    ? Math.min(1000, Math.max(1, Math.round(Number(options.depth))))
    : undefined;
  const existing = await lstat(options.targetDir).catch(() => null);
  if (existing) {
    if (!existing.isDirectory()) throw new Error(`目标路径已存在且不是目录：${options.relativePath}`);
    const names = await readdir(options.targetDir);
    if (names.length) throw new Error(`目标目录已存在且非空：${options.relativePath}`);
  }
  await mkdir(options.repoRoot, { recursive: true });
  await mkdir(dirname(options.targetDir), { recursive: true });
  const args = ["clone"];
  if (branch) args.push("--branch", branch);
  if (depth !== undefined) args.push("--depth", String(depth));
  args.push("--", url, options.targetDir);
  const result = await runGit(git.gitPath, args, {
    cwd: options.repoRoot,
    timeoutMs: git.networkTimeoutMs,
    signal: git.signal,
    maxBytes: 4 * 1024 * 1024,
  });
  if (result.timedOut) throw new Error(`git clone 超时（${Math.round(git.networkTimeoutMs / 1000)} 秒）`);
  if (result.code !== 0) throw new Error(`git clone 失败：${detailOf(result)}`);
  let branchName = branch ?? "";
  if (!branchName) {
    const br = await runGit(git.gitPath, ["-C", options.targetDir, "symbolic-ref", "--short", "-q", "HEAD"], { timeoutMs: git.timeoutMs, signal: git.signal });
    branchName = br.code === 0 ? br.stdout.toString("utf8").trim() : "";
  }
  const combined = [result.stdout.toString("utf8").trim(), result.stderr.trim()].filter(Boolean).join("\n");
  const cut = clipped(combined, git.maxOutputChars);
  const outputLines = cut.text.split(/\r?\n/);
  const tail = outputLines.slice(-12).join("\n");
  return {
    path: options.relativePath,
    full: options.targetDir,
    url,
    branch: branchName,
    output: tail,
    truncated: cut.truncated || outputLines.length > 12,
  };
}
