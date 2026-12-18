/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply } from "../index.ts";
import { DEFAULTS } from "../src/config.ts";
import {
  DEEPSEEK_TTS_VOICES,
  OPENAI_TTS_VOICES,
  probeProvider,
  ZONOS_ASR_MODELS,
} from "../src/probe.ts";
import { normalizeBaseUrl } from "../shared/http.ts";
import { callHandler, fakeResponse, makeCtx } from "./helpers.ts";

type Handler = (init: any, url: string) => any;

function fakeFetch(routes: Record<string, Handler>) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
  const fetchImpl = async (url: string, init: any = {}) => {
    calls.push({ url, method: init.method, headers: { ...(init.headers ?? {}) } });
    const pathname = new URL(url).pathname;
    const handler = routes[pathname];
    if (!handler) return fakeResponse({ status: 404, json: { detail: "not found" } });
    const value = handler(init, url);
    if (value instanceof Error) throw value;
    return value;
  };
  return { calls, fetch: fetchImpl };
}

test("normalizeBaseUrl：支持只填 IP:端口 / 域名（默认 http://），拒绝非法协议与含空格文本", () => {
  assert.equal(normalizeBaseUrl("192.168.1.4:1919"), "http://192.168.1.4:1919");
  assert.equal(normalizeBaseUrl("192.168.1.4:1919/"), "http://192.168.1.4:1919");
  assert.equal(normalizeBaseUrl("zonos3.lan"), "http://zonos3.lan");
  assert.equal(normalizeBaseUrl("api.openai.com/v1/"), "http://api.openai.com/v1");
  assert.equal(normalizeBaseUrl("https://api.openai.com/v1/"), "https://api.openai.com/v1");
  assert.equal(normalizeBaseUrl("http://localhost:1919"), "http://localhost:1919");
  assert.equal(normalizeBaseUrl("ftp://bad"), "");
  assert.equal(normalizeBaseUrl("mailto:someone@example.com"), "");
  assert.equal(normalizeBaseUrl("not a url"), "");
  assert.equal(normalizeBaseUrl("not-url"), "");
  assert.equal(normalizeBaseUrl("localhost:1919"), "http://localhost:1919");
  assert.equal(normalizeBaseUrl(""), "");
  assert.equal(normalizeBaseUrl(undefined), "");
});

test("探测 ZONOS TTS：/v1/models 取模型、/v2/speakers 取音色，不带令牌且支持裸 IP:端口", async () => {
  const f = fakeFetch({
    "/v1/models": (init) => {
      assert.equal("Authorization" in init.headers, false, "ZONOS 不应发送 Authorization");
      return fakeResponse({ json: { data: [{ id: "zonos3", object: "model" }] } });
    },
    "/v2/speakers": (init) => {
      assert.equal("Authorization" in init.headers, false);
      return fakeResponse({ json: { speakers: [{ id: "default_a", label: "Voice A" }, { id: "default_b", label: "default_b" }] } });
    },
  });
  const result = await probeProvider({ kind: "tts", style: "zonos", baseUrl: "192.168.1.4:1919", apiKey: "ignored", fetch: f.fetch });
  assert.equal(result.ok, true);
  assert.equal(result.style, "zonos");
  assert.equal(result.baseUrl, "http://192.168.1.4:1919");
  assert.deepEqual(result.models, [{ id: "zonos3" }]);
  assert.deepEqual(result.voices, [{ id: "default_a", label: "Voice A" }, { id: "default_b" }]);
  assert.ok(result.notes?.some((line) => line.includes("/v1/models")));
  assert.ok(result.notes?.some((line) => line.includes("/v2/speakers")));
  assert.equal(result.warnings, undefined);
  assert.deepEqual(f.calls.map((call) => new URL(call.url).pathname), ["/v1/models", "/v2/speakers"]);
});

