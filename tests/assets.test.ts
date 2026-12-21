/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ACCEPTED_ASSET_EXTENSIONS,
  ASSET_DEFAULTS,
  cleanAssetTitle,
  fileTypeOf,
  normalizeAssetConfig,
  normalizeAssetTags,
  normalizeAssetSource,
} from "../sub/assets/assets.ts";
import { apply as applyAssets } from "../sub/assets/index.ts";
import { BASE, renderAssetsPage } from "../sub/assets/page.ts";
import { resolveWorkspacePath } from "../src/write.ts";
import { callHandler, makeCtx } from "./helpers.ts";

function parentService(dir: string) {
  return {
    apiVersion: "1.0.0",
    config: () => ({}),
    workspaceRoot: async () => dir,
    resolveWorkspacePath: async (target: string) => resolveWorkspacePath(dir, target),
  };
}

function fakeAssets() {
  const records = new Map<string, any>();
  let seq = 0;
  const makeId = () => `asset-test-${++seq}`;
  const targetOf = (input: any) => {
    const scope = input?.scope || "plugin";
    if (scope === "entity") return { scope, ownerId: input.entityId || null };
    return { scope, ownerId: scope === "public" ? null : "omni" };
  };
  const api = {
    records,
    async saveBytes(input: any) {
      const scope = input.scope || "plugin";
      if (scope === "public") throw new Error("插件不能直接创建或管理公共资产");
      const target = targetOf(input);
      const filename = String(input.filename || "未命名.bin");
      const type = fileTypeOf(filename);
      const id = makeId();
      const rec = {
        id, kind: input.kind || type?.kind || "document", scope: target.scope, ownerId: target.ownerId,
        source: normalizeAssetSource(input.source, "agent"), path: `assets/${target.scope}/${id}.${type?.ext || "bin"}`,
        title: cleanAssetTitle(input.title, filename.replace(/\.[^.]+$/, "")),
        tags: normalizeAssetTags(input.tags), note: input.note || "", prompt: input.prompt || "",
        favorite: input.favorite === true, mime: type?.mime || "application/octet-stream", ext: type?.ext || "bin",
        size: Buffer.byteLength(Buffer.from(input.bytes ?? [])), sha256: "", managed: true,
        createdAt: "2026-12-22T00:00:00.000Z", updatedAt: "2026-12-22T00:00:00.000Z",
        metadata: { ...(input.metadata || {}) }, missing: false, expiresAt: input.ttlSeconds ? "2026-12-23T00:00:00.000Z" : undefined,
      };
      records.set(id, rec);
      return structuredClone(rec);
    },
    async saveText(input: any) { return api.saveBytes({ ...input, bytes: Buffer.from(String(input.content ?? ""), "utf8") }); },
    async registerFile(input: any) {
      const scope = input.scope || "plugin";
      if (scope === "public") throw new Error("插件不能直接创建或管理公共资产");
      const target = targetOf(input);
      const existing = [...records.values()].find((r) => r.path === input.path && r.scope === target.scope && r.ownerId === target.ownerId);
      const id = existing?.id || makeId();
      const type = fileTypeOf(input.path);
      const rec = existing || {
        id, kind: input.kind || type?.kind || "document", scope: target.scope, ownerId: target.ownerId,
        source: normalizeAssetSource(input.source, "agent"), path: input.path,
        title: cleanAssetTitle(input.title, String(input.path).split(/[\\/]/).pop() || "文件"),
        tags: [], note: "", prompt: "", favorite: false, mime: type?.mime || "", ext: type?.ext || "",
        size: 0, sha256: "", managed: false, createdAt: "2026-12-22T00:00:00.000Z", updatedAt: "2026-12-22T00:00:00.000Z",
        metadata: {}, missing: false,
      };
      if (input.replaceMeta) {
        if (input.title !== undefined) rec.title = cleanAssetTitle(input.title, rec.title);
        if (input.tags !== undefined) rec.tags = normalizeAssetTags(input.tags);
      }
      rec.metadata = { ...rec.metadata, ...(input.metadata || {}) };
      records.set(id, rec);
      return structuredClone(rec);
    },
    async list(query: any = {}) {
      let list = [...records.values()];
      if (query.scope) list = list.filter((r) => r.scope === query.scope);
      if (query.scope === "plugin") list = list.filter((r) => r.ownerId === "omni");
      if (query.entityId) list = list.filter((r) => r.ownerId === query.entityId);
      if (query.kind) list = list.filter((r) => r.kind === query.kind);
      if (query.source) list = list.filter((r) => r.source === query.source);
      return { assets: structuredClone(list), total: list.length, stats: { total: list.length, kinds: { image: 0, audio: 0, document: 0 }, scopes: { public: 0, entity: 0, plugin: 0, temporary: 0 }, sources: {}, bytes: 0, favorites: 0 } };
    },
    async get(id: string) { const rec = records.get(id); return rec ? structuredClone(rec) : null; },
    async update(id: string, patch: any) {
      const rec = records.get(id);
      if (!rec) throw new Error("资产不存在");
      if (patch.title !== undefined) rec.title = cleanAssetTitle(patch.title, rec.title);
      if (patch.tags !== undefined) rec.tags = normalizeAssetTags(patch.tags);
      if (patch.note !== undefined) rec.note = String(patch.note);
      if (patch.prompt !== undefined) rec.prompt = String(patch.prompt);
      if (patch.favorite !== undefined) rec.favorite = patch.favorite === true;
      return structuredClone(rec);
    },
    async remove(id: string) {
      const existed = records.delete(id);
      return { removed: existed, fileDeleted: existed };
    },
  };
  return api;
}

