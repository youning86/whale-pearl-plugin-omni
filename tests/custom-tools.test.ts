/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import { registerToolboxPage, BASE } from "../sub/toolbox/page.ts";
import { ToolboxManager, crc32 } from "../sub/toolbox/toolbox.ts";
import {
  customToolInstallDir,
  inspectCustomTool,
  readToolSources,
  resolveFfmpegExecutable,
  resolveGitExecutable,
  scanInstalledCustomTools,
} from "../shared/toolbox.ts";
import type { ToolManifest } from "../shared/toolbox.ts";
import { callHandler, fakeResponse, makeCtx } from "./helpers.ts";

function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeZip(files: Record<string, string | Buffer>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const names = Object.keys(files);
  for (const name of names) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.from(files[name]);
    const compressed = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function bytesResponse(bytes: Buffer): any {
  return fakeResponse({ status: 200, bytes: new Uint8Array(bytes), headers: { "content-length": String(bytes.length) } });
}

function encodeMeta(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

async function withTemp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "omni-custom-tool-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("自定义工具 URL：raw 单文件下载、SHA-256 校验、状态/删除与参数校验", async () => {
  await withTemp(async (dir) => {
    const root = join(dir, "tools");
    const bytes = Buffer.from("#!/bin/sh\necho custom-tool\n");
    const url = "https://example.test/bin/mytool";
    let fetchCalls = 0;
    const manager = new ToolboxManager({
      root, platform: "linux", arch: "x64", timeoutMs: 5000,
      fetchImpl: (async (target: any) => { fetchCalls += 1; assert.equal(String(target), url); return bytesResponse(bytes); }) as any,
    });
    const started = manager.installCustomUrl({
      id: "my-tool", name: "My Tool", version: "1.0.0", url, executable: "bin/mytool", sha256: sha256(bytes),
    });
    assert.equal(started.started, true);
    assert.equal(started.state.custom, true);
    assert.equal(started.state.busy, true);
    const done = await manager.waitCustom("my-tool");
    assert.equal(done.phase, "done");
    assert.equal(done.busy, false);
    assert.equal(done.installed, true);
    assert.equal(done.executable, "bin/mytool");
    assert.equal(done.sourceType, "url");
    assert.equal(done.sourceUrl, url);
    assert.equal(done.sha256, sha256(bytes));
    assert.deepEqual(done.executables, ["tool"]);
    const dirPath = customToolInstallDir("my-tool", "1.0.0", "linux", "x64", root);
    assert.equal(existsSync(join(dirPath, "bin", "mytool")), true);
    assert.deepEqual(await readFile(join(dirPath, "bin", "mytool")), bytes);
    assert.equal(inspectCustomTool("my-tool", { root, platform: "linux", arch: "x64" })?.executable.file, "bin/mytool");
    assert.equal(scanInstalledCustomTools({ root, platform: "linux", arch: "x64" }).length, 1);
    assert.equal(scanInstalledCustomTools({ root, platform: "win32", arch: "x64" }).length, 0, "其它平台不应把 linux 自定义工具当作已安装");

    const status = manager.status();
    assert.equal(status.custom.length, 1);
    assert.equal(status.custom[0].name, "My Tool");
    assert.equal(status.custom[0].installed, true);
    assert.equal(fetchCalls, 1);

    const removed = await manager.removeCustom("my-tool");
    assert.equal(removed.removed, true);
    assert.equal(removed.state.installed, false);
    assert.equal(existsSync(dirPath), false);
    assert.deepEqual(manager.status().custom, []);

    // 参数校验
    assert.throws(() => manager.installCustomUrl({ id: "Bad ID!", url }), (e: any) => e.code === "invalid_input");
    assert.throws(() => manager.installCustomUrl({ id: "x", url: "ftp://bad/file" }), (e: any) => e.code === "invalid_input");
    assert.throws(() => manager.installCustomUrl({ id: "x", url, sha256: "abc" }), (e: any) => e.code === "invalid_input");
    assert.throws(() => manager.installCustomUrl({ id: "x", url, archive: "tar" }), (e: any) => e.code === "invalid_input");
    assert.rejects(() => manager.removeCustom("Bad ID!"), (e: any) => e.code === "invalid_input");

    // SHA-256 不匹配：安装失败且不留下安装目录
    const bad = new ToolboxManager({ root: join(dir, "bad"), platform: "linux", arch: "x64", timeoutMs: 5000, fetchImpl: (async () => bytesResponse(bytes)) as any });
    bad.installCustomUrl({ id: "bad-sha", url, sha256: "0".repeat(64), archive: "raw", executable: "bad" });
    const failed = await bad.waitCustom("bad-sha");
    assert.equal(failed.phase, "error");
    assert.equal(failed.error?.code, "checksum_mismatch");
    assert.equal(failed.installed, false);
    assert.equal(existsSync(customToolInstallDir("bad-sha", "custom", "linux", "x64", join(dir, "bad"))), false);
    await manager.close();
    await bad.close();
  });
});