test("探测 ZONOS ASR：模型固定 SenseVoice，/v1/models 失败时用 /v2/health 验证连通", async () => {
  const f = fakeFetch({
    "/v1/models": () => fakeResponse({ status: 404, json: { detail: "not found" } }),
    "/v2/health": () => fakeResponse({ json: { status: "ok" } }),
  });
  const result = await probeProvider({ kind: "asr", style: "zonos", baseUrl: "http://zonos3.lan", fetch: f.fetch });
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, ZONOS_ASR_MODELS);
  assert.deepEqual(result.voices, []);
  assert.ok(result.notes?.some((line) => line.includes("SenseVoice")));
  assert.ok(f.calls.some((call) => new URL(call.url).pathname === "/v2/health"));
});

test("探测 ZONOS TTS 部分失败：模型列表失败但音色可用时仍返回音色并带警告", async () => {
  const f = fakeFetch({
    "/v1/models": () => fakeResponse({ status: 404, json: { detail: "no models" } }),
    "/models": () => fakeResponse({ status: 404, json: { detail: "no models" } }),
    "/v2/speakers": () => fakeResponse({ json: { speakers: [{ id: "default_x", label: "Voice X" }] } }),
  });
  const result = await probeProvider({ kind: "tts", style: "zonos", baseUrl: "http://zonos3.lan", fetch: f.fetch });
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, []);
  assert.deepEqual(result.voices, [{ id: "default_x", label: "Voice X" }]);
  assert.ok(result.warnings?.some((line) => line.includes("模型列表获取失败")));
});

test("探测 ZONOS：网络不可达返回失败原因；无效地址与取消不发请求", async () => {
  const error = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" });
  const f = fakeFetch({});
  const originalFetch = f.fetch;
  let calls = 0;
  const result = await probeProvider({
    kind: "tts", style: "zonos", baseUrl: "http://127.0.0.1:1",
    fetch: async () => { calls += 1; throw error; },
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /连接失败/);
  assert.match(result.error ?? "", /ECONNREFUSED|连接被拒绝/);
  assert.ok(calls > 0);

  const invalid = await probeProvider({ kind: "asr", style: "zonos", baseUrl: "ftp://bad", fetch: originalFetch });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error ?? "", /请先填写有效的服务地址/);

  const controller = new AbortController();
  controller.abort();
  let abortedCalls = 0;
  const cancelled = await probeProvider({
    kind: "asr", style: "zonos", baseUrl: "http://zonos3.lan", signal: controller.signal,
    fetch: async () => { abortedCalls += 1; return fakeResponse({}); },
  });
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.error ?? "", /已取消/);
  assert.equal(abortedCalls, 0);
});

test("探测 OpenAI TTS：优先使用服务端音色列表；baseUrl 以 /v1 结尾时不重复拼 /v1", async () => {
  const f = fakeFetch({
    "/v1/models": () => fakeResponse({ json: { object: "list", data: [{ id: "tts-1" }, { id: "gpt-4o-mini-tts" }] } }),
    "/v1/audio/voices": () => fakeResponse({ json: { voices: [{ id: "custom_voice", label: "Custom Voice" }, "plain_voice"] } }),
  });
  const result = await probeProvider({ kind: "tts", style: "openai", baseUrl: "https://gw.example.com/v1/", apiKey: "tok", fetch: f.fetch });
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, [{ id: "tts-1" }, { id: "gpt-4o-mini-tts" }]);
  assert.deepEqual(result.voices, [{ id: "custom_voice", label: "Custom Voice" }, { id: "plain_voice" }]);
  assert.equal(result.warnings, undefined);
  assert.ok(result.notes?.some((line) => line.includes("服务端音色列表")));
  assert.ok(f.calls.every((call) => call.headers.Authorization === "Bearer tok"));
  assert.ok(f.calls.every((call) => !call.url.includes("/v1/v1/")));
  assert.ok(f.calls.some((call) => call.url === "https://gw.example.com/v1/models"));
  assert.ok(f.calls.some((call) => call.url === "https://gw.example.com/v1/audio/voices"));
});