async function setup(initialConfig: any = {}) {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-test-"));
  await mkdir(join(dir, "docs"), { recursive: true });
  await writeFile(join(dir, "docs", "note.md"), "# note", "utf8");
  const h = makeCtx({ configs: { "config.json": { ...ASSET_DEFAULTS, ...initialConfig } }, services: { omni: parentService(dir) } });
  const fake = fakeAssets();
  h.ctx.assets = fake;
  await applyAssets(h.ctx);
  return { dir, h, fake };
}

test("normalizeAssetConfig：只保留内核资产库下的自动收录开关", () => {
  const defaults = normalizeAssetConfig(undefined);
  assert.deepEqual(defaults, ASSET_DEFAULTS);
  assert.deepEqual(defaults, { enabled: true, autoComfy: true, autoSvg: true, autoSing: true, autoDocuments: true });
  const custom = normalizeAssetConfig({ enabled: false, autoComfy: false, autoSvg: false, autoSing: false, autoDocuments: false, libraryDir: "../bad", maxFileMiB: 999 });
  assert.deepEqual(custom, { enabled: false, autoComfy: false, autoSvg: false, autoSing: false, autoDocuments: false });
  assert.equal(normalizeAssetConfig({ enabled: "no" }).enabled, true);
});

test("文件类型、标题、标签与来源辅助函数", () => {
  assert.deepEqual(fileTypeOf("cat.PNG"), { kind: "image", mime: "image/png", ext: "png" });
  assert.equal(fileTypeOf("art/cat.svg")?.kind, "image");
  assert.equal(fileTypeOf("sing-1.wav")?.kind, "audio");
  assert.equal(fileTypeOf("文档.md")?.kind, "document");
  assert.equal(fileTypeOf("script.js"), null);
  assert.ok(ACCEPTED_ASSET_EXTENSIONS.includes("png"));
  assert.equal(cleanAssetTitle("  a\n b  ", "fallback"), "a b");
  assert.deepEqual(normalizeAssetTags(" #cat, 风景，cat； # 猫 "), ["cat", "风景", "猫"]);
  assert.equal(normalizeAssetSource(" ComfyUI "), "comfyui");
  assert.equal(normalizeAssetSource("bad source!"), "agent");
});

