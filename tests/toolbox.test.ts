/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import {
  inspectManagedTool,
  managedFfmpeg,
  managedGit,
  manifestDownloadBytes,
  manifestFor,
  platformKey,
  publicToolStatus,
  resolveFfmpegExecutable,
  resolveGitExecutable,
  supportedPlatforms,
  TOOL_IDS,
  TOOL_LABELS,
  TOOL_MANIFESTS,
  toolInstallDir,
  type ToolManifest,
  type ZipExtractEntry,
} from "../shared/toolbox.ts";
import { ToolboxError, ToolboxManager, crc32 } from "../sub/toolbox/toolbox.ts";

function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** 生成标准 ZIP（deflate method 8 / store method 0，含中央目录与 EOCD），供上传/解压测试。 */
export function makeZip(files: Record<string, string | Buffer | null>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const isDir = name.endsWith("/") || value === null;
    const data = isDir ? Buffer.alloc(0) : Buffer.from(value as any);
    const method = isDir ? 0 : 8;
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const crc = isDir ? 0 : crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(isDir ? 0x10 : 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function zipResponse(bytes: Buffer): Response {
  return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-length": String(bytes.length) } });
}

function fakeZipFetch(zip: Buffer, calls?: string[]): typeof fetch {
  return (async (url: any) => {
    calls?.push(String(url));
    return zipResponse(zip);
  }) as any;
}

function selectiveManifest(files: Record<string, string>, entries: ZipExtractEntry[], options: Partial<ToolManifest> = {}): ToolManifest {
  const buf = makeZip(files);
  const data: Record<string, Buffer> = Object.fromEntries(Object.entries(files).map(([name, value]) => [name, Buffer.from(value)]));
  return {
    id: "ffmpeg",
    name: "Fake FFmpeg",
    version: "1.2.3",
    platform: "test",
    arch: "x64",
    license: "MIT",
    source: "https://example.test/fake.zip",
    artifacts: [{
      kind: "zip",
      url: "https://example.test/fake.zip",
      sha256: sha256(buf),
      bytes: buf.length,
      maxBytes: 1024 * 1024,
      maxExpandedBytes: 1024 * 1024,
      maxFiles: 50,
      extract: entries.map((entry) => ({ ...entry, bytes: data[entry.member]?.length, sha256: sha256(data[entry.member] ?? Buffer.alloc(0)) })),
    }],
    executables: Object.fromEntries(entries.map((entry) => [entry.as.replace(/^.*\//, ""), { file: entry.as, bytes: data[entry.member]?.length, sha256: sha256(data[entry.member] ?? Buffer.alloc(0)) }])),
    ...options,
  };
}

async function withTemp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "omni-toolbox-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/* ================================ 固定清单 ================================ */

test("固定清单：FFmpeg（win32-x64 / linux-x64）与 Git（win32-x64）均已固定版本、HTTPS 来源与 SHA-256", () => {
  assert.deepEqual([...TOOL_IDS], ["ffmpeg", "git"]);
  assert.equal(TOOL_LABELS.ffmpeg, "FFmpeg（视频抽帧 / 转码）");
  assert.equal(TOOL_LABELS.git, "Git（本机 Git 后端）");
  assert.equal(platformKey("linux", "x64"), "linux-x64");
  assert.equal(platformKey("win32", "arm64"), "win32-arm64");

  const winFfmpeg = manifestFor("ffmpeg", "win32", "x64");
  assert.ok(winFfmpeg);
  assert.equal(winFfmpeg?.version, "9.0.2");
  assert.equal(winFfmpeg?.id, "ffmpeg");
  const zipArtifact = winFfmpeg!.artifacts[0];
  assert.equal(zipArtifact.kind, "zip");
  assert.match(zipArtifact.sha256, /^[0-9a-f]{64}$/);
  assert.match(zipArtifact.url, /^https:\/\//);
  assert.deepEqual(Object.keys(winFfmpeg!.executables).sort(), ["ffmpeg", "ffprobe"]);

  const linuxFfmpeg = manifestFor("ffmpeg", "linux", "x64");
  assert.ok(linuxFfmpeg);
  assert.equal(linuxFfmpeg?.version, "6.0");
  assert.equal(linuxFfmpeg!.artifacts.length, 2);
  for (const artifact of linuxFfmpeg!.artifacts) {
    assert.equal(artifact.kind, "gzip-file");
    assert.match(artifact.sha256, /^[0-9a-f]{64}$/);
    assert.match(artifact.url, /^https:\/\//);
    assert.ok((artifact.bytes ?? 0) > 0);
  }
  assert.deepEqual(Object.keys(linuxFfmpeg!.executables).sort(), ["ffmpeg", "ffprobe"]);
});

test("固定清单：Git 仅 win32-x64 提供固定 MinGit 下载；其他平台提示支持列表", () => {
  const gitWin = manifestFor("git", "win32", "x64");
  assert.ok(gitWin);
  assert.equal(gitWin?.version, "2.48.1.windows.1");
  assert.equal(gitWin?.artifacts[0].kind, "zip");
  assert.equal(gitWin?.artifacts[0].extract, "all");
  assert.match(gitWin!.artifacts[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(gitWin!.artifacts[0].bytes, 47453267);
  assert.equal(gitWin?.executables.git.file, "cmd/git.exe");
  assert.equal(gitWin?.executables.git.bytes, 46472);
  assert.equal(manifestFor("git", "linux", "x64"), null);
  assert.deepEqual(supportedPlatforms("git"), ["win32-x64"]);
  assert.deepEqual(supportedPlatforms("ffmpeg").sort(), ["linux-x64", "win32-x64"]);
  for (const manifest of TOOL_MANIFESTS) {
    assert.ok(manifestDownloadBytes(manifest) > 0 || manifest.artifacts.every((artifact) => artifact.bytes === undefined));
    assert.match(manifest.source, /^https:\/\//);
  }
  assert.match(toolInstallDir(gitWin!).replace(/\\/g, "/"), /\/git\/2\.48\.1\.windows\.1-win32-x64$/);
  const unsupportedStatus = publicToolStatus("git", { platform: "linux", arch: "x64" });
  assert.equal(unsupportedStatus.supported, false);
  assert.equal(unsupportedStatus.installed, false);
});

/* ================================ ZIP 构造与 crc32 自检 ================================ */

test("测试工具自检：crc32 标准向量与 ZIP 中央目录可解析", () => {
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  const zip = makeZip({ "a/b.txt": "hello", "empty/": null, "c.bin": Buffer.from([1, 2, 3, 4]) });
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
});

/* ================================ 选择性 ZIP 安装与解析 ================================ */

test("工具管理：选择性 ZIP 安装 → 校验落盘/记录/解析优先顺序 → 重新安装 → 删除", async () => {
  await withTemp(async (dir) => {
    const root = join(dir, "tools");
    const manifest = selectiveManifest(
      {
        "pkg/bin/ffmpeg": "fake-ffmpeg-binary-content\n",
        "pkg/bin/ffprobe": "fake-ffprobe-binary-content\n",
        "pkg/LICENSE": "MIT test license\n",
      },
      [
        { member: "pkg/bin/ffmpeg", as: "bin/ffmpeg" },
        { member: "pkg/bin/ffprobe", as: "bin/ffprobe" },
      ],
      { id: "ffmpeg" },
    );
    const zip = makeZip({
      "pkg/bin/ffmpeg": "fake-ffmpeg-binary-content\n",
      "pkg/bin/ffprobe": "fake-ffprobe-binary-content\n",
      "pkg/LICENSE": "MIT test license\n",
    });
    const calls: string[] = [];
    const manager = new ToolboxManager({
      root,
      platform: "test",
      arch: "x64",
      manifests: { ffmpeg: manifest, git: null },
      fetchImpl: fakeZipFetch(zip, calls),
    });
    await manager.init();
    let state = manager.status();
    assert.equal(state.tools[0].supported, true);
    assert.equal(state.tools[0].installed, false);
    assert.equal(state.tools[1].supported, false);
    assert.deepEqual(state.tools[1].supportedPlatforms, ["win32-x64"]);

    const started = manager.install("ffmpeg");
    assert.equal(started.started, true);
    assert.equal(started.state.busy, true);
    const done = await manager.wait("ffmpeg");
    assert.equal(done.phase, "done");
    assert.equal(done.busy, false);
    assert.equal(done.installed, true);
    assert.equal(done.installedVersion, "1.2.3");
    assert.equal(done.error, undefined);
    assert.equal(done.downloadedBytes, zip.length);
    assert.deepEqual(calls, ["https://example.test/fake.zip"]);

    const installDir = toolInstallDir(manifest, root);
    assert.equal(await readFile(join(installDir, "bin", "ffmpeg"), "utf8"), "fake-ffmpeg-binary-content\n");
    assert.equal(existsSync(join(installDir, "pkg")), false, "选择性提取不应把无关路径写入");
    const record = JSON.parse(await readFile(join(installDir, ".install.json"), "utf8"));
    assert.equal(record.schema, 1);
    assert.equal(record.id, "ffmpeg");
    assert.equal(record.version, "1.2.3");
    assert.equal(record.files, 2);
    assert.ok(record.totalBytes > 0);
    assert.equal(record.executables.ffmpeg.file, "bin/ffmpeg");
    assert.equal(record.executables.ffmpeg.bytes, Buffer.byteLength("fake-ffmpeg-binary-content\n"));
    assert.equal(record.artifacts[0].sha256, sha256(zip));
    assert.equal(existsSync(join(root, ".tmp")), false, "临时目录应已清理");

    const installed = inspectManagedTool("ffmpeg", { root, manifest });
    assert.ok(installed);
    assert.equal(installed?.version, "1.2.3");
    assert.equal(installed?.executables.ffmpeg.path, join(installDir, "bin", "ffmpeg"));
    const managed = managedFfmpeg({ root, manifest });
    assert.ok(managed);
    assert.equal(managed?.ffmpegPath, join(installDir, "bin", "ffmpeg"));
    assert.equal(managed?.ffprobePath, join(installDir, "bin", "ffprobe"));

    // 解析优先级：自定义路径覆盖 > 工具管理安装 > 系统 PATH 回退
    assert.equal(resolveFfmpegExecutable("", { root, manifest }).source, "managed");
    assert.equal(resolveFfmpegExecutable("", { root, manifest }).path, join(installDir, "bin", "ffmpeg"));
    assert.equal(resolveFfmpegExecutable("ffmpeg", { root, manifest }).source, "managed", "即使配置为 ffmpeg，也优先使用工具管理安装");
    assert.deepEqual(resolveFfmpegExecutable("/opt/custom/ffmpeg", { root, manifest }), { path: "/opt/custom/ffmpeg", source: "override" });
    assert.deepEqual(resolveFfmpegExecutable("", { root, manifest: null }), { path: "ffmpeg", source: "system" });
    assert.deepEqual(resolveFfmpegExecutable("  ", { root, manifest: null }), { path: "ffmpeg", source: "system" });
    // 记录/文件被篡改时按未安装处理并回退
    await rm(join(installDir, "bin", "ffmpeg"));
    assert.equal(inspectManagedTool("ffmpeg", { root, manifest }), null);
    // 重新安装（覆盖不完整目录）
    const reinstall = manager.install("ffmpeg");
    assert.equal(reinstall.started, true);
    const reinstalled = await manager.wait("ffmpeg");
    assert.equal(reinstalled.phase, "done");
    assert.equal(reinstalled.installed, true);
    assert.equal(existsSync(join(installDir, "bin", "ffmpeg")), true);

    // 删除
    const removed = await manager.remove("ffmpeg");
    assert.equal(removed.removed, true);
    assert.equal(removed.state.installed, false);
    assert.equal(existsSync(installDir), false);
    const removedAgain = await manager.remove("ffmpeg");
    assert.equal(removedAgain.removed, false);
    await manager.close();
  });
});

/* ================================ 整包 ZIP（类 MinGit 目录树） ================================ */

test("工具管理：全量 ZIP 提取保留目录结构、安全检查（路径穿越/数量/大小/CRC），安装 Git 后解析优先", async () => {
  await withTemp(async (dir) => {
    const root = join(dir, "tools");
    const files = {
      "cmd/git.exe": "fake-git-wrapper-binary",
      "mingw64/bin/git.exe": "fake-git-real-binary",
      "etc/": null,
      "etc/gitconfig": "[core]\n",
      "share/doc/LICENSE.txt": "GPL\n",
    };
    const zip = makeZip(files);
    const gitManifest: ToolManifest = {
      id: "git",
      name: "Fake Git",
      version: "2.48.1-test",
      platform: "test",
      arch: "x64",
      license: "GPL-2.0-only",
      source: "https://example.test/git.zip",
      artifacts: [{
        kind: "zip",
        url: "https://example.test/git.zip",
        sha256: sha256(zip),
        bytes: zip.length,
        maxBytes: 1024 * 1024,
        maxExpandedBytes: 1024 * 1024,
        maxFiles: 100,
        extract: "all",
      }],
      executables: { git: { file: "cmd/git.exe" } },
    };
    const manager = new ToolboxManager({
      root,
      platform: "test",
      arch: "x64",
      manifests: { ffmpeg: null, git: gitManifest },
      fetchImpl: fakeZipFetch(zip),
    });
    await manager.init();
    manager.install("git");
    const done = await manager.wait("git");
    assert.equal(done.phase, "done");
    assert.equal(done.installed, true);
    const installDir = toolInstallDir(gitManifest, root);
    assert.equal(await readFile(join(installDir, "cmd", "git.exe"), "utf8"), "fake-git-wrapper-binary");
    assert.equal(await readFile(join(installDir, "etc", "gitconfig"), "utf8"), "[core]\n");
    assert.equal(await readFile(join(installDir, "share", "doc", "LICENSE.txt"), "utf8"), "GPL\n");
    const installed = inspectManagedTool("git", { root, manifest: gitManifest });
    assert.ok(installed);
    const managed = managedGit({ root, manifest: gitManifest });
    assert.equal(managed?.gitPath, join(installDir, "cmd", "git.exe"));
    assert.equal(resolveGitExecutable("", { root, manifest: gitManifest }).source, "managed");
    assert.equal(resolveGitExecutable("git", { root, manifest: gitManifest }).source, "managed", "即使配置为 git，也优先使用工具管理安装");
    assert.deepEqual(resolveGitExecutable("D:\\Git\\cmd\\git.exe", { root, manifest: gitManifest }), { path: "D:\\Git\\cmd\\git.exe", source: "override" });
    assert.deepEqual(resolveGitExecutable("", { root, manifest: null }), { path: "git", source: "system" });

    // 路径穿越成员：拒绝安装且不写到安装目录之外
    const evilZip = makeZip({ "../escape.txt": "evil", "ok.txt": "ok" });
    const evilManifest: ToolManifest = {
      ...gitManifest,
      artifacts: [{ ...(gitManifest.artifacts[0] as any), sha256: sha256(evilZip), bytes: evilZip.length }],
    };
    const evilManager = new ToolboxManager({
      root: join(dir, "evil-tools"),
      platform: "test",
      arch: "x64",
      manifests: { ffmpeg: null, git: evilManifest },
      fetchImpl: fakeZipFetch(evilZip),
    });
    evilManager.install("git");
    const evilDone = await evilManager.wait("git");
    assert.equal(evilDone.phase, "error");
    assert.equal(evilDone.error?.code, "invalid_archive");
    assert.equal(existsSync(join(dir, "escape.txt")), false);
    assert.equal(existsSync(join(dir, "evil-tools", "git")), false);

    // 成员数量超限
    const manyZip = makeZip({ "a.txt": "a", "b.txt": "b", "c.txt": "c" });
    const manyManifest: ToolManifest = {
      ...gitManifest,
      artifacts: [{ ...(gitManifest.artifacts[0] as any), sha256: sha256(manyZip), bytes: manyZip.length, maxFiles: 2 }],
    };
    const manyManager = new ToolboxManager({
      root: join(dir, "many-tools"),
      platform: "test",
      arch: "x64",
      manifests: { ffmpeg: null, git: manyManifest },
      fetchImpl: fakeZipFetch(manyZip),
    });
    manyManager.install("git");
    const manyDone = await manyManager.wait("git");
    assert.equal(manyDone.phase, "error");
    assert.equal(manyDone.error?.code, "size_limit");

    // CRC 损坏（篡改中央目录 CRC）
    const crcZip = makeZip({ "cmd/git.exe": "crc-check-content" });
    const centralAt = crcZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    assert.ok(centralAt >= 0);
    crcZip.writeUInt32LE(0x12345678, centralAt + 16);
    const crcManifest: ToolManifest = {
      ...gitManifest,
      artifacts: [{ ...(gitManifest.artifacts[0] as any), sha256: sha256(crcZip), bytes: crcZip.length }],
    };
    const crcManager = new ToolboxManager({
      root: join(dir, "crc-tools"),
      platform: "test",
      arch: "x64",
      manifests: { ffmpeg: null, git: crcManifest },
      fetchImpl: fakeZipFetch(crcZip),
    });
    crcManager.install("git");
    const crcDone = await crcManager.wait("git");
    assert.equal(crcDone.phase, "error");
    assert.equal(crcDone.error?.code, "invalid_archive");
    assert.match(crcDone.error?.error ?? "", /CRC/);
  });
});

/* ================================ gzip / raw 产物与失败路径 ================================ */

test("工具管理：gzip 单文件产物安装与校验失败（SHA 不匹配、HTTP 错误、大小不符）", async () => {
  await withTemp(async (dir) => {
    const root = join(dir, "tools");
    const binary = Buffer.from("fake-linux-ffmpeg-binary\n".repeat(10));
    const gz = gzipSync(binary);
    const manifest: ToolManifest = {
      id: "ffmpeg",
      name: "Fake Linux FFmpeg",
      version: "6.0-test",
      platform: "linux",
      arch: "x64",
      license: "GPL-3.0-or-later",
      source: "https://example.test/ffmpeg.gz",
      artifacts: [{
        kind: "gzip-file",
        url: "https://example.test/ffmpeg.gz",
        sha256: sha256(gz),
        bytes: gz.length,
        maxBytes: 1024 * 1024,
        file: "ffmpeg",
        expectedBytes: binary.length,
        expectedSha256: sha256(binary),
      }],
      executables: { ffmpeg: { file: "ffmpeg", bytes: binary.length, sha256: sha256(binary) } },
      verify: { args: ["-version"], pattern: "^ffmpeg version 6\\.0" },
    };
    const manager = new ToolboxManager({
      root,
      platform: "linux",
      arch: "x64",
      manifests: { ffmpeg: manifest, git: null },
      fetchImpl: (async () => zipResponse(gz)) as any,
      verify: false,
    });
    await manager.init();
    manager.install("ffmpeg");
    const done = await manager.wait("ffmpeg");
    assert.equal(done.phase, "done");
    assert.equal(done.installed, true);
    const target = toolInstallDir(manifest, root);
    assert.deepEqual(await readFile(join(target, "ffmpeg")), binary);
    if (process.platform !== "win32") {
      assert.equal((await stat(join(target, "ffmpeg"))).mode & 0o111 ? true : false, true, "可执行位应设置");
    }
    assert.equal(inspectManagedTool("ffmpeg", { root, manifest })?.executables.ffmpeg.bytes, binary.length);

    // 压缩包 SHA 不匹配
    const badArtifact: ToolManifest = { ...manifest, artifacts: [{ ...(manifest.artifacts[0] as any), sha256: "0".repeat(64) }] };
    const badRoot = join(dir, "bad-root");
    const badManager = new ToolboxManager({ root: badRoot, platform: "linux", arch: "x64", manifests: { ffmpeg: badArtifact, git: null }, fetchImpl: (async () => zipResponse(gz)) as any, verify: false });
    badManager.install("ffmpeg");
    const badDone = await badManager.wait("ffmpeg");
    assert.equal(badDone.phase, "error");
    assert.equal(badDone.error?.code, "checksum_mismatch");
    assert.equal(existsSync(toolInstallDir(badArtifact, badRoot)), false);
    assert.equal(existsSync(join(badRoot, ".tmp")), false);

    // HTTP 404
    const httpRoot = join(dir, "http-root");
    const httpManager = new ToolboxManager({ root: httpRoot, platform: "linux", arch: "x64", manifests: { ffmpeg: manifest, git: null }, fetchImpl: (async () => new Response("missing", { status: 404 })) as any, verify: false });
    httpManager.install("ffmpeg");
    const httpDone = await httpManager.wait("ffmpeg");
    assert.equal(httpDone.phase, "error");
    assert.equal(httpDone.error?.code, "download_failed");
    assert.match(httpDone.error?.error ?? "", /HTTP 404/);

    // 解压大小与清单不符（expectedBytes 错误）
    const wrongSize: ToolManifest = { ...manifest, artifacts: [{ ...(manifest.artifacts[0] as any), expectedBytes: binary.length + 1 }] };
    const sizeRoot = join(dir, "size-root");
    const sizeManager = new ToolboxManager({ root: sizeRoot, platform: "linux", arch: "x64", manifests: { ffmpeg: wrongSize, git: null }, fetchImpl: (async () => zipResponse(gz)) as any, verify: false });
    sizeManager.install("ffmpeg");
    const sizeDone = await sizeManager.wait("ffmpeg");
    assert.equal(sizeDone.phase, "error");
    assert.equal(sizeDone.error?.code, "checksum_mismatch");
    assert.match(sizeDone.error?.error ?? "", /解压大小与清单不符|大小/);
  });
});

/* ================================ 取消、并发、参数与平台 ================================ */

test("工具管理：下载中取消清理临时文件、重复安装合并、非法工具/平台报错", async () => {
  await withTemp(async (dir) => {
    const root = join(dir, "tools");
    let notifyFirstChunk!: () => void;
    const firstChunk = new Promise<void>((resolve) => { notifyFirstChunk = resolve; });
    let fetchCount = 0;
    const slowFetch = (async (_url: any, init: any) => {
      fetchCount += 1;
      const signal: AbortSignal = init.signal;
      const body = (async function* () {
        yield Buffer.from("partial-data");
        notifyFirstChunk();
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        });
      })();
      return { ok: true, status: 200, headers: { get: () => null }, body } as any;
    }) as any;
    const manifest: ToolManifest = {
      id: "ffmpeg",
      name: "Fake Slow FFmpeg",
      version: "9.9.9",
      platform: "test",
      arch: "x64",
      license: "MIT",
      source: "https://example.test/slow",
      artifacts: [{
        kind: "raw-file",
        url: "https://example.test/slow",
        sha256: "a".repeat(64),
        bytes: 1024,
        maxBytes: 2048,
        file: "ffmpeg",
      }],
      executables: { ffmpeg: { file: "ffmpeg" } },
    };
    const manager = new ToolboxManager({
      root,
      platform: "test",
      arch: "x64",
      manifests: { ffmpeg: manifest, git: null },
      fetchImpl: slowFetch,
      verify: false,
    });
    await manager.init();
    const started = manager.install("ffmpeg");
    assert.equal(started.started, true);
    // 安装进行中再次请求：合并不重复下载
    const second = manager.install("ffmpeg");
    assert.equal(second.started, false);
    assert.equal(second.state.busy, true);
    await firstChunk;
    assert.equal(fetchCount, 1);
    const mid = manager.status().tools[0];
    assert.equal(mid.busy, true);
    assert.equal(mid.phase, "downloading");
    assert.ok(mid.downloadedBytes > 0);
    const cancelled = manager.cancel("ffmpeg");
    assert.equal(cancelled.busy, true);
    const done = await manager.wait("ffmpeg");
    assert.equal(done.phase, "cancelled");
    assert.equal(done.busy, false);
    assert.equal(done.installed, false);
    assert.equal(done.error, undefined);
    assert.equal(existsSync(join(root, ".tmp")), false);

    assert.throws(() => manager.install("node"), (error: any) => error instanceof ToolboxError && error.code === "invalid_input");
    assert.throws(() => manager.install("git"), (error: any) => error instanceof ToolboxError && error.code === "unsupported_platform");
    await assert.rejects(() => manager.remove("node"), (error: any) => error instanceof ToolboxError && error.code === "invalid_input");
    await manager.close();

    // 未知平台：清单不存在
    const unknown = new ToolboxManager({ root: join(dir, "u"), platform: "plan9", arch: "mips" });
    const status = unknown.status();
    assert.equal(status.platform, "plan9-mips");
    assert.ok(status.tools.every((tool) => !tool.supported));
    assert.deepEqual(status.tools[0].supportedPlatforms?.sort(), ["linux-x64", "win32-x64"]);
    await unknown.close();
  });
});
