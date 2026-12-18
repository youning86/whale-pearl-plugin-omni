/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  endpointOf,
  normalizeSingConfig,
  parseExtraJson,
  SING_DEFAULTS,
  synthesizeSing,
  type SingConfig,
} from "../sub/sing/sing.ts";
import { fakeResponse, wavBytes, wavResponse } from "./helpers.ts";

function cfg(patch: Partial<SingConfig> = {}): SingConfig {
  return { ...SING_DEFAULTS, baseUrl: "http://sing.lan:8001", ...patch };
}

test("normalizeSingConfig：默认值、地址归一化、路径补斜杠与 peer 校验", () => {
  assert.deepEqual(normalizeSingConfig(undefined), SING_DEFAULTS);
  const custom = normalizeSingConfig({
    enabled: false,
    style: "openai",
    baseUrl: "http://sing.lan:8001/",
    apiKey: " sk ",
    path: "v1/custom",
    model: "m",
    voice: "v",
    format: "MP3",
    timeoutMs: 100,
    maxChars: 100000,
    defaultPeer: "group:42",
    keepAudio: true,
    extraJson: '{"a":1}',
  });
  assert.equal(custom.enabled, false);
  assert.equal(custom.style, "openai");
  assert.equal(custom.baseUrl, "http://sing.lan:8001");
  assert.equal(custom.apiKey, "sk");
  assert.equal(custom.path, "/v1/custom");
  assert.equal(custom.format, "mp3");
  assert.equal(custom.timeoutMs, 5000);
  assert.equal(custom.maxChars, 10000);
  assert.equal(custom.defaultPeer, "group:42");
  assert.equal(custom.keepAudio, true);
  assert.equal(normalizeSingConfig({ defaultPeer: "bad" }).defaultPeer, "");
  assert.equal(normalizeSingConfig({ style: "other" }).style, "custom");
  assert.equal(normalizeSingConfig({ baseUrl: "ftp://x" }).baseUrl, "");
});

test("endpointOf：完整 URL 直接使用，否则拼接 baseUrl 与 path", () => {
  assert.equal(endpointOf({ baseUrl: "http://sing.lan:8001/", path: "/v1/audio/singing" }), "http://sing.lan:8001/v1/audio/singing");
  assert.equal(endpointOf({ baseUrl: "http://sing.lan:8001", path: "v1/audio/singing" }), "http://sing.lan:8001/v1/audio/singing");
  assert.equal(endpointOf({ baseUrl: "", path: "https://other.example/sing" }), "https://other.example/sing");
  assert.throws(() => endpointOf({ baseUrl: "", path: "/v1/audio/singing" }), /唱歌服务地址未配置/);
});

test("parseExtraJson：空值为空对象，非对象/非法 JSON 报错", () => {
  assert.deepEqual(parseExtraJson(""), {});
  assert.deepEqual(parseExtraJson("  "), {});
  assert.deepEqual(parseExtraJson('{"guidance_scale":7}'), { guidance_scale: 7 });
  assert.throws(() => parseExtraJson("{bad"), /不是合法 JSON/);
  assert.throws(() => parseExtraJson("[1,2]"), /必须是 JSON 对象/);
  assert.throws(() => parseExtraJson('"str"'), /必须是 JSON 对象/);
});

test("synthesizeSing：自定义 JSON 接口，POST baseUrl+path，合并 extra 字段，解析 base64 音频", async () => {
  const calls: Array<{ url: string; init: any }> = [];
  const wav = wavBytes(0.4);
  const audio = await synthesizeSing(
    cfg({ apiKey: "sk-sing", voice: "female", model: "song-v1", extraJson: '{"guidance_scale":7,"style":"pop"}' }),
    { text: "月亮代表我的心", language: "zh" },
    {
      fetch: async (url: string, init: any) => {
        calls.push({ url, init });
        return fakeResponse({ status: 200, json: { audio_base64: wav.toString("base64") } });
      },
    },
  );
  assert.equal(calls[0].url, "http://sing.lan:8001/v1/audio/singing");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-sing");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.text, "月亮代表我的心");
  assert.equal(body.voice, "female");
  assert.equal(body.model, "song-v1");
  assert.equal(body.language, "zh");
  assert.equal(body.format, "wav");
  assert.equal(body.guidance_scale, 7);
  assert.equal(body.style, "pop");
  assert.equal(audio.mime, "audio/wav");
  assert.equal(audio.bytes, wav.length);
  assert.equal(audio.voice, "female");
  assert.equal(audio.engine, "sing");
  assert.equal(audio.style, "custom");
  assert.ok(audio.sampleRate > 0);
  assert.deepEqual(Buffer.from(audio.base64, "base64"), wav);
});

