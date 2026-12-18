/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 内置 Git 实现（纯 Node，不依赖本机 git 可执行文件）：
 * 读写 .git 目录（loose objects、tree/commit、v2 index、refs/HEAD/config），
 * 支持本地仓库的 init / status / add / commit / log / diff / show / branch / switch / remote。
 * 不支持 packfile、worktree/gitlink、merge/rebase 与任何网络操作（fetch/pull/push/clone）。
 */
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rename,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { validateBranchName, validateRefArg, validateRemoteName, validateRemoteUrl } from "./common.ts";
import type { BranchListResult, BranchMutation, FileStatus, LogCommit, StatusResult } from "./types.ts";

const FILE_MODE = 0o100644;
const EXEC_MODE = 0o100755;
const LINK_MODE = 0o120000;

/* ================================ 基础工具 ================================ */

function sha1Hex(data: Buffer): string {
  return createHash("sha1").update(data).digest("hex");
}

function isHex40(value: string): boolean {
  return /^[0-9a-f]{40}$/i.test(value);
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error: any) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

async function readFileOrNull(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error: any) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function ensureGitDir(repoDir: string): Promise<string> {
  const gitDir = join(repoDir, ".git");
  const info = await lstatOrNull(gitDir);
  if (!info) throw new Error(`不是 Git 仓库：${repoDir}（缺少 .git）`);
  if (!info.isDirectory()) throw new Error("内置 Git 不支持 .git 为文件的仓库（worktree / 子模块），请使用 system 或 auto 后端");
  return gitDir;
}

export async function isBuiltinRepoDirectory(repoDir: string): Promise<"dir" | "file" | "none"> {
  const info = await lstatOrNull(join(repoDir, ".git"));
  if (!info) return "none";
  return info.isDirectory() ? "dir" : "file";
}

/* ================================ 对象库 ================================ */

type GitObjectType = "blob" | "tree" | "commit" | "tag";
type GitObject = { type: GitObjectType; content: Buffer };

function objectPath(gitDir: string, sha: string): string {
  return join(gitDir, "objects", sha.slice(0, 2), sha.slice(2));
}

async function writeObject(gitDir: string, type: GitObjectType, content: Buffer): Promise<string> {
  const store = Buffer.concat([Buffer.from(`${type} ${content.length}\0`, "utf8"), content]);
  const sha = sha1Hex(store);
  const target = objectPath(gitDir, sha);
  const existing = await lstatOrNull(target);
  if (existing) return sha;
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(temp, deflateSync(store));
  try {
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    if (!(await lstatOrNull(target))) throw error;
  }
  return sha;
}

async function readObject(gitDir: string, sha: string): Promise<GitObject> {
  if (!isHex40(sha)) throw new Error(`对象哈希无效：${sha}`);
  const target = objectPath(gitDir, sha.toLowerCase());
  let compressed: Buffer;
  try {
    compressed = await readFile(target);
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      throw new Error(`内置 Git 找不到松散对象 ${sha}（仓库可能使用 packfile，请改用 system 或 auto 后端）`);
    }
    throw error;
  }
  let raw: Buffer;
  try {
    raw = inflateSync(compressed);
  } catch (error: any) {
    throw new Error(`对象 ${sha} 解压失败：${error?.message ?? error}`);
  }
  const nul = raw.indexOf(0);
  if (nul < 0) throw new Error(`对象 ${sha} 头部无效`);
  const header = raw.subarray(0, nul).toString("latin1");
  const space = header.indexOf(" ");
  if (space < 0) throw new Error(`对象 ${sha} 头部无效`);
  const type = header.slice(0, space) as GitObjectType;
  const size = Number(header.slice(space + 1));
  const content = raw.subarray(nul + 1);
  if (!Number.isFinite(size) || size !== content.length) throw new Error(`对象 ${sha} 长度不匹配`);
  if (type !== "blob" && type !== "tree" && type !== "commit" && type !== "tag") throw new Error(`对象 ${sha} 类型未知：${type}`);
  return { type, content };
}

function blobHash(content: Buffer): string {
  return sha1Hex(Buffer.concat([Buffer.from(`blob ${content.length}\0`, "utf8"), content]));
}

/* ================================ 树对象 ================================ */

type TreeEntry = { mode: string; name: string; sha: string };
type FlatEntry = { mode: string; sha: string };

function normalizeFileMode(mode: string): string {
  if (mode === "100755") return "100755";
  if (mode === "120000") return "120000";
  return "100644";
}

function parseTree(content: Buffer): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let offset = 0;
  while (offset < content.length) {
    const space = content.indexOf(0x20, offset);
    if (space < 0) throw new Error("tree 对象格式无效");
    const nul = content.indexOf(0x00, space + 1);
    if (nul < 0 || nul + 21 > content.length) throw new Error("tree 对象格式无效");
    const mode = content.subarray(offset, space).toString("latin1");
    const name = content.subarray(space + 1, nul).toString("utf8");
    const sha = content.subarray(nul + 1, nul + 21).toString("hex");
    entries.push({ mode, name, sha });
    offset = nul + 21;
  }
  return entries;
}

function compareTreeEntries(a: { name: string; isDir: boolean }, b: { name: string; isDir: boolean }): number {
  const left = Buffer.from(a.isDir ? `${a.name}/` : a.name, "utf8");
  const right = Buffer.from(b.isDir ? `${b.name}/` : b.name, "utf8");
  return Buffer.compare(left, right);
}

type TreeNode = Map<string, TreeNode | FlatEntry>;

async function writeTreeNode(gitDir: string, node: TreeNode): Promise<string> {
  const items: Array<{ name: string; isDir: boolean; value: TreeNode | FlatEntry }> = [...node.entries()].map(([name, value]) => ({
    name,
    isDir: value instanceof Map,
    value,
  }));
  items.sort(compareTreeEntries);
  const chunks: Buffer[] = [];
  for (const item of items) {
    let mode: string;
    let sha: string;
    if (item.isDir) {
      mode = "40000";
      sha = await writeTreeNode(gitDir, item.value as TreeNode);
    } else {
      const leaf = item.value as FlatEntry;
      mode = normalizeFileMode(leaf.mode);
      sha = leaf.sha;
    }
    chunks.push(Buffer.from(`${mode} ${item.name}\0`, "utf8"), Buffer.from(sha, "hex"));
  }
  return await writeObject(gitDir, "tree", Buffer.concat(chunks));
}

async function writeTreeFromFlat(gitDir: string, flat: Map<string, FlatEntry>): Promise<string> {
  const root: TreeNode = new Map();
  for (const [path, entry] of flat) {
    const parts = path.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const existing = node.get(parts[i]);
      if (existing && !(existing instanceof Map)) throw new Error(`路径冲突：${path}`);
      if (!existing) {
        const child: TreeNode = new Map();
        node.set(parts[i], child);
        node = child;
      } else {
        node = existing as TreeNode;
      }
    }
    const leafName = parts[parts.length - 1];
    const conflict = node.get(leafName);
    if (conflict instanceof Map) throw new Error(`路径冲突：${path}`);
    node.set(leafName, { mode: normalizeFileMode(entry.mode), sha: entry.sha });
  }
  return await writeTreeNode(gitDir, root);
}

async function readTreeFlat(gitDir: string, treeSha: string, prefix = "", out = new Map<string, FlatEntry>()): Promise<Map<string, FlatEntry>> {
  const object = await readObject(gitDir, treeSha);
  if (object.type !== "tree") throw new Error(`对象 ${treeSha} 不是 tree`);
  for (const entry of parseTree(object.content)) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.mode === "40000" || entry.mode === "040000") {
      await readTreeFlat(gitDir, entry.sha, path, out);
    } else if (entry.mode === "160000") {
      throw new Error("内置 Git 不支持子模块（gitlink）条目，请使用 system 或 auto 后端");
    } else {
      out.set(path, { mode: normalizeFileMode(entry.mode), sha: entry.sha });
    }
  }
  return out;
}