test("宿主缺少 ctx.assets 时插件失败并给出明确错误", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-assets-no-host-"));
  try {
    const h = makeCtx({ configs: { "config.json": ASSET_DEFAULTS }, services: { omni: parentService(dir) } });
    await assert.rejects(applyAssets(h.ctx), /ctx\.assets/);
    assert.equal(h.tools.size, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("工具：角色会话写入角色资产，其它会话写入 omni 插件资产；保存/列表/获取/更新/删除", async () => {
  const { dir, h, fake } = await setup();
  try {
    assert.deepEqual([...h.tools.keys()].sort(), ["omni_asset_delete", "omni_asset_get", "omni_asset_list", "omni_asset_save", "omni_asset_update"]);
    const save = h.tools.get("omni_asset_save");
    const saved = await save.run({ content: "hello", filename: "hello.md", title: "问候" }, { entityId: "ent_demo", permission: "full" });
    assert.equal(saved.status, "ok");
    assert.equal(saved.asset.scope, "entity");
    assert.equal(saved.asset.ownerId, "ent_demo");
    assert.equal(saved.asset.title, "问候");

    const pluginSaved = await save.run({ base64: Buffer.from("png").toString("base64"), filename: "a.png", title: "插件图" }, {});
    assert.equal(pluginSaved.status, "ok");
    assert.equal(pluginSaved.asset.scope, "plugin");
    assert.equal(pluginSaved.asset.ownerId, "omni");

    const pathSaved = await save.run({ path: "docs/note.md", title: "路径引用" }, { entityId: "ent_demo" });
    assert.equal(pathSaved.status, "ok");
    assert.equal(pathSaved.asset.scope, "entity");
    assert.equal(pathSaved.asset.managed, false);
    assert.ok(String(pathSaved.asset.path).replace(/\\/g, "/").endsWith("/docs/note.md"));

    const list = h.tools.get("omni_asset_list");
    const entityList = await list.run({}, { entityId: "ent_demo" });
    assert.equal(entityList.status, "ok");
    assert.equal(entityList.total, 2);
    assert.ok(entityList.assets.every((a: any) => a.scope === "entity" && a.ownerId === "ent_demo"));
    const pluginList = await list.run({}, {});
    assert.equal(pluginList.total, 1);
    assert.equal(pluginList.assets[0].scope, "plugin");
    const publicList = await list.run({ scope: "public" }, {});
    assert.equal(publicList.status, "ok");
    assert.equal(publicList.total, 0);
    assert.equal((await list.run({ scope: "entity" }, {})).status, "error");

    const get = h.tools.get("omni_asset_get");
    assert.equal((await get.run({ id: saved.asset.id })).asset.id, saved.asset.id);
    assert.equal((await get.run({ id: "missing" })).status, "error");

    const update = h.tools.get("omni_asset_update");
    const updated = await update.run({ id: saved.asset.id, title: "新标题", tags: ["x"], favorite: true });
    assert.equal(updated.status, "ok");
    assert.equal(updated.asset.title, "新标题");
    assert.deepEqual(updated.asset.tags, ["x"]);
    assert.equal(updated.asset.favorite, true);

    const del = h.tools.get("omni_asset_delete");
    const removed = await del.run({ id: saved.asset.id });
    assert.equal(removed.status, "ok");
    assert.equal(fake.records.has(saved.asset.id), false);
    assert.equal((await del.run({ id: "missing" })).status, "error");

    // 参数校验
    assert.equal((await save.run({}, {})).status, "error");
    assert.equal((await save.run({ path: "docs/note.md", content: "x" }, {})).status, "error");
    assert.equal((await save.run({ base64: "%%%", filename: "a.png" }, {})).status, "error");
    assert.equal((await update.run({ id: saved.asset.id })).status, "error");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("autoRegister：按来源开关和类型过滤，识别 entityId/personaId，并注册到内核资产库", async () => {
  const { dir, h } = await setup();
  try {
  const service = h.services.get("omni-assets");
  assert.ok(service);
  assert.equal(service.isEnabled(), true);
  assert.ok(service.extensions.includes("png"));

  const comfy = await service.autoRegister({ path: "out/a.png", source: "comfyui", kind: "image", title: "A", entityId: "ent_demo", metadata: { seed: 1 } });
  assert.equal(comfy.scope, "entity");
  assert.equal(comfy.ownerId, "ent_demo");
  assert.ok(comfy.path.replace(/\\/g, "/").endsWith("/out/a.png"));
  assert.equal(comfy.metadata.seed, 1);

  const personaEntity = await service.autoRegister({ path: "docs/note.md", source: "document", kind: "document", personaId: "ent_persona" });
  assert.equal(personaEntity.scope, "entity");
  assert.equal(personaEntity.ownerId, "ent_persona");

  const pluginDoc = await service.autoRegister({ path: "docs/note.md", source: "document", kind: "document" });
  assert.equal(pluginDoc.scope, "plugin");
  assert.equal(pluginDoc.ownerId, "omni");

  // 类型不匹配跳过
  assert.equal(await service.autoRegister({ path: "docs/note.md", source: "comfyui" }), null);
  assert.equal(await service.autoRegister({ path: "out/a.txt", source: "sing" }), null);
  assert.equal(await service.autoRegister({ path: "out/a.js", source: "document" }), null);

  // 关闭自动收录后跳过
  const disabled = await callHandler(h.apis.get(BASE + "api/config"), { autoComfy: false, autoSvg: false });
  assert.equal(disabled.json().config.autoComfy, false);
  assert.equal(await service.autoRegister({ path: "out/a.png", source: "comfyui" }), null);
  assert.equal(await service.autoRegister({ path: "docs/note.md", source: "document", kind: "document" }).then((x: any) => x !== null), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("页面与配置 API：画廊改走内核 /api/assets；配置只控制自动收录开关", async () => {
  const { dir, h, fake } = await setup();
  try {
    const html = renderAssetsPage(h.configs.get("config.json"), "status-text");
    assert.match(html, /\/api\/assets\//);
    assert.match(html, /scopeFilter/);
    assert.match(html, /公共资产/);
    assert.doesNotMatch(html, /libraryDir/);
    assert.doesNotMatch(html, /maxFileMiB/);
    const res = await callHandler(h.apis.get(BASE + "api/config"), { autoComfy: false, autoDocuments: false, libraryDir: "../bad" });
    assert.equal(res.status, 200);
    const body = res.json();
    assert.equal(body.ok, true);
    assert.equal(body.config.autoComfy, false);
    assert.equal(body.config.autoDocuments, false);
    assert.equal("libraryDir" in body.config, false);
    assert.equal(h.configs.get("config.json").autoComfy, false);
    // 停用后工具全部下线，重新启用后恢复
    await callHandler(h.apis.get(BASE + "api/config"), { enabled: false });
    assert.equal(h.tools.size, 0);
    await callHandler(h.apis.get(BASE + "api/config"), { enabled: true });
    assert.equal(h.tools.size, 5);
    const status = await callHandler(h.apis.get(BASE + "api/status"));
    assert.equal(status.json().config.enabled, true);
    assert.equal((await fake.list()).total, 0);
    // 不再提供旧的本地资产 API
    assert.equal(h.apis.has(BASE + "api/list"), false);
    assert.equal(h.apis.has(BASE + "api/delete"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
