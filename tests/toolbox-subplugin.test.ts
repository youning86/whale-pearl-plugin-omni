/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { apply as applyToolbox } from "../sub/toolbox/index.ts";
import { registerToolboxPage, BASE } from "../sub/toolbox/page.ts";
import { ToolboxManager, crc32 } from "../sub/toolbox/toolbox.ts";
import type { ToolManifest } from "../shared/toolbox.ts";
import { callHandler, makeCtx } from "./helpers.ts";

function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeZip(files: Record<string, string>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.from(value);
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
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function fakeManifest(zip: Buffer, overrides: Partial<ToolManifest> = {}): ToolManifest {
  return {
    id: "ffmpeg",
    name: "Fake FFmpeg",
    version: "1.2.3",
    platform: "test",
    arch: "x64",
    license: "MIT",
    source: "https://example.test/ffmpeg.zip",
    artifacts: [{
      kind: "zip",
      url: "https://example.test/ffmpeg.zip",
      sha256: sha256(zip),
      bytes: zip.length,
      maxBytes: 1024 * 1024,
      maxExpandedBytes: 1024 * 1024,
      maxFiles: 20,
      extract: [{ member: "bin/ffmpeg", as: "bin/ffmpeg", bytes: Buffer.byteLength("fake-ffmpeg-binary"), sha256: sha256("fake-ffmpeg-binary") }],
    }],
    executables: { ffmpeg: { file: "bin/ffmpeg", bytes: Buffer.byteLength("fake-ffmpeg-binary"), sha256: sha256("fake-ffmpeg-binary") } },
    ...overrides,
  };
}

test("工具管理页面与 API：只读状态、显式安装/取消/删除、参数校验与内嵌脚本语法", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-toolbox-page-"));
  try {
    const zip = makeZip({ "bin/ffmpeg": "fake-ffmpeg-binary" });
    const manifest = fakeManifest(zip);
    const manager = new ToolboxManager({
      root: join(dir, "tools"),
      platform: "test",
      arch: "x64",
      manifests: { ffmpeg: manifest, git: null },
      fetchImpl: (async () => new Response(new Uint8Array(zip), { status: 200, headers: { "content-length": String(zip.length) } })) as any,
      verify: false,
    });
    const h = makeCtx();
    registerToolboxPage(h.ctx, { manager });

    assert.ok(h.pages.has("/plugins/omni/toolbox/"));
    assert.equal(h.pages.get("/plugins/omni/toolbox/")!.entry.title, "工具管理");
    assert.equal(h.pages.get("/plugins/omni/toolbox/")!.entry.settings, true);
    assert.equal(h.pages.get("/plugins/omni/toolbox/")!.entry.navigation, true);
    for (const suffix of ["api/state", "api/install", "api/cancel", "api/remove"]) assert.ok(h.apis.has(BASE + suffix), suffix);

    const page = await callHandler(h.pages.get("/plugins/omni/toolbox/")!.handler);
    assert.equal(page.status, 200);
    assert.match(page.headers["content-type"], /text\/html/);
    assert.match(page.headers["content-security-policy"], /default-src 'none'/);
    assert.match(page.body, /工具管理（omni\/toolbox）/);
    assert.match(page.body, /不会提前预置进插件包/);
    assert.match(page.body, /data\/tools/);
    assert.match(page.body, /<h2>FFmpeg（视频抽帧 \/ 转码）<\/h2>/);
    assert.match(page.body, /<h2>Git（本机 Git 后端）<\/h2>/);
    assert.match(page.body, /data-action="install" data-tool="ffmpeg"/);
    assert.match(page.body, /data-action="install" data-tool="git"/);
    assert.match(page.body, /id="progress-ffmpeg"/);
    const script = /<script>([\s\S]*?)<\/script>/.exec(page.body)?.[1];
    assert.ok(script);
    assert.doesNotThrow(() => new Function(script!));
    assert.match(script!, /api\/install/);
    assert.match(script!, /api\/cancel/);
    assert.match(script!, /api\/remove/);
    assert.match(script!, /refresh/);
    // 宿主 ctx.web.api 只注册 POST 路由：状态读取不能再用无 method 的 GET（会 404「接口不存在」）
    assert.match(script!, /state=await post\('api\/state'\)/);
    assert.equal(script!.includes("fetch(BASE+'api/state')"), false);
    assert.equal(script!.includes('fetch(BASE+"api/state")'), false);
    assert.match(script!, /return fetch\(BASE\+path,\{method:'POST'/);

    const stateHandler = h.apis.get(BASE + "api/state");
    let res = await callHandler(stateHandler);
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
    assert.equal(res.json().platform, "test-x64");
    assert.deepEqual(res.json().tools.map((tool: any) => tool.id), ["ffmpeg", "git"]);
    assert.equal(res.json().tools[0].supported, true);
    assert.equal(res.json().tools[0].installed, false);
    assert.equal(res.json().tools[1].supported, false);
    assert.deepEqual(res.json().tools[1].supportedPlatforms, ["win32-x64", "linux-x64", "linux-arm64"]);
    assert.equal(JSON.stringify(res.json()).includes("tools/.tmp"), false);

    const installHandler = h.apis.get(BASE + "api/install");
    res = await callHandler(installHandler, { tool: "ffmpeg" });
    assert.equal(res.status, 202);
    assert.equal(res.json().ok, true);
    assert.equal(res.json().started, true);
    const done = await manager.wait("ffmpeg");
    assert.equal(done.phase, "done");
    assert.equal(done.installed, true);
    assert.equal(existsSync(join(dir, "tools", "ffmpeg", "1.2.3-test-x64", "bin", "ffmpeg")), true);

    res = await callHandler(stateHandler);
    assert.equal(res.json().tools[0].installed, true);
    assert.equal(res.json().tools[0].installedVersion, "1.2.3");

    // 参数与平台校验
    res = await callHandler(installHandler, {});
    assert.equal(res.status, 400);
    assert.equal(res.json().ok, false);
    assert.match(res.json().error, /缺少参数 tool/);
    res = await callHandler(installHandler, { tool: "node" });
    assert.equal(res.status, 400);
    assert.match(res.json().error, /工具名称无效/);
    res = await callHandler(installHandler, { tool: "git" });
    assert.equal(res.status, 400);
    assert.match(res.json().error, /暂无固定下载资源/);

    res = await callHandler(h.apis.get(BASE + "api/cancel"), { tool: "ffmpeg" });
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
    res = await callHandler(h.apis.get(BASE + "api/cancel"), { tool: "node" });
    assert.equal(res.status, 400);

    res = await callHandler(h.apis.get(BASE + "api/remove"), { tool: "ffmpeg" });
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
    assert.equal(res.json().removed, true);
    assert.equal(res.json().state.installed, false);
    assert.equal(existsSync(join(dir, "tools", "ffmpeg", "1.2.3-test-x64")), false);
    res = await callHandler(h.apis.get(BASE + "api/remove"), { tool: "ffmpeg" });
    assert.equal(res.json().removed, false);
    res = await callHandler(h.apis.get(BASE + "api/remove"), { tool: "node" });
    assert.equal(res.status, 400);

    await manager.close();
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("工具管理子插件入口：注册页面、只读状态工具 omni_toolbox_status，不提供模型触发的下载工具", async () => {
  const h = makeCtx();
  await applyToolbox(h.ctx);
  assert.ok(h.pages.has("/plugins/omni/toolbox/"));
  assert.equal(h.pages.get("/plugins/omni/toolbox/")!.entry.title, "工具管理");
  for (const suffix of ["api/state", "api/install", "api/cancel", "api/remove"]) assert.ok(h.apis.has(BASE + suffix), suffix);
  assert.deepEqual([...h.tools.keys()], ["omni_toolbox_status"]);
  const tool = h.tools.get("omni_toolbox_status");
  assert.equal(tool.danger, "safe");
  assert.equal(tool.schema.type, "object");
  assert.deepEqual(tool.schema.properties, {});

  const status = await tool.run({});
  assert.equal(status.status, "ok");
  assert.equal(typeof status.platform, "string");
  assert.deepEqual(status.tools.map((item: any) => item.id), ["ffmpeg", "git"]);
  for (const item of status.tools) {
    assert.equal(typeof item.supported, "boolean");
    assert.equal(typeof item.installed, "boolean");
    assert.equal(typeof item.name, "string");
  }
  assert.match(status.hint, /不会预置|不预置/);
  assert.match(status.hint, /工具管理/);
  assert.equal(JSON.stringify(status).includes("examples.test"), false);

  const page = await callHandler(h.pages.get("/plugins/omni/toolbox/")!.handler);
  assert.equal(page.status, 200);
  assert.match(page.body, /工具管理（omni\/toolbox）/);
  const stateRes = await callHandler(h.apis.get(BASE + "api/state"));
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.json().ok, true);
  assert.deepEqual(stateRes.json().tools.map((item: any) => item.id), ["ffmpeg", "git"]);
  // 不注册任何会触发下载/安装的工具（下载只能由设置页按钮触发）
  assert.deepEqual([...h.tools.keys()].filter((name) => /download|install|toolbox/.test(name) && name !== "omni_toolbox_status"), []);
  h.dispose();
});

test("父插件清单声明 toolbox 子插件，且插件内不预置 ffmpeg / git 二进制", async () => {
  const yaml = await readFile(new URL("../plugin.yaml", import.meta.url), "utf8");
  assert.match(yaml, /sub:\s*\[[^\]]*\btoolbox\b[^\]]*\]/);
  // 源码仓库内不应存在预置的可执行文件（工具由「工具管理」运行时下载到 data/tools）
  for (const relative of ["ffmpeg.exe", "ffprobe.exe", "git.exe", "sub/toolbox/ffmpeg", "sub/toolbox/git"]) {
    assert.equal(existsSync(new URL("../" + relative, import.meta.url)), false, relative);
  }
});