/* ================================ 提交与引用 ================================ */

type ParsedCommit = {
  tree: string;
  parents: string[];
  author: { name: string; email: string };
  committer: { name: string; email: string };
  timestamp: number;
  message: string;
};

function parseIdentity(value: string): { name: string; email: string; timestamp: number } {
  const match = /^(.*) <([^>]*)> (\d+) [+-]\d{4}$/.exec(value.trim());
  if (!match) return { name: value.trim(), email: "", timestamp: 0 };
  return { name: match[1], email: match[2], timestamp: Number(match[3]) || 0 };
}

function parseCommit(content: Buffer, sha: string): ParsedCommit {
  const text = content.toString("utf8");
  const split = text.indexOf("\n\n");
  const header = split >= 0 ? text.slice(0, split) : text;
  const message = split >= 0 ? text.slice(split + 2) : "";
  let tree = "";
  const parents: string[] = [];
  let author = { name: "", email: "", timestamp: 0 };
  let committer = { name: "", email: "", timestamp: 0 };
  for (const line of header.split("\n")) {
    if (line.startsWith(" ")) continue; // gpgsig 等续行
    if (line.startsWith("tree ")) tree = line.slice(5).trim();
    else if (line.startsWith("parent ")) parents.push(line.slice(7).trim());
    else if (line.startsWith("author ")) author = parseIdentity(line.slice(7));
    else if (line.startsWith("committer ")) committer = parseIdentity(line.slice(10));
  }
  if (!isHex40(tree)) throw new Error(`提交对象 ${sha} 缺少有效 tree`);
  return { tree, parents, author: { name: author.name, email: author.email }, committer: { name: committer.name, email: committer.email }, timestamp: committer.timestamp, message };
}

async function readCommit(gitDir: string, sha: string): Promise<ParsedCommit> {
  const object = await readObject(gitDir, sha);
  if (object.type !== "commit") throw new Error(`对象 ${sha} 不是提交（${object.type}）`);
  return parseCommit(object.content, sha);
}

async function readPackedRefs(gitDir: string): Promise<Map<string, string>> {
  const raw = await readFileOrNull(join(gitDir, "packed-refs"));
  const map = new Map<string, string>();
  if (!raw) return map;
  for (const line of raw.toString("utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
    const space = trimmed.indexOf(" ");
    if (space !== 40) continue;
    const sha = trimmed.slice(0, 40).toLowerCase();
    const ref = trimmed.slice(41).trim();
    if (isHex40(sha) && ref) map.set(ref, sha);
  }
  return map;
}

function safeRefPath(gitDir: string, refPath: string): string {
  if (!refPath || refPath.startsWith("/") || refPath.includes("\\") || refPath.includes("\0")) throw new Error(`引用路径非法：${refPath}`);
  const parts = refPath.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) throw new Error(`引用路径非法：${refPath}`);
  return join(gitDir, ...parts);
}

async function readRefValue(gitDir: string, refPath: string): Promise<string | null> {
  const raw = await readFileOrNull(safeRefPath(gitDir, refPath));
  if (raw) {
    const value = raw.toString("utf8").trim();
    if (isHex40(value)) return value.toLowerCase();
    if (value) throw new Error(`引用 ${refPath} 内容无效`);
  }
  const packed = await readPackedRefs(gitDir);
  return packed.get(refPath) ?? null;
}

