/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ACCEPTED_ASSET_EXTENSIONS,
  ASSET_DEFAULTS,
  AssetLibrary,
  cleanAssetTitle,
  fileTypeOf,
  normalizeAssetConfig,
  normalizeAssetTags,
  personaFolderName,
  typeForMime,
} from "../sub/assets/assets.ts";
import { apply as applyAssets } from "../sub/assets/index.ts";
import { BASE, renderAssetsPage } from "../sub/assets/page.ts";
import { apply as applySvg } from "../sub/svg/index.ts";
import { apply as applyComfy } from "../sub/comfy/index.ts";
import { apply as applySing } from "../sub/sing/index.ts";
import { apply as applyParent } from "../index.ts";
import { DEFAULTS } from "../src/config.ts";
import { resolveWorkspacePath } from "../src/write.ts";
import { callHandler, fakeReq, makeCtx, wavBytes } from "./helpers.ts";

function parentService(dir: string, features = { listen: true, speak: true, read: true, write: true }) {
  const state = { features: { ...features } };
  const service = {
    apiVersion: "1.0.0",
    config: () => ({}),
    getFeatures: async () => ({ ...state.features }),
    featureEnabled: async (feature: keyof typeof features) => Boolean(state.features[feature]),
    workspaceRoot: async () => dir,
    resolveWorkspacePath: async (target: string) => resolveWorkspacePath(dir, target),
  };
  return { service, state };
}

function encodeMeta(meta: unknown): string {
  return Buffer.from(JSON.stringify(meta), "utf8").toString("base64url");
}

function readBodyHandlerResult(handler: (req: any, res: any, context: any) => any, url: string, options: { method?: string; headers?: Record<string, string> } = {}) {
  const req = fakeReq(undefined, options.headers ?? {});
  req.url = url;
  req.method = options.method ?? "GET";
  let status = 0;
  let headers: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const res: any = {
    writeHead(code: number, values: Record<string, any> = {}) {
      status = code;
      headers = Object.fromEntries(Object.entries(values).map(([key, value]) => [key.toLowerCase(), String(value)]));
      return res;
    },
    setHeader(name: string, value: any) {
      headers[String(name).toLowerCase()] = String(value);
    },
    end(chunk?: any) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    },
  };
  return Promise.resolve(handler(req, res, { signal: new AbortController().signal })).then(() => ({
    status,
    headers,
    bytes: Buffer.concat(chunks),
  }));
}

/* ================================ 配置与类型 ================================ */

test("normalizeAssetConfig：默认值、目录清理与数值夹紧", () => {
  const defaults = normalizeAssetConfig(undefined);
  assert.deepEqual(defaults, ASSET_DEFAULTS);
  assert.equal(defaults.libraryDir, "assets");
  assert.equal(defaults.maxFileMiB, 64);
  const custom = normalizeAssetConfig({
    enabled: false,
    libraryDir: "media\\library/",
    autoComfy: false,
    autoSvg: false,
    autoSing: false,
    autoDocuments: false,
    maxFileMiB: 99999,
  });
  assert.equal(custom.enabled, false);
  assert.equal(custom.libraryDir, "media/library");
  assert.equal(custom.autoComfy, false);
  assert.equal(custom.autoSvg, false);
  assert.equal(custom.autoSing, false);
  assert.equal(custom.autoDocuments, false);
  assert.equal(custom.maxFileMiB, 1024);
  assert.equal(normalizeAssetConfig({ libraryDir: "../escape" }).libraryDir, "assets");
  assert.equal(normalizeAssetConfig({ libraryDir: ".omni-assets" }).libraryDir, "assets");
  assert.equal(normalizeAssetConfig({ maxFileMiB: 0 }).maxFileMiB, 1);
  assert.equal(normalizeAssetConfig({ maxFileMiB: "abc" }).maxFileMiB, ASSET_DEFAULTS.maxFileMiB);
});

test("文件类型识别、MIME 映射、标题与标签清理", () => {
  assert.deepEqual(fileTypeOf("cat.PNG"), { kind: "image", mime: "image/png", ext: "png" });
  assert.equal(fileTypeOf("art/cat.svg")?.kind, "image");
  assert.equal(fileTypeOf("sing-1.wav")?.kind, "audio");
  assert.equal(fileTypeOf("文档.md")?.kind, "document");
  assert.equal(fileTypeOf("notes.pdf")?.kind, "document");
  assert.equal(fileTypeOf("script.js"), null);
  assert.equal(fileTypeOf(""), null);
  assert.equal(typeForMime("image/jpeg; charset=binary")?.ext, "jpg");
  assert.equal(typeForMime("audio/x-wav")?.ext, "wav");
  assert.equal(typeForMime("text/x-markdown")?.ext, "md");
  assert.equal(typeForMime("application/octet-stream"), null);
  assert.ok(ACCEPTED_ASSET_EXTENSIONS.includes("png"));
  assert.ok(ACCEPTED_ASSET_EXTENSIONS.includes("wav"));
  assert.ok(ACCEPTED_ASSET_EXTENSIONS.includes("md"));
  assert.equal(cleanAssetTitle("  a\n b  ", "fallback"), "a b");
  assert.equal(cleanAssetTitle("", "fallback"), "fallback");
  assert.deepEqual(normalizeAssetTags(" #cat, 风景，cat； # 猫 "), ["cat", "风景", "猫"]);
  assert.deepEqual(normalizeAssetTags(["a", "a", " b ", "", "x".repeat(80)]), ["a", "b", "x".repeat(40)]);
});

/* ================================ 资产库核心 ================================ */