test("自定义工具上传：ZIP 自动识别可执行文件（含 ffprobe），ffmpeg/git 作为内置工具的自定义优先版本", async () => {
  await withTemp(async (dir) => {
    const root = join(dir, "tools");
    const ffmpegBin = Buffer.from("fake-ffmpeg-binary");
    const ffprobeBin = Buffer.from("fake-ffprobe-binary");
    const zip = makeZip({ "ffmpeg-7.1/bin/ffmpeg": ffmpegBin, "ffmpeg-7.1/bin/ffprobe": ffprobeBin });
    const manager = new ToolboxManager({ root, platform: "linux", arch: "x64" });
    const started = await manager.uploadCustom(
      { id: "ffmpeg", name: "Custom FFmpeg", version: "7.1-custom", filename: "ffmpeg-7.1.zip" },
      Readable.from([zip.subarray(0, 50), zip.subarray(50)]),
    );
    assert.equal(started.started, true);
    const done = await manager.waitCustom("ffmpeg");
    assert.equal(done.phase, "done");
    assert.equal(done.installed, true);
    assert.equal(done.executable, "ffmpeg-7.1/bin/ffmpeg");
    assert.equal(done.archive, "zip");
    assert.equal(done.sourceType, "upload");
    assert.equal(done.filename, "ffmpeg-7.1.zip");
    assert.deepEqual(done.executables?.sort(), ["ffmpeg", "ffprobe"]);

    // 内置工具状态合并自定义安装，自定义列表不重复显示 ffmpeg
    const status = manager.status();
    const ffmpeg = status.tools.find((tool) => tool.id === "ffmpeg")!;
    assert.equal(ffmpeg.installed, true);
    assert.equal(ffmpeg.installedSource, "custom");
    assert.equal(ffmpeg.installedVersion, "7.1-custom");
    assert.deepEqual(ffmpeg.executables?.sort(), ["ffmpeg", "ffprobe"]);
    assert.equal(status.custom.some((tool) => tool.id === "ffmpeg"), false);

    // 解析优先级：设置页显式路径 > 工具管理本地路径 > 自定义下载 > 固定清单 > 系统 PATH
    const resolved = resolveFfmpegExecutable("", { root, platform: "linux", arch: "x64" });
    assert.equal(resolved.source, "managed");
    assert.equal(resolved.version, "7.1-custom");
    assert.equal(resolved.path, join(customToolInstallDir("ffmpeg", "7.1-custom", "linux", "x64", root), "ffmpeg-7.1", "bin", "ffmpeg"));
    assert.deepEqual(resolveFfmpegExecutable("/custom/ffmpeg", { root, platform: "linux", arch: "x64" }), { path: "/custom/ffmpeg", source: "override" });

    // 删除内置工具同时移除自定义安装
    const removed = await manager.remove("ffmpeg");
    assert.equal(removed.removed, true);
    assert.equal(removed.state.installed, false);
    assert.equal(existsSync(customToolInstallDir("ffmpeg", "7.1-custom", "linux", "x64", root)), false);
    assert.deepEqual(resolveFfmpegExecutable("", { root, platform: "linux", arch: "x64" }), { path: "ffmpeg", source: "system" });

    // gzip 上传为 git（linux 无固定清单也能通过自定义工具安装）
    const gitBin = Buffer.from("fake-git-binary");
    const gz = gzipSync(gitBin);
    let fetchedGit = 0;
    const gitManager = new ToolboxManager({
      root: join(dir, "git-root"), platform: "linux", arch: "x64",
      fetchImpl: (async () => { fetchedGit += 1; return bytesResponse(gz); }) as any,
    });
    await gitManager.uploadCustom({ id: "git", version: "2.50-custom", filename: "git-linux.gz" }, Readable.from([gz]));
    const gitDone = await gitManager.waitCustom("git");
    assert.equal(gitDone.phase, "done");
    assert.equal(gitDone.executable, "git");
    assert.equal(gitDone.archive, "gzip");
    const gitRoot = join(dir, "git-root");
    const gitState = gitManager.status().tools.find((tool) => tool.id === "git")!;
    assert.equal(gitState.installed, true);
    assert.equal(gitState.installedSource, "custom");
    assert.equal(gitState.supported, false, "linux 没有固定清单，但自定义 git 仍可用");
    const gitResolved = resolveGitExecutable("", { root: gitRoot, platform: "linux", arch: "x64" });
    assert.equal(gitResolved.source, "managed");
    assert.equal(gitResolved.path, join(customToolInstallDir("git", "2.50-custom", "linux", "x64", gitRoot), "git"));
    assert.equal(fetchedGit, 0);
    await gitManager.close();
    await manager.close();
  });
});

