/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/**
 * 外部工具清单与解析（由「工具管理」子插件下载管理，不预置进插件包）：
 * - 固定平台/架构、固定版本、固定 HTTPS 来源与 SHA-256；
 * - 安装位置固定在插件自己的 data 目录下（sub/toolbox/data/tools），随 data 保留/迁移；
 * - 父插件「读/听」与 git 子插件通过这里的同步只读函数找到已校验安装的工具；
 *   ffmpeg/git 的下载、解压、校验、删除只发生在「工具管理」子插件页面中。
 */
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const TOOL_IDS = ["ffmpeg", "git"] as const;
export type ToolId = (typeof TOOL_IDS)[number];
export const TOOL_LABELS: Record<ToolId, string> = {
  ffmpeg: "FFmpeg（视频抽帧 / 转码）",
  git: "Git（本机 Git 后端）",
};

export const MANAGED_TOOLS_ROOT = resolve(fileURLToPath(new URL("../sub/toolbox/data/tools/", import.meta.url)));
export const TOOL_RECORD_NAME = ".install.json";
export const TOOL_RECORD_SCHEMA = 1;
export const TOOL_SOURCES_FILE = ".sources.json";
export const TOOL_SOURCES_SCHEMA = 1;

export type ToolSourceMode = "download" | "local";
export type ToolSourceSetting = {
  mode: ToolSourceMode;
  /** 自定义下载 URL；为空时使用当前平台固定清单的预置 URL。 */
  downloadUrl?: string;
  /** 本地可执行文件路径；mode=local 时生效。 */
  localPath?: string;
  updatedAt?: string;
};
export type ToolSourcesDocument = { schema: number; tools: Partial<Record<ToolId, ToolSourceSetting>> };

function cleanSourcePath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > 1000 || /[\x00-\x1f\x7f]/.test(text)) return undefined;
  return text;
}

function cleanSourceUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim();
  if (!raw || raw.length > 2000) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

export function toolSourcesPath(root = MANAGED_TOOLS_ROOT): string {
  return join(resolve(root), TOOL_SOURCES_FILE);
}

/** 同步读取「工具来源选择」（下载 URL / 本地路径）；文件缺失或异常时返回空表，不阻断工具解析。 */
export function readToolSources(root = MANAGED_TOOLS_ROOT): ToolSourcesDocument {
  const empty: ToolSourcesDocument = { schema: TOOL_SOURCES_SCHEMA, tools: {} };
  let raw: any;
  try {
    const stat = lstatSync(toolSourcesPath(root));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) return empty;
    raw = JSON.parse(readFileSync(toolSourcesPath(root), "utf8"));
  } catch {
    return empty;
  }
  if (!raw || typeof raw !== "object" || raw.schema !== TOOL_SOURCES_SCHEMA || !raw.tools || typeof raw.tools !== "object") return empty;
  const tools: Partial<Record<ToolId, ToolSourceSetting>> = {};
  for (const id of TOOL_IDS) {
    const item = raw.tools[id];
    if (!item || typeof item !== "object") continue;
    const mode: ToolSourceMode = item.mode === "local" ? "local" : "download";
    const localPath = cleanSourcePath(item.localPath);
    const downloadUrl = cleanSourceUrl(item.downloadUrl);
    if (mode === "local" && !localPath) continue;
    tools[id] = {
      mode,
      ...(downloadUrl ? { downloadUrl } : {}),
      ...(localPath ? { localPath } : {}),
      ...(typeof item.updatedAt === "string" ? { updatedAt: item.updatedAt } : {}),
    };
  }
  return { schema: TOOL_SOURCES_SCHEMA, tools };
}

export function toolSourceFor(toolId: ToolId, options: InspectOptions = {}): ToolSourceSetting | null {
  return readToolSources(options.root ?? MANAGED_TOOLS_ROOT).tools[toolId] ?? null;
}

/* ================================ 自定义工具（上传 / URL） ================================ */

