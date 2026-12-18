/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 写：工作区文件读写/编辑 + Shell 执行；所有路径限制在配置的工作区内。 */
import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Settings } from "./config.ts";
import { errorMessage } from "../shared/http.ts";

export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function workspaceRootOf(configured: string): string {
  const raw = String(configured ?? "").trim();
  if (!raw) return join(PLUGIN_ROOT, "data", "workspace");
  return isAbsolute(raw) ? resolve(raw) : resolve(PLUGIN_ROOT, raw);
}

export function workspaceRoot(settings: Pick<Settings, "workspaceRoot">): string {
  return workspaceRootOf(settings.workspaceRoot);
}

function displayPath(root: string, full: string): string {
  const rel = relative(root, full);
  return (rel || ".").split(sep).join("/");
}

/** 把工作区相对路径或绝对路径解析为工作区内的绝对路径；越界抛错。 */
export function resolveWorkspacePath(configuredRoot: string, target: string): { root: string; full: string; relativePath: string } {
  const root = workspaceRootOf(configuredRoot);
  const raw = String(target ?? "").trim();
  if (!raw) throw new Error("缺少 path");
  if (raw.includes("\0")) throw new Error("路径非法");
  const full = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  const rel = relative(root, full);
  if (rel === ".." || rel.startsWith(".." + sep) || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error(`路径越界：${raw} 不在工作区 ${root} 内`);
  }
  return { root, full, relativePath: displayPath(root, full) };
}

function decodeText(buffer: Buffer): string {
  let text = buffer.toString("utf8");
  if (text.includes("\uFFFD")) {
    try { text = new TextDecoder("gb18030").decode(buffer); } catch { /* 保留 utf8 */ }
  }
  return text;
}

export type FileReadResult = { path: string; content: string; bytes: number; truncated: boolean };

export async function readWorkspaceFile(settings: Settings, args: any): Promise<FileReadResult> {
  const { full, relativePath } = resolveWorkspacePath(settings.workspaceRoot, String(args?.path ?? ""));
  const info = await stat(full).catch((error: any) => {
    throw new Error(`读取失败：${relativePath}（${error?.code === "ENOENT" ? "文件不存在" : errorMessage(error)}）`);
  });
  if (info.isDirectory()) throw new Error(`读取失败：${relativePath} 是目录，请用 omni_file_list`);
  if (info.size > settings.fileReadMaxBytes) {
    throw new Error(`文件 ${info.size} 字节，超过读取上限 ${settings.fileReadMaxBytes} 字节`);
  }
  const bytes = await readFile(full);
  const content = decodeText(bytes);
  let truncated = false;
  let out = content;
  const maxChars = Number(args?.maxChars);
  if (Number.isInteger(maxChars) && maxChars > 0 && out.length > maxChars) {
    out = out.slice(0, maxChars);
    truncated = true;
  }
  return { path: relativePath, content: out, bytes: bytes.length, truncated };
}

export async function writeWorkspaceFile(settings: Settings, args: any): Promise<{ path: string; bytes: number }> {
  const { full, relativePath } = resolveWorkspacePath(settings.workspaceRoot, String(args?.path ?? ""));
  if (typeof args?.content !== "string") throw new Error("参数 content 必须是字符串");
  if (args.content.length > 10 * 1024 * 1024) throw new Error("写入内容超过 10 MiB 上限");
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, args.content, "utf8");
  return { path: relativePath, bytes: Buffer.byteLength(args.content, "utf8") };
}

export async function editWorkspaceFile(
  settings: Settings,
  args: any,
): Promise<{ path: string; replacements: number; bytes: number }> {
  const { full, relativePath } = resolveWorkspacePath(settings.workspaceRoot, String(args?.path ?? ""));
  const oldText = args?.oldText;
  const newText = args?.newText;
  if (typeof oldText !== "string" || oldText.length === 0) throw new Error("参数 oldText 必须是非空字符串");
  if (typeof newText !== "string") throw new Error("参数 newText 必须是字符串");
  if (oldText === newText) throw new Error("oldText 与 newText 相同，无需修改");
  const info = await stat(full).catch((error: any) => {
    throw new Error(`编辑失败：${relativePath}（${error?.code === "ENOENT" ? "文件不存在" : errorMessage(error)}）`);
  });
  if (info.isDirectory()) throw new Error(`编辑失败：${relativePath} 是目录`);
  if (info.size > 10 * 1024 * 1024) throw new Error("文件超过 10 MiB 上限");
  const current = decodeText(await readFile(full));
  const replaceAll = args?.replaceAll === true;
  const occurrences = current.split(oldText).length - 1;
  if (occurrences === 0) throw new Error("未找到 oldText 指定的原文");
  if (!replaceAll && occurrences > 1) {
    throw new Error(`oldText 匹配到 ${occurrences} 处；请提供更多上下文使其唯一，或设置 replaceAll=true`);
  }
  // 不用字符串作为 replace 的替换值：避免 newText 里的 $& / $1 被当成特殊替换模式。
  const next = replaceAll ? current.split(oldText).join(newText) : current.replace(oldText, () => newText);
  await writeFile(full, next, "utf8");
  return { path: relativePath, replacements: replaceAll ? occurrences : 1, bytes: Buffer.byteLength(next, "utf8") };
}