async function writeRef(gitDir: string, refPath: string, sha: string): Promise<void> {
  const target = safeRefPath(gitDir, refPath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${sha}\n`, "utf8");
}

async function deleteRef(gitDir: string, refPath: string): Promise<void> {
  const target = safeRefPath(gitDir, refPath);
  await unlink(target).catch((error: any) => {
    if (error?.code !== "ENOENT") throw error;
  });
  const packedPath = join(gitDir, "packed-refs");
  const raw = await readFileOrNull(packedPath);
  if (!raw) return;
  const lines = raw.toString("utf8").split(/\r?\n/);
  const kept: string[] = [];
  let skipPeeled = false;
  let changed = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("^")) {
      if (skipPeeled) { changed = true; continue; }
      kept.push(line);
      continue;
    }
    if (trimmed && !trimmed.startsWith("#") && trimmed.length > 41 && trimmed.slice(41).trim() === refPath) {
      changed = true;
      skipPeeled = true;
      continue;
    }
    skipPeeled = false;
    kept.push(line);
  }
  if (changed) await writeFile(packedPath, kept.join("\n"), "utf8");
}

type HeadInfo = { detached: boolean; branch: string | null; refPath: string | null; hash: string | null };

async function resolveHead(gitDir: string, packedCache?: Map<string, string>): Promise<HeadInfo> {
  const raw = await readFileOrNull(join(gitDir, "HEAD"));
  if (!raw) throw new Error("不是有效的 Git 仓库（缺少 .git/HEAD）");
  const value = raw.toString("utf8").trim();
  if (value.startsWith("ref: ")) {
    const refPath = value.slice(5).trim();
    const branch = refPath.startsWith("refs/heads/") ? refPath.slice("refs/heads/".length) : null;
    let hash = await readRefValue(gitDir, refPath);
    if (!hash && packedCache) hash = packedCache.get(refPath) ?? null;
    return { detached: false, branch, refPath, hash };
  }
  if (!isHex40(value)) throw new Error("HEAD 内容无效");
  return { detached: true, branch: null, refPath: null, hash: value.toLowerCase() };
}

async function writeSymbolicHead(gitDir: string, branch: string): Promise<void> {
  await writeFile(join(gitDir, "HEAD"), `ref: refs/heads/${branch}\n`, "utf8");
}

async function resolveCommitish(gitDir: string, ref: string): Promise<string> {
  const name = validateRefArg(ref, "HEAD");
  const packed = await readPackedRefs(gitDir);
  let hash: string | null = null;
  if (name === "HEAD") {
    const head = await resolveHead(gitDir, packed);
    hash = head.hash;
  } else if (name.startsWith("refs/")) {
    hash = (await readRefValue(gitDir, name)) ?? packed.get(name) ?? null;
  } else if (isHex40(name)) {
    hash = name.toLowerCase();
  } else {
    for (const prefix of ["refs/heads/", "refs/tags/", "refs/remotes/"]) {
      const candidate = prefix + name;
      const found = (await readRefValue(gitDir, candidate).catch(() => null)) ?? packed.get(candidate) ?? null;
      if (found) { hash = found; break; }
    }
  }
  if (!hash && /^[0-9a-f]{4,39}$/i.test(name)) {
    hash = await findObjectByPrefix(gitDir, name.toLowerCase());
  }
  if (!hash) throw new Error(`找不到引用或提交：${name}`);
  // 注解标签对象：剥离到提交
  for (let depth = 0; depth < 8; depth += 1) {
    const object = await readObject(gitDir, hash);
    if (object.type === "tag") {
      const head = object.content.toString("utf8").split("\n")[0];
      if (!head.startsWith("object ")) throw new Error(`标签对象 ${hash} 格式无效`);
      hash = head.slice(7).trim();
      continue;
    }
    if (object.type !== "commit") throw new Error(`引用 ${name} 没有指向提交（指向 ${object.type}）`);
    return hash;
  }
  throw new Error(`引用 ${name} 的标签嵌套过深`);
}

async function findObjectByPrefix(gitDir: string, prefix: string): Promise<string | null> {
  const dir = join(gitDir, "objects", prefix.slice(0, 2));
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const matches = names.filter((name) => `${prefix.slice(0, 2)}${name}`.startsWith(prefix) && /^[0-9a-f]{38}$/i.test(name));
  if (matches.length === 0) return null;
  if (matches.length > 1) throw new Error(`提交哈希前缀不唯一：${prefix}`);
  return prefix.slice(0, 2) + matches[0];
}

async function loadHeadTree(gitDir: string): Promise<{ head: HeadInfo; flat: Map<string, FlatEntry> }> {
  const head = await resolveHead(gitDir);
  if (!head.hash) return { head, flat: new Map() };
  const commit = await readCommit(gitDir, head.hash);
  const flat = await readTreeFlat(gitDir, commit.tree);
  return { head, flat };
}

/* ================================ index（v2） ================================ */

type IndexEntry = {
  ctimeS: number;
  ctimeN: number;
  mtimeS: number;
  mtimeN: number;
  dev: number;
  ino: number;
  mode: number;
  uid: number;
  gid: number;
  size: number;
  sha: string;
  name: string;
  stage: number;
};

function modeStringFromIndex(mode: number): string {
  const type = mode & 0o170000;
  if (type === 0o120000) return "120000";
  if (type !== 0o100000) return "100644";
  return mode & 0o111 ? "100755" : "100644";
}

function indexModeFromString(mode: string): number {
  const parsed = parseInt(normalizeFileMode(mode), 8);
  return Number.isFinite(parsed) ? parsed : FILE_MODE;
}

async function readIndex(gitDir: string): Promise<IndexEntry[]> {
  const raw = await readFileOrNull(join(gitDir, "index"));
  if (!raw || raw.length === 0) return [];
  if (raw.length < 12 + 20 || raw.subarray(0, 4).toString("latin1") !== "DIRC") throw new Error("index 文件格式无效");
  const version = raw.readUInt32BE(4);
  if (version !== 2) throw new Error(`内置 Git 只支持 index v2（当前 v${version}），请使用 system 或 auto 后端`);
  const count = raw.readUInt32BE(8);
  const entries: IndexEntry[] = [];
  let offset = 12;
  for (let i = 0; i < count; i += 1) {
    if (offset + 62 > raw.length - 20) throw new Error("index 文件被截断");
    const flags = raw.readUInt16BE(offset + 60);
    const fixedNameLen = flags & 0x0fff;
    let nameLen: number;
    let nameStart = offset + 62;
    if (fixedNameLen < 0x0fff) {
      nameLen = fixedNameLen;
    } else {
      let end = nameStart;
      while (end < raw.length && raw[end] !== 0) end += 1;
      nameLen = end - nameStart;
    }
    const nameEnd = nameStart + nameLen;
    if (nameEnd > raw.length) throw new Error("index 文件被截断");
    const name = raw.subarray(nameStart, nameEnd).toString("utf8");
    const entryLength = (62 + nameLen + 8) & ~7;
    if (offset + entryLength > raw.length) throw new Error("index 文件被截断");
    entries.push({
      ctimeS: raw.readUInt32BE(offset),
      ctimeN: raw.readUInt32BE(offset + 4),
      mtimeS: raw.readUInt32BE(offset + 8),
      mtimeN: raw.readUInt32BE(offset + 12),
      dev: raw.readUInt32BE(offset + 16),
      ino: raw.readUInt32BE(offset + 20),
      mode: raw.readUInt32BE(offset + 24),
      uid: raw.readUInt32BE(offset + 28),
      gid: raw.readUInt32BE(offset + 32),
      size: raw.readUInt32BE(offset + 36),
      sha: raw.subarray(offset + 40, offset + 60).toString("hex"),
      name,
      stage: (flags >> 12) & 0x3,
    });
    offset += entryLength;
  }
  return entries;
}

async function writeIndex(gitDir: string, entries: IndexEntry[]): Promise<void> {
  const sorted = [...entries].sort((a, b) => {
    const byName = Buffer.compare(Buffer.from(a.name, "utf8"), Buffer.from(b.name, "utf8"));
    return byName !== 0 ? byName : a.stage - b.stage;
  });
  const chunks: Buffer[] = [];
  const header = Buffer.alloc(12);
  header.write("DIRC", 0, "latin1");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(sorted.length, 8);
  chunks.push(header);
  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const entryLength = (62 + nameBuf.length + 8) & ~7;
    const buf = Buffer.alloc(entryLength);
    buf.writeUInt32BE(entry.ctimeS >>> 0, 0);
    buf.writeUInt32BE(entry.ctimeN >>> 0, 4);
    buf.writeUInt32BE(entry.mtimeS >>> 0, 8);
    buf.writeUInt32BE(entry.mtimeN >>> 0, 12);
    buf.writeUInt32BE(entry.dev >>> 0, 16);
    buf.writeUInt32BE(entry.ino >>> 0, 20);
    buf.writeUInt32BE(entry.mode >>> 0, 24);
    buf.writeUInt32BE(entry.uid >>> 0, 28);
    buf.writeUInt32BE(entry.gid >>> 0, 32);
    buf.writeUInt32BE(entry.size >>> 0, 36);
    Buffer.from(entry.sha, "hex").copy(buf, 40, 0, 20);
    const flags = Math.min(nameBuf.length, 0x0fff) | ((entry.stage & 0x3) << 12);
    buf.writeUInt16BE(flags, 60);
    nameBuf.copy(buf, 62);
    chunks.push(buf);
  }
  const body = Buffer.concat(chunks);
  const trailer = createHash("sha1").update(body).digest();
  const target = join(gitDir, "index");
  const temp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(temp, Buffer.concat([body, trailer]));
  await rename(temp, target);
}

function makeIndexEntry(name: string, sha: string, mode: number, stats: { ctimeMs: number; mtimeMs: number; dev: number; ino: number; size: number }): IndexEntry {
  return {
    ctimeS: Math.floor(stats.ctimeMs / 1000) >>> 0,
    ctimeN: Math.floor((stats.ctimeMs % 1000) * 1e6) >>> 0,
    mtimeS: Math.floor(stats.mtimeMs / 1000) >>> 0,
    mtimeN: Math.floor((stats.mtimeMs % 1000) * 1e6) >>> 0,
    dev: Number(stats.dev) >>> 0,
    ino: Number(stats.ino) >>> 0,
    mode: mode >>> 0,
    uid: 0,
    gid: 0,
    size: Number(stats.size) >>> 0,
    sha,
    name,
    stage: 0,
  };
}

function indexMapOf(entries: IndexEntry[]): Map<string, IndexEntry> {
  const map = new Map<string, IndexEntry>();
  for (const entry of entries) {
    if (entry.stage === 0) map.set(entry.name, entry);
  }
  return map;
}

/* ================================ .gitignore ================================ */

type IgnoreRule = { base: string; regex: RegExp; negate: boolean; dirOnly: boolean };

function globToRegexSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[") {
      let j = i + 1;
      let cls = "[";
      if (pattern[j] === "!" || pattern[j] === "^") {
        cls += "^";
        j += 1;
      }
      if (pattern[j] === "]") {
        cls += "\\]";
        j += 1;
      }
      while (j < pattern.length && pattern[j] !== "]") {
        cls += pattern[j];
        j += 1;
      }
      if (j >= pattern.length) {
        out += "\\[";
      } else {
        cls += "]";
        out += cls;
        i = j;
      }
    } else if ("\\.^$|(){}+".includes(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseIgnoreFile(content: string, base: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (let raw of content.split(/\r?\n/)) {
    raw = raw.replace(/(?<!\\)\s+$/, "");
    if (!raw || raw.startsWith("#")) continue;
    let negate = false;
    if (raw.startsWith("!")) {
      negate = true;
      raw = raw.slice(1);
    } else if (raw.startsWith("\\#") || raw.startsWith("\\!")) {
      raw = raw.slice(1);
    }
    if (!raw) continue;
    let dirOnly = false;
    if (raw.endsWith("/")) {
      dirOnly = true;
      raw = raw.slice(0, -1);
    }
    if (!raw) continue;
    let anchored = false;
    if (raw.startsWith("/")) {
      anchored = true;
      raw = raw.slice(1);
    }
    const hasSlash = raw.includes("/");
    const source = globToRegexSource(raw);
    const full = anchored || hasSlash ? `^${source}$` : `(?:^|/)${source}$`;
    rules.push({ base, regex: new RegExp(full), negate, dirOnly });
  }
  return rules;
}

function isIgnoredPath(relPath: string, isDir: boolean, rules: IgnoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    let rel = relPath;
    if (rule.base) {
      if (!relPath.startsWith(rule.base + "/")) continue;
      rel = relPath.slice(rule.base.length + 1);
    }
    if (rule.regex.test(rel)) ignored = !rule.negate;
  }
  return ignored;
}

type ScannedFile = { path: string; kind: "file" | "symlink"; full: string };

async function scanWorktree(repoDir: string): Promise<ScannedFile[]> {
  const files: ScannedFile[] = [];
  const walk = async (dir: string, relDir: string, inherited: IgnoreRule[]): Promise<void> => {
    let rules = inherited;
    const ignoreRaw = await readFileOrNull(join(dir, ".gitignore"));
    if (ignoreRaw) {
      const extra = parseIgnoreFile(ignoreRaw.toString("utf8"), relDir);
      if (extra.length) rules = [...inherited, ...extra];
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const full = join(dir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (isIgnoredPath(rel, true, rules)) continue;
        await walk(full, rel, rules);
      } else if (entry.isSymbolicLink()) {
        if (isIgnoredPath(rel, false, rules)) continue;
        files.push({ path: rel, kind: "symlink", full });
      } else if (entry.isFile()) {
        if (isIgnoredPath(rel, false, rules)) continue;
        files.push({ path: rel, kind: "file", full });
      }
    }
  };
  await walk(repoDir, "", []);
  return files;
}

/* ================================ 工作区读取 ================================ */

async function readWorkingFile(full: string, kind: "file" | "symlink"): Promise<{ content: Buffer; mode: string }> {
  if (kind === "symlink") {
    const target = await readlink(full);
    return { content: Buffer.from(target, "utf8"), mode: "120000" };
  }
  const content = await readFile(full);
  const info = await lstat(full);
  const mode = process.platform !== "win32" && info.mode & 0o111 ? "100755" : "100644";
  return { content, mode };
}

async function inspectWorkingPath(full: string): Promise<{ kind: "file" | "symlink"; mode: string; sha: string; stats: { ctimeMs: number; mtimeMs: number; dev: number; ino: number; size: number } } | null> {
  const info = await lstatOrNull(full);
  if (!info) return null;
  if (info.isDirectory()) throw new Error(`目标是目录，不是文件：${full}`);
  const kind: "file" | "symlink" = info.isSymbolicLink() ? "symlink" : "file";
  const { content, mode } = await readWorkingFile(full, kind);
  const fresh = await lstat(full);
  return {
    kind,
    mode,
    sha: blobHash(content),
    stats: { ctimeMs: fresh.ctimeMs, mtimeMs: fresh.mtimeMs, dev: fresh.dev, ino: fresh.ino, size: fresh.size },
  };
}

async function ensureCleanForSwitch(gitDir: string, repoDir: string, index: IndexEntry[], headFlat: Map<string, FlatEntry>): Promise<void> {
  const conflicts = index.filter((entry) => entry.stage !== 0);
  if (conflicts.length) throw new Error("index 中存在冲突条目，无法切换分支；请使用 system 后端处理冲突");
  const indexMap = indexMapOf(index);
  for (const [path, entry] of indexMap) {
    const treeEntry = headFlat.get(path);
    if (!treeEntry || treeEntry.sha !== entry.sha || treeEntry.mode !== modeStringFromIndex(entry.mode)) {
      throw new Error("工作区有已暂存的改动，请先提交后再切换分支");
    }
  }
  for (const path of headFlat.keys()) {
    if (!indexMap.has(path)) throw new Error("工作区有已暂存的改动，请先提交后再切换分支");
  }
  for (const entry of indexMap.values()) {
    const working = await inspectWorkingPath(join(repoDir, ...entry.name.split("/"))).catch(() => null);
    if (!working) throw new Error(`工作区有未提交的改动（已删除）：${entry.name}；请先提交后再切换分支`);
    if (working.sha !== entry.sha || working.mode !== modeStringFromIndex(entry.mode)) {
      throw new Error(`工作区有未提交的改动：${entry.name}；请先提交后再切换分支`);
    }
  }
}

async function pruneEmptyParents(repoDir: string, full: string): Promise<void> {
  let dir = dirname(full);
  while (dir && dir !== repoDir && dir.startsWith(repoDir)) {
    try {
      await rmdir(dir);
    } catch {
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

async function writeWorkingEntry(repoDir: string, path: string, mode: string, content: Buffer): Promise<void> {
  const full = join(repoDir, ...path.split("/"));
  await mkdir(dirname(full), { recursive: true });
  const existing = await lstatOrNull(full);
  if (mode === "120000") {
    if (existing) await unlink(full).catch(() => undefined);
    try {
      await symlink(content.toString("utf8"), full);
    } catch (error: any) {
      throw new Error(`创建符号链接失败（${path}）：${error?.message ?? error}`);
    }
    return;
  }
  if (existing?.isSymbolicLink() || existing?.isDirectory()) await unlink(full).catch(() => undefined);
  await writeFile(full, content);
  if (process.platform !== "win32") {
    const { chmod } = await import("node:fs/promises");
    await chmod(full, mode === "100755" ? 0o755 : 0o644).catch(() => undefined);
  }
}

/* ================================ diff ================================ */

type DiffEdit = { type: "eq" | "del" | "add"; text: string };

function splitTextLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function myersDiff(a: string[], b: string[]): DiffEdit[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 2);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];
  let foundD = -1;
  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) x = v[offset + k + 1];
      else x = v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }
  const out: DiffEdit[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d -= 1) {
    const prev = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && prev[offset + k - 1] < prev[offset + k + 1]) ? k + 1 : k - 1;
    const prevX = prev[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push({ type: "eq", text: a[x - 1] });
      x -= 1;
      y -= 1;
    }
    if (x === prevX) {
      out.push({ type: "add", text: b[y - 1] });
      y -= 1;
    } else {
      out.push({ type: "del", text: a[x - 1] });
      x -= 1;
    }
  }
  while (x > 0 && y > 0) {
    out.push({ type: "eq", text: a[x - 1] });
    x -= 1;
    y -= 1;
  }
  out.reverse();
  return out;
}

function diffTextLines(a: string[], b: string[]): DiffEdit[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const prefix: DiffEdit[] = a.slice(0, start).map((text) => ({ type: "eq", text }));
  const suffix: DiffEdit[] = a.slice(endA).map((text) => ({ type: "eq", text }));
  const A = a.slice(start, endA);
  const B = b.slice(start, endB);
  let middle: DiffEdit[];
  if (!A.length) middle = B.map((text) => ({ type: "add", text }));
  else if (!B.length) middle = A.map((text) => ({ type: "del", text }));
  else if (A.length + B.length > 20000) {
    middle = [...A.map((text): DiffEdit => ({ type: "del", text })), ...B.map((text): DiffEdit => ({ type: "add", text }))];
  } else {
    middle = myersDiff(A, B);
  }
  return [...prefix, ...middle, ...suffix];
}

function buildHunks(edits: DiffEdit[], context = 3): string[] {
  const changed: number[] = [];
  edits.forEach((edit, index) => {
    if (edit.type !== "eq") changed.push(index);
  });
  if (!changed.length) return [];
  const ranges: Array<[number, number]> = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(edits.length, index + context + 1);
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  const oldBefore = new Array<number>(edits.length + 1).fill(0);
  const newBefore = new Array<number>(edits.length + 1).fill(0);
  for (let i = 0; i < edits.length; i += 1) {
    oldBefore[i + 1] = oldBefore[i] + (edits[i].type !== "add" ? 1 : 0);
    newBefore[i + 1] = newBefore[i] + (edits[i].type !== "del" ? 1 : 0);
  }
  const lines: string[] = [];
  for (const [start, end] of ranges) {
    const oldCount = oldBefore[end] - oldBefore[start];
    const newCount = newBefore[end] - newBefore[start];
    const oldStart = oldCount === 0 ? oldBefore[start] : oldBefore[start] + 1;
    const newStart = newCount === 0 ? newBefore[start] : newBefore[start] + 1;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let i = start; i < end; i += 1) {
      const edit = edits[i];
      lines.push((edit.type === "eq" ? " " : edit.type === "del" ? "-" : "+") + edit.text);
    }
  }
  return lines;
}

function looksBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8000);
  for (let i = 0; i < limit; i += 1) if (buffer[i] === 0) return true;
  return false;
}

function fileDiff(path: string, oldContent: Buffer | null, newContent: Buffer | null, oldMode: string, newMode: string): string {
  if (oldContent && newContent && oldMode === newMode && oldContent.equals(newContent)) return "";
  const lines: string[] = [`diff --git a/${path} b/${path}`];
  if (!oldContent) lines.push(`new file mode ${newMode}`);
  else if (!newContent) lines.push(`deleted file mode ${oldMode}`);
  else if (oldMode !== newMode) {
    lines.push(`old mode ${oldMode}`, `new mode ${newMode}`);
  }
  if (oldContent && newContent && oldMode === newMode && oldContent.equals(newContent)) return lines.join("\n") + "\n";
  if ((oldContent && looksBinary(oldContent)) || (newContent && looksBinary(newContent))) {
    lines.push(`Binary files ${oldContent ? `a/${path}` : "/dev/null"} and ${newContent ? `b/${path}` : "/dev/null"} differ`);
    return lines.join("\n") + "\n";
  }
  lines.push(`--- ${oldContent ? `a/${path}` : "/dev/null"}`, `+++ ${newContent ? `b/${path}` : "/dev/null"}`);
  const edits = diffTextLines(splitTextLines(oldContent?.toString("utf8") ?? ""), splitTextLines(newContent?.toString("utf8") ?? ""));
  lines.push(...buildHunks(edits));
  return lines.join("\n") + "\n";
}

/* ================================ init ================================ */

export async function builtinInit(repoDir: string, defaultBranch: string): Promise<{ branch: string; alreadyInitialized: boolean }> {
  const branch = validateBranchName(defaultBranch, "defaultBranch");
  const existing = await lstatOrNull(join(repoDir, ".git"));
  if (existing) {
    if (!existing.isDirectory()) throw new Error("该目录下的 .git 不是目录，内置 Git 无法初始化");
    const head = await readFileOrNull(join(repoDir, ".git", "HEAD"));
    if (!head) throw new Error("已有 .git 目录但缺少 HEAD，仓库可能已损坏");
    const value = head.toString("utf8").trim();
    const current = value.startsWith("ref: refs/heads/") ? value.slice("ref: refs/heads/".length) : null;
    return { branch: current ?? branch, alreadyInitialized: true };
  }
  await mkdir(repoDir, { recursive: true });
  const gitDir = join(repoDir, ".git");
  await mkdir(join(gitDir, "objects", "info"), { recursive: true });
  await mkdir(join(gitDir, "objects", "pack"), { recursive: true });
  await mkdir(join(gitDir, "refs", "heads"), { recursive: true });
  await mkdir(join(gitDir, "refs", "tags"), { recursive: true });
  await writeFile(join(gitDir, "HEAD"), `ref: refs/heads/${branch}\n`, "utf8");
  await writeFile(
    join(gitDir, "config"),
    `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n`,
    "utf8",
  );
  return { branch, alreadyInitialized: false };
}

/* ================================ status ================================ */

export async function builtinStatus(repoDir: string): Promise<StatusResult> {
  const gitDir = await ensureGitDir(repoDir);
  const index = await readIndex(gitDir);
  const { head, flat: headFlat } = await loadHeadTree(gitDir);
  const conflicts = new Set<string>();
  for (const entry of index) if (entry.stage !== 0) conflicts.add(entry.name);
  const indexMap = indexMapOf(index);
  const staged: FileStatus[] = [];
  const unstaged: FileStatus[] = [];
  const untracked: string[] = [];

  // 暂存区 vs HEAD
  const allPaths = new Set<string>([...headFlat.keys(), ...indexMap.keys()]);
  for (const path of [...allPaths].sort()) {
    if (conflicts.has(path)) continue;
    const oldEntry = headFlat.get(path);
    const newEntry = indexMap.get(path);
    if (!oldEntry && newEntry) staged.push({ path, state: "added" });
    else if (oldEntry && !newEntry) staged.push({ path, state: "deleted" });
    else if (oldEntry && newEntry) {
      if (oldEntry.sha !== newEntry.sha || oldEntry.mode !== modeStringFromIndex(newEntry.mode)) staged.push({ path, state: "modified" });
    }
  }

  // index vs 工作区
  for (const entry of [...indexMap.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    if (conflicts.has(entry.name)) continue;
    const full = join(repoDir, ...entry.name.split("/"));
    const info = await lstatOrNull(full);
    if (!info) {
      unstaged.push({ path: entry.name, state: "deleted" });
      continue;
    }
    if (info.isDirectory()) {
      unstaged.push({ path: entry.name, state: "deleted" });
      continue;
    }
    const kind: "file" | "symlink" = info.isSymbolicLink() ? "symlink" : "file";
    const { content, mode } = await readWorkingFile(full, kind);
    if (blobHash(content) !== entry.sha || mode !== modeStringFromIndex(entry.mode)) {
      unstaged.push({ path: entry.name, state: "modified" });
    }
  }

  // 未跟踪文件
  const scan = await scanWorktree(repoDir);
  for (const item of scan) {
    if (!indexMap.has(item.path)) untracked.push(item.path);
  }
  untracked.sort();

  return {
    branch: head.branch,
    detached: head.detached,
    unborn: !head.hash,
    head: head.hash,
    staged,
    unstaged,
    untracked,
    conflicted: [...conflicts].sort(),
    clean: staged.length === 0 && unstaged.length === 0 && untracked.length === 0 && conflicts.size === 0,
  };
}

/* ================================ add ================================ */

export async function builtinAdd(repoDir: string, pathspecs: string[]): Promise<{ stagedFiles: number; added: number; modified: number; removed: number; unchanged: number }> {
  const gitDir = await ensureGitDir(repoDir);
  const index = await readIndex(gitDir);
  if (index.some((entry) => entry.stage !== 0)) {
    throw new Error("index 中存在冲突条目，内置 Git 无法处理；请使用 system 后端");
  }
  const oldMap = indexMapOf(index);
  const entries = new Map<string, IndexEntry>(oldMap);
  let added = 0;
  let modified = 0;
  let removed = 0;
  let unchanged = 0;

  const stagePath = async (rel: string, full: string): Promise<void> => {
    const info = await inspectWorkingPath(full);
    if (!info) throw new Error(`要暂存的文件不存在：${rel}`);
    const content = info.kind === "symlink" ? Buffer.from(await readlink(full), "utf8") : await readFile(full);
    const sha = await writeObject(gitDir, "blob", content);
    const fresh = await lstat(full);
    entries.set(rel, makeIndexEntry(rel, sha, indexModeFromString(info.mode), {
      ctimeMs: fresh.ctimeMs,
      mtimeMs: fresh.mtimeMs,
      dev: fresh.dev,
      ino: fresh.ino,
      size: fresh.size,
    }));
    const old = oldMap.get(rel);
    if (!old) added += 1;
    else if (old.sha !== sha || modeStringFromIndex(old.mode) !== info.mode) modified += 1;
    else unchanged += 1;
  };

  const handleDirectory = async (dirRel: string): Promise<void> => {
    const prefix = dirRel === "." ? "" : `${dirRel}/`;
    const scan = await scanWorktree(repoDir);
    const seen = new Set<string>();
    for (const item of scan) {
      if (prefix && !item.path.startsWith(prefix)) continue;
      seen.add(item.path);
      await stagePath(item.path, item.full);
    }
    // 已跟踪但被忽略规则排除的文件：仍按修改处理；不存在的从 index 移除
    for (const old of [...oldMap.keys()]) {
      if (prefix && !old.startsWith(prefix)) continue;
      if (seen.has(old)) continue;
      const full = join(repoDir, ...old.split("/"));
      const info = await lstatOrNull(full);
      if (info && !info.isDirectory()) await stagePath(old, full);
      else if (!info) {
        entries.delete(old);
        removed += 1;
      }
    }
  };

  const specs = pathspecs.length ? pathspecs : ["."];
  for (const spec of specs) {
    if (spec === ".") {
      await handleDirectory(".");
      continue;
    }
    const full = join(repoDir, ...spec.split("/"));
    const info = await lstatOrNull(full);
    if (info?.isDirectory()) {
      await handleDirectory(spec);
      continue;
    }
    if (info) {
      await stagePath(spec, full);
      continue;
    }
    const hadExact = entries.has(spec);
    const hadChildren = [...entries.keys()].some((name) => name.startsWith(`${spec}/`));
    if (!hadExact && !hadChildren) throw new Error(`pathspec 不匹配任何文件：${spec}`);
    entries.delete(spec);
    for (const name of [...entries.keys()]) {
      if (name.startsWith(`${spec}/`)) {
        entries.delete(name);
        removed += 1;
      }
    }
    if (hadExact) removed += 1;
  }

  await writeIndex(gitDir, [...entries.values()]);
  return { stagedFiles: entries.size, added, modified, removed, unchanged };
}

/* ================================ commit ================================ */

function timezoneOffset(date: Date): string {
  const minutes = -date.getTimezoneOffset();
  const sign = minutes >= 0 ? "+" : "-";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}${String(abs % 60).padStart(2, "0")}`;
}

function diffFlatMaps(oldMap: Map<string, FlatEntry>, newMap: Map<string, FlatEntry>): Array<{ status: "added" | "modified" | "deleted"; path: string }> {
  const files: Array<{ status: "added" | "modified" | "deleted"; path: string }> = [];
  const paths = new Set<string>([...oldMap.keys(), ...newMap.keys()]);
  for (const path of [...paths].sort()) {
    const oldEntry = oldMap.get(path);
    const newEntry = newMap.get(path);
    if (!oldEntry && newEntry) files.push({ status: "added", path });
    else if (oldEntry && !newEntry) files.push({ status: "deleted", path });
    else if (oldEntry && newEntry && (oldEntry.sha !== newEntry.sha || oldEntry.mode !== newEntry.mode)) files.push({ status: "modified", path });
  }
  return files;
}

export type CommitResult = {
  hash: string;
  shortHash: string;
  branch: string | null;
  detached: boolean;
  message: string;
  author: { name: string; email: string };
  date: string;
  changes: { added: number; modified: number; deleted: number };
  files: Array<{ status: "added" | "modified" | "deleted"; path: string }>;
};

export async function builtinCommit(
  repoDir: string,
  options: { message: string; authorName: string; authorEmail: string },
): Promise<CommitResult> {
  const gitDir = await ensureGitDir(repoDir);
  const message = String(options.message ?? "").trim();
  if (!message) throw new Error("缺少提交信息 message");
  const authorName = String(options.authorName ?? "").replace(/[<>\r\n]/g, "").trim() || "WhaleLife";
  const authorEmail = String(options.authorEmail ?? "").replace(/[<>\s]/g, "").trim() || "whalelife@local";
  const index = await readIndex(gitDir);
  if (index.some((entry) => entry.stage !== 0)) throw new Error("index 中存在冲突条目，请先解决冲突");
  const indexMap = indexMapOf(index);
  const newFlat = new Map<string, FlatEntry>();
  for (const entry of indexMap.values()) newFlat.set(entry.name, { mode: modeStringFromIndex(entry.mode), sha: entry.sha });
  const { head, flat: oldFlat } = await loadHeadTree(gitDir);
  const files = diffFlatMaps(oldFlat, newFlat);
  if (!files.length) throw new Error("没有已暂存的改动可提交（nothing to commit）；请先调用 omni_git_add 暂存文件");
  const treeSha = await writeTreeFromFlat(gitDir, newFlat);
  const now = new Date();
  const timestamp = Math.floor(now.getTime() / 1000);
  const tz = timezoneOffset(now);
  const parent = head.hash;
  const body = message.endsWith("\n") ? message : `${message}\n`;
  const content = [
    `tree ${treeSha}`,
    ...(parent ? [`parent ${parent}`] : []),
    `author ${authorName} <${authorEmail}> ${timestamp} ${tz}`,
    `committer ${authorName} <${authorEmail}> ${timestamp} ${tz}`,
    "",
    body,
  ].join("\n");
  const hash = await writeObject(gitDir, "commit", Buffer.from(content, "utf8"));
  if (head.detached) {
    await writeFile(join(gitDir, "HEAD"), `${hash}\n`, "utf8");
  } else {
    const refPath = head.refPath ?? `refs/heads/${head.branch ?? "main"}`;
    await writeRef(gitDir, refPath, hash);
  }
  const changes = { added: 0, modified: 0, deleted: 0 };
  for (const file of files) changes[file.status] += 1;
  return {
    hash,
    shortHash: hash.slice(0, 7),
    branch: head.branch,
    detached: head.detached,
    message,
    author: { name: authorName, email: authorEmail },
    date: now.toISOString(),
    changes,
    files,
  };
}

/* ================================ log ================================ */

export async function builtinLog(repoDir: string, options: { limit?: number; ref?: string } = {}): Promise<{ commits: LogCommit[]; branch: string | null; detached: boolean; unborn: boolean; head: string | null }> {
  const gitDir = await ensureGitDir(repoDir);
  const limit = Math.min(100, Math.max(1, Math.round(options.limit ?? 10)));
  const head = await resolveHead(gitDir);
  const ref = options.ref?.trim() || "HEAD";
  let startHash: string;
  if (ref === "HEAD") {
    if (!head.hash) return { commits: [], branch: head.branch, detached: head.detached, unborn: true, head: null };
    startHash = head.hash;
  } else {
    startHash = await resolveCommitish(gitDir, ref);
  }
  const commits: LogCommit[] = [];
  const seen = new Set<string>();
  const pending: Array<{ hash: string; timestamp: number }> = [{ hash: startHash, timestamp: Infinity }];
  while (commits.length < limit && pending.length) {
    pending.sort((a, b) => b.timestamp - a.timestamp || a.hash.localeCompare(b.hash));
    const next = pending.shift()!;
    if (seen.has(next.hash)) continue;
    seen.add(next.hash);
    const parsed = await readCommit(gitDir, next.hash);
    const rawMessage = parsed.message.replace(/\r\n/g, "\n").replace(/\n+$/, "");
    const newline = rawMessage.indexOf("\n");
    const subject = newline >= 0 ? rawMessage.slice(0, newline) : rawMessage;
    const body = newline >= 0 ? rawMessage.slice(newline + 1).trim() : "";
    commits.push({
      hash: next.hash,
      shortHash: next.hash.slice(0, 7),
      parents: parsed.parents,
      author: parsed.author,
      date: new Date(parsed.timestamp * 1000).toISOString(),
      subject,
      body,
      message: rawMessage,
    });
    for (const parent of parsed.parents) {
      if (!seen.has(parent)) {
        const parentCommit = await readCommit(gitDir, parent);
        pending.push({ hash: parent, timestamp: parentCommit.timestamp });
      }
    }
  }
  return { commits, branch: head.branch, detached: head.detached, unborn: false, head: head.hash };
}

/* ================================ diff ================================ */

export async function builtinDiff(
  repoDir: string,
  options: { staged?: boolean; path?: string; maxChars: number },
): Promise<{ patch: string; truncated: boolean; files: string[]; staged: boolean }> {
  const gitDir = await ensureGitDir(repoDir);
  const staged = options.staged === true;
  const filter = options.path && options.path !== "." ? options.path : "";
  const matches = (path: string) => !filter || path === filter || path.startsWith(`${filter}/`);
  const patches: string[] = [];
  const files: string[] = [];
  if (staged) {
    const { flat: headFlat } = await loadHeadTree(gitDir);
    const index = await readIndex(gitDir);
    const indexMap = indexMapOf(index);
    const paths = new Set<string>([...headFlat.keys(), ...indexMap.keys()]);
    for (const path of [...paths].sort()) {
      if (!matches(path)) continue;
      const oldEntry = headFlat.get(path);
      const newEntry = indexMap.get(path);
      if (!oldEntry && !newEntry) continue;
      const oldContent = oldEntry ? (await readObject(gitDir, oldEntry.sha)).content : null;
      const newContent = newEntry ? (await readObject(gitDir, newEntry.sha)).content : null;
      const oldMode = oldEntry?.mode ?? (newEntry ? modeStringFromIndex(newEntry.mode) : "100644");
      const newMode = newEntry ? modeStringFromIndex(newEntry.mode) : (oldEntry?.mode ?? "100644");
      const patch = fileDiff(path, oldContent, newContent, oldMode, newMode);
      if (patch) {
        patches.push(patch);
        files.push(path);
      }
    }
  } else {
    const index = await readIndex(gitDir);
    const entries = indexMapOf(index);
    for (const entry of [...entries.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      if (!matches(entry.name)) continue;
      const full = join(repoDir, ...entry.name.split("/"));
      const oldContent = (await readObject(gitDir, entry.sha)).content;
      const oldMode = modeStringFromIndex(entry.mode);
      const info = await lstatOrNull(full);
      let newContent: Buffer | null = null;
      let newMode = oldMode;
      if (info && !info.isDirectory()) {
        const kind: "file" | "symlink" = info.isSymbolicLink() ? "symlink" : "file";
        const working = await readWorkingFile(full, kind);
        newContent = working.content;
        newMode = working.mode;
      }
      const patch = fileDiff(entry.name, oldContent, newContent, oldMode, newMode);
      if (patch) {
        patches.push(patch);
        files.push(entry.name);
      }
    }
  }
  let patch = patches.join("");
  const truncated = patch.length > options.maxChars;
  if (truncated) patch = patch.slice(0, options.maxChars);
  return { patch, truncated, files, staged };
}

/* ================================ show ================================ */

export async function builtinShow(
  repoDir: string,
  options: { ref?: string; path: string; maxChars: number },
): Promise<{ ref: string; path: string; sha: string; content: string; bytes: number; truncated: boolean }> {
  const gitDir = await ensureGitDir(repoDir);
  const ref = options.ref?.trim() || "HEAD";
  const commit = await resolveCommitish(gitDir, ref);
  const parsed = await readCommit(gitDir, commit);
  const flat = await readTreeFlat(gitDir, parsed.tree);
  const entry = flat.get(options.path);
  if (!entry) throw new Error(`在 ${ref} 中找不到文件：${options.path}`);
  const blob = (await readObject(gitDir, entry.sha)).content;
  if (looksBinary(blob)) throw new Error(`文件是二进制内容，无法以文本显示：${options.path}`);
  const text = blob.toString("utf8");
  const truncated = text.length > options.maxChars;
  return {
    ref,
    path: options.path,
    sha: entry.sha,
    content: truncated ? text.slice(0, options.maxChars) : text,
    bytes: blob.length,
    truncated,
  };
}

/* ================================ branch ================================ */

async function listLooseRefs(gitDir: string, prefix: string, out: string[], rel = ""): Promise<void> {
  const dir = rel ? join(gitDir, prefix, rel) : join(gitDir, prefix);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await listLooseRefs(gitDir, prefix, out, childRel);
    else if (entry.isFile()) out.push(childRel);
  }
}

async function branchExists(gitDir: string, name: string): Promise<string | null> {
  const loose = await readFileOrNull(safeRefPath(gitDir, `refs/heads/${name}`));
  if (loose) {
    const value = loose.toString("utf8").trim();
    if (isHex40(value)) return value.toLowerCase();
  }
  const packed = await readPackedRefs(gitDir);
  return packed.get(`refs/heads/${name}`) ?? null;
}

export async function builtinBranchList(repoDir: string): Promise<BranchListResult> {
  const gitDir = await ensureGitDir(repoDir);
  const head = await resolveHead(gitDir);
  const packed = await readPackedRefs(gitDir);
  const names = new Set<string>();
  const loose: string[] = [];
  await listLooseRefs(gitDir, "refs/heads", loose);
  for (const name of loose) names.add(name);
  for (const ref of packed.keys()) if (ref.startsWith("refs/heads/")) names.add(ref.slice("refs/heads/".length));
  const branches = [];
  for (const name of [...names].sort()) {
    const hash = (await branchExists(gitDir, name)) ?? null;
    branches.push({ name, hash, current: !head.detached && head.branch === name });
  }
  return { current: head.detached ? null : head.branch, detached: head.detached, branches };
}

async function isAncestor(gitDir: string, ancestor: string, descendant: string): Promise<boolean> {
  const queue = [descendant];
  const seen = new Set<string>();
  while (queue.length) {
    const current = queue.shift()!;
    if (current === ancestor) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    const commit = await readCommit(gitDir, current);
    for (const parent of commit.parents) queue.push(parent);
  }
  return false;
}

export async function builtinBranchMutate(repoDir: string, input: BranchMutation): Promise<Record<string, unknown>> {
  const gitDir = await ensureGitDir(repoDir);
  if (input.action === "create") {
    const name = validateBranchName(input.name, "分支名");
    if (await branchExists(gitDir, name)) throw new Error(`分支已存在：${name}`);
    let hash: string;
    if (input.startPoint && input.startPoint.trim()) {
      hash = await resolveCommitish(gitDir, validateRefArg(input.startPoint, "HEAD"));
    } else {
      const head = await resolveHead(gitDir);
      if (!head.hash) throw new Error("仓库还没有任何提交，无法创建分支");
      hash = head.hash;
    }
    await writeRef(gitDir, `refs/heads/${name}`, hash);
    return { action: "create", branch: name, hash };
  }
  if (input.action === "delete") {
    const name = validateBranchName(input.name, "分支名");
    const head = await resolveHead(gitDir);
    if (!head.detached && head.branch === name) throw new Error(`不能删除当前分支：${name}`);
    const hash = await branchExists(gitDir, name);
    if (!hash) throw new Error(`分支不存在：${name}`);
    if (!input.force) {
      const currentHash = head.hash;
      if (!currentHash || !(await isAncestor(gitDir, hash, currentHash))) {
        throw new Error(`分支 ${name} 尚未合并到当前分支，未删除；确认要删除请传 force=true`);
      }
    }
    await deleteRef(gitDir, `refs/heads/${name}`);
    return { action: "delete", branch: name, hash, deleted: true };
  }
  if (input.action === "rename") {
    const oldName = validateBranchName(input.name, "旧分支名");
    const newName = validateBranchName(input.newName, "新分支名");
    if (oldName === newName) throw new Error("新旧分支名相同");
    const hash = await branchExists(gitDir, oldName);
    if (!hash) throw new Error(`分支不存在：${oldName}`);
    if (await branchExists(gitDir, newName)) throw new Error(`目标分支已存在：${newName}`);
    const head = await resolveHead(gitDir);
    const isCurrent = !head.detached && head.branch === oldName;
    await writeRef(gitDir, `refs/heads/${newName}`, hash);
    await deleteRef(gitDir, `refs/heads/${oldName}`);
    if (isCurrent) await writeSymbolicHead(gitDir, newName);
    return { action: "rename", from: oldName, to: newName, hash, current: isCurrent };
  }
  throw new Error("不支持的分支操作");
}

/* ================================ switch ================================ */

export async function builtinSwitch(
  repoDir: string,
  options: { branch: string; create?: boolean },
): Promise<{ branch: string; previous: string | null; created: boolean; unchanged?: boolean; head?: string | null; changed: { added: number; modified: number; deleted: number } }> {
  const gitDir = await ensureGitDir(repoDir);
  const name = validateBranchName(options.branch, "分支名");
  const head = await resolveHead(gitDir);
  const previous = head.detached ? null : head.branch;
  if (options.create) {
    if (await branchExists(gitDir, name)) throw new Error(`分支已存在：${name}`);
    if (head.hash) await writeRef(gitDir, `refs/heads/${name}`, head.hash);
    await writeSymbolicHead(gitDir, name);
    return { branch: name, previous, created: true, head: head.hash ?? null, changed: { added: 0, modified: 0, deleted: 0 } };
  }
  const targetHash = await branchExists(gitDir, name);
  if (!targetHash) throw new Error(`分支不存在：${name}`);
  if (!head.detached && head.branch === name) {
    return { branch: name, previous, created: false, unchanged: true, head: targetHash, changed: { added: 0, modified: 0, deleted: 0 } };
  }
  const index = await readIndex(gitDir);
  const { flat: headFlat } = await loadHeadTree(gitDir);
  await ensureCleanForSwitch(gitDir, repoDir, index, headFlat);
  if (!head.hash) {
    // 从无提交切换到已有提交的分支：相当于无本地改动
  }
  const currentMap = indexMapOf(index);
  const targetCommit = await readCommit(gitDir, targetHash);
  const targetFlat = await readTreeFlat(gitDir, targetCommit.tree);

  const deletedPaths: string[] = [];
  for (const path of currentMap.keys()) if (!targetFlat.has(path)) deletedPaths.push(path);
  const writePaths: string[] = [];
  for (const [path, entry] of targetFlat) {
    const current = currentMap.get(path);
    if (!current || current.sha !== entry.sha || modeStringFromIndex(current.mode) !== entry.mode) writePaths.push(path);
    else {
      const full = join(repoDir, ...path.split("/"));
      if (!(await lstatOrNull(full))) writePaths.push(path);
    }
  }
  // 先检查未跟踪文件冲突，再写入
  for (const path of writePaths) {
    const full = join(repoDir, ...path.split("/"));
    const info = await lstatOrNull(full);
    if (info && !currentMap.has(path)) {
      throw new Error(`未跟踪文件会被覆盖，已取消切换：${path}；请先移走或提交该文件`);
    }
  }
  for (const path of deletedPaths) {
    const full = join(repoDir, ...path.split("/"));
    const info = await lstatOrNull(full);
    if (info?.isDirectory()) throw new Error(`目标路径是目录，无法切换：${path}`);
    await unlink(full).catch((error: any) => { if (error?.code !== "ENOENT") throw error; });
    await pruneEmptyParents(repoDir, full);
  }
  const nextEntries: IndexEntry[] = [];
  for (const [path, entry] of targetFlat) {
    const full = join(repoDir, ...path.split("/"));
    if (writePaths.includes(path)) {
      const blob = (await readObject(gitDir, entry.sha)).content;
      await writeWorkingEntry(repoDir, path, entry.mode, blob);
    }
    const info = await lstat(full);
    nextEntries.push(makeIndexEntry(path, entry.sha, indexModeFromString(entry.mode), {
      ctimeMs: info.ctimeMs,
      mtimeMs: info.mtimeMs,
      dev: info.dev,
      ino: info.ino,
      size: info.size,
    }));
  }
  await writeIndex(gitDir, nextEntries);
  await writeSymbolicHead(gitDir, name);
  let added = 0, modified = 0, deleted = 0;
  for (const path of targetFlat.keys()) {
    if (!currentMap.has(path)) added += 1;
    else if (writePaths.includes(path)) modified += 1;
  }
  deleted = deletedPaths.length;
  return { branch: name, previous, created: false, head: targetHash, changed: { added, modified, deleted } };
}

/* ================================ remote（仅本地配置） ================================ */

function remoteBlockRegex(name: string): RegExp {
  return new RegExp(`^\\[remote\\s+"${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\]\\s*$`);
}

export async function builtinRemotes(gitDir: string): Promise<Array<{ name: string; url: string }>> {
  const raw = await readFileOrNull(join(gitDir, "config"));
  if (!raw) return [];
  const lines = raw.toString("utf8").split(/\r?\n/);
  const remotes: Array<{ name: string; url: string }> = [];
  let current: { name: string; url: string } | null = null;
  for (const line of lines) {
    const section = /^\[remote\s+"([^"]+)"\]\s*$/.exec(line.trim());
    if (section) {
      if (current) remotes.push(current);
      current = { name: section[1], url: "" };
      continue;
    }
    if (line.trim().startsWith("[")) {
      if (current) remotes.push(current);
      current = null;
      continue;
    }
    if (current) {
      const kv = /^\s*url\s*=\s*(.+?)\s*$/.exec(line);
      if (kv) current.url = kv[1];
    }
  }
  if (current) remotes.push(current);
  return remotes;
}