export const CUSTOM_TOOL_RECORD_SCHEMA = 2;
export const CUSTOM_TOOLS_DIRNAME = "custom";
export const CUSTOM_TOOL_MAX_BYTES = 512 * 1024 * 1024;
export const CUSTOM_TOOL_MAX_EXPANDED_BYTES = 1024 * 1024 * 1024;
export const CUSTOM_TOOL_MAX_FILES = 4000;
export const CUSTOM_TOOL_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export type CustomToolArchive = "raw" | "zip" | "gzip";
export type CustomToolSource = { type: "upload" | "url"; url?: string; filename?: string };
export type CustomToolExecutableRecord = { file: string; bytes: number; sha256: string };
export type CustomToolInstallRecord = {
  schema: number;
  kind: "custom";
  id: string;
  name: string;
  version: string;
  platform: string;
  arch: string;
  installedAt: string;
  source: CustomToolSource;
  archive: CustomToolArchive;
  executable: string;
  executables: Record<string, CustomToolExecutableRecord>;
  sha256: string;
  downloadBytes?: number;
  files: number;
  totalBytes: number;
  license?: string;
  notes?: string[];
};

export type InstalledCustomTool = {
  id: string;
  name: string;
  version: string;
  platform: string;
  arch: string;
  dir: string;
  installedAt: string;
  record: CustomToolInstallRecord;
  executables: Record<string, { path: string; file: string; bytes: number; sha256: string }>;
  executable: { path: string; file: string; bytes: number; sha256: string };
};

export function isCustomToolId(value: unknown): value is string {
  return typeof value === "string" && CUSTOM_TOOL_ID_PATTERN.test(value) && value !== "custom";
}

/** 自定义 ffmpeg/git 作为内置工具的备用版本；其它自定义工具统一键名 tool。 */
export function customExecutableKey(toolId: string): string {
  return toolId === "ffmpeg" || toolId === "git" ? toolId : "tool";
}

function safeVersionPart(version: string): string {
  return version.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function customToolInstallDir(toolId: string, version: string, platform: string, arch: string, root = MANAGED_TOOLS_ROOT): string {
  if (!isCustomToolId(toolId)) throw new Error("自定义工具 ID 无效。");
  const safeVersion = safeVersionPart(version);
  return join(resolve(root), CUSTOM_TOOLS_DIRNAME, toolId, `${safeVersion}-${platform}-${arch}`);
}

function validateCustomRecord(dir: string, dirId: string, platform: string, arch: string): InstalledCustomTool | null {
  let record: any;
  try {
    const stat = lstatSync(join(dir, TOOL_RECORD_NAME));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return null;
    record = JSON.parse(readFileSync(join(dir, TOOL_RECORD_NAME), "utf8"));
  } catch {
    return null;
  }
  if (!record || typeof record !== "object" || record.schema !== CUSTOM_TOOL_RECORD_SCHEMA || record.kind !== "custom"
    || record.id !== dirId || !isCustomToolId(record.id) || typeof record.name !== "string" || !record.name.trim()
    || typeof record.version !== "string" || !record.version.trim()
    || record.platform !== platform || record.arch !== arch
    || typeof record.installedAt !== "string" || typeof record.executable !== "string"
    || typeof record.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(record.sha256)
    || !record.executables || typeof record.executables !== "object" || Array.isArray(record.executables)) return null;
  const key = customExecutableKey(dirId);
  const executables: InstalledCustomTool["executables"] = {};
  for (const [name, spec] of Object.entries(record.executables as Record<string, any>)) {
    if (!/^[a-z0-9_-]{1,20}$/i.test(name) || !spec || typeof spec !== "object" || typeof spec.file !== "string"
      || typeof spec.bytes !== "number" || typeof spec.sha256 !== "string") return null;
    const full = insideDir(dir, spec.file);
    if (!full) return null;
    try {
      const stat = lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== spec.bytes) return null;
    } catch {
      return null;
    }
    executables[name] = { path: full, file: spec.file, bytes: spec.bytes, sha256: spec.sha256 };
  }
  const primary = executables[key] ?? executables.tool;
  if (!primary) return null;
  return {
    id: dirId,
    name: record.name.trim(),
    version: record.version.trim(),
    platform: record.platform,
    arch: record.arch,
    dir,
    installedAt: record.installedAt,
    record: record as CustomToolInstallRecord,
    executables,
    executable: primary,
  };
}