export type FileListEntry = { path: string; type: "file" | "dir"; size?: number };

export async function listWorkspace(
  settings: Settings,
  args: any,
): Promise<{ path: string; entries: FileListEntry[]; truncated: boolean }> {
  const { root, full, relativePath } = resolveWorkspacePath(settings.workspaceRoot, typeof args?.path === "string" && args.path.trim() ? args.path : ".");
  const info = await stat(full).catch((error: any) => {
    throw new Error(`列目录失败：${relativePath}（${error?.code === "ENOENT" ? "目录不存在" : errorMessage(error)}）`);
  });
  if (!info.isDirectory()) throw new Error(`列目录失败：${relativePath} 不是目录`);
  const depthRaw = Number(args?.depth);
  const maxDepth = Number.isInteger(depthRaw) && depthRaw > 0 ? Math.min(4, depthRaw) : 1;
  const limit = 500;
  const entries: FileListEntry[] = [];
  let truncated = false;
  const walk = async (dir: string, currentDepth: number) => {
    if (entries.length >= limit) { truncated = true; return; }
    let list;
    try {
      list = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (currentDepth === 1) throw new Error(`列目录失败：${errorMessage(error)}`);
      return;
    }
    list.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const item of list) {
      if (entries.length >= limit) { truncated = true; return; }
      const itemFull = join(dir, item.name);
      const entry: FileListEntry = { path: displayPath(root, itemFull), type: item.isDirectory() ? "dir" : "file" };
      if (item.isFile()) {
        try { entry.size = (await stat(itemFull)).size; } catch { /* 忽略 */ }
      }
      entries.push(entry);
      if (item.isDirectory() && currentDepth < maxDepth) await walk(itemFull, currentDepth + 1);
    }
  };
  await walk(full, 1);
  return { path: relativePath, entries, truncated };
}

function killTree(pid: number | undefined, child: any): void {
  if (!pid) return;
  if (process.platform === "win32") {
    try { spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 3000 }); } catch { try { child.kill(); } catch { /* 忽略 */ } }
    return;
  }
  try { process.kill(-pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* 忽略 */ } }
}

export type ShellResult = {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  seconds: number;
  cwd: string;
};

export async function executeShell(settings: Settings, args: any, options: { signal?: AbortSignal } = {}): Promise<ShellResult> {
  const command = typeof args?.command === "string" ? args.command.trim() : "";
  if (!command) throw new Error("缺少参数 command");
  const cwdTarget = typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd : ".";
  const { full: cwd, relativePath } = resolveWorkspacePath(settings.workspaceRoot, cwdTarget);
  await mkdir(cwd, { recursive: true }).catch(() => undefined);
  const info = await stat(cwd).catch(() => null);
  if (!info || !info.isDirectory()) throw new Error(`工作目录不存在或不是目录：${relativePath}`);
  const timeoutSecondsRaw = Number(args?.timeoutSeconds);
  const timeoutSeconds = Number.isFinite(timeoutSecondsRaw) && timeoutSecondsRaw > 0
    ? Math.min(600, timeoutSecondsRaw)
    : settings.shellTimeoutMs / 1000;
  const timeoutMs = Math.max(500, Math.round(timeoutSeconds * 1000));
  const maxChars = settings.shellMaxOutputChars;
  const started = Date.now();
  if (options.signal?.aborted) throw new Error("已取消");

  return await new Promise<ShellResult>((resolveRun, rejectRun) => {
    let child: any;
    try {
      child = spawn(command, {
        cwd,
        shell: true,
        env: process.env,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      rejectRun(new Error("启动 Shell 失败：" + errorMessage(error)));
      return;
    }
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const byteLimit = Math.max(64 * 1024, maxChars * 4);
    let outBytes = 0, errBytes = 0;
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
    }, timeoutMs);
    timer.unref?.();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const collect = (target: Buffer[], chunk: Buffer, current: number) => {
      if (current >= byteLimit) { truncated = true; return current; }
      const room = byteLimit - current;
      if (chunk.length > room) truncated = true;
      target.push(Buffer.from(chunk.length > room ? chunk.subarray(0, room) : chunk));
      return current + Math.min(chunk.length, room);
    };
    child.stdout?.on("data", (chunk: Buffer) => { outBytes = collect(outChunks, chunk, outBytes); });
    child.stderr?.on("data", (chunk: Buffer) => { errBytes = collect(errChunks, chunk, errBytes); });
    child.on("error", (error: Error) => done(() => rejectRun(new Error("Shell 执行失败：" + error.message))));
    child.on("close", (code: number | null, signal: string | null) => {
      done(() => {
        let stdout = Buffer.concat(outChunks).toString("utf8");
        let stderr = Buffer.concat(errChunks).toString("utf8");
        const clip = (value: string) => value.length > maxChars ? `${value.slice(0, maxChars)}\n…（已截断）` : value;
        if (stdout.length > maxChars || stderr.length > maxChars) truncated = true;
        stdout = clip(stdout);
        stderr = clip(stderr);
        resolveRun({
          exitCode: code,
          signal,
          stdout,
          stderr,
          timedOut,
          truncated,
          seconds: Math.round((Date.now() - started) / 100) / 10,
          cwd: relativePath,
        });
      });
    });
  });
}