test("内置 FFmpeg / Git 来源选择：自定义下载 URL、预置 URL 走官方清单、本地路径持久化与清除", async () => {
  await withTemp(async (dir) => {
    const localRoot = join(dir, "local-tools");
    const gitBinary = Buffer.from("fake-git-linux");
    const gitGz = gzipSync(gitBinary);
    const gitUrl = "https://example.test/git-linux-x64.gz";
    let customFetch = 0;
    const manager = new ToolboxManager({
      root: localRoot, platform: "linux", arch: "x64", timeoutMs: 5000,
      manifests: { ffmpeg: null, git: null },
      fetchImpl: (async (url: any) => { customFetch += 1; assert.equal(String(url), gitUrl); return bytesResponse(gitGz); }) as any,
    });
    // linux + 无固定清单：不填 URL 时仍明确报错
    await assert.rejects(() => manager.installTool("git", {}), (e: any) => e.code === "unsupported_platform");
    // 自定义下载 URL 安装 git（走自定义管线，自动识别 gzip）
    const started = await manager.installTool("git", { url: gitUrl });
    assert.equal(started.started, true);
    assert.equal(started.state.busy, true);
    assert.equal(started.state.downloadUrl, gitUrl);
    const done = await manager.wait("git");
    assert.equal(done.phase, "done");
    assert.equal(done.installed, true);
    assert.equal(done.installedSource, "custom");
    assert.equal(done.sourceMode, "download");
    assert.equal(done.downloadUrl, gitUrl);
    assert.equal(customFetch, 1);
    assert.equal(manager.status().custom.some((tool) => tool.id === "git"), false);
    assert.equal(resolveGitExecutable("", { root: localRoot, platform: "linux", arch: "x64" }).version, "custom");

    // 本地路径：保存后解析直接使用本地路径，且跨 manager 重建仍保留
    const localExe = join(dir, "my-ffmpeg");
    await writeFile(localExe, "fake-local-ffmpeg");
    const localState = await manager.setToolSource("ffmpeg", { mode: "local", localPath: localExe });
    assert.equal(localState.sourceMode, "local");
    assert.equal(localState.installedSource, "local");
    assert.equal(localState.installed, true);
    assert.equal(localState.localPath, localExe);
    assert.equal(localState.localPathExists, true);
    assert.equal(resolveFfmpegExecutable("", { root: localRoot, platform: "linux", arch: "x64" }).source, "local");
    assert.deepEqual(resolveFfmpegExecutable("", { root: localRoot, platform: "linux", arch: "x64" }), { path: localExe, source: "local" });
    assert.equal(resolveFfmpegExecutable("/override/ffmpeg", { root: localRoot, platform: "linux", arch: "x64" }).source, "override");
    assert.equal(readToolSources(localRoot).tools.ffmpeg?.mode, "local");
    const reloaded = new ToolboxManager({ root: localRoot, platform: "linux", arch: "x64" });
    assert.equal(reloaded.status().tools.find((tool) => tool.id === "ffmpeg")?.installedSource, "local");

    // 从本地路径切回下载并删除：清除本地模式与自定义 git 文件
    const removedLocal = await reloaded.remove("ffmpeg");
    assert.equal(removedLocal.removed, true);
    assert.equal(removedLocal.state.installed, false);
    assert.equal(removedLocal.state.sourceMode, "download");
    assert.equal(resolveFfmpegExecutable("", { root: localRoot, platform: "linux", arch: "x64" }).source, "system");
    const removedGit = await reloaded.remove("git");
    assert.equal(removedGit.removed, true);
    assert.equal(removedGit.state.installed, false);
    assert.equal(resolveGitExecutable("", { root: localRoot, platform: "linux", arch: "x64" }).source, "system");

    // 固定清单预置 URL：使用官方清单（不触发自定义 fetch），状态标记 official
    const officialZip = makeZip({ "ffmpeg-9/bin/ffmpeg": "official-ffmpeg" });
    const officialUrl = "https://example.test/fixed/official.zip";
    const manifest: ToolManifest = {
      id: "ffmpeg", name: "Fake FFmpeg", version: "9.0.0-test", platform: "linux", arch: "x64",
      license: "MIT", source: "https://example.test/fixed/",
      artifacts: [{
        kind: "zip", url: officialUrl, sha256: sha256(officialZip), bytes: officialZip.length,
        maxBytes: 1024 * 1024, maxExpandedBytes: 1024 * 1024, maxFiles: 20,
        extract: [{ member: "ffmpeg-9/bin/ffmpeg", as: "bin/ffmpeg", bytes: Buffer.byteLength("official-ffmpeg"), sha256: sha256("official-ffmpeg") }],
      }],
      executables: { ffmpeg: { file: "bin/ffmpeg", bytes: Buffer.byteLength("official-ffmpeg"), sha256: sha256("official-ffmpeg") } },
    };
    let officialFetch = 0;
    const officialManager = new ToolboxManager({
      root: join(dir, "official"), platform: "linux", arch: "x64",
      manifests: { ffmpeg: manifest, git: null }, verify: false,
      fetchImpl: (async (url: any) => { officialFetch += 1; assert.equal(String(url), officialUrl); return bytesResponse(officialZip); }) as any,
    });
    const official = await officialManager.installTool("ffmpeg", { url: officialUrl });
    assert.equal(official.started, true);
    const officialDone = await officialManager.wait("ffmpeg");
    assert.equal(officialDone.phase, "done");
    assert.equal(officialDone.installedSource, "official");
    assert.equal(officialDone.installedVersion, "9.0.0-test");
    assert.equal(officialFetch, 1);
    assert.equal(officialManager.status().custom.length, 0, "官方清单安装不产生自定义工具记录");

    // 来源/参数校验
    await assert.rejects(() => manager.setToolSource("ffmpeg", { mode: "local", localPath: "" }), (e: any) => e.code === "invalid_input");
    await assert.rejects(() => manager.setToolSource("ffmpeg", { mode: "bad" }), (e: any) => e.code === "invalid_input");
    await assert.rejects(() => manager.setToolSource("ffmpeg", { mode: "download", downloadUrl: "ftp://bad" }), (e: any) => e.code === "invalid_input");
    await assert.rejects(() => manager.installTool("ffmpeg", { url: "ftp://bad/x" }), (e: any) => e.code === "invalid_input");
    await manager.close();
    await reloaded.close();
    await officialManager.close();
  });
});