export async function builtinRemoteMutate(
  repoDir: string,
  input: { action: "list" | "add" | "remove"; name?: string; url?: string },
): Promise<{ action: string; remotes: Array<{ name: string; url: string }>; name?: string; url?: string }> {
  const gitDir = await ensureGitDir(repoDir);
  if (input.action === "list") {
    return { action: "list", remotes: await builtinRemotes(gitDir) };
  }
  const configPath = join(gitDir, "config");
  const existingRaw = await readFileOrNull(configPath);
  const text = existingRaw ? existingRaw.toString("utf8") : "";
  if (input.action === "add") {
    const name = validateRemoteName(input.name);
    const url = validateRemoteUrl(input.url);
    const remotes = await builtinRemotes(gitDir);
    if (remotes.some((remote) => remote.name === name)) throw new Error(`remote 已存在：${name}`);
    const prefix = text && !text.endsWith("\n") ? "\n" : "";
    const addition = `${prefix}[remote "${name}"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/${name}/*\n`;
    await writeFile(configPath, text + addition, "utf8");
    return { action: "add", name, url, remotes: await builtinRemotes(gitDir) };
  }
  if (input.action === "remove") {
    const name = validateRemoteName(input.name);
    const lines = text.split(/\r?\n/);
    const matcher = remoteBlockRegex(name);
    const kept: string[] = [];
    let inside = false;
    let removed = false;
    for (const line of lines) {
      if (matcher.test(line.trim())) {
        inside = true;
        removed = true;
        continue;
      }
      if (inside && line.trim().startsWith("[")) inside = false;
      if (!inside) kept.push(line);
    }
    if (!removed) throw new Error(`remote 不存在：${name}`);
    await writeFile(configPath, kept.join("\n"), "utf8");
    return { action: "remove", name, remotes: await builtinRemotes(gitDir) };
  }
  throw new Error("不支持的 remote 操作");
}