test("探测 OpenAI TTS：无音色接口时回退内置常见音色并提示", async () => {
  const f = fakeFetch({
    "/v1/models": () => fakeResponse({ json: { data: [{ id: "tts-1" }] } }),
    // 其它 voices 路径默认 404
  });
  const result = await probeProvider({ kind: "tts", style: "openai", baseUrl: "https://gw.example.com", apiKey: "k", fetch: f.fetch });
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, [{ id: "tts-1" }]);
  assert.deepEqual(result.voices, OPENAI_TTS_VOICES);
  assert.ok(result.warnings?.some((line) => line.includes("内置音色")));
  assert.ok(f.calls.some((call) => new URL(call.url).pathname === "/v1/audio/voices"));
});

test("探测 OpenAI ASR：/v1/models 404 时回退 /models，返回模型且无音色", async () => {
  const f = fakeFetch({
    "/models": () => fakeResponse({ json: { data: [{ id: "whisper-1" }, { id: "sensevoice" }] } }),
  });
  const result = await probeProvider({ kind: "asr", style: "openai", baseUrl: "https://asr.example.com", apiKey: "asr-tok", fetch: f.fetch });
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, [{ id: "whisper-1" }, { id: "sensevoice" }]);
  assert.deepEqual(result.voices, []);
  assert.ok(f.calls.every((call) => call.headers.Authorization === "Bearer asr-tok"));
  assert.deepEqual(f.calls.map((call) => new URL(call.url).pathname), ["/v1/models", "/models"]);
});

test("探测 OpenAI TTS：仅音色接口成功时也视为连接成功并警告模型列表失败", async () => {
  const f = fakeFetch({
    "/v1/audio/voices": () => fakeResponse({ json: { voices: [{ id: "v1" }] } }),
  });
  const result = await probeProvider({ kind: "tts", style: "openai", baseUrl: "https://tts.example.com", fetch: f.fetch });
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, []);
  assert.deepEqual(result.voices, [{ id: "v1" }]);
  assert.ok(result.warnings?.some((line) => line.includes("模型列表获取失败")));
});

test("探测 DeepSeek：/v1/models 404 时回退 /models，TTS 返回内置 stella/tide 音色，401 明确提示鉴权失败", async () => {
  const f = fakeFetch({
    "/models": () => fakeResponse({ json: { object: "list", data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] } }),
  });
  const tts = await probeProvider({ kind: "tts", style: "deepseek", baseUrl: "https://api.deepseek.com", apiKey: "ds-key", fetch: f.fetch });
  assert.equal(tts.ok, true);
  assert.deepEqual(tts.models, [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }]);
  assert.deepEqual(tts.voices, DEEPSEEK_TTS_VOICES);
  assert.ok(tts.notes?.some((line) => line.includes("stella / tide")));
  assert.ok(f.calls.every((call) => call.headers.Authorization === "Bearer ds-key"));

  const asrFetcher = fakeFetch({
    "/models": () => fakeResponse({ json: { data: [{ id: "deepseek-chat" }] } }),
  });
  const asr = await probeProvider({ kind: "asr", style: "deepseek", baseUrl: "https://api.deepseek.com", apiKey: "ds-key", fetch: asrFetcher.fetch });
  assert.equal(asr.ok, true);
  assert.deepEqual(asr.voices, []);

  const unauthorized = fakeFetch({
    "/v1/models": () => fakeResponse({ status: 401, json: { error: { message: "invalid api key" } } }),
  });
  const bad = await probeProvider({ kind: "tts", style: "deepseek", baseUrl: "https://api.deepseek.com", apiKey: "bad", fetch: unauthorized.fetch });
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? "", /HTTP 401/);
  assert.match(bad.error ?? "", /invalid api key/);
  assert.match(bad.error ?? "", /鉴权失败/);
  assert.equal(unauthorized.calls.length, 1, "401 后不再尝试其它候选路径");
});

