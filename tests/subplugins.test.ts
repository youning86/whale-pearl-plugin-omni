/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply as applySing } from "../sub/sing/index.ts";
import { apply as applySvg } from "../sub/svg/index.ts";
import { apply as applyComfy } from "../sub/comfy/index.ts";
import { resolveWorkspacePath } from "../src/write.ts";
import { assertEnabledUnderTitle, callHandler, makeCtx, wavBytes } from "./helpers.ts";

type Features = { listen: boolean; speak: boolean; read: boolean; write: boolean };

function parentService(dir: string, features: Features = { listen: true, speak: true, read: true, write: true }) {
  const state = { features: { ...features } };
  const service = {
    apiVersion: "1.0.0",
    config: () => ({}),
    getFeatures: async () => ({ ...state.features }),
    featureEnabled: async (feature: keyof Features) => Boolean(state.features[feature]),
    workspaceRoot: async () => dir,
    resolveWorkspacePath: async (target: string) => resolveWorkspacePath(dir, target),
  };
  return { service, state };
}

async function withServer(
  handler: (req: any, body: any, res: any) => void | Promise<void>,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: any = raw;
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* raw */ }
    await handler(req, body, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/* ================================ 唱歌 ================================ */

test("唱歌子插件：注册/停用工具，设置页不回显密钥，留空保留密钥、clear 才清除", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-sing-"));
  try {
    const { service, state } = parentService(dir);
    const h = makeCtx({
      configs: { "config.json": { enabled: true, style: "custom", baseUrl: "http://sing.lan:8001", apiKey: "sing-secret", path: "/v1/audio/singing" } },
      services: { omni: service },
    });
    await applySing(h.ctx);
    assert.deepEqual([...h.tools.keys()], ["omni_sing"]);
    assert.ok(h.pages.has("/plugins/omni/sing/"));
    assert.equal(h.pages.get("/plugins/omni/sing/")!.entry.settings, true);
    assert.ok(h.apis.has("/plugins/omni/sing/api/config"));
    assert.ok(h.apis.has("/plugins/omni/sing/api/status"));

    const page = await callHandler(h.pages.get("/plugins/omni/sing/")!.handler);
    assert.equal(page.status, 200);
    assert.match(page.body, /唱歌（omni\/sing）/);
    assert.equal(page.body.includes("sing-secret"), false);
    assert.match(page.body, /已保存，留空保持不变/);
    assert.match(page.body, /功能状态：已启用/);
    assertEnabledUnderTitle(page.body, { title: "唱歌（omni/sing）", label: "启用唱歌子插件", checked: true });
    assert.match(page.body, /\.title-enable\{[^}]*display:flex/);
    assert.match(page.body, /\.enable-line\{[^}]*display:inline-flex/);
    assert.match(page.body, /enabledEl\.addEventListener\('change',async\(\)=>\{/);
    assert.match(page.body, /await postConfig\(\{enabled:next\}\)/);
    assert.match(page.body, /即时生效，无需手动保存/);

    const api = h.apis.get("/plugins/omni/sing/api/config");
    // 即时勾选只提交 enabled 字段：其余配置与密钥保持不变，工具立即下线/上线
    let res = await callHandler(api, { enabled: false });
    assert.equal(res.status, 200);
    assert.equal(h.tools.has("omni_sing"), false);
    assert.equal(h.configs.get("config.json").enabled, false);
    assert.equal(h.configs.get("config.json").apiKey, "sing-secret");
    assert.equal(h.configs.get("config.json").baseUrl, "http://sing.lan:8001");
    res = await callHandler(api, { enabled: true });
    assert.equal(res.status, 200);
    assert.equal(h.tools.has("omni_sing"), true);
    assert.equal(h.configs.get("config.json").apiKey, "sing-secret");
    assert.equal(h.configs.get("config.json").baseUrl, "http://sing.lan:8001");
    // 留空 apiKey 保持原值
    res = await callHandler(api, {
      enabled: true,
      style: "openai",
      baseUrl: "http://sing.lan:8002/",
      apiKey: "",
      path: "/v1/audio/speech",
      model: "sing-v1",
      voice: "alto",
      language: "zh",
      format: "wav",
      maxChars: 500,
      timeoutMs: 60000,
      extraJson: '{"style":"pop"}',
    });
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
    assert.equal(h.configs.get("config.json").apiKey, "sing-secret");
    assert.equal(h.configs.get("config.json").style, "openai");
    assert.equal(h.configs.get("config.json").baseUrl, "http://sing.lan:8002");
    assert.equal(h.configs.get("config.json").maxChars, 500);
    assert.equal(h.tools.has("omni_sing"), true);

    // 状态接口也脱敏
    const statusRes = await callHandler(h.apis.get("/plugins/omni/sing/api/status")!);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json().config.apiKey, "");
    assert.equal(statusRes.json().config.hasApiKey, true);
    assert.equal(JSON.stringify(statusRes.json()).includes("sing-secret"), false);

    // clear_apiKey 清除
    res = await callHandler(api, { enabled: true, style: "openai", baseUrl: "http://sing.lan:8002", apiKey: "", path: "/v1/audio/speech", clear_apiKey: true, model: "sing-v1", voice: "alto", language: "zh", format: "wav", maxChars: 500, timeoutMs: 60000, extraJson: "" });
    assert.equal(res.status, 200);
    assert.equal(h.configs.get("config.json").apiKey, "");
    assert.equal("clear_apiKey" in h.configs.get("config.json"), false);

    // 停用子插件：工具卸载，旧引用调用返回已停用
    const oldTool = h.tools.get("omni_sing");
    res = await callHandler(api, { enabled: false, style: "openai", baseUrl: "http://sing.lan:8002", apiKey: "", path: "/v1/audio/speech", model: "sing-v1", voice: "alto", language: "zh", format: "wav", maxChars: 500, timeoutMs: 60000, extraJson: "" });
    assert.equal(res.status, 200);
    assert.equal(h.tools.has("omni_sing"), false);
    const disabled = await oldTool.run({ text: "唱" });
    assert.equal(disabled.status, "error");
    assert.match(disabled.error, /唱歌子插件已停用/);
    const pageDisabled = await callHandler(h.pages.get("/plugins/omni/sing/")!.handler);
    assertEnabledUnderTitle(pageDisabled.body, { title: "唱歌（omni/sing）", label: "启用唱歌子插件", checked: false });

    // 非法 extraJson 保存失败（400）
    const bad = await callHandler(api, { enabled: true, style: "custom", baseUrl: "http://sing.lan:8001", apiKey: "", path: "/v1/audio/singing", model: "", voice: "", language: "zh", format: "wav", maxChars: 500, timeoutMs: 60000, extraJson: "{oops" });
    assert.equal(bad.status, 400);
    assert.equal(bad.json().ok, false);
    assert.match(bad.json().error, /extraJson/);
    assert.equal(h.tools.has("omni_sing"), false, "保存失败不应重新注册工具");
    assert.equal(h.configs.get("config.json").enabled, false, "保存失败不应改动已保存配置");

    // 重新合法启用
    res = await callHandler(api, { enabled: true, style: "custom", baseUrl: "http://sing.lan:8001", apiKey: "", path: "/v1/audio/singing", model: "", voice: "", language: "zh", format: "wav", maxChars: 500, timeoutMs: 60000, extraJson: "" });
    assert.equal(res.status, 200);
    assert.equal(h.tools.has("omni_sing"), true);

    // 父插件「说」关闭事件 → 工具下线；再开启 → 恢复
    await h.fire("plugin:omni:settings-changed", { features: { ...state.features, speak: false } });
    assert.equal(h.tools.has("omni_sing"), false);
    await h.fire("plugin:omni:settings-changed", { features: { ...state.features, speak: true } });
    assert.equal(h.tools.has("omni_sing"), true);
    state.features.speak = false;
    const denied = await h.tools.get("omni_sing").run({ text: "唱" });
    assert.equal(denied.status, "error");
    assert.match(denied.error, /「说」功能已禁用/);
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("唱歌子插件：初始时父插件「说」已禁用则不注册工具", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-sing-"));
  try {
    const { service } = parentService(dir, { listen: true, speak: false, read: true, write: true });
    const h = makeCtx({ configs: { "config.json": { enabled: true, baseUrl: "http://sing.lan:8001" } }, services: { omni: service } });
    await applySing(h.ctx);
    assert.equal(h.tools.has("omni_sing"), false);
    const page = await callHandler(h.pages.get("/plugins/omni/sing/")!.handler);
    assert.match(page.body, /等待主插件「说」启用/);
    await h.fire("plugin:omni:settings-changed", { features: { listen: true, speak: true, read: true, write: true } });
    assert.equal(h.tools.has("omni_sing"), true);
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("唱歌工具端到端：调用远程自定义接口始终保存音频到工作区，不自动发送 QQ，也不再暴露 peer/QQ 设置", async () => {
  await withServer((req, body, res) => {
    if (req.url === "/v1/audio/singing" && req.method === "POST") {
      if (req.headers.authorization !== "Bearer sing-key") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad auth" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ audio_base64: wavBytes(0.3).toString("base64") }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  }, async (baseUrl) => {
    const dir = await mkdtemp(join(tmpdir(), "omni-sing-"));
    try {
      const { service } = parentService(dir);
      const sent: any[] = [];
      const h = makeCtx({
        configs: {
          "config.json": {
            enabled: true,
            style: "custom",
            baseUrl,
            apiKey: "sing-key",
            path: "/v1/audio/singing",
            // 旧字段应被忽略
            defaultPeer: "private:55555",
            keepAudio: false,
          },
        },
        services: {
          omni: service,
          snowluma: {
            async sendMediaToPeer(input: any) {
              sent.push(input);
              return { messageId: "sing-msg-1" };
            },
          },
        },
      });
      await applySing(h.ctx);
      const tool = h.tools.get("omni_sing");
      assert.equal("peer" in tool.schema.properties, false, "唱歌工具不再暴露 QQ 目标参数");
      assert.equal("defaultPeer" in h.configs.get("config.json"), true, "旧配置文件在保存前保持原样");

      // 旧调用即使仍传 peer，也只保存音频文件，不调用 SnowLuma
      const voice = await tool.run(
        { text: "唱一首歌", voice: "soprano", peer: "private:88888" },
        { peer: "group:66666", sender: "private:77777" },
      );
      assert.equal(voice.status, "ok");
      assert.equal(voice.mode, "file");
      assert.equal(voice.engine, "sing");
      assert.equal(voice.style, "custom");
      assert.equal("peer" in voice, false);
      assert.equal("messageId" in voice, false);
      assert.match(voice.path, /^audio\/sing-.*\.wav$/);
      assert.ok(voice.bytes > 44);
      assert.equal(sent.length, 0, "不应自动发送 QQ 语音");
      const bytes = await readFile(join(dir, voice.path));
      assert.equal(bytes.subarray(0, 4).toString("latin1"), "RIFF");

      const second = await tool.run({ text: "再唱一首" });
      assert.equal(second.status, "ok");
      assert.equal(second.mode, "file");
      assert.match(second.path, /^audio\/sing-.*\.wav$/);

      // 页面与配置不再包含 QQ 默认目标 / 保留音频字段
      const page = await callHandler(h.pages.get("/plugins/omni/sing/")!.handler);
      assert.equal(page.body.includes('id="f_defaultPeer"'), false);
      assert.equal(page.body.includes('id="f_keepAudio"'), false);
      assert.equal(page.body.includes("默认 QQ 发送目标"), false);
      const emptyText = await tool.run({ text: "   " });
      assert.equal(emptyText.status, "error");
      assert.match(emptyText.error, /没有要唱的内容/);
      h.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("唱歌工具：远端 401 错误以结果返回", async () => {
  await withServer((_req, _body, res) => {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "bad key" } }));
  }, async (baseUrl) => {
    const dir = await mkdtemp(join(tmpdir(), "omni-sing-"));
    try {
      const { service } = parentService(dir);
      const h = makeCtx({ configs: { "config.json": { enabled: true, baseUrl, apiKey: "wrong", path: "/v1/audio/singing" } }, services: { omni: service } });
      await applySing(h.ctx);
      const result = await h.tools.get("omni_sing").run({ text: "x" });
      assert.equal(result.status, "error");
      assert.match(result.error, /HTTP 401.*鉴权失败.*bad key/);
      h.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("唱歌子插件 whale-song 模式：通过工作区原曲调用 whale-song-engine 并保存成品", async () => {
  const wav = wavBytes(0.25);
  const wavSha = createHash("sha256").update(wav).digest("hex");
  const source = Buffer.from("fake-audio-bytes");
  const sourceSha = createHash("sha256").update(source).digest("hex");
  let submitted: any;
  let idem = "";
  await withServer(async (req, body, res) => {
    if (req.url === "/v1/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ protocol: "whale-song-engine/v1", status: "ready", version: "1.0.0", capabilities: { cover: true, training: false }, limits: { maxUploadBytes: 100000 } }));
      return;
    }
    if (req.url === "/v1/voices") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ protocol: "whale-song-engine/v1", voices: [{ id: "dfy", name: "大肥鱼", model: { filename: "yu01.pth", sizeBytes: 20, sha256: "a".repeat(64) } }] }));
      return;
    }
    if (req.url === "/v1/cover-jobs" && req.method === "POST") {
      assert.equal(req.headers.authorization, "Bearer eng-token");
      idem = req.headers["idempotency-key"] ?? "";
      const form = await new Response(body, { headers: { "content-type": req.headers["content-type"] } }).formData();
      submitted = JSON.parse(String(form.get("request")));
      const upload = form.get("source") as any;
      assert.match(upload.name, /^(demo|inline)\.mp3$/);
      assert.equal(upload.size, source.length);
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jobId: "cv_omni_1" }));
      return;
    }
    if (req.url === "/v1/cover-jobs/cv_omni_1") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "cv_omni_1", status: "completed", progress: 100, result: { wav: { sizeBytes: wav.length, sha256: wavSha, durationSec: 0.25 } } }));
      return;
    }
    if (req.url === "/v1/cover-jobs/cv_omni_1/wav") {
      res.writeHead(200, { "Content-Type": "audio/wav", "X-Whale-Size-Bytes": String(wav.length), "X-Whale-Sha256": wavSha, "X-Whale-Duration-Sec": "0.25" });
      res.end(wav);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", message: "not found" } }));
  }, async (baseUrl) => {
    const dir = await mkdtemp(join(tmpdir(), "omni-sing-whale-"));
    try {
      const { service } = parentService(dir);
      const h = makeCtx({
        configs: { "config.json": { enabled: true, style: "whale-song", baseUrl, apiKey: "eng-token", voice: "dfy", format: "wav", timeoutMs: 10000 } },
        services: { omni: service },
      });
      await mkdir(join(dir, "songs"), { recursive: true });
      await writeFile(join(dir, "songs", "demo.mp3"), source);
      await applySing(h.ctx);
      const page = await callHandler(h.pages.get("/plugins/omni/sing/")!.handler);
      assert.match(page.body, /鲸鱼歌声引擎（whale-song-engine\/v1，RVC 翻唱）/);
      assert.match(page.body, /youning86\/whale-song-engine:cuda12/);
      const tool = h.tools.get("omni_sing");
      assert.ok(tool.schema.properties.path);
      assert.ok(tool.schema.properties.base64);
      const result = await tool.run({ path: "songs/demo.mp3", keySemitones: 2 });
      assert.equal(result.status, "ok");
      assert.equal(result.engine, "whale-song");
      assert.equal(result.style, "whale-song");
      assert.equal(result.voice, "大肥鱼");
      assert.equal(result.voiceId, "dfy");
      assert.equal(result.remoteJobId, "cv_omni_1");
      assert.match(result.path, /^audio\/sing-.*\.wav$/);
      assert.equal(result.bytes, wav.length);
      assert.ok(result.seconds > 0);
      assert.equal(Buffer.compare(await readFile(join(dir, result.path)), wav), 0);
      assert.equal(submitted.protocol, "whale-song-engine/v1");
      assert.equal(submitted.outputKind, "full");
      assert.equal(submitted.source.filename, "demo.mp3");
      assert.equal(submitted.source.sizeBytes, source.length);
      assert.equal(submitted.source.sha256, sourceSha);
      assert.equal(submitted.voice.mountedId, "dfy");
      assert.equal(submitted.voice.modelSha256, "a".repeat(64));
      assert.equal(submitted.processing.keySemitones, 2);
      assert.ok(idem);

      const viaBase64 = await tool.run({ base64: source.toString("base64"), filename: "inline.mp3", voice: "大肥鱼" });
      assert.equal(viaBase64.status, "ok");
      assert.equal(viaBase64.engine, "whale-song");
      const missingSource = await tool.run({ text: "没有给原曲" });
      assert.equal(missingSource.status, "error");
      assert.match(missingSource.error, /需要提供原曲音频/);
      const traversal = await tool.run({ path: "../outside.mp3" });
      assert.equal(traversal.status, "error");
      assert.match(traversal.error, /路径越界/);
      h.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/* ================================ SVG ================================ */

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50" viewBox="0 0 100 50"><rect width="100" height="50" fill="blue"/></svg>';

test("SVG 子插件：校验并保存到工作区、列出文件、拒绝脚本、父功能禁用时下线", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-svg-"));
  try {
    const { service, state } = parentService(dir);
    const h = makeCtx({ configs: { "config.json": { enabled: true, outputDir: "art", maxBytes: 100000 } }, services: { omni: service } });
    await applySvg(h.ctx);
    assert.deepEqual([...h.tools.keys()].sort(), ["omni_svg_draw", "omni_svg_list"]);
    assert.ok(h.pages.has("/plugins/omni/svg/"));
    assert.equal(h.tools.get("omni_svg_draw").danger, "ask");
    assert.equal(h.tools.get("omni_svg_list").danger, "safe");

    const page = await callHandler(h.pages.get("/plugins/omni/svg/")!.handler);
    assert.equal(page.status, 200);
    assert.match(page.body, /SVG 绘画（omni\/svg）/);
    assert.match(page.body, /功能状态：已启用/);
    assert.match(page.body, /工作区\/art/);
    assertEnabledUnderTitle(page.body, { title: "SVG 绘画（omni/svg）", label: "启用 SVG 绘画子插件", checked: true });

    const draw = h.tools.get("omni_svg_draw");
    const ok = await draw.run({ svg: SVG, filename: "cat" });
    assert.equal(ok.status, "ok");
    assert.equal(ok.path, "art/cat.svg");
    assert.equal(ok.width, "100");
    assert.equal(ok.height, "50");
    assert.equal(ok.viewBox, "0 0 100 50");
    assert.equal(ok.bytes, Buffer.byteLength(SVG, "utf8"));
    const saved = await readFile(join(dir, "art", "cat.svg"), "utf8");
    assert.equal(saved, SVG + "\n");

    const bad = await draw.run({ svg: "<svg><script>alert(1)</script></svg>" });
    assert.equal(bad.status, "error");
    assert.match(bad.error, /<script>/);
    const badName = await draw.run({ svg: SVG, filename: "../evil" });
    assert.equal(badName.status, "error");
    assert.match(badName.error, /不能包含路径/);
    const auto = await draw.run({ svg: SVG });
    assert.equal(auto.status, "ok");
    assert.match(auto.path, /^art\/omni-svg-.*\.svg$/);

    const list = await h.tools.get("omni_svg_list").run({});
    assert.equal(list.status, "ok");
    assert.equal(list.path, "art");
    const names = list.files.map((f: any) => f.name).sort();
    assert.deepEqual(names, ["cat.svg", auto.path.split("/").pop()].sort());
    const cat = list.files.find((f: any) => f.name === "cat.svg");
    assert.equal(cat.path, "art/cat.svg");
    assert.equal(cat.size, Buffer.byteLength(SVG + "\n", "utf8"));

    // 保存设置：合法目录
    const api = h.apis.get("/plugins/omni/svg/api/config");
    let res = await callHandler(api, { enabled: true, outputDir: "drawings", maxBytes: 50000 });
    assert.equal(res.status, 200);
    assert.equal(h.configs.get("config.json").outputDir, "drawings");
    const listedEmpty = await h.tools.get("omni_svg_list").run({});
    assert.deepEqual(listedEmpty.files, []);
    assert.equal(listedEmpty.path, "drawings");
    const drawn = await draw.run({ svg: SVG, filename: "dog.svg" });
    assert.equal(drawn.path, "drawings/dog.svg");
    assert.equal(existsSync(join(dir, "drawings", "dog.svg")), true);

    // 越界目录在 normalize 时回退默认 svg
    res = await callHandler(api, { enabled: true, outputDir: "../escape", maxBytes: 50000 });
    assert.equal(res.status, 200);
    assert.equal(h.configs.get("config.json").outputDir, "svg");

    // 停用子插件
    const oldDraw = draw;
    res = await callHandler(api, { enabled: false, outputDir: "svg", maxBytes: 50000 });
    assert.equal(res.status, 200);
    assert.equal(h.tools.has("omni_svg_draw"), false);
    assert.equal(h.tools.has("omni_svg_list"), false);
    const disabled = await oldDraw.run({ svg: SVG });
    assert.equal(disabled.status, "error");
    assert.match(disabled.error, /SVG 子插件已停用/);
    const pageDisabled = await callHandler(h.pages.get("/plugins/omni/svg/")!.handler);
    assertEnabledUnderTitle(pageDisabled.body, { title: "SVG 绘画（omni/svg）", label: "启用 SVG 绘画子插件", checked: false });

    // 重新启用，再模拟父插件「写」关闭/开启
    await callHandler(api, { enabled: true, outputDir: "svg", maxBytes: 50000 });
    assert.equal(h.tools.has("omni_svg_draw"), true);
    await h.fire("plugin:omni:settings-changed", { features: { ...state.features, write: false } });
    assert.equal(h.tools.has("omni_svg_draw"), false);
    assert.equal(h.tools.has("omni_svg_list"), false);
    await h.fire("plugin:omni:settings-changed", { features: { ...state.features, write: true } });
    assert.equal(h.tools.has("omni_svg_draw"), true);
    state.features.write = false;
    const writeDenied = await h.tools.get("omni_svg_draw").run({ svg: SVG });
    assert.equal(writeDenied.status, "error");
    assert.match(writeDenied.error, /「写」功能已禁用/);
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SVG 子插件：父插件「写」初始禁用时不注册工具，且缺少 omni 服务时工具返回明确错误", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-svg-"));
  try {
    const { service } = parentService(dir, { listen: true, speak: true, read: true, write: false });
    const h = makeCtx({ configs: { "config.json": { enabled: true } }, services: { omni: service } });
    await applySvg(h.ctx);
    assert.equal(h.tools.size, 0);
    const page = await callHandler(h.pages.get("/plugins/omni/svg/")!.handler);
    assert.match(page.body, /等待主插件「写」启用/);
    await h.fire("plugin:omni:settings-changed", { features: { listen: true, speak: true, read: true, write: true } });
    assert.equal(h.tools.has("omni_svg_draw"), true);
    h.dispose();

    // 缺少父服务时，即便工具被显式注册也返回错误
    const h2 = makeCtx({ configs: { "config.json": { enabled: true } } });
    await applySvg(h2.ctx);
    const created = await h2.tools.get("omni_svg_draw").run({ svg: SVG });
    assert.equal(created.status, "error");
    assert.match(created.error, /缺少父插件 omni 服务/);
    const listed = await h2.tools.get("omni_svg_list").run({});
    assert.equal(listed.status, "error");
    assert.match(listed.error, /缺少父插件 omni 服务/);
    h2.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ================================ ComfyUI ================================ */

test("ComfyUI 子插件：设置页密钥脱敏、状态/生成工具调用真实本地服务并把图片保存到工作区", async () => {
  const requests: Array<{ url: string; method: string; auth?: string; body?: any }> = [];
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
  let historyCount = 0;
  await withServer((req, body, res) => {
    const url = String(req.url);
    requests.push({ url, method: String(req.method), auth: req.headers.authorization, body });
    if (url === "/system_stats") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ devices: [{ name: "cuda:0 Test GPU" }] }));
      return;
    }
    if (url === "/queue") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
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
      if (historyCount === 1) {
        res.end("{}");
        return;
      }
      res.end(JSON.stringify({ "job-1": { outputs: { "7": { images: [{ filename: "cat_01.png", subfolder: "whalelife/omni", type: "output" }] } } } }));
      return;
    }
    if (url.startsWith("/view?")) {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(imageBytes);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found " + url }));
  }, async (baseUrl) => {
    const dir = await mkdtemp(join(tmpdir(), "omni-comfy-"));
    try {
      const { service, state } = parentService(dir);
      const h = makeCtx({
        configs: {
          "config.json": {
            enabled: true,
            baseUrl,
            apiKey: "comfy-secret",
            checkpoint: "",
            width: 320,
            height: 240,
            steps: 8,
            pollIntervalMs: 200,
            timeoutMs: 10000,
            outputDir: "pics",
            clientId: "omni-test",
          },
        },
        services: { omni: service },
      });
      await applyComfy(h.ctx);
      assert.deepEqual([...h.tools.keys()].sort(), ["omni_comfy_generate", "omni_comfy_status"]);
      assert.ok(h.pages.has("/plugins/omni/comfy/"));
      assert.equal(h.tools.get("omni_comfy_generate").danger, "ask");

      const page = await callHandler(h.pages.get("/plugins/omni/comfy/")!.handler);
      assert.equal(page.status, 200);
      assert.match(page.body, /ComfyUI（omni\/comfy）/);
      assert.match(page.body, /功能状态：已启用/);
      assert.equal(page.body.includes("comfy-secret"), false);
      assert.match(page.body, /已保存，留空保持不变/);
      assertEnabledUnderTitle(page.body, { title: "ComfyUI（omni/comfy）", label: "启用 ComfyUI 子插件", checked: true });

      const statusRes = await callHandler(h.apis.get("/plugins/omni/comfy/api/status")!);
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.json().config.apiKey, "");
      assert.equal(statusRes.json().config.hasApiKey, true);
      assert.equal(JSON.stringify(statusRes.json()).includes("comfy-secret"), false);

      const statusTool = h.tools.get("omni_comfy_status");
      const status = await statusTool.run({});
      assert.equal(status.status, "ok");
      assert.equal(status.online, true);
      assert.match(status.detail, /Test GPU/);
      assert.ok(Array.isArray(status.queue?.queue_running));

      const generate = h.tools.get("omni_comfy_generate");
      const gen = await generate.run({ prompt: "一只橘猫", seed: 11 });
      assert.equal(gen.status, "ok");
      assert.equal(gen.promptId, "job-1");
      assert.equal(gen.seed, 11);
      assert.equal(gen.checkpoint, "auto-ckpt.safetensors");
      assert.equal(gen.images.length, 1);
      assert.equal(gen.images[0].path, "pics/cat_01.png");
      assert.equal(gen.images[0].filename, "cat_01.png");
      assert.equal(gen.images[0].bytes, imageBytes.length);
      const savedImage = await readFile(join(dir, "pics", "cat_01.png"));
      assert.deepEqual(savedImage, imageBytes);
      assert.equal(historyCount, 2);
      const promptReq = requests.find((r) => r.url === "/prompt");
      assert.equal(promptReq?.auth, "Bearer comfy-secret");
      assert.equal(promptReq?.body.prompt["1"].inputs.ckpt_name, "auto-ckpt.safetensors");
      assert.equal(promptReq?.body.prompt["2"].inputs.text, "一只橘猫");
      assert.equal(promptReq?.body.prompt["4"].inputs.width, 320);
      assert.equal(promptReq?.body.prompt["4"].inputs.height, 240);
      assert.equal(promptReq?.body.prompt["5"].inputs.steps, 8);
      assert.equal(promptReq?.body.prompt["5"].inputs.seed, 11);
      assert.equal(promptReq?.body.client_id, "omni-test");
      // 所有请求都带 Bearer（本页模拟服务不校验，仅检查记录）
      assert.ok(requests.every((r) => r.auth === "Bearer comfy-secret"));

      // 保存设置：留空 apiKey 保留原值
      const api = h.apis.get("/plugins/omni/comfy/api/config");
      // 即时勾选只提交 enabled：其余配置（含密钥、baseUrl、尺寸）保持不变，工具立即下线/上线
      let res = await callHandler(api, { enabled: false });
      assert.equal(res.status, 200);
      assert.equal(h.tools.has("omni_comfy_generate"), false);
      assert.equal(h.tools.has("omni_comfy_status"), false);
      assert.equal(h.configs.get("config.json").enabled, false);
      assert.equal(h.configs.get("config.json").apiKey, "comfy-secret");
      assert.equal(h.configs.get("config.json").baseUrl, baseUrl);
      assert.equal(h.configs.get("config.json").width, 320);
      const pageDisabled = await callHandler(h.pages.get("/plugins/omni/comfy/")!.handler);
      assertEnabledUnderTitle(pageDisabled.body, { title: "ComfyUI（omni/comfy）", label: "启用 ComfyUI 子插件", checked: false });
      res = await callHandler(api, { enabled: true });
      assert.equal(res.status, 200);
      assert.equal(h.tools.has("omni_comfy_generate"), true);
      assert.equal(h.configs.get("config.json").apiKey, "comfy-secret");
      const savePayload = {
        enabled: true,
        baseUrl,
        apiKey: "",
        checkpoint: "fixed.safetensors",
        width: 512,
        height: 512,
        steps: 20,
        cfg: 7,
        sampler: "euler",
        scheduler: "normal",
        negativePrompt: "",
        timeoutMs: 10000,
        pollIntervalMs: 200,
        outputDir: "pics",
        clientId: "omni-test",
      };
      res = await callHandler(api, savePayload);
      assert.equal(res.status, 200);
      assert.equal(h.configs.get("config.json").apiKey, "comfy-secret");
      assert.equal(h.configs.get("config.json").checkpoint, "fixed.safetensors");

      // clear_apiKey 清除
      res = await callHandler(api, { ...savePayload, clear_apiKey: true });
      assert.equal(res.status, 200);
      assert.equal(h.configs.get("config.json").apiKey, "");
      assert.equal("clear_apiKey" in h.configs.get("config.json"), false);

      // 配置 fixed checkpoint 后，生成不再调用 object_info
      const before = requests.filter((r) => r.url === "/object_info/CheckpointLoaderSimple").length;
      historyCount = 10; // 跳过第一次空 history
      const gen2 = await generate.run({ prompt: "固定的模型", seed: 2 });
      assert.equal(gen2.status, "ok");
      assert.equal(gen2.checkpoint, "fixed.safetensors");
      const after = requests.filter((r) => r.url === "/object_info/CheckpointLoaderSimple").length;
      assert.equal(after, before);

      // 停用子插件：工具下线，旧引用调用返回已停用
      const oldGen = generate;
      res = await callHandler(api, { ...savePayload, enabled: false });
      assert.equal(res.status, 200);
      assert.equal(h.tools.has("omni_comfy_generate"), false);
      assert.equal(h.tools.has("omni_comfy_status"), false);
      const disabled = await oldGen.run({ prompt: "x" });
      assert.equal(disabled.status, "error");
      assert.match(disabled.error, /ComfyUI 子插件已停用/);

      // 重新启用 + 父插件「写」开关事件
      await callHandler(api, { ...savePayload, enabled: true });
      assert.equal(h.tools.has("omni_comfy_generate"), true);
      await h.fire("plugin:omni:settings-changed", { features: { ...state.features, write: false } });
      assert.equal(h.tools.has("omni_comfy_generate"), false);
      assert.equal(h.tools.has("omni_comfy_status"), false);
      await h.fire("plugin:omni:settings-changed", { features: { ...state.features, write: true } });
      assert.equal(h.tools.has("omni_comfy_generate"), true);
      state.features.write = false;
      const denied = await h.tools.get("omni_comfy_generate").run({ prompt: "x" });
      assert.equal(denied.status, "error");
      assert.match(denied.error, /「写」功能已禁用/);
      h.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("ComfyUI 子插件：未配置地址/无法连接时返回错误结果；父功能初始禁用时不注册", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-comfy-"));
  try {
    const { service } = parentService(dir);
    const h = makeCtx({ configs: { "config.json": { enabled: true, baseUrl: "" } }, services: { omni: service } });
    await applyComfy(h.ctx);
    assert.deepEqual([...h.tools.keys()].sort(), ["omni_comfy_generate", "omni_comfy_status"]);
    const status = await h.tools.get("omni_comfy_status").run({});
    assert.equal(status.status, "error");
    assert.match(status.error, /ComfyUI 地址未配置/);
    const gen = await h.tools.get("omni_comfy_generate").run({ prompt: "x" });
    assert.equal(gen.status, "error");
    assert.match(gen.error, /ComfyUI 地址未配置/);
    assert.equal(gen.promptId, undefined);
    const offline = await h.tools.get("omni_comfy_status").run({});
    assert.equal(offline.status, "error");
    h.dispose();

    const { service: offService } = parentService(dir, { listen: true, speak: true, read: true, write: false });
    const h2 = makeCtx({ configs: { "config.json": { enabled: true, baseUrl: "http://127.0.0.1:9" } }, services: { omni: offService } });
    await applyComfy(h2.ctx);
    assert.equal(h2.tools.size, 0);
    const page = await callHandler(h2.pages.get("/plugins/omni/comfy/")!.handler);
    assert.match(page.body, /等待主插件「写」启用/);
    await h2.fire("plugin:omni:settings-changed", { features: { listen: true, speak: true, read: true, write: true } });
    assert.equal(h2.tools.has("omni_comfy_status"), true);
    // 连接失败：状态工具返回 online false 的 error 结果而不是抛异常
    const down = await h2.tools.get("omni_comfy_status").run({});
    assert.equal(down.status, "error");
    assert.equal(down.online, false);
    assert.equal(typeof down.detail, "string");
    h2.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