test("AssetLibrary：保存字节、列表筛选/搜索、更新、文档预览与托管文件删除", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-core-"));
  try {
    const lib = new AssetLibrary({ root: dir, config: { ...ASSET_DEFAULTS, libraryDir: "library" } });
    const png = Buffer.from("fake-png-bytes-1");
    const image = await lib.saveBytes({
      bytes: png,
      filename: "cat.png",
      source: "agent",
      title: "小猫",
      tags: ["宠物", "猫"],
      note: "测试图片",
      prompt: "a cute cat",
      favorite: true,
      metadata: { width: 64, height: 64 },
    });
    assert.match(image.id, /^asset-/);
    assert.equal(image.kind, "image");
    assert.equal(image.path, `library/files/${image.id}.png`);
    assert.equal(image.mime, "image/png");
    assert.equal(image.size, png.length);
    assert.equal(image.managed, true);
    assert.equal(await readFile(join(dir, image.path), "utf8"), "fake-png-bytes-1");

    const doc = await lib.saveBytes({
      bytes: Buffer.from("# 标题\n\n正文内容 markdown"),
      filename: "notes.md",
      source: "document",
      title: "我的笔记",
      tags: "笔记, 工作",
      prompt: "摘要",
    });
    assert.equal(doc.kind, "document");
    assert.equal(doc.mime, "text/markdown");
    assert.deepEqual(doc.tags, ["笔记", "工作"]);

    const audio = await lib.saveBytes({
      bytes: wavBytes(0.1),
      filename: "song.wav",
      source: "sing",
      title: "演唱测试",
    });
    assert.equal(audio.kind, "audio");
    assert.equal(audio.mime, "audio/wav");

    // 列表/统计/筛选/搜索/排序/分页
    const all = await lib.list({});
    assert.equal(all.total, 3);
    assert.deepEqual(all.stats.kinds, { image: 1, audio: 1, document: 1 });
    assert.equal(all.stats.bytes, png.length + Buffer.byteLength("# 标题\n\n正文内容 markdown") + wavBytes(0.1).length);
    assert.equal(all.stats.favorites, 1);
    assert.equal(all.assets.every((item) => item.missing === false), true);
    assert.deepEqual((await lib.list({ kind: "image" })).assets.map((item) => item.id), [image.id]);
    assert.deepEqual((await lib.list({ source: "sing" })).assets.map((item) => item.id), [audio.id]);
    assert.deepEqual((await lib.list({ tag: "宠物" })).assets.map((item) => item.id), [image.id]);
    assert.deepEqual((await lib.list({ favorite: true })).assets.map((item) => item.id), [image.id]);
    assert.deepEqual((await lib.list({ q: "我的笔记" })).assets.map((item) => item.id), [doc.id]);
    assert.deepEqual((await lib.list({ q: "cute cat" })).assets.map((item) => item.id), [image.id]);
    assert.deepEqual((await lib.list({ sort: "title" })).assets.map((item) => item.title).length, 3);
    const page1 = await lib.list({ limit: 2, offset: 0 });
    assert.equal(page1.assets.length, 2);
    assert.equal(page1.total, 3);
    assert.equal((await lib.list({ limit: 2, offset: 2 })).assets.length, 1);

    // get / 更新 / 预览
    const got = await lib.get(image.id);
    assert.equal(got?.title, "小猫");
    assert.equal(await lib.get("asset-not-exist"), null);
    const updated = await lib.update(doc.id, { title: "新标题", tags: ["新标签"], note: "备注", favorite: true, metadata: { author: "agent" } });
    assert.equal(updated.title, "新标题");
    assert.deepEqual(updated.tags, ["新标签"]);
    assert.equal(updated.note, "备注");
    assert.equal(updated.favorite, true);
    const preview = await lib.preview(doc.id, 500);
    assert.equal(preview.previewKind, "text");
    assert.match(preview.text, /正文内容 markdown/);
    const imagePreview = await lib.preview(image.id);
    assert.equal(imagePreview.previewKind, "none");
    assert.equal(imagePreview.text, "");

    // 读取文件内容
    const file = await lib.readFile(image.id);
    assert.equal(file.bytes.toString("utf8"), "fake-png-bytes-1");

    // 外部引用文件：登记、同路径 upsert 保留用户元数据、缺失标记、删除策略
    await mkdir(join(dir, "pics"), { recursive: true });
    await writeFile(join(dir, "pics", "ext.png"), "ext-image-v1");
    const ext = await lib.registerFile({
      path: "pics/ext.png",
      source: "comfyui",
      kind: "image",
      title: "外部图",
      tags: ["ai"],
      metadata: { seed: 1 },
    });
    assert.equal(ext.managed, false);
    assert.equal(ext.path, "pics/ext.png");
    await lib.update(ext.id, { title: "用户改的标题", note: "保留我" });
    await writeFile(join(dir, "pics", "ext.png"), "ext-image-v2-longer");
    const upserted = await lib.registerFile({
      path: "pics/ext.png",
      source: "comfyui",
      kind: "image",
      title: "自动标题",
      tags: ["auto"],
      prompt: "prompt text",
      metadata: { seed: 2 },
    });
    assert.equal(upserted.id, ext.id);
    assert.equal(upserted.title, "用户改的标题", "自动收录不覆盖用户编辑的标题");
    assert.equal(upserted.note, "保留我");
    assert.deepEqual(upserted.tags, ["ai", "auto"]);
    assert.equal(upserted.prompt, "prompt text");
    assert.equal(upserted.metadata.seed, 2);
    assert.equal(upserted.size, Buffer.byteLength("ext-image-v2-longer"));
    // replaceMeta=true 显式覆盖
    const replaced = await lib.registerFile({
      path: "pics/ext.png",
      source: "agent",
      title: "覆盖标题",
      tags: ["only"],
      note: "覆盖备注",
      replaceMeta: true,
    });
    assert.equal(replaced.title, "覆盖标题");
    assert.deepEqual(replaced.tags, ["only"]);
    assert.equal(replaced.note, "覆盖备注");

    // 外部文件删除默认保留源文件；deleteFile=true 才删
    const removedExt = await lib.remove(ext.id, {});
    assert.equal(removedExt.removed, true);
    assert.equal(removedExt.fileDeleted, false);
    assert.equal(existsSync(join(dir, "pics", "ext.png")), true);

    await lib.registerFile({ path: "pics/ext.png", source: "agent" });
    const extAgain = (await lib.list({ q: "pics/ext.png" })).assets[0];
    await rm(join(dir, "pics", "ext.png"));
    const missing = await lib.get(extAgain.id);
    assert.equal(missing?.missing, true);
    await lib.registerFile({ path: "pics/ext.png", source: "agent" }).catch(() => null);
    await writeFile(join(dir, "pics", "ext.png"), "again");
    await lib.registerFile({ path: "pics/ext.png", source: "agent" });
    const beforeDelete = (await lib.list({ q: "pics/ext.png" })).assets[0];
    const removedWithFile = await lib.remove(beforeDelete.id, { deleteFile: true });
    assert.equal(removedWithFile.fileDeleted, true);
    assert.equal(existsSync(join(dir, "pics", "ext.png")), false);

    // 托管文件删除会一并删除文件
    const removedImage = await lib.remove(image.id, {});
    assert.equal(removedImage.removed, true);
    assert.equal(removedImage.fileDeleted, true);
    assert.equal(existsSync(join(dir, image.path)), false);

    // 再次删除返回 removed=false
    assert.equal((await lib.remove(image.id)).removed, false);
    assert.deepEqual((await lib.list({})).assets.map((item) => item.id).sort(), [audio.id, doc.id].sort());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AssetLibrary：拒绝越界路径、符号链接、不支持类型、kind 不匹配、空内容与超限，损坏索引自动备份", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-safety-"));
  try {
    // 工作区目录尚未创建时首次保存应自动创建目录（宿主默认工作区可能尚未生成）
    const freshRoot = join(dir, "fresh", "workspace");
    const freshLib = new AssetLibrary({ root: freshRoot });
    const freshAsset = await freshLib.saveBytes({ bytes: Buffer.from("fresh"), filename: "fresh.png" });
    assert.equal(await readFile(join(freshRoot, freshAsset.path), "utf8"), "fresh");
    assert.equal((await freshLib.list({})).total, 1);

    const lib = new AssetLibrary({ root: dir, config: { ...ASSET_DEFAULTS, maxFileMiB: 1 } });
    await assert.rejects(() => lib.saveBytes({ bytes: Buffer.from("x"), filename: "script.js" }), /不支持的文件类型/);
    await assert.rejects(() => lib.saveBytes({ bytes: Buffer.from("x"), filename: "cat.png", kind: "document" }), /不匹配/);
    await assert.rejects(() => lib.saveBytes({ bytes: Buffer.alloc(0), filename: "cat.png" }), /为空/);
    await assert.rejects(() => lib.saveBytes({ bytes: Buffer.alloc(1024 * 1024 + 1), filename: "big.png" }), /超过资产库单文件上限/);
    await assert.rejects(() => lib.saveBytes({ bytes: Buffer.from("x") }), /无法识别文件类型/);
    await assert.rejects(() => lib.registerFile({ path: "../outside.png" }), /路径越界/);
    await assert.rejects(() => lib.registerFile({ path: "missing.png" }), /文件不存在/);
    await assert.rejects(() => lib.registerFile({ path: "dir" }), /不是普通文件|文件不存在/);

    // 目录不能当文件登记
    await mkdir(join(dir, "adir"));
    await assert.rejects(() => lib.registerFile({ path: "adir" }), /不是普通文件/);
    // 符号链接拒绝
    await writeFile(join(dir, "real.png"), "data");
    const linkPath = join(dir, "link.png");
    let linkMade = false;
    try {
      const { symlink } = await import("node:fs/promises");
      await symlink("real.png", linkPath);
      linkMade = true;
    } catch { /* Windows 无权限时跳过 */ }
    if (linkMade) await assert.rejects(() => lib.registerFile({ path: "link.png" }), /不是普通文件/);

    // 索引损坏：备份并返回空库
    await mkdir(join(dir, ".omni-assets"), { recursive: true });
    await writeFile(join(dir, ".omni-assets", "index.json"), "{not-json", "utf8");
    const empty = await lib.list({});
    assert.equal(empty.total, 0);
    const files = await readdir(join(dir, ".omni-assets"));
    assert.ok(files.some((name) => name.startsWith("index.corrupt-")), "损坏索引应被备份");
    assert.equal(files.includes("index.json"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ================================ 子插件页面、API 与工具 ================================ */

test("资产库子插件：注册页面/API/五个工具/服务，页面脚本可解析，启用开关即时下线工具", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-plugin-"));
  try {
    const { service } = parentService(dir);
    const h = makeCtx({ configs: { "config.json": { enabled: true, libraryDir: "assets", maxFileMiB: 8 } }, services: { omni: service } });
    await applyAssets(h.ctx);
    assert.ok(h.pages.has(BASE));
    assert.equal(h.pages.get(BASE)!.entry.title, "资产库");
    assert.equal(h.pages.get(BASE)!.entry.settings, true);
    assert.equal(h.pages.get(BASE)!.entry.navigation, true);
    assert.ok(h.pages.has(BASE + "file"), "文件读取 GET 路由应注册且无入口");
    assert.equal(h.pages.get(BASE + "file")!.entry, undefined);
    for (const suffix of ["api/status", "api/config", "api/list", "api/detail", "api/update", "api/delete", "api/import", "api/upload"]) {
      assert.ok(h.apis.has(BASE + suffix), `缺少 API：${suffix}`);
    }
    assert.deepEqual([...h.tools.keys()].sort(), ["omni_asset_delete", "omni_asset_get", "omni_asset_list", "omni_asset_save", "omni_asset_update"]);
    assert.equal(h.tools.get("omni_asset_list").danger, "safe");
    assert.equal(h.tools.get("omni_asset_save").danger, "ask");
    assert.equal(h.tools.get("omni_asset_delete").danger, "ask");
    assert.ok(h.services.has("omni-assets"));
    assert.equal(h.services.get("omni-assets").isEnabled(), true);
    assert.equal("extensions" in h.services.get("omni-assets"), true);

    const page = await callHandler(h.pages.get(BASE)!.handler);
    assert.equal(page.status, 200);
    assert.match(page.headers["content-type"], /text\/html/);
    assert.match(page.headers["content-security-policy"], /img-src 'self'/);
    assert.match(page.headers["content-security-policy"], /media-src 'self'/);
    assert.match(page.body, /资产库（omni\/assets）/);
    assert.match(page.body, /id="enabled"/);
    assert.match(page.body, /id="kindFilter"/);
    assert.match(page.body, /id="uploadBtn"/);
    assert.match(page.body, /id="importBtn"/);
    assert.match(page.body, /id="overlay"/);
    assert.match(page.body, /autoComfy/);
    assert.match(page.body, /autoDocuments/);
    const script = /<script>([\s\S]*?)<\/script>/.exec(page.body)?.[1];
    assert.ok(script);
    assert.doesNotThrow(() => new Function(script!));
    assert.match(script!, /api\/list/);
    assert.match(script!, /api\/upload/);
    assert.match(script!, /api\/import/);
    assert.match(script!, /method:'POST'/);
    const rendered = renderAssetsPage(ASSET_DEFAULTS, "状态测试");
    assert.match(rendered, /状态测试/);

    // 状态 API
    let res = await callHandler(h.apis.get(BASE + "api/status"));
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
    assert.equal(res.json().config.libraryDir, "assets");
    assert.equal(res.json().stats.total, 0);

    // 即时停用：工具下线，旧定义调用报停用；再启用恢复
    res = await callHandler(h.apis.get(BASE + "api/config"), { enabled: false });
    assert.equal(res.status, 200);
    assert.equal(res.json().config.enabled, false);
    assert.equal(h.tools.has("omni_asset_save"), false);
    assert.equal(h.tools.has("omni_asset_list"), false);
    const disabledRun = await h.services.get("omni-assets").autoRegister({ path: "x.png", source: "comfyui" });
    assert.equal(disabledRun, null);
    res = await callHandler(h.apis.get(BASE + "api/config"), { enabled: true });
    assert.equal(res.status, 200);
    assert.equal(h.tools.has("omni_asset_save"), true);
    // 保存配置规范化
    res = await callHandler(h.apis.get(BASE + "api/config"), { libraryDir: "../bad", maxFileMiB: 99999, autoSing: false });
    assert.equal(res.json().config.libraryDir, "assets");
    assert.equal(res.json().config.maxFileMiB, 1024);
    assert.equal(res.json().config.autoSing, false);
    assert.equal(h.configs.get("config.json").autoSing, false);

    // 工具端到端：content/base64/path 保存、list/get/update/delete
    const saveTool = h.tools.get("omni_asset_save");
    const savedDoc = await saveTool.run({ content: "# 文档\n正文", filename: "note.md", title: "笔记", tags: ["工作"] });
    assert.equal(savedDoc.status, "ok");
    assert.equal(savedDoc.asset.kind, "document");
    assert.equal(savedDoc.asset.source, "agent");
    assert.equal(savedDoc.asset.path.startsWith("assets/files/"), true);
    assert.equal(await readFile(join(dir, savedDoc.asset.path), "utf8"), "# 文档\n正文");

    const pngBase64 = Buffer.from("PNG-DATA-XYZ").toString("base64");
    const savedImage = await saveTool.run({ base64: `data:image/png;base64,${pngBase64}`, filename: "cat.png", title: "图", note: "备注", prompt: "cat", favorite: true });
    assert.equal(savedImage.status, "ok");
    assert.equal(savedImage.asset.kind, "image");
    assert.equal(savedImage.asset.mime, "image/png");
    assert.equal(savedImage.asset.favorite, true);

    await mkdir(join(dir, "docs"), { recursive: true });
    await writeFile(join(dir, "docs", "ext.md"), "# 外部文档");
    const savedPath = await saveTool.run({ path: "docs/ext.md", title: "外部登记", tags: "a,b" });
    assert.equal(savedPath.status, "ok");
    assert.equal(savedPath.asset.managed, false);
    assert.equal(savedPath.asset.path, "docs/ext.md");

    const badBoth = await saveTool.run({ path: "docs/ext.md", content: "x" });
    assert.equal(badBoth.status, "error");
    assert.match(badBoth.error, /只能提供一个/);
    const badB64 = await saveTool.run({ base64: "!!!not-base64!!!", filename: "x.png" });
    assert.equal(badB64.status, "error");
    const badExt = await saveTool.run({ content: "x", filename: "app.js" });
    assert.equal(badExt.status, "error");
    assert.match(badExt.error, /不支持的文件类型/);
    const badEscape = await saveTool.run({ path: "../outside.md" });
    assert.equal(badEscape.status, "error");
    assert.match(badEscape.error, /路径越界/);

    const listTool = h.tools.get("omni_asset_list");
    const listed = await listTool.run({ kind: "image" });
    assert.equal(listed.status, "ok");
    assert.equal(listed.total, 1);
    assert.equal(listed.assets[0].id, savedImage.asset.id);
    assert.equal(listed.stats.total, 3);
    const searched = await listTool.run({ q: "外部登记" });
    assert.equal(searched.status, "ok");
    assert.equal(searched.total, 1);

    const getTool = h.tools.get("omni_asset_get");
    const got = await getTool.run({ id: savedDoc.asset.id });
    assert.equal(got.status, "ok");
    assert.equal(got.asset.title, "笔记");
    const missing = await getTool.run({ id: "asset-nope" });
    assert.equal(missing.status, "error");

    const updateTool = h.tools.get("omni_asset_update");
    const updated = await updateTool.run({ id: savedDoc.asset.id, title: "改名", tags: ["新"], favorite: true });
    assert.equal(updated.status, "ok");
    assert.equal(updated.asset.title, "改名");
    assert.deepEqual(updated.asset.tags, ["新"]);
    assert.equal((await updateTool.run({ id: savedDoc.asset.id })).status, "error");

    const deleteTool = h.tools.get("omni_asset_delete");
    const deleted = await deleteTool.run({ id: savedImage.asset.id });
    assert.equal(deleted.status, "ok");
    assert.equal(deleted.fileDeleted, true);
    assert.equal(existsSync(join(dir, savedImage.asset.path)), false);
    // 外部引用默认保留源文件
    const deletedExt = await deleteTool.run({ id: savedPath.asset.id });
    assert.equal(deletedExt.status, "ok");
    assert.equal(deletedExt.fileDeleted, false);
    assert.equal(existsSync(join(dir, "docs", "ext.md")), true);
    assert.equal((await deleteTool.run({ id: savedPath.asset.id })).status, "error");

    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("资产库页面 API：上传（原始字节流）、导入、详情/预览、更新、列表筛选与文件读取（含 Range）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-api-"));
  try {
    const { service } = parentService(dir);
    const h = makeCtx({ configs: { "config.json": { enabled: true, libraryDir: "assets", maxFileMiB: 4 } }, services: { omni: service } });
    await applyAssets(h.ctx);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
    let res = await callHandler(h.apis.get(BASE + "api/upload"), pngBytes, {
      "content-type": "application/octet-stream",
      "x-asset-meta": encodeMeta({ filename: "upload.PNG", tags: ["上传"] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
    const uploaded = res.json().asset;
    assert.equal(uploaded.kind, "image");
    assert.equal(uploaded.source, "upload");
    assert.equal(uploaded.path, `assets/files/${uploaded.id}.png`);
    assert.deepEqual(await readFile(join(dir, uploaded.path)), pngBytes);

    // 上传错误：缺元数据/缺文件名/不支持类型/空文件
    res = await callHandler(h.apis.get(BASE + "api/upload"), pngBytes, { "content-type": "application/octet-stream" });
    assert.equal(res.status, 400);
    assert.match(res.json().error, /X-Asset-Meta/);
    res = await callHandler(h.apis.get(BASE + "api/upload"), pngBytes, { "x-asset-meta": encodeMeta({}) });
    assert.equal(res.status, 400);
    assert.match(res.json().error, /文件名/);
    res = await callHandler(h.apis.get(BASE + "api/upload"), Buffer.from("x"), { "x-asset-meta": encodeMeta({ filename: "run.exe" }) });
    assert.equal(res.status, 400);
    assert.match(res.json().error, /不支持的文件类型/);
    res = await callHandler(h.apis.get(BASE + "api/upload"), Buffer.alloc(0), { "x-asset-meta": encodeMeta({ filename: "a.png" }) });
    assert.equal(res.status, 400);

    // 上传文本 -> 文档预览
    res = await callHandler(h.apis.get(BASE + "api/upload"), Buffer.from("# 上传文档\n内容内容"), {
      "x-asset-meta": encodeMeta({ filename: "readme.md", title: "上传文档", tags: "文档,上传" }),
    });
    assert.equal(res.status, 200);
    const uploadedDoc = res.json().asset;
    assert.equal(uploadedDoc.kind, "document");

    // 导入工作区已有文件
    await mkdir(join(dir, "docs"), { recursive: true });
    await writeFile(join(dir, "docs", "ext.txt"), "外部文本内容");
    res = await callHandler(h.apis.get(BASE + "api/import"), { path: "docs/ext.txt", title: "外部文本" });
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
    const imported = res.json().asset;
    assert.equal(imported.source, "import");
    assert.equal(imported.managed, false);
    // 重复导入同一路径 -> 复用记录并保留用户元数据
    await callHandler(h.apis.get(BASE + "api/update"), { id: imported.id, note: "保留备注" });
    res = await callHandler(h.apis.get(BASE + "api/import"), { path: "docs/ext.txt", title: "另一个标题" });
    assert.equal(res.json().asset.id, imported.id);
    assert.equal(res.json().asset.title, "外部文本");
    assert.equal(res.json().asset.note, "保留备注");
    res = await callHandler(h.apis.get(BASE + "api/import"), { path: "../evil.txt" });
    assert.equal(res.status, 400);
    assert.match(res.json().error, /路径越界/);

    // 列表筛选
    res = await callHandler(h.apis.get(BASE + "api/list"), { kind: "image" });
    assert.equal(res.json().total, 1);
    assert.equal(res.json().assets[0].id, uploaded.id);
    res = await callHandler(h.apis.get(BASE + "api/list"), { source: "import" });
    assert.equal(res.json().total, 1);
    res = await callHandler(h.apis.get(BASE + "api/list"), { q: "外部文本" });
    assert.equal(res.json().total, 1);
    res = await callHandler(h.apis.get(BASE + "api/list"), { favorite: true });
    assert.equal(res.json().total, 0);

    // 详情/预览/更新
    res = await callHandler(h.apis.get(BASE + "api/detail"), { id: uploadedDoc.id });
    assert.equal(res.status, 200);
    assert.equal(res.json().previewKind, "text");
    assert.match(res.json().text, /上传文档/);
    res = await callHandler(h.apis.get(BASE + "api/detail"), { id: uploaded.id });
    assert.equal(res.json().previewKind, "none");
    res = await callHandler(h.apis.get(BASE + "api/update"), { id: uploaded.id, title: "改图", tags: ["x", "y"], favorite: true, note: "备注" });
    assert.equal(res.status, 200);
    assert.equal(res.json().asset.title, "改图");
    assert.equal(res.json().asset.favorite, true);
    assert.equal(res.json().asset.note, "备注");
    res = await callHandler(h.apis.get(BASE + "api/list"), { favorite: true });
    assert.equal(res.json().total, 1);

    // 文件读取 GET + Range
    const fileHandler = h.pages.get(BASE + "file")!.handler;
    let out = await readBodyHandlerResult(fileHandler, `${BASE}file?id=${uploaded.id}`);
    assert.equal(out.status, 200);
    assert.equal(out.headers["content-type"], "image/png");
    assert.match(out.headers["content-disposition"], /^inline;/);
    assert.match(out.headers["content-security-policy"], /sandbox/);
    assert.equal(out.headers["x-content-type-options"], "nosniff");
    assert.deepEqual(out.bytes, pngBytes);
    out = await readBodyHandlerResult(fileHandler, `${BASE}file?id=${uploaded.id}&download=1`);
    assert.match(out.headers["content-disposition"], /^attachment;/);
    out = await readBodyHandlerResult(fileHandler, `${BASE}file?id=${uploaded.id}`, { headers: { range: "bytes=0-3" } });
    assert.equal(out.status, 206);
    assert.equal(out.headers["content-range"], `bytes 0-3/${pngBytes.length}`);
    assert.deepEqual(out.bytes, pngBytes.subarray(0, 4));
    out = await readBodyHandlerResult(fileHandler, `${BASE}file?id=${uploaded.id}`, { headers: { range: "bytes=-4" } });
    assert.equal(out.status, 206);
    assert.deepEqual(out.bytes, pngBytes.subarray(-4));
    out = await readBodyHandlerResult(fileHandler, `${BASE}file?id=nope`);
    assert.equal(out.status, 404);
    out = await readBodyHandlerResult(fileHandler, `${BASE}file?id=${uploadedDoc.id}`);
    assert.equal(out.headers["content-type"], "text/markdown");
    assert.match(out.bytes.toString("utf8"), /上传文档/);

    // 删除：托管文件一并删除；外部引用默认保留
    res = await callHandler(h.apis.get(BASE + "api/delete"), { id: uploaded.id });
    assert.equal(res.status, 200);
    assert.equal(res.json().removed, true);
    assert.equal(res.json().fileDeleted, true);
    assert.equal(existsSync(join(dir, uploaded.path)), false);
    res = await callHandler(h.apis.get(BASE + "api/delete"), { id: imported.id });
    assert.equal(res.json().fileDeleted, false);
    assert.equal(existsSync(join(dir, "docs", "ext.txt")), true);
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ================================ 自动收录与集成 ================================ */

test("自动收录服务：按来源与开关过滤，非支持类型跳过，失败不抛出", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-auto-"));
  try {
    const { service } = parentService(dir);
    const h = makeCtx({ configs: { "config.json": { enabled: true, autoComfy: true, autoSvg: false, autoSing: true, autoDocuments: true } }, services: { omni: service } });
    await applyAssets(h.ctx);
    const assets = h.services.get("omni-assets");

    await mkdir(join(dir, "comfy"), { recursive: true });
    await writeFile(join(dir, "comfy", "a.png"), "png");
    const comfy = await assets.autoRegister({ path: "comfy/a.png", source: "comfyui", kind: "image", prompt: "cat", metadata: { seed: 1 } });
    assert.ok(comfy?.id);
    assert.equal(comfy.source, "comfyui");
    assert.equal(comfy.prompt, "cat");

    await mkdir(join(dir, "art"), { recursive: true });
    await writeFile(join(dir, "art", "a.svg"), "<svg></svg>");
    assert.equal(await assets.autoRegister({ path: "art/a.svg", source: "svg" }), null, "autoSvg=false 时不收录");
    assert.equal(await assets.autoRegister({ path: "art/a.svg", source: "unknown" }), null);

    await mkdir(join(dir, "audio"), { recursive: true });
    await writeFile(join(dir, "audio", "s.wav"), wavBytes(0.1));
    const sing = await assets.autoRegister({ path: "audio/s.wav", source: "sing", prompt: "歌词" });
    assert.ok(sing?.id);
    assert.equal(sing.kind, "audio");

    await mkdir(join(dir, "docs"), { recursive: true });
    await writeFile(join(dir, "docs", "n.md"), "# n");
    await writeFile(join(dir, "docs", "app.js"), "console.log(1)");
    const doc = await assets.autoRegister({ path: "docs/n.md", source: "document" });
    assert.ok(doc?.id);
    assert.equal(doc.kind, "document");
    assert.equal(await assets.autoRegister({ path: "docs/app.js", source: "document" }), null, "非文档扩展名不自动收录");
    assert.equal(await assets.autoRegister({ path: "docs/missing.md", source: "document" }), null, "文件不存在时失败不抛出");
    assert.ok((await assets.list({})).total === 3);

    const svc = h.services.get("omni-assets");
    assert.equal(typeof svc.registerFile, "function");
    assert.equal(typeof svc.saveBytes, "function");
    assert.equal(typeof svc.update, "function");
    assert.equal(typeof svc.remove, "function");
    assert.equal(typeof svc.get, "function");
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SVG 画作自动收录到资产库，关闭自动收录后不再新增", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-svg-"));
  try {
    const { service } = parentService(dir);
    const h = makeCtx({ configs: { "config.json": { enabled: true } }, services: { omni: service } });
    await applyAssets(h.ctx);
    // 模拟真实宿主中子插件独立配置：切换共享测试配置为 SVG 配置后再启动 SVG
    h.configs.set("config.json", { enabled: true, outputDir: "art", maxBytes: 100000 });
    await applySvg(h.ctx);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="red"/></svg>';
    const drawn = await h.tools.get("omni_svg_draw").run({ svg, filename: "drawing" });
    assert.equal(drawn.status, "ok");
    assert.equal(drawn.path, "art/drawing.svg");
    assert.ok(drawn.assetId, "SVG 绘制结果应带 assetId");
    const list = await h.tools.get("omni_asset_list").run({ source: "svg" });
    assert.equal(list.total, 1);
    assert.equal(list.assets[0].id, drawn.assetId);
    assert.equal(list.assets[0].kind, "image");
    assert.equal(list.assets[0].mime, "image/svg+xml");
    assert.equal(list.assets[0].path, "art/drawing.svg");
    assert.equal(list.assets[0].title, "drawing");
    assert.equal(list.assets[0].metadata.width, "120");
    assert.equal(list.assets[0].metadata.height, "80");
    assert.equal(list.assets[0].metadata.viewBox, "0 0 120 80");

    // 关闭自动收录 SVG：资产库配置接口保存 autoSvg=false（测试里先恢复共享配置为资产库配置）
    h.configs.set("config.json", { enabled: true, libraryDir: "assets", autoComfy: true, autoSvg: true, autoSing: true, autoDocuments: true, maxFileMiB: 64 });
    const saved = await callHandler(h.apis.get(BASE + "api/config"), { autoSvg: false });
    assert.equal(saved.status, 200);
    assert.equal(saved.json().config.autoSvg, false);
    const drawn2 = await h.tools.get("omni_svg_draw").run({ svg, filename: "drawing2" });
    assert.equal(drawn2.status, "ok");
    assert.equal("assetId" in drawn2, false, "关闭自动收录后 SVG 结果不应带 assetId");
    assert.equal((await h.tools.get("omni_asset_list").run({ source: "svg" })).total, 1);
    assert.equal(await h.services.get("omni-assets").autoRegister({ path: "art/drawing.svg", source: "svg" }), null);
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ComfyUI 生成图自动收录到资产库（带 assetId、提示词/种子/参数元数据）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-comfy-"));
  const imageBytes = Buffer.from("fake-comfy-image-png-bytes");
  let historyCount = 0;
  const server = (await import("node:http")).createServer(async (req, res) => {
    const url = String(req.url ?? "");
    for await (const _chunk of req) { /* drain */ }
    if (url === "/object_info/CheckpointLoaderSimple") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [["auto-ckpt.safetensors"]] } } } }));
      return;
    }
    if (url === "/prompt" && req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ prompt_id: "job-1" }));
      return;
    }
    if (url === "/history/job-1") {
      historyCount += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (historyCount === 1) res.end("{}");
      else res.end(JSON.stringify({ "job-1": { outputs: { "7": { images: [{ filename: "cat_01.png", subfolder: "whalelife/omni", type: "output" }] } } } }));
      return;
    }
    if (url.startsWith("/view?")) {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(imageBytes);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const { service } = parentService(dir);
    const h = makeCtx({ configs: { "config.json": { enabled: true } }, services: { omni: service } });
    await applyAssets(h.ctx);
    h.configs.set("config.json", {
      enabled: true,
      baseUrl,
      apiKey: "",
      checkpoint: "",
      width: 512,
      height: 512,
      steps: 20,
      cfg: 7,
      sampler: "euler",
      scheduler: "normal",
      negativePrompt: "",
      timeoutMs: 10000,
      pollIntervalMs: 100,
      outputDir: "pics",
      clientId: "omni-assets-test",
    });
    await applyComfy(h.ctx);
    const generated = await h.tools.get("omni_comfy_generate").run({
      prompt: "一只橘猫",
      negativePrompt: "blurry",
      width: 320,
      height: 240,
      steps: 8,
      seed: 11,
    });
    assert.equal(generated.status, "ok");
    assert.equal(generated.images.length, 1);
    assert.ok(generated.images[0].assetId, "ComfyUI 生图结果应带 assetId");
    assert.deepEqual(await readFile(join(dir, "pics", "cat_01.png")), imageBytes);
    const list = await h.tools.get("omni_asset_list").run({ source: "comfyui" });
    assert.equal(list.status, "ok");
    assert.equal(list.total, 1);
    const asset = list.assets[0];
    assert.equal(asset.id, generated.images[0].assetId);
    assert.equal(asset.kind, "image");
    assert.equal(asset.path, "pics/cat_01.png");
    assert.equal(asset.title, "一只橘猫");
    assert.equal(asset.prompt, "一只橘猫");
    assert.equal(asset.managed, false);
    assert.equal(asset.metadata.promptId, "job-1");
    assert.equal(asset.metadata.seed, 11);
    assert.equal(asset.metadata.checkpoint, "auto-ckpt.safetensors");
    assert.equal(asset.metadata.filename, "cat_01.png");
    assert.equal(asset.metadata.subfolder, "whalelife/omni");
    assert.equal(asset.metadata.negativePrompt, "blurry");
    assert.equal(asset.metadata.width, 320);
    assert.equal(asset.metadata.height, 240);
    assert.equal(asset.metadata.steps, 8);
    assert.equal(asset.metadata.cfg, 7);
    assert.equal(asset.metadata.sampler, "euler");
    assert.equal(asset.metadata.scheduler, "normal");
    h.dispose();
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("唱歌输出自动收录到资产库（带 assetId 与来源/歌词元数据）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-sing-"));
  try {
    const { service } = parentService(dir);
    const h = makeCtx({ configs: { "config.json": { enabled: true } }, services: { omni: service } });
    await applyAssets(h.ctx);
    const wav = wavBytes(0.2);
    const server = (await import("node:http")).createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (req.url === "/sing") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ audio_base64: wav.toString("base64") }));
      } else {
        res.writeHead(404);
        res.end("{}");
      }
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      h.configs.set("config.json", {
        enabled: true,
        style: "custom",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "",
        path: "/sing",
        model: "",
        voice: "soprano",
        language: "zh",
        format: "wav",
        maxChars: 500,
        timeoutMs: 10000,
        extraJson: "",
      });
      await applySing(h.ctx);
      const result = await h.tools.get("omni_sing").run({ text: "唱一首歌" });
      assert.equal(result.status, "ok");
      assert.ok(result.assetId, "唱歌结果应带 assetId");
      const list = await h.tools.get("omni_asset_list").run({ source: "sing" });
      assert.equal(list.total, 1);
      const asset = list.assets[0];
      assert.equal(asset.id, result.assetId);
      assert.equal(asset.kind, "audio");
      assert.equal(asset.path, result.path);
      assert.equal(asset.prompt, "唱一首歌");
      assert.equal(asset.title, "演唱 · 唱一首歌");
      assert.equal(asset.metadata.voice, "soprano");
      assert.ok(asset.metadata.seconds > 0);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Agent 写入/编辑文档自动收录：首次写入生成资产，编辑复用同一资产并更新元数据，非文档文件跳过", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-doc-"));
  try {
    // 真实宿主中父插件先启动并提供 omni 服务，子插件随后加载（测试里共享配置 map，先父后子切换配置内容）
    const h = makeCtx({ configs: { "config.json": { ...DEFAULTS, workspaceRoot: dir } } });
    await applyParent(h.ctx);
    h.configs.set("config.json", { enabled: true });
    await applyAssets(h.ctx);

    const write = await h.tools.get("omni_file_write").run({ path: "docs/guide.md", content: "# 指南\n第一版" });
    assert.equal(write.status, "ok");
    assert.ok(write.assetId, "写入文档应返回 assetId");
    const listed = await h.tools.get("omni_asset_list").run({ kind: "document" });
    assert.equal(listed.total, 1);
    const doc = listed.assets[0];
    assert.equal(doc.id, write.assetId);
    assert.equal(doc.path, "docs/guide.md");
    assert.equal(doc.source, "document");
    assert.equal(doc.managed, false);
    assert.equal(doc.metadata.lastAction, "write");
    assert.equal(doc.title, "guide");

    const edit = await h.tools.get("omni_file_edit").run({ path: "docs/guide.md", oldText: "第一版", newText: "第二版" });
    assert.equal(edit.status, "ok");
    assert.equal(edit.assetId, write.assetId, "编辑同一文档应复用资产记录");
    const after = await h.tools.get("omni_asset_get").run({ id: write.assetId });
    assert.equal(after.status, "ok");
    assert.equal(after.asset.metadata.lastAction, "edit");
    assert.equal(after.asset.metadata.lastEditedBy, "agent");
    assert.equal(after.asset.size, Buffer.byteLength("# 指南\n第二版", "utf8"));
    assert.equal((await h.tools.get("omni_asset_list").run({})).total, 1, "同一路径不应重复创建记录");

    // 非文档文件不收录
    const script = await h.tools.get("omni_file_write").run({ path: "scripts/a.js", content: "console.log(1)" });
    assert.equal(script.status, "ok");
    assert.equal("assetId" in script, false);
    assert.equal((await h.tools.get("omni_asset_list").run({})).total, 1);

    // 文档预览包含最新内容
    const detail = await callHandler(h.apis.get(BASE + "api/detail"), { id: write.assetId });
    assert.equal(detail.status, 200);
    assert.equal(detail.json().previewKind, "text");
    assert.match(detail.json().text, /第二版/);

    // 外部文档删除默认保留源文件
    const removed = await h.tools.get("omni_asset_delete").run({ id: write.assetId });
    assert.equal(removed.status, "ok");
    assert.equal(removed.fileDeleted, false);
    assert.equal(existsSync(join(dir, "docs", "guide.md")), true);
    assert.equal((await lstat(join(dir, ".omni-assets", "index.json"))).isFile(), true);
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ================================ 人格专属文件夹 ================================ */

test("AssetLibrary 人格文件夹：首次保存建「人格名-唯一后缀」目录，同名人不同 ID 不冲突，公共资产仍在 files/", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-persona-"));
  try {
    const lib = new AssetLibrary({ root: dir, config: { ...ASSET_DEFAULTS, libraryDir: "assets" } });
    const png = Buffer.from("png-bytes-persona");
    const personaA = { id: "persona-a", name: "小助手" };
    const personaB = { id: "persona-b", name: "小助手" };
    const folderA = `assets/${personaFolderName("小助手", "persona-a")}`;
    const folderB = `assets/${personaFolderName("小助手", "persona-b")}`;
    assert.match(personaFolderName("小助手", "persona-a"), /^小助手-[a-f0-9]{8}$/);
    assert.notEqual(personaFolderName("小助手", "persona-a"), personaFolderName("小助手", "persona-b"), "同名人格后缀不同");

    // 首次保存前不预建人格目录；保存时自动创建
    assert.equal(existsSync(join(dir, folderA)), false);
    const publicAsset = await lib.saveBytes({ bytes: png, filename: "pub.png", source: "agent", title: "公共图" });
    assert.equal(publicAsset.path, `assets/files/${publicAsset.id}.png`);
    assert.equal(existsSync(join(dir, folderA)), false, "公共保存不创建人格目录");

    const first = await lib.saveBytes({ bytes: png, filename: "a.png", source: "agent", title: "A 图", persona: personaA });
    assert.ok(first.path.startsWith(folderA + "/"), first.path);
    assert.equal(first.managed, true);
    assert.equal(first.metadata.personaId, "persona-a");
    assert.equal(first.metadata.personaName, "小助手");
    assert.equal(existsSync(join(dir, folderA)), true);
    assert.equal(await readFile(join(dir, first.path), "utf8"), "png-bytes-persona");

    // 同一人格再次保存复用同一文件夹
    const second = await lib.saveBytes({ bytes: png, filename: "b.png", source: "agent", title: "B 图", persona: personaA });
    assert.ok(second.path.startsWith(folderA + "/"));
    assert.equal(second.path.split("/")[1], first.path.split("/")[1], "同一人格复用同一文件夹");
    assert.equal(existsSync(join(dir, folderB)), false, "另一个人格尚未保存时不创建目录");

    // 同名但不同 ID 的人格进入各自不同的文件夹
    const other = await lib.saveBytes({ bytes: png, filename: "c.png", source: "agent", title: "C 图", persona: personaB });
    assert.ok(other.path.startsWith(folderB + "/"));
    assert.notEqual(other.path.split("/")[1], first.path.split("/")[1]);
    assert.equal(existsSync(join(dir, folderB)), true);

    // 危险字符人格名被清理，仍带唯一后缀
    const risky = await lib.saveBytes({ bytes: png, filename: "d.png", source: "agent", persona: { id: "persona-c", name: "../坏/名字" } });
    assert.ok(risky.path.startsWith("assets/"));
    assert.equal(risky.path.includes(".."), false);
    assert.match(risky.path.split("/")[1], /-[a-f0-9]{8}$/);

    // registerFile 带人格：复制进人格文件夹并托管，原文件保留；重复登记同一源路径复用记录并更新副本
    await mkdir(join(dir, "images"), { recursive: true });
    await writeFile(join(dir, "images", "src.png"), "src-v1");
    const copied = await lib.registerFile({ path: "images/src.png", source: "agent", title: "源图", persona: personaA });
    assert.equal(copied.managed, true);
    assert.ok(copied.path.startsWith(folderA + "/"), copied.path);
    assert.equal(copied.metadata.sourcePath, "images/src.png");
    assert.equal(await readFile(join(dir, copied.path), "utf8"), "src-v1");
    assert.equal(await readFile(join(dir, "images", "src.png"), "utf8"), "src-v1", "不移动/删除源文件");
    await writeFile(join(dir, "images", "src.png"), "src-v2");
    const updated = await lib.registerFile({ path: "images/src.png", source: "agent", title: "新标题", persona: personaA, replaceMeta: true });
    assert.equal(updated.id, copied.id, "同一人格重复登记同一源路径复用记录");
    assert.equal(updated.path, copied.path);
    assert.equal(updated.title, "新标题");
    assert.equal(await readFile(join(dir, updated.path), "utf8"), "src-v2");
    const all = await lib.list({});
    assert.equal(all.total, 6, "公共 1 + 人格 A 2 + 人格 B 1 + 危险名 1 + 复制 1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("omni_asset_save 人格文件夹：从宿主会话解析人格名，首次自动建目录；公共保存仍进 files/；自动收录同样按人格归档", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-persona-tool-"));
  try {
    const { service } = parentService(dir);
    const h = makeCtx({ configs: { "config.json": { enabled: true, libraryDir: "assets", maxFileMiB: 8, autoSvg: true } }, services: { omni: service } });
    h.ctx.personas = {
      list: async () => [
        { id: "persona-one", name: "小助手" },
        { id: "persona-two", name: "小助手" },
        { id: "whale", name: "鲸鲸" },
      ],
    };
    await applyAssets(h.ctx);
    const saveTool = h.tools.get("omni_asset_save");

    // 无 personaId：公共资产仍在 assets/files/
    const pub = await saveTool.run({ base64: Buffer.from("pub").toString("base64"), filename: "pub.png" });
    assert.equal(pub.status, "ok");
    assert.equal(pub.asset.path, `assets/files/${pub.asset.id}.png`);

    // 人格 A 首次操作自动创建文件夹，后续复用
    const folderOne = `assets/${personaFolderName("小助手", "persona-one")}`;
    const folderTwo = `assets/${personaFolderName("小助手", "persona-two")}`;
    const folderWhale = `assets/${personaFolderName("鲸鲸", "whale")}`;
    assert.equal(existsSync(join(dir, folderOne)), false);
    const one = await saveTool.run({ content: "# A 文档", filename: "note.md", title: "A 文档" }, { personaId: "persona-one" });
    assert.equal(one.status, "ok");
    assert.ok(one.asset.path.startsWith(folderOne + "/"), one.asset.path);
    assert.equal(one.asset.managed, true);
    assert.equal(one.asset.metadata.personaId, "persona-one");
    assert.equal(one.asset.metadata.personaName, "小助手");
    assert.equal(existsSync(join(dir, folderOne)), true);
    const oneB = await saveTool.run({ base64: Buffer.from("img").toString("base64"), filename: "pic.png" }, { personaId: "persona-one" });
    assert.ok(oneB.asset.path.startsWith(folderOne + "/"));
    assert.equal(oneB.asset.path.split("/")[1], one.asset.path.split("/")[1]);

    // 同名人格 B 使用不同后缀文件夹
    const two = await saveTool.run({ content: "# B 文档", filename: "note.md" }, { personaId: "persona-two" });
    assert.ok(two.asset.path.startsWith(folderTwo + "/"));
    assert.notEqual(folderOne, folderTwo);

    // Agent 以 path 保存：在人格会话中复制进人格文件夹并托管
    await mkdir(join(dir, "images"), { recursive: true });
    await writeFile(join(dir, "images", "card.png"), "card-bytes");
    const viaPath = await saveTool.run({ path: "images/card.png", title: "卡片" }, { personaId: "whale" });
    assert.equal(viaPath.status, "ok");
    assert.equal(viaPath.asset.managed, true);
    assert.ok(viaPath.asset.path.startsWith(folderWhale + "/"), viaPath.asset.path);
    assert.equal(viaPath.asset.metadata.sourcePath, "images/card.png");
    assert.equal(await readFile(join(dir, viaPath.asset.path), "utf8"), "card-bytes");
    assert.equal(await readFile(join(dir, "images", "card.png"), "utf8"), "card-bytes");
    // 无 persona 的 path 保存仍保持按路径引用（公共）
    const refPublic = await saveTool.run({ path: "images/card.png", title: "公共引用" });
    assert.equal(refPublic.asset.managed, false);
    assert.equal(refPublic.asset.path, "images/card.png");

    // 自动收录（SVG 子插件）在人格会话中同样复制进人格文件夹并返回 assetId
    await applySvg(h.ctx);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="blue"/></svg>';
    const drawn = await h.tools.get("omni_svg_draw").run({ svg, filename: "drawn" }, { personaId: "persona-one" });
    assert.equal(drawn.status, "ok");
    assert.ok(drawn.assetId, "SVG 应自动收录并返回 assetId");
    const got = await h.tools.get("omni_asset_get").run({ id: drawn.assetId });
    assert.equal(got.status, "ok");
    assert.equal(got.asset.managed, true);
    assert.ok(got.asset.path.startsWith(folderOne + "/"), got.asset.path);
    assert.equal(got.asset.metadata.personaId, "persona-one");
    assert.equal(got.asset.metadata.sourcePath, "svg/drawn.svg");
    assert.equal(existsSync(join(dir, "svg", "drawn.svg")), true, "生成源文件仍保留在工作区");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