/** 同步扫描已安装的自定义工具（当前平台/架构，同 id 取最新安装）。 */
export function scanInstalledCustomTools(options: InspectOptions = {}): InstalledCustomTool[] {
  const root = resolve(options.root ?? MANAGED_TOOLS_ROOT);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const base = join(root, CUSTOM_TOOLS_DIRNAME);
  let ids: any[];
  try {
    ids = readdirSync(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const best = new Map<string, InstalledCustomTool>();
  for (const idDir of ids) {
    if (!idDir.isDirectory() || idDir.isSymbolicLink() || !isCustomToolId(idDir.name)) continue;
    const idPath = join(base, idDir.name);
    let versions: any[];
    try {
      versions = readdirSync(idPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const versionDir of versions) {
      if (!versionDir.isDirectory() || versionDir.isSymbolicLink()) continue;
      const installed = validateCustomRecord(join(idPath, versionDir.name), idDir.name, platform, arch);
      if (!installed) continue;
      const prev = best.get(installed.id);
      if (!prev || installed.installedAt > prev.installedAt) best.set(installed.id, installed);
    }
  }
  return [...best.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function inspectCustomTool(toolId: string, options: InspectOptions = {}): InstalledCustomTool | null {
  if (!isCustomToolId(toolId)) return null;
  return scanInstalledCustomTools(options).find((item) => item.id === toolId) ?? null;
}

export type ZipExtractEntry = {
  /** ZIP 内的完整成员路径（POSIX 风格，必须与中央目录中的文件名完全一致）。 */
  member: string;
  /** 解压到安装目录后的相对文件名（POSIX 风格，不允许路径穿越）。 */
  as: string;
  bytes?: number;
  sha256?: string;
};

export type ToolArtifact =
  | {
      kind: "zip";
      url: string;
      sha256: string;
      /** 可选：精确的压缩包字节数；未提供时只校验 maxBytes 上限。 */
      bytes?: number;
      maxBytes: number;
      maxExpandedBytes: number;
      maxFiles: number;
      /** `all` 解压全部成员（保持相对路径）；数组时只提取列出的成员。 */
      extract: "all" | ZipExtractEntry[];
    }
  | {
      kind: "gzip-file";
      url: string;
      sha256: string;
      bytes?: number;
      maxBytes: number;
      /** 解压后的相对文件名。 */
      file: string;
      expectedBytes?: number;
      expectedSha256?: string;
    }
  | {
      kind: "raw-file";
      url: string;
      sha256: string;
      bytes?: number;
      maxBytes: number;
      file: string;
    }
  | {
      kind: "tar-gzip";
      url: string;
      sha256: string;
      bytes?: number;
      maxBytes: number;
      maxExpandedBytes: number;
      maxFiles: number;
      /** 只支持全量安全解压（普通文件 / 目录 / 指向归档内部的相对符号链接）。 */
      extract: "all";
    };

export type ToolExecutableSpec = { file: string; bytes?: number; sha256?: string };

export type ToolManifest = {
  id: ToolId;
  name: string;
  version: string;
  platform: string;
  arch: string;
  license: string;
  source: string;
  homepage?: string;
  notes?: string[];
  artifacts: ToolArtifact[];
  executables: Record<string, ToolExecutableSpec>;
  verify?: { args: string[]; pattern: string; timeoutMs?: number };
};

const FFMPEG_WIN32_X64: ToolManifest = {
  id: "ffmpeg",
  name: "FFmpeg",
  version: "9.0.2",
  platform: "win32",
  arch: "x64",
  license: "GPL-3.0-or-later",
  source: "https://www.gyan.dev/ffmpeg/builds/",
  homepage: "https://ffmpeg.org/",
  notes: ["来自 gyan.dev 的 essentials build（win64-x64）；插件首次使用时不会自动下载，需在「工具管理」页面点击安装。"],
  artifacts: [
    {
      kind: "zip",
      url: "https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.0.2-essentials_build.zip",
      sha256: "60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba",
      maxBytes: 256 * 1024 * 1024,
      maxExpandedBytes: 512 * 1024 * 1024,
      maxFiles: 200,
      extract: [
        { member: "ffmpeg-9.0.2-essentials_build/bin/ffmpeg.exe", as: "ffmpeg.exe", bytes: 105423872, sha256: "3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec" },
        { member: "ffmpeg-9.0.2-essentials_build/bin/ffprobe.exe", as: "ffprobe.exe", bytes: 105221120, sha256: "f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52" },
        { member: "ffmpeg-9.0.2-essentials_build/LICENSE", as: "LICENSE", bytes: 35147, sha256: "8ceb4b9ee5adedde47b31e975c1d90c73ad27b6b165a1dcd80c7c545eb65b903" },
        { member: "ffmpeg-9.0.2-essentials_build/README.txt", as: "README.txt", bytes: 41577, sha256: "0342de6bb39dd421cbec2c00d89ad274b640d75d3f2cab09ffd647ce2d8f949" },
      ],
    },
  ],
  executables: {
    ffmpeg: { file: "ffmpeg.exe", bytes: 105423872, sha256: "3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec" },
    ffprobe: { file: "ffprobe.exe", bytes: 105221120, sha256: "f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52" },
  },
  verify: { args: ["-version"], pattern: "^ffmpeg version 9\\.0\\.2" },
};

const FFMPEG_LINUX_X64: ToolManifest = {
  id: "ffmpeg",
  name: "FFmpeg",
  version: "6.0",
  platform: "linux",
  arch: "x64",
  license: "GPL-3.0-or-later",
  source: "https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.0",
  homepage: "https://ffmpeg.org/",
  notes: ["来自 ffmpeg-static b6.0 的 linux-x64 静态二进制（gzip 压缩）；插件不预置，需在「工具管理」页面点击安装。"],
  artifacts: [
    {
      kind: "gzip-file",
      url: "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-x64.gz",
      sha256: "17c1ae10b52ac499180679fe6ba77e17642390c4eedb0f1e3b0ac045da55128f",
      bytes: 28928723,
      maxBytes: 40 * 1024 * 1024,
      file: "ffmpeg",
      expectedBytes: 78683840,
      expectedSha256: "ed652b2f32e0851d1946894fb8333f5b677c1b2ce6b9d187910a67f8b99da028",
    },
    {
      kind: "gzip-file",
      url: "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffprobe-linux-x64.gz",
      sha256: "88ca6818d82a70e87de2bb6166026ad411528c72eda0e4e11ed25d185116ee17",
      bytes: 28861806,
      maxBytes: 40 * 1024 * 1024,
      file: "ffprobe",
      expectedBytes: 78557440,
      expectedSha256: "a339171d90f7482b2db02234e261b9e00d51526391f87fa633d5da7b98a28cf4",
    },
  ],
  executables: {
    ffmpeg: { file: "ffmpeg", bytes: 78683840, sha256: "ed652b2f32e0851d1946894fb8333f5b677c1b2ce6b9d187910a67f8b99da028" },
    ffprobe: { file: "ffprobe", bytes: 78557440, sha256: "a339171d90f7482b2db02234e261b9e00d51526391f87fa633d5da7b98a28cf4" },
  },
  verify: { args: ["-version"], pattern: "^ffmpeg version 6\\.0" },
};

const GIT_WIN32_X64: ToolManifest = {
  id: "git",
  name: "Git (MinGit)",
  version: "2.48.1.windows.1",
  platform: "win32",
  arch: "x64",
  license: "GPL-2.0-only",
  source: "https://github.com/git-for-windows/git/releases/tag/v2.48.1.windows.1",
  homepage: "https://gitforwindows.org/",
  notes: ["来自 Git for Windows 官方发布的 MinGit 便携包（win64-x64）；不随插件预置，需在「工具管理」页面点击安装。"],
  artifacts: [
    {
      kind: "zip",
      url: "https://github.com/git-for-windows/git/releases/download/v2.48.1.windows.1/MinGit-2.48.1-64-bit.zip",
      sha256: "11e8f462726827acccc7ecdad541f2544cbe5506d70fef4fa1ffac7c16288709",
      bytes: 47453267,
      maxBytes: 47453267,
      maxExpandedBytes: 256 * 1024 * 1024,
      maxFiles: 2000,
      extract: "all",
    },
  ],
  executables: { git: { file: "cmd/git.exe", bytes: 46472 } },
  verify: { args: ["--version"], pattern: "^git version 2\\.48\\.1" },
};

const GIT_LINUX_X64: ToolManifest = {
  id: "git",
  name: "Git（Linux 静态版）",
  version: "2.56.1",
  platform: "linux",
  arch: "x64",
  license: "GPL-2.0-only",
  source: "https://github.com/0ploy/zdev-static-tools/releases/tag/git-2.56.1-4",
  homepage: "https://git-scm.com/",
  notes: ["来自 zdev-static-tools 的 linux-amd64 musl 静态构建（客户端版，含 HTTPS 支持与模板）；解压为 bin/git + libexec/git-core + share，不随插件预置，需在「工具管理」页面点击安装。"],
  artifacts: [
    {
      kind: "tar-gzip",
      url: "https://github.com/0ploy/zdev-static-tools/releases/download/git-2.56.1-4/git-linux-amd64.tar.gz",
      sha256: "c784ec9a09dc9814ac2eb0441265604788674c14c8e37a4f9c6ee4d22e75880e",
      bytes: 7334933,
      maxBytes: 16 * 1024 * 1024,
      maxExpandedBytes: 64 * 1024 * 1024,
      maxFiles: 400,
      extract: "all",
    },
  ],
  executables: {
    git: { file: "bin/git", bytes: 4742368, sha256: "d45c058dea280661de8d6824bf837364a94c4b807447b01a0c80199c1e0f1df3" },
  },
  verify: { args: ["--version"], pattern: "^git version 2\\.56\\.1" },
};

const GIT_LINUX_ARM64: ToolManifest = {
  id: "git",
  name: "Git（Linux 静态版）",
  version: "2.56.1",
  platform: "linux",
  arch: "arm64",
  license: "GPL-2.0-only",
  source: "https://github.com/0ploy/zdev-static-tools/releases/tag/git-2.56.1-4",
  homepage: "https://git-scm.com/",
  notes: ["来自 zdev-static-tools 的 linux-arm64 musl 静态构建（客户端版，含 HTTPS 支持与模板）；解压为 bin/git + libexec/git-core + share，不随插件预置，需在「工具管理」页面点击安装。"],
  artifacts: [
    {
      kind: "tar-gzip",
      url: "https://github.com/0ploy/zdev-static-tools/releases/download/git-2.56.1-4/git-linux-arm64.tar.gz",
      sha256: "e92f4b172ac540bfbe417792279522ea6c2b42b779f4e116a8f9af7d7b69b4f5",
      bytes: 7083957,
      maxBytes: 16 * 1024 * 1024,
      maxExpandedBytes: 64 * 1024 * 1024,
      maxFiles: 400,
      extract: "all",
    },
  ],
  executables: {
    git: { file: "bin/git", bytes: 4471000, sha256: "57b0b620ef71a560a64e84af8817e9cc0c85b310b9e9c702517fefeff5729ec2" },
  },
  verify: { args: ["--version"], pattern: "^git version 2\\.56\\.1" },
};

export const TOOL_MANIFESTS: ToolManifest[] = [FFMPEG_WIN32_X64, FFMPEG_LINUX_X64, GIT_WIN32_X64, GIT_LINUX_X64, GIT_LINUX_ARM64];

export function platformKey(platform: string = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`;
}

export function manifestFor(toolId: ToolId, platform: string = process.platform, arch: string = process.arch): ToolManifest | null {
  return TOOL_MANIFESTS.find((manifest) => manifest.id === toolId && manifest.platform === platform && manifest.arch === arch) ?? null;
}

export function supportedPlatforms(toolId: ToolId): string[] {
  return TOOL_MANIFESTS.filter((manifest) => manifest.id === toolId).map((manifest) => `${manifest.platform}-${manifest.arch}`);
}

export function manifestDownloadBytes(manifest: ToolManifest): number {
  let total = 0;
  for (const artifact of manifest.artifacts) total += artifact.bytes ?? 0;
  return total;
}

export function toolInstallDir(manifest: ToolManifest, root = MANAGED_TOOLS_ROOT): string {
  const safeVersion = manifest.version.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(resolve(root), manifest.id, `${safeVersion}-${manifest.platform}-${manifest.arch}`);
}

export type ToolInstallRecord = {
  schema: number;
  id: ToolId;
  version: string;
  platform: string;
  arch: string;
  installedAt: string;
  artifacts: Array<{ url: string; sha256: string; bytes: number }>;
  executables: Record<string, { file: string; bytes: number }>;
  files: number;
  totalBytes: number;
};

export type InstalledTool = {
  tool: ToolId;
  manifest: ToolManifest;
  dir: string;
  version: string;
  installedAt: string;
  record: ToolInstallRecord;
  executables: Record<string, { path: string; file: string; bytes: number }>;
};

export type InspectOptions = {
  root?: string;
  platform?: string;
  arch?: string;
  /** 指定清单（测试用）；传 null 表示强制视为无清单。 */
  manifest?: ToolManifest | null;
};

function manifestForOptions(toolId: ToolId, options: InspectOptions): ToolManifest | null {
  if (Object.prototype.hasOwnProperty.call(options, "manifest")) return options.manifest ?? null;
  return manifestFor(toolId, options.platform ?? process.platform, options.arch ?? process.arch);
}

function insideDir(dir: string, relFile: string): string | null {
  if (!relFile || relFile.includes("\0") || relFile.startsWith("/") || relFile.includes("\\") || /^[A-Za-z]:/.test(relFile)) return null;
  const parts = relFile.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  const full = resolve(dir, ...parts);
  const base = resolve(dir);
  if (full !== base && !full.startsWith(base + sep)) return null;
  return full;
}

/** 同步检查某工具在当前平台（或指定清单/根目录）下的安装状态；任何记录或文件异常都按未安装处理。 */
export function inspectManagedTool(toolId: ToolId, options: InspectOptions = {}): InstalledTool | null {
  const root = options.root ?? MANAGED_TOOLS_ROOT;
  const manifest = manifestForOptions(toolId, options);
  if (!manifest || manifest.id !== toolId) return null;
  const dir = toolInstallDir(manifest, root);
  let record: any;
  try {
    const stat = lstatSync(join(dir, TOOL_RECORD_NAME));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) return null;
    record = JSON.parse(readFileSync(join(dir, TOOL_RECORD_NAME), "utf8"));
  } catch {
    return null;
  }
  if (!record || typeof record !== "object" || record.schema !== TOOL_RECORD_SCHEMA || record.id !== toolId
    || record.version !== manifest.version || record.platform !== manifest.platform || record.arch !== manifest.arch
    || typeof record.installedAt !== "string" || !record.executables || typeof record.executables !== "object") return null;
  const executables: Record<string, { path: string; file: string; bytes: number }> = {};
  for (const [name, spec] of Object.entries(manifest.executables)) {
    const recorded = record.executables[name];
    if (!recorded || recorded.file !== spec.file || typeof recorded.bytes !== "number") return null;
    if (spec.bytes !== undefined && recorded.bytes !== spec.bytes) return null;
    const full = insideDir(dir, spec.file);
    if (!full) return null;
    try {
      const stat = lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== recorded.bytes) return null;
    } catch {
      return null;
    }
    executables[name] = { path: full, file: spec.file, bytes: recorded.bytes };
  }
  return { tool: toolId, manifest, dir, version: manifest.version, installedAt: record.installedAt, record: record as ToolInstallRecord, executables };
}

export type ManagedFfmpeg = InstalledTool & { ffmpegPath: string; ffprobePath?: string };

export function managedFfmpeg(options: InspectOptions = {}): ManagedFfmpeg | null {
  const installed = inspectManagedTool("ffmpeg", options);
  if (!installed) return null;
  const ffmpeg = installed.executables.ffmpeg;
  if (!ffmpeg) return null;
  return { ...installed, ffmpegPath: ffmpeg.path, ...(installed.executables.ffprobe ? { ffprobePath: installed.executables.ffprobe.path } : {}) };
}

export type ManagedGit = InstalledTool & { gitPath: string };

export function managedGit(options: InspectOptions = {}): ManagedGit | null {
  const installed = inspectManagedTool("git", options);
  if (!installed) return null;
  const git = installed.executables.git;
  if (!git) return null;
  return { ...installed, gitPath: git.path };
}

export type ResolvedExecutable = {
  path: string;
  /** override：设置页填写的自定义路径；local：工具管理选择的本地路径；managed：工具管理下载安装；system：沿用配置值/PATH 命令名（如 ffmpeg、git）。 */
  source: "override" | "local" | "managed" | "system";
  version?: string;
};

/**
 * 解析 ffmpeg 可执行文件：
 * 1. ffmpegPath 为非空且不是 "ffmpeg" 的自定义值 → 直接使用（用户显式覆盖）；
 * 2. 已由「工具管理」安装并校验 → 优先使用管理的 ffmpeg；
 * 3. 否则回退到配置值（默认 "ffmpeg" / 空则 "ffmpeg"），由系统 PATH 解析。
 */
export function resolveFfmpegExecutable(configured: unknown, options: InspectOptions = {}): ResolvedExecutable {
  const raw = typeof configured === "string" ? configured.trim() : "";
  if (raw && raw !== "ffmpeg") return { path: raw, source: "override" };
  // 工具管理里用户显式选择的本地路径（不下载，直接调用本机/容器内二进制）。
  const source = toolSourceFor("ffmpeg", options);
  if (source?.mode === "local" && source.localPath) return { path: source.localPath, source: "local" };
  // 用户通过「工具管理」上传/URL/自定义下载安装的 ffmpeg 优先于固定清单版本。
  const custom = inspectCustomTool("ffmpeg", options);
  if (custom) return { path: (custom.executables.ffmpeg ?? custom.executable).path, source: "managed", version: custom.version };
  const managed = managedFfmpeg(options);
  if (managed) return { path: managed.ffmpegPath, source: "managed", version: managed.version };
  return { path: raw || "ffmpeg", source: "system" };
}

/**
 * 解析 git 可执行文件：自定义路径（非 "git"）→ 直接使用；已安装的「工具管理」Git → 优先使用；否则回退 PATH 的 `git`。
 */
export function resolveGitExecutable(configured: unknown, options: InspectOptions = {}): ResolvedExecutable {
  const raw = typeof configured === "string" ? configured.trim() : "";
  if (raw && raw !== "git") return { path: raw, source: "override" };
  // 工具管理里用户显式选择的本地路径优先于下载安装版本。
  const source = toolSourceFor("git", options);
  if (source?.mode === "local" && source.localPath) return { path: source.localPath, source: "local" };
  // 自定义下载安装的 git 优先于固定清单版本；没有自定义时再回退固定清单/PATH。
  const custom = inspectCustomTool("git", options);
  if (custom) return { path: (custom.executables.git ?? custom.executable).path, source: "managed", version: custom.version };
  const managed = managedGit(options);
  if (managed) return { path: managed.gitPath, source: "managed", version: managed.version };
  return { path: raw || "git", source: "system" };
}

/** 给模型/状态接口看的公开摘要（不含本机绝对路径）。 */
export function publicToolStatus(toolId: ToolId, options: InspectOptions = {}) {
  const manifest = manifestForOptions(toolId, options);
  const installed = inspectManagedTool(toolId, options);
  return {
    id: toolId,
    name: TOOL_LABELS[toolId],
    supported: Boolean(manifest),
    platform: platformKey(options.platform ?? process.platform, options.arch ?? process.arch),
    ...(manifest ? {
      version: manifest.version,
      license: manifest.license,
      source: manifest.source,
      downloadBytes: manifestDownloadBytes(manifest),
      executables: Object.keys(manifest.executables),
    } : {
      supportedPlatforms: supportedPlatforms(toolId),
    }),
    installed: Boolean(installed),
    ...(installed ? { installedVersion: installed.version, installedAt: installed.installedAt } : {}),
  };
}