test("synthesizeSing：OpenAI 兼容风格请求体与二进制响应", async () => {
  let body: any;
  const wav = wavBytes(0.2);
  const audio = await synthesizeSing(
    cfg({ style: "openai", path: "/v1/audio/speech", model: "song-model", format: "wav" }),
    { text: "la la" },
    {
      fetch: async (_url: string, init: any) => {
        body = JSON.parse(init.body);
        return fakeResponse({ status: 200, bytes: wav, headers: { "content-type": "audio/wav" } });
      },
    },
  );
  assert.deepEqual(body, { model: "song-model", input: "la la", voice: "alloy", response_format: "wav" });
  assert.equal(audio.voice, "alloy");
  assert.equal(audio.style, "openai");
  assert.equal(audio.bytes, wav.length);
});

test("synthesizeSing：JSON 响应里的 url 字段会再下载音频；data: 前缀被剥离", async () => {
  const wav = wavBytes(0.2);
  const calls: string[] = [];
  const viaUrl = await synthesizeSing(cfg(), { text: "唱" }, {
    fetch: async (url: string, init: any) => {
      calls.push(url);
      if (url.endsWith("/v1/audio/singing")) return fakeResponse({ status: 200, json: { url: "https://cdn.example/song.wav" } });
      if (url === "https://cdn.example/song.wav") {
        assert.equal(init.method, "GET");
        return fakeResponse({ status: 200, bytes: wav, headers: { "content-type": "audio/wav" } });
      }
      throw new Error("unexpected " + url);
    },
  });
  assert.deepEqual(calls, ["http://sing.lan:8001/v1/audio/singing", "https://cdn.example/song.wav"]);
  assert.equal(viaUrl.bytes, wav.length);

  const dataUrl = await synthesizeSing(cfg(), { text: "唱" }, {
    fetch: async () => fakeResponse({ status: 200, json: { data: { audio: "data:audio/wav;base64," + wav.toString("base64") } } }),
  });
  assert.equal(dataUrl.bytes, wav.length);
});

test("synthesizeSing：空文本、超长、非法 extraJson、未配置地址报错", async () => {
  await assert.rejects(() => synthesizeSing(cfg(), { text: "  " }), /没有要唱的内容/);
  await assert.rejects(() => synthesizeSing(cfg({ maxChars: 20 }), { text: "字".repeat(21) }), /超过上限 20/);
  await assert.rejects(() => synthesizeSing(cfg({ extraJson: "{bad" }), { text: "x" }), /extraJson 不是合法 JSON/);
  await assert.rejects(() => synthesizeSing(cfg({ baseUrl: "", path: "/v1/audio/singing" }), { text: "x" }), /唱歌服务地址未配置/);
});

test("synthesizeSing：HTTP 错误提示、JSON 缺字段、空音频、非法 JSON", async () => {
  await assert.rejects(
    () => synthesizeSing(cfg(), { text: "x" }, { fetch: async () => fakeResponse({ status: 401, json: { error: { message: "bad key" } } }) }),
    /HTTP 401.*鉴权失败.*bad key/,
  );
  await assert.rejects(
    () => synthesizeSing(cfg(), { text: "x" }, { fetch: async () => fakeResponse({ status: 404, json: {} }) }),
    /HTTP 404.*接口不存在/,
  );
  await assert.rejects(
    () => synthesizeSing(cfg(), { text: "x" }, { fetch: async () => fakeResponse({ status: 200, json: { ok: true } }) }),
    /没有 audio_base64\/audio\/url 字段/,
  );
  await assert.rejects(
    () => synthesizeSing(cfg(), { text: "x" }, { fetch: async () => fakeResponse({ status: 200, text: "{oops", headers: { "content-type": "application/json" } }) }),
    /非法 JSON/,
  );
  await assert.rejects(
    () => synthesizeSing(cfg(), { text: "x" }, { fetch: async () => fakeResponse({ status: 200, bytes: new Uint8Array(0), headers: { "content-type": "audio/wav" } }) }),
    /音频为空/,
  );
  await assert.rejects(
    () => synthesizeSing(cfg(), { text: "x" }, { fetch: async () => { throw new Error("connect ECONNREFUSED"); } }),
    /唱歌请求失败.*ECONNREFUSED/,
  );
  await assert.rejects(
    () => synthesizeSing(cfg(), { text: "x" }, { fetch: async () => fakeResponse({ status: 200, headers: { "content-type": "audio/mpeg" } }) }),
    /音频为空/,
  );
});

test("synthesizeSing：取消信号向上抛出「已取消」", async () => {
  const controller = new AbortController();
  const pending = synthesizeSing(cfg(), { text: "x" }, {
    signal: controller.signal,
    fetch: async (_url: string, init: any) => await new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      controller.abort();
    }),
  });
  await assert.rejects(() => pending, /已取消/);
});

void wavResponse;
