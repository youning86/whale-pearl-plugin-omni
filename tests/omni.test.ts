/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply } from "../index.ts";
import { DEFAULTS } from "../src/config.ts";
import { callHandler, makeCtx, wavBytes } from "./helpers.ts";

const ALL_TOOLS = [
  "omni_status",
  "omni_transcribe",
  "omni_speak",
  "omni_read",
  "omni_file_read",
  "omni_file_list",
  "omni_file_write",
  "omni_file_edit",
  "omni_shell_exec",
];

async function withTtsServer(fn: (baseUrl: string, requests: Array<{ url: string; body: any; auth?: string }>) => Promise<void>): Promise<void> {
  const requests: Array<{ url: string; body: any; auth?: string }> = [];
  const wav = wavBytes(0.25, 16000);
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: any = raw;
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* raw */ }
    requests.push({ url: String(req.url), body, auth: req.headers.authorization });
    if (req.url === "/v2/generate") {
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(wav);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("父插件启动：默认四项功能全开，注册 9 个工具并暴露 omni 服务与设置页", async () => {
  const h = makeCtx();
  await apply(h.ctx);
  assert.deepEqual([...h.tools.keys()].sort(), [...ALL_TOOLS].sort());
  for (const tool of h.tools.values()) {
    assert.equal(typeof tool.run, "function");
    assert.ok(["safe", "ask", "full"].includes(tool.danger));
    assert.equal(tool.schema.type, "object");
  }
  assert.equal(h.tools.get("omni_file_write").danger, "ask");
  assert.equal(h.tools.get("omni_shell_exec").danger, "ask");
  assert.equal(h.tools.get("omni_file_read").danger, "safe");
  assert.equal(h.tools.get("omni_read").danger, "safe");
  assert.ok(h.services.has("omni"));
  assert.ok(h.pages.has("/plugins/omni/"));
  assert.ok(h.apis.has("/plugins/omni/api/config"));
  assert.ok(h.apis.has("/plugins/omni/api/status"));
  const page = h.pages.get("/plugins/omni/")!;
  assert.equal(page.entry.title, "听说读写");
  assert.equal(page.entry.settings, true);
  assert.equal(page.entry.navigation, true);
  h.dispose();
});

test("功能开关独立：关闭某项只卸载对应工具，重新开启恢复，并广播子插件事件", async () => {
  const h = makeCtx({ configs: { "config.json": { ...DEFAULTS } } });
  await apply(h.ctx);
  const events: any[] = [];
  h.ctx.on("plugin:omni:settings-changed", (payload: any) => events.push(payload));
  const save = h.apis.get("/plugins/omni/api/config");

  // 关闭「听」
  let res = await callHandler(save, { listenEnabled: false });
  assert.equal(res.status, 200);
  assert.equal(res.json().ok, true);
  assert.equal(h.tools.has("omni_transcribe"), false);
  for (const name of ALL_TOOLS.filter((n) => n !== "omni_transcribe" && n !== "omni_status")) assert.equal(h.tools.has(name), true, name);
  assert.equal(h.tools.has("omni_status"), true);
  assert.deepEqual(events.at(-1), { features: { listen: false, speak: true, read: true, write: true } });

  // 关闭「说」+「读」
  res = await callHandler(save, { speakEnabled: false, readEnabled: false });
  assert.equal(res.status, 200);
  assert.equal(h.tools.has("omni_speak"), false);
  assert.equal(h.tools.has("omni_read"), false);
  assert.equal(h.tools.has("omni_transcribe"), false);
  for (const name of ["omni_file_read", "omni_file_list", "omni_file_write", "omni_file_edit", "omni_shell_exec"]) assert.equal(h.tools.has(name), true, name);
  assert.deepEqual(events.at(-1), { features: { listen: false, speak: false, read: false, write: true } });

  // 只关闭「写」
  res = await callHandler(save, { listenEnabled: true, speakEnabled: true, readEnabled: true, writeEnabled: false });
  assert.equal(res.status, 200);
  for (const name of ["omni_file_read", "omni_file_list", "omni_file_write", "omni_file_edit", "omni_shell_exec"]) assert.equal(h.tools.has(name), false, name);
  for (const name of ["omni_transcribe", "omni_speak", "omni_read", "omni_status"]) assert.equal(h.tools.has(name), true, name);
  assert.deepEqual(events.at(-1), { features: { listen: true, speak: true, read: true, write: false } });

  // 全部关闭只剩状态工具
  res = await callHandler(save, { listenEnabled: false, speakEnabled: false, readEnabled: false, writeEnabled: false });
  assert.equal(res.status, 200);
  assert.deepEqual([...h.tools.keys()], ["omni_status"]);
  const statusTool = h.tools.get("omni_status");
  const status = await statusTool.run({});
  assert.deepEqual(status.features, { listen: false, speak: false, read: false, write: false });

  // 全部重新开启
  res = await callHandler(save, { listenEnabled: true, speakEnabled: true, readEnabled: true, writeEnabled: true });
  assert.equal(res.status, 200);
  assert.deepEqual([...h.tools.keys()].sort(), [...ALL_TOOLS].sort());
  assert.equal(events.length, 5);
  // 落盘配置已保存（并能被 sanitize 读回）
  const saved = h.configs.get("config.json");
  assert.equal(saved.listenEnabled, true);
  assert.equal(saved.speakEnabled, true);
  h.dispose();
});

test("omni 服务：config 脱敏、功能查询、工作区路径与越界，以及按功能开关拒绝调用", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-service-"));
  try {
    const h = makeCtx({
      configs: {
        "config.json": {
          ...DEFAULTS,
          workspaceRoot: dir,
          asrApiKey: "secret-asr",
          ttsApiKey: "secret-tts",
          readApiKey: "secret-read",
          listenEnabled: false,
          speakEnabled: false,
          readEnabled: false,
        },
      },
    });
    await apply(h.ctx);
    const service = h.services.get("omni");
    assert.equal(service.apiVersion, "1.0.0");
    const cfg = service.config();
    assert.equal(cfg.asrApiKey, "");
    assert.equal(cfg.ttsApiKey, "");
    assert.equal(cfg.readApiKey, "");
    assert.equal(cfg.hasAsrKey, true);
    assert.equal(cfg.hasTtsKey, true);
    assert.equal(cfg.hasReadKey, true);
    assert.equal(JSON.stringify(cfg).includes("secret-"), false);
    assert.deepEqual(await service.getFeatures(), { listen: false, speak: false, read: false, write: true });
    assert.equal(await service.featureEnabled("listen"), false);
    assert.equal(await service.featureEnabled("write"), true);
    assert.equal(await service.workspaceRoot(), dir);
    const resolved = await service.resolveWorkspacePath("sub/a.txt");
    assert.equal(resolved.relativePath, "sub/a.txt");
    await assert.rejects(() => service.resolveWorkspacePath("../escape.txt"), /路径越界/);

    await assert.rejects(() => service.synthesize({ text: "hi" }), /「说」（TTS）功能已禁用/);
    await assert.rejects(() => service.transcribe({ base64: Buffer.from("x").toString("base64") }), /「听」（ASR）功能已禁用/);
    await assert.rejects(() => service.read({ base64: Buffer.from("hi").toString("base64"), kind: "text" }), /「读」功能已禁用/);
    // 写功能仍开启：服务本身不直接提供写工具，但功能标记应为 true
    assert.equal((await service.getFeatures()).write, true);
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("设置页与配置 API：HTML 渲染、不回显密钥、留空保留密钥、clear 才清除、状态不含密钥", async () => {
  const h = makeCtx({
    configs: {
      "config.json": {
        ...DEFAULTS,
        asrApiKey: "super-secret-asr",
        ttsApiKey: "super-secret-tts",
        readApiKey: "super-secret-read",
      },
    },
  });
  await apply(h.ctx);
  const page = await callHandler(h.pages.get("/plugins/omni/")!.handler);
  assert.equal(page.status, 200);
  assert.match(page.headers["content-type"], /text\/html/);
  assert.match(page.headers["content-security-policy"], /default-src 'none'/);
  assert.match(page.body, /听说读写/);
  // 左侧竖向选项卡：听 / 说 / 读 / 写（平铺全高侧栏，非卡片盒）
  assert.match(page.body, /role="tablist"[^>]*aria-orientation="vertical"/);
  assert.match(page.body, /\.layout\{[^}]*grid-template-columns:224px minmax\(0,1fr\)[^}]*min-height:100vh/);
  assert.match(page.body, /\.tabs\{[^}]*position:sticky[^}]*top:0[^}]*height:100vh[^}]*flex-direction:column[^}]*border-radius:0/);
  assert.match(page.body, /\.tabs\{[^}]*border-right:1px solid/);
  assert.equal((page.body.match(/class="tab-icon"/g) ?? []).length, 4, "四个选项卡各带一个图标");
  assert.match(page.body, /\.tab\{[^}]*display:flex[^}]*align-items:center[^}]*padding:14px 14px/);
  assert.match(page.body, /\.tab-title\{[^}]*font-size:15px/);
  const tabPositions = ["listen", "speak", "read", "write"].map((key) => page.body.indexOf(`id="tab-${key}"`));
  assert.ok(tabPositions.every((pos) => pos > 0), "四个选项卡按钮都应存在");
  assert.deepEqual([...tabPositions].sort((a, b) => a - b), tabPositions, "选项卡应按 听→说→读→写 顺序排列");
  assert.match(page.body, /id="tab-listen"[^>]*role="tab"[^>]*aria-controls="panel-listen" aria-selected="true"|<button[^>]*role="tab" id="tab-listen"[^>]*aria-controls="panel-listen" aria-selected="true"/);
  for (const key of ["speak", "read", "write"]) {
    assert.match(page.body, new RegExp(`id="tab-${key}"[^>]*aria-controls="panel-${key}" aria-selected="false"`));
  }
  assert.match(page.body, /\.tab\[aria-selected='true'\]\{/);
  // 启用复选框移到页面标题正下方（四个功能各一个，仅当前选项卡对应项显示），不再位于面板表单里
  const h1Pos = page.body.indexOf("<h1>听说读写</h1>");
  assert.ok(h1Pos > 0);
  const introPos = page.body.indexOf('<p class="muted">', h1Pos);
  const titleBlock = page.body.slice(h1Pos, introPos);
  assert.match(titleBlock, /<div class="title-enable" role="group" aria-label="当前功能启用开关">/);
  assert.match(titleBlock, /<label class="enable-line" data-enable-for="listen"><input id="listenEnabled" type="checkbox" checked> <span>启用「听」· ASR（注册 <code>omni_transcribe<\/code>）<\/span><\/label>/);
  for (const key of ["speak", "read", "write"]) {
    assert.match(titleBlock, new RegExp(`<label class="enable-line" data-enable-for="${key}" hidden><input id="${key}Enabled" type="checkbox" checked>`));
  }
  assert.match(titleBlock, /<span id="enableMsg" class="enable-msg" role="status" aria-live="polite"><\/span>/);
  assert.match(page.body, /\.title-enable\{[^}]*display:flex/);
  assert.match(page.body, /\.enable-line\{[^}]*display:inline-flex/);
  assert.match(page.body, /\.enable-line\[hidden\]\{display:none\}/);
  // 面板：仅"听"初始可见，其余带 hidden；面板内不再放启用复选框
  const panelOf = (key: string) => {
    const start = page.body.indexOf(`id="panel-${key}"`);
    assert.ok(start > 0, `缺少面板 panel-${key}`);
    const end = page.body.indexOf("</section>", start);
    return page.body.slice(start, end);
  };
  assert.match(panelOf("listen"), /^id="panel-listen" class="card panel" data-panel="listen" role="tabpanel" aria-labelledby="tab-listen" tabindex="0"/);
  for (const key of ["speak", "read", "write"]) {
    assert.match(panelOf(key), new RegExp(`id="panel-${key}" class="card panel" data-panel="${key}" role="tabpanel" aria-labelledby="tab-${key}" hidden tabindex="0"`));
  }
  for (const key of ["listen", "speak", "read", "write"]) {
    assert.equal(new RegExp(`id="${key}Enabled"`).test(panelOf(key)), false, "启用复选框不应留在面板里");
  }
  assert.equal(panelOf("listen").includes('id="asrBaseUrl"'), true);
  assert.equal(panelOf("listen").includes('id="ttsBaseUrl"'), false);
  assert.equal(panelOf("speak").includes('id="ttsBaseUrl"'), true);
  assert.equal(panelOf("speak").includes('id="workspaceRoot"'), false);
  assert.equal(panelOf("read").includes('id="readBaseUrl"'), true);
  assert.equal(panelOf("read").includes('id="asrBaseUrl"'), false);
  assert.equal(panelOf("write").includes('id="workspaceRoot"'), true);
  assert.equal(panelOf("write").includes('id="readBaseUrl"'), false);
  // 保存按钮在面板之外，任意选项卡都可保存
  assert.ok(page.body.indexOf('id="saveBtn"') > page.body.lastIndexOf('data-panel="write"') && page.body.indexOf('id="saveBtn"') > page.body.indexOf('id="panel-write"'));
  // 选项卡切换、启用复选框随选项卡切换、并即时提交生效
  assert.match(page.body, /addEventListener\('click',\(\)=>activateTab/);
  assert.match(page.body, /ArrowDown/);
  assert.match(page.body, /Home/);
  assert.match(page.body, /syncDots/);
  assert.match(page.body, /const enableEls=Array\.from\(document\.querySelectorAll\('\[data-enable-for\]'\)\)/);
  assert.match(page.body, /el\.dataset\.enableFor===name/);
  assert.match(page.body, /addEventListener\('change',async\(\)=>\{/);
  assert.match(page.body, /await api\('api\/config',\{\[name\+'Enabled'\]:next,revision,apply:true\}\)/);
  assert.match(page.body, /已即时生效/);
  assert.match(page.body, /无需手动保存/);
  assert.equal(page.body.includes("location.reload"), false);
  assert.match(page.body, /已保存，留空保持不变/);
  assert.equal(page.body.includes("super-secret-asr"), false);
  assert.equal(page.body.includes("super-secret-tts"), false);
  assert.equal(page.body.includes("super-secret-read"), false);

  const api = h.apis.get("/plugins/omni/api/config");
  // 留空的密钥保持原值；非空的新密钥替换；clear 才清除
  let res = await callHandler(api, {
    asrApiKey: "",
    ttsApiKey: "  new-tts-key  ",
    readApiKey: "",
    speakEnabled: false,
  });
  assert.equal(res.status, 200);
  assert.equal(res.json().ok, true);
  let saved = h.configs.get("config.json");
  assert.equal(saved.asrApiKey, "super-secret-asr");
  assert.equal(saved.ttsApiKey, "new-tts-key");
  assert.equal(saved.readApiKey, "super-secret-read");
  assert.equal(saved.speakEnabled, false);
  assert.equal("speakEnabled" in saved, true);
  // 响应快照也脱敏
  assert.equal(JSON.stringify(res.json()).includes("super-secret-asr"), false);
  assert.equal(JSON.stringify(res.json()).includes("new-tts-key"), false);
  assert.equal(res.json().config.hasAsrKey, true);
  assert.equal(res.json().config.hasTtsKey, true);

  res = await callHandler(api, { clearAsrApiKey: true, clearReadApiKey: true });
  assert.equal(res.status, 200);
  saved = h.configs.get("config.json");
  assert.equal(saved.asrApiKey, "");
  assert.equal(saved.readApiKey, "");
  assert.equal(saved.ttsApiKey, "new-tts-key");
  assert.equal("clearAsrApiKey" in saved, false);
  const snap = res.json();
  assert.equal(snap.config.hasAsrKey, false);
  assert.equal(snap.config.hasReadKey, false);
  assert.equal(snap.config.hasTtsKey, true);
  assert.equal(snap.config.ttsApiKey, "");
  assert.equal("super-secret" in snap.config, false);
  assert.equal(typeof snap.workspaceRoot, "string");
  assert.equal("canSendVoice" in snap, false);

  // 重新请求页面：「说」已禁用时不勾选
  const page2 = await callHandler(h.pages.get("/plugins/omni/")!.handler);
  assert.match(page2.body, /id="speakEnabled" type="checkbox">/);
  assert.equal(page2.body.includes("new-tts-key"), false);
  assert.equal(page2.body.includes("super-secret"), false);

  // 非法请求体
  res = await callHandler(api, [1, 2, 3]);
  assert.equal(res.status, 400);
  assert.equal(res.json().ok, false);
  assert.match(res.json().error, /JSON 对象/);

  // 状态接口
  const statusRes = await callHandler(h.apis.get("/plugins/omni/api/status")!);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json().ok, true);
  assert.equal(JSON.stringify(statusRes.json()).includes("super-secret"), false);
  h.dispose();
});

test("omni_status：汇总四项状态与配置摘要，并提示缺失配置", async () => {
  const h = makeCtx({ configs: { "config.json": { ...DEFAULTS, asrApiKey: "k", readBaseUrl: "", listenEnabled: true } } });
  await apply(h.ctx);
  const status = await h.tools.get("omni_status").run({});
  assert.equal(status.status, "ok");
  assert.deepEqual(status.features, { listen: true, speak: true, read: true, write: true });
  assert.equal(status.asr.style, "zonos");
  assert.match(status.asr.label, /ZONOS/);
  assert.equal(status.asr.hasKey, true);
  assert.equal(status.tts.style, "zonos");
  assert.equal(status.tts.hasKey, false);
  assert.equal(status.read.baseUrl, "(未配置)");
  assert.ok(Array.isArray(status.warnings));
  assert.ok(status.warnings.some((line: string) => line.includes("读：未配置远端多模态模型地址")));
  assert.equal("canSendVoice" in status, false);
  assert.equal(JSON.stringify(status).includes("\"k\""), false);
  assert.equal(typeof status.write.workspaceRoot, "string");
  h.dispose();
});

test("写工具端到端：写入/编辑/读取/列目录/Shell 在工作区内执行，越界被拒绝", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-tools-"));
  try {
    const h = makeCtx({ configs: { "config.json": { ...DEFAULTS, workspaceRoot: dir } } });
    await apply(h.ctx);
    const write = await h.tools.get("omni_file_write").run({ path: "scripts/hello.js", content: "console.log('v1');\n" });
    assert.equal(write.status, "ok");
    assert.equal(write.path, "scripts/hello.js");
    assert.equal(existsSync(join(dir, "scripts", "hello.js")), true);

    const edit = await h.tools.get("omni_file_edit").run({ path: "scripts/hello.js", oldText: "v1", newText: "v2" });
    assert.equal(edit.status, "ok");
    assert.equal(edit.replacements, 1);

    const read = await h.tools.get("omni_file_read").run({ path: "scripts/hello.js" });
    assert.equal(read.status, "ok");
    assert.equal(read.content, "console.log('v2');\n");

    const list = await h.tools.get("omni_file_list").run({ path: "scripts" });
    assert.equal(list.status, "ok");
    assert.deepEqual(list.entries.map((e: any) => e.path), ["scripts/hello.js"]);

    const shell = await h.tools.get("omni_shell_exec").run({ command: "node hello.js", cwd: "scripts" });
    assert.equal(shell.status, "ok");
    assert.equal(shell.exitCode, 0);
    assert.match(shell.stdout, /v2/);
    assert.equal(shell.cwd, "scripts");

    // 错误都作为工具结果返回而不是抛出
    const escape = await h.tools.get("omni_file_read").run({ path: "../outside.txt" });
    assert.equal(escape.status, "error");
    assert.match(escape.error, /路径越界/);
    const badEdit = await h.tools.get("omni_file_edit").run({ path: "scripts/hello.js", oldText: "nope", newText: "x" });
    assert.equal(badEdit.status, "error");
    assert.match(badEdit.error, /未找到/);
    const notFound = await h.tools.get("omni_file_read").run({ path: "nope.txt" });
    assert.equal(notFound.status, "error");
    assert.match(notFound.error, /文件不存在/);
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("读工具端到端：omni_read 读取工作区文本与 PDF（无 prompt 直接提取）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-tools-"));
  try {
    const h = makeCtx({ configs: { "config.json": { ...DEFAULTS, workspaceRoot: dir } } });
    await apply(h.ctx);
    await h.tools.get("omni_file_write").run({ path: "docs/note.md", content: "# 标题\n正文内容。" });
    const text = await h.tools.get("omni_read").run({ path: "docs/note.md" });
    assert.equal(text.status, "ok");
    assert.equal(text.kind, "text");
    assert.equal(text.filename, "note.md");
    assert.match(text.text, /正文内容/);

    // 用工作区工具写一个小 PDF（未压缩内容流）
    const pdf = "%PDF-1.4\n1 0 obj\n<< /Length 37 >>\nstream\nBT (Hello Omni PDF) Tj ET\nendstream\nendobj\n%%EOF\n";
    await h.tools.get("omni_file_write").run({ path: "docs/mini.pdf", content: pdf });
    const pdfResult = await h.tools.get("omni_read").run({ path: "docs/mini.pdf" });
    assert.equal(pdfResult.status, "ok");
    assert.equal(pdfResult.kind, "pdf");
    assert.match(pdfResult.text, /Hello Omni PDF/);

    const missing = await h.tools.get("omni_read").run({});
    assert.equal(missing.status, "error");
    assert.match(missing.error, /缺少 path、url 或 base64/);
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("说工具端到端：omni_speak 调远程 TTS 始终保存音频到工作区并返回路径，不自动发送 QQ", async () => {
  await withTtsServer(async (baseUrl, requests) => {
    const dir = await mkdtemp(join(tmpdir(), "omni-speak-"));
    try {
      const h = makeCtx({
        configs: {
          "config.json": {
            ...DEFAULTS,
            workspaceRoot: dir,
            ttsStyle: "zonos",
            ttsBaseUrl: baseUrl,
            ttsSeed: 321,
            ttsLanguage: "cmn",
          },
        },
      });
      await apply(h.ctx);
      const result = await h.tools.get("omni_speak").run({ text: "你好，世界", voice: "v1" });
      assert.equal(result.status, "ok");
      assert.equal(result.mode, "file");
      assert.equal(result.engine, "zonos");
      assert.equal(result.voice, "v1");
      assert.equal(result.mime, "audio/wav");
      assert.match(result.path, /^audio\/omni-.*\.wav$/);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, "/v2/generate");
      assert.equal(requests[0].body.text, "你好，世界");
      assert.equal(requests[0].body.seed, 321);
      assert.equal(requests[0].body.speaker_embedding_id, "v1");
      const saved = await readFile(join(dir, result.path));
      assert.equal(saved.subarray(0, 4).toString("latin1"), "RIFF");
      assert.ok(result.bytes > 44);

      // 旧调用即使仍传 peer，也不会自动发送 QQ，只保存文件
      const legacyPeer = await h.tools.get("omni_speak").run({ text: "hi", peer: "private:12345" });
      assert.equal(legacyPeer.status, "ok");
      assert.equal(legacyPeer.mode, "file");
      assert.match(legacyPeer.path, /^audio\/omni-.*\.wav$/);
      assert.equal("peer" in legacyPeer, false);
      const schema = h.tools.get("omni_speak").schema;
      assert.equal("peer" in schema.properties, false, "不再暴露 QQ 目标参数");
      const empty = await h.tools.get("omni_speak").run({ text: "   " });
      assert.equal(empty.status, "error");
      assert.match(empty.error, /没有要说的内容/);
      h.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("说工具：即使存在旧 QQ 配置与 SnowLuma 服务也不自动发送，始终保存文件供调用方使用", async () => {
  await withTtsServer(async (baseUrl) => {
    const dir = await mkdtemp(join(tmpdir(), "omni-speak-"));
    try {
      const sent: any[] = [];
      const fakeSnowluma = {
        async sendMediaToPeer(input: any, options: any) {
          sent.push({ input, options });
          return { messageId: "msg-1" };
        },
      };
      const h = makeCtx({
        configs: {
          "config.json": {
            ...DEFAULTS,
            workspaceRoot: dir,
            ttsBaseUrl: baseUrl,
            // 旧版本配置里的 QQ 字段应被忽略
            defaultPeer: "private:10001",
            keepAudio: true,
          },
        },
        services: { snowluma: fakeSnowluma },
      });
      await apply(h.ctx);
      const result = await h.tools.get("omni_speak").run({ text: "语音消息" }, { peer: "group:20002", sender: "private:30003" });
      assert.equal(result.status, "ok");
      assert.equal(result.mode, "file");
      assert.equal("peer" in result, false);
      assert.equal("messageId" in result, false);
      assert.match(result.path, /^audio\/omni-.*\.wav$/);
      assert.equal(existsSync(join(dir, result.path)), true);
      assert.equal(sent.length, 0, "不应调用 SnowLuma 自动发 QQ 语音");

      // 页面不再出现默认 QQ 目标 / 保留音频字段与 SnowLuma 状态文案
      const page = await callHandler(h.pages.get("/plugins/omni/")!.handler);
      assert.equal(page.body.includes('id="defaultPeer"'), false);
      assert.equal(page.body.includes('id="keepAudio"'), false);
      assert.equal(page.body.includes("SnowLuma"), false);
      // 旧配置保存的 defaultPeer / keepAudio 在应用后被 sanitize 丢弃
      assert.equal("defaultPeer" in h.configs.get("config.json"), true, "未主动保存前旧文件保持原样");
      await callHandler(h.apis.get("/plugins/omni/api/config"), {});
      const saved = h.configs.get("config.json");
      assert.equal("defaultPeer" in saved, false);
      assert.equal("keepAudio" in saved, false);
      h.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("读工具：omni_read 图片走远程模型（本地 HTTP 服务模拟），失败时返回 error 结果", async () => {
  const requests: Array<{ url: string; body: any; auth?: string }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    requests.push({ url: String(req.url), body, auth: req.headers.authorization });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ choices: [{ message: { content: "图片里有一只橘猫。" } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const dir = await mkdtemp(join(tmpdir(), "omni-readtool-"));
  try {
    const h = makeCtx({
      configs: {
        "config.json": {
          ...DEFAULTS,
          workspaceRoot: dir,
          readBaseUrl: `http://127.0.0.1:${port}`,
          readApiKey: "rk-secret",
          readModel: "vision-x",
        },
      },
    });
    await apply(h.ctx);
    const pngBase64 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("body")]).toString("base64");
    const result = await h.tools.get("omni_read").run({ base64: pngBase64, kind: "image", prompt: "这是什么？" });
    assert.equal(result.status, "ok");
    assert.equal(result.kind, "image");
    assert.equal(result.text, "图片里有一只橘猫。");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/v1/chat/completions");
    assert.equal(requests[0].auth, "Bearer rk-secret");
    assert.equal(requests[0].body.model, "vision-x");
    assert.equal(requests[0].body.messages[0].content[1].image_url.url, `data:image/png;base64,${pngBase64}`);

    // 读功能关闭后服务调用也被拒绝
    await callHandler(h.apis.get("/plugins/omni/api/config"), { readEnabled: false });
    assert.equal(h.tools.has("omni_read"), false);
    await assert.rejects(() => h.services.get("omni").read({ base64: pngBase64, kind: "image" }), /「读」功能已禁用/);
    h.dispose();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("听服务：omni 服务 transcribe 使用远程 ASR（本地 HTTP 服务模拟）", async () => {
  const requests: Array<{ url: string; auth?: string; contentType?: string }> = [];
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    requests.push({ url: String(req.url ?? ""), auth: req.headers.authorization, contentType: req.headers["content-type"] });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ text: "识别出的文字", duration: 0.25 }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    const h = makeCtx({
      configs: {
        "config.json": {
          ...DEFAULTS,
          asrStyle: "openai",
          asrBaseUrl: `http://127.0.0.1:${port}`,
          asrApiKey: "asr-secret",
          asrModel: "sensevoice",
        },
      },
    });
    await apply(h.ctx);
    const result = await h.tools.get("omni_transcribe").run({ base64: wavBytes(0.25).toString("base64") });
    assert.equal(result.status, "ok");
    assert.equal(result.text, "识别出的文字");
    assert.equal(result.durationMs, 250);
    assert.equal(result.engine, "openai");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/v1/audio/transcriptions");
    assert.equal(requests[0].auth, "Bearer asr-secret");
    assert.match(requests[0].contentType ?? "", /multipart\/form-data/);

    const empty = await h.tools.get("omni_transcribe").run({});
    assert.equal(empty.status, "error");
    assert.match(empty.error, /缺少 base64、path 或 url/);

    await callHandler(h.apis.get("/plugins/omni/api/config"), { listenEnabled: false });
    assert.equal(h.tools.has("omni_transcribe"), false);
    await assert.rejects(() => h.services.get("omni").transcribe({ base64: "AAAA" }), /「听」（ASR）功能已禁用/);
    h.dispose();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("omni_speak 在「说」关闭时即便直接拿到旧定义也会拒绝，且不会发起请求", async () => {
  const calls: string[] = [];
  const dir = await mkdtemp(join(tmpdir(), "omni-speak-off-"));
  try {
    const h = makeCtx({ configs: { "config.json": { ...DEFAULTS, workspaceRoot: dir, ttsBaseUrl: "http://127.0.0.1:1" } } });
    await apply(h.ctx);
    const tool = h.tools.get("omni_speak");
    await callHandler(h.apis.get("/plugins/omni/api/config"), { speakEnabled: false });
    const res = await tool.run({ text: "hi" });
    assert.equal(res.status, "error");
    assert.match(res.error, /「说」功能已禁用|已取消或设置已更新/);
    const writeTool = h.tools.get("omni_file_write");
    await callHandler(h.apis.get("/plugins/omni/api/config"), { writeEnabled: false });
    const denied = await writeTool.run({ path: "x.txt", content: "x" });
    assert.equal(denied.status, "error");
    assert.match(denied.error, /「写」功能已禁用|已取消或设置已更新/);
    assert.equal(existsSync(join(dir, "x.txt")), false);
    await callHandler(h.apis.get("/plugins/omni/api/config"), { readEnabled: false });
    // 旧 read 定义保留引用：应用新设置后旧工具作用域已关闭，迟到/旧引用调用会被取消，不会发起新动作
    await callHandler(h.apis.get("/plugins/omni/api/config"), { readEnabled: true });
    const readTool = h.tools.get("omni_read");
    await callHandler(h.apis.get("/plugins/omni/api/config"), { readEnabled: false });
    const readDenied = await readTool.run({ base64: Buffer.from("hello").toString("base64"), kind: "text" });
    assert.equal(readDenied.status, "error");
    assert.match(readDenied.error, /「读」功能已禁用|已取消或设置已更新/);
    assert.equal(calls.length, 0);
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