test("设置页测试连接：按钮与下拉框存在，api/probe 使用未保存地址/令牌探测且不回退覆盖已保存配置", async () => {
  const seen: Array<{ url: string; auth?: string }> = [];
  const server = createServer((req, res) => {
    seen.push({ url: String(req.url), auth: req.headers.authorization });
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "probe-tts-model" }, { id: "probe-asr-model" }] }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ detail: "not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const dir = await mkdtemp(join(tmpdir(), "omni-probe-"));
  try {
    const h = makeCtx({
      configs: {
        "config.json": {
          ...DEFAULTS,
          workspaceRoot: dir,
          ttsStyle: "openai",
          ttsBaseUrl: `http://127.0.0.1:${port}`,
          ttsApiKey: "saved-key",
        },
      },
    });
    await apply(h.ctx);
    const page = await callHandler(h.pages.get("/plugins/omni/")!.handler);
    for (const id of ["asrProbeBtn", "ttsProbeBtn", "asrProbeMsg", "ttsProbeMsg", "asrModel", "ttsModel", "ttsVoice"]) {
      assert.ok(page.body.includes(`id="${id}"`), `页面应包含 ${id}`);
    }
    assert.match(page.body, /<select id="asrModel">/);
    assert.match(page.body, /<select id="ttsModel">/);
    assert.match(page.body, /<select id="ttsVoice">/);
    assert.equal(page.body.includes('<input id="asrModel"'), false);
    assert.equal(page.body.includes('<input id="ttsModel"'), false);
    assert.equal(page.body.includes('<input id="ttsVoice"'), false);
    assert.match(page.body, /测试连接并获取模型 \/ 音色/);
    assert.match(page.body, /function fillProbeSelect/);
    assert.match(page.body, /api\('api\/probe'/);
    assert.match(page.body, /el\.textContent=entry\.label/);
    assert.ok(h.apis.has("/plugins/omni/api/probe"));

    const probeApi = h.apis.get("/plugins/omni/api/probe");
    // 1) 密码框留空：使用已保存令牌；baseUrl 只填 IP:端口 也能探测；选择 OpenAI 风格
    seen.length = 0;
    let res = await callHandler(probeApi, { kind: "tts", style: "openai", baseUrl: `127.0.0.1:${port}`, apiKey: "", clearKey: false });
    assert.equal(res.status, 200);
    let body = res.json();
    assert.equal(body.ok, true);
    assert.equal(body.kind, "tts");
    assert.equal(body.style, "openai");
    assert.deepEqual(body.models, [{ id: "probe-tts-model" }, { id: "probe-asr-model" }]);
    assert.deepEqual(body.voices, OPENAI_TTS_VOICES);
    assert.ok(body.warnings.some((line: string) => line.includes("内置音色")));
    assert.ok(seen.length > 0);
    assert.ok(seen.every((item) => item.auth === "Bearer saved-key"), "留空令牌应使用已保存 Key");

    // 2) 输入新令牌：优先使用新令牌
    seen.length = 0;
    res = await callHandler(probeApi, { kind: "asr", style: "openai", baseUrl: `127.0.0.1:${port}`, apiKey: "entered-key", clearKey: false });
    assert.equal(res.status, 200);
    body = res.json();
    assert.equal(body.ok, true);
    assert.equal(body.kind, "asr");
    assert.deepEqual(body.models, [{ id: "probe-tts-model" }, { id: "probe-asr-model" }]);
    assert.deepEqual(body.voices, []);
    assert.ok(seen.length > 0);
    assert.ok(seen.every((item) => item.auth === "Bearer entered-key"));
    assert.ok(seen.every((item) => item.url.startsWith("/v1/")));

    // 3) 勾选清除保存的 Key：探测请求不带 Authorization
    seen.length = 0;
    res = await callHandler(probeApi, { kind: "tts", style: "openai", baseUrl: `http://127.0.0.1:${port}`, apiKey: "", clearKey: true });
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
    assert.ok(seen.length > 0);
    assert.ok(seen.every((item) => !item.auth));

    // 探测不会保存或修改已保存配置
    const saved = h.configs.get("config.json");
    assert.equal(saved.ttsApiKey, "saved-key");
    assert.equal(saved.ttsBaseUrl, `http://127.0.0.1:${port}`);
    assert.equal(saved.asrStyle, "zonos");

    // 4) 非法请求体
    res = await callHandler(probeApi, [1, 2, 3]);
    assert.equal(res.status, 400);
    assert.equal(res.json().ok, false);
    assert.match(res.json().error, /JSON 对象/);
    await h.dispose();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