test("工具管理页面与 API：自定义工具上传/URL、内置工具来源选择（URL / 本地路径）与 POST 状态读取", async () => {
  await withTemp(async (tmp) => {
    const root = join(tmp, "tools");
    const localExe = join(tmp, "ffmpeg-local");
    await writeFile(localExe, "local-ffmpeg");
    const uploadZip = makeZip({ "bin/mytool": "mytool-binary" });
    const urlGz = gzipSync(Buffer.from("git-binary"));
    const gitUrl = "https://example.test/git.gz";
    const urlToolBytes = Buffer.from("url-tool-binary");
    const urlToolUrl = "https://example.test/urltool.bin";
    const manager = new ToolboxManager({
      root, platform: "linux", arch: "x64", timeoutMs: 5000,
      manifests: { ffmpeg: null, git: null },
      fetchImpl: (async (url: any) => {
        const target = String(url);
        if (target === gitUrl) return bytesResponse(urlGz);
        if (target === urlToolUrl) return bytesResponse(urlToolBytes);
        throw new Error("unexpected url " + target);
      }) as any,
    });
    const h = makeCtx();
    registerToolboxPage(h.ctx, { manager });

    const page = await callHandler(h.pages.get(BASE)!.handler);
    assert.equal(page.status, 200);
    for (const id of [
      "customId", "customName", "customVersion", "customSource", "customUrl", "customFile", "customExecutable", "customArchive", "customSha256", "customInstallBtn", "customList",
      "url-ffmpeg", "sha-ffmpeg", "local-ffmpeg", "url-git", "local-git",
    ]) assert.ok(page.body.includes(`id="${id}"`), `页面应包含 ${id}`);
    assert.match(page.body, /data-action="use-local" data-tool="ffmpeg"/);
    assert.match(page.body, /data-action="use-local" data-tool="git"/);
    assert.match(page.body, /data-action="install" data-tool="ffmpeg"/);
    assert.match(page.body, /开始安装自定义工具/);
    const script = /<script>([\s\S]*?)<\/script>/.exec(page.body)?.[1];
    assert.ok(script);
    assert.doesNotThrow(() => new Function(script!));
    assert.match(script!, /api\/custom\/url/);
    assert.match(script!, /api\/custom\/upload/);
    assert.match(script!, /api\/source/);
    assert.match(script!, /data-custom-action/);
    assert.match(script!, /encodeHeaderMeta/);
    for (const suffix of ["api/state", "api/source", "api/custom/url", "api/custom/upload", "api/custom/cancel", "api/custom/remove"]) assert.ok(h.apis.has(BASE + suffix), suffix);

    // 内置 FFmpeg 选择本地路径
    let res = await callHandler(h.apis.get(BASE + "api/source"), { tool: "ffmpeg", mode: "local", localPath: localExe });
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
    assert.equal(res.json().state.installedSource, "local");
    assert.equal(res.json().state.localPath, localExe);
    let state = await callHandler(h.apis.get(BASE + "api/state"), {});
    assert.equal(state.status, 200);
    assert.equal(state.json().tools.find((tool: any) => tool.id === "ffmpeg").installedSource, "local");
    assert.deepEqual(state.json().custom, []);

    // 内置 Git 自定义下载 URL（无固定清单平台）
    res = await callHandler(h.apis.get(BASE + "api/install"), { tool: "git", url: gitUrl });
    assert.equal(res.status, 202);
    assert.equal(res.json().ok, true);
    assert.equal(res.json().state.busy, true);
    const gitDone = await manager.wait("git");
    assert.equal(gitDone.phase, "done");
    assert.equal(gitDone.installedSource, "custom");
    state = await callHandler(h.apis.get(BASE + "api/state"), {});
    assert.equal(state.json().tools.find((tool: any) => tool.id === "git").installedSource, "custom");

    // 通用自定义工具：上传 ZIP raw body + X-Toolbox-Meta 头
    res = await callHandler(
      h.apis.get(BASE + "api/custom/upload"),
      uploadZip,
      { "X-Toolbox-Meta": encodeMeta({ id: "mytool", name: "My Tool", version: "1.2.3", filename: "mytool.zip" }) },
    );
    assert.equal(res.status, 202);
    assert.equal(res.json().ok, true);
    assert.equal(res.json().state.custom, true);
    assert.equal(res.json().state.id, "mytool");
    const toolDone = await manager.waitCustom("mytool");
    assert.equal(toolDone.phase, "done");
    assert.equal(toolDone.installed, true);
    assert.equal(toolDone.executable, "bin/mytool");

    // 通用自定义工具：URL 获取
    res = await callHandler(h.apis.get(BASE + "api/custom/url"), {
      id: "urltool", version: "2.0.0", url: urlToolUrl, archive: "raw", executable: "urltool",
    });
    assert.equal(res.status, 202);
    assert.equal(res.json().state.id, "urltool");
    const urlDone = await manager.waitCustom("urltool");
    assert.equal(urlDone.phase, "done");
    assert.equal(urlDone.installed, true);
    assert.equal(urlDone.executable, "urltool");

    // 状态接口 POST 返回 custom 列表与内置工具信息
    state = await callHandler(h.apis.get(BASE + "api/state"), {});
    const ids = state.json().custom.map((tool: any) => tool.id).sort();
    assert.deepEqual(ids, ["mytool", "urltool"]);
    assert.ok(state.json().tools.every((tool: any) => typeof tool.installed === "boolean" && typeof tool.sourceMode === "string"));

    // 删除自定义工具 & 清除内置工具本地/下载来源
    res = await callHandler(h.apis.get(BASE + "api/custom/remove"), { id: "mytool" });
    assert.equal(res.status, 200);
    assert.equal(res.json().removed, true);
    res = await callHandler(h.apis.get(BASE + "api/remove"), { tool: "ffmpeg" });
    assert.equal(res.status, 200);
    assert.equal(res.json().removed, true);
    assert.equal(res.json().state.sourceMode, "download");
    assert.equal(res.json().state.installed, false);
    res = await callHandler(h.apis.get(BASE + "api/remove"), { tool: "git" });
    assert.equal(res.status, 200);
    assert.equal(res.json().state.installed, false);

    // 错误输入
    res = await callHandler(h.apis.get(BASE + "api/custom/upload"), uploadZip, {});
    assert.equal(res.status, 400);
    assert.match(res.json().error, /X-Toolbox-Meta/);
    res = await callHandler(h.apis.get(BASE + "api/custom/url"), { id: "x", url: "ftp://bad/x" });
    assert.equal(res.status, 400);
    assert.equal(res.json().ok, false);
    res = await callHandler(h.apis.get(BASE + "api/source"), { tool: "ffmpeg", mode: "local", localPath: "" });
    assert.equal(res.status, 400);

    await manager.close();
    await h.dispose();
  });
});
