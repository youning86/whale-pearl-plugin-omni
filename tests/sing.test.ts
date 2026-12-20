/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  endpointOf,
  normalizeSingConfig,
  parseExtraJson,
  SING_DEFAULTS,
  synthesizeSing,
  type SingConfig,
} from "../sub/sing/sing.ts";
import {
  parseWhaleSongHealth,
  parseWhaleSongVoices,
  probeWhaleSongEngine,
  selectWhaleSongVoice,
  synthesizeWhaleSongCover,
  whaleSongBaseUrl,
} from "../sub/sing/whale-song.ts";
import { fakeResponse, wavBytes, wavResponse } from "./helpers.ts";

function cfg(patch: Partial<SingConfig> = {}): SingConfig {
  return { ...SING_DEFAULTS, baseUrl: "http://sing.lan:8001", ...patch };
}

test("normalizeSingConfig：默认值、地址归一化、路径补斜杠，旧 QQ 默认发送字段被忽略", () => {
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
  assert.equal("defaultPeer" in custom, false);
  assert.equal("keepAudio" in custom, false);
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

test("normalizeSingConfig：支持 whale-song 风格及翻唱处理默认值", () => {
  const config = normalizeSingConfig({
    style: "whale-song",
    baseUrl: "192.168.1.11:9880",
    format: "MP3",
    timeoutMs: 99999999,
    keySemitones: 99,
    keepHarmony: true,
    eqDeblur: false,
  });
  assert.equal(config.style, "whale-song");
  assert.equal(config.baseUrl, "http://192.168.1.11:9880");
  assert.equal(config.format, "mp3");
  assert.equal(config.timeoutMs, 3600000);
  assert.equal(config.keySemitones, 12);
  assert.equal(config.keepHarmony, true);
  assert.equal(config.eqDeblur, false);
  assert.equal(config.loudnessMatch, true);
  assert.equal(config.instrumental, true);
  assert.equal(SING_DEFAULTS.keySemitones, 0);
  assert.equal(SING_DEFAULTS.eqDeblur, true);
  assert.equal(normalizeSingConfig({ style: "whale-song", keySemitones: -99 }).keySemitones, -12);
});

test("whale-song 协议解析：health、挂载声线、声线选择与地址", () => {
  const health = parseWhaleSongHealth({
    protocol: "whale-song-engine/v1",
    status: "ready",
    version: "1.0.0",
    capabilities: { cover: true, training: true, harmony: true },
    limits: { maxUploadBytes: 1000, maxDurationSec: 60 },
  });
  assert.equal(health.capabilities.cover, true);
  assert.equal(health.limits.maxUploadBytes, 1000);
  assert.throws(() => parseWhaleSongHealth({ protocol: "other/v1" }), /协议不匹配/);
  assert.throws(() => parseWhaleSongHealth({ protocol: "whale-song-engine/v1", status: "bad" }), /尚未就绪/);
  assert.throws(() => parseWhaleSongHealth({ protocol: "whale-song-engine/v1", status: "ready", version: "1.0.0", capabilities: { cover: true }, limits: {} }), /maxUploadBytes/);

  const voices = parseWhaleSongVoices({
    protocol: "whale-song-engine/v1",
    voices: [
      { id: "other", name: "其他声线", model: { filename: "a.pth", sizeBytes: 10, sha256: "a".repeat(64) } },
      {
        id: "dfy",
        name: "大肥鱼",
        model: { filename: "yu01.pth", sizeBytes: 20, sha256: "b".repeat(64) },
        index: { filename: "v.index", sizeBytes: 30, sha256: "c".repeat(64) },
      },
    ],
  });
  assert.equal(voices.length, 2);
  assert.equal(selectWhaleSongVoice(voices).id, "dfy", "未指定时优先 dfy");
  assert.equal(selectWhaleSongVoice(voices, "other").name, "其他声线");
  assert.equal(selectWhaleSongVoice(voices, "大肥鱼").id, "dfy");
  assert.throws(() => selectWhaleSongVoice(voices, "missing"), /未找到声线.*other、dfy/);
  assert.throws(() => selectWhaleSongVoice([], "dfy"), /没有已挂载声线/);
  assert.throws(() => parseWhaleSongVoices({ voices: [{ id: "bad id" }] }), /声线 ID 无效/);
  assert.equal(whaleSongBaseUrl({ baseUrl: "http://engine.lan:9880/", path: "/x" }), "http://engine.lan:9880");
  assert.equal(whaleSongBaseUrl({ baseUrl: "", path: "http://engine.lan:9881" }), "http://engine.lan:9881");
  assert.throws(() => whaleSongBaseUrl({ baseUrl: "", path: "/v1/cover-jobs" }), /地址未配置/);
});

function whaleHealthJson(maxUploadBytes = 1000000): any {
  return {
    protocol: "whale-song-engine/v1",
    status: "ready",
    version: "1.0.0",
    capabilities: { cover: true, training: true, harmony: true },
    limits: { maxUploadBytes, maxDurationSec: 1800 },
  };
}

function whaleVoicesJson(): any {
  return {
    protocol: "whale-song-engine/v1",
    voices: [
      {
        id: "dfy",
        name: "大肥鱼",
        model: { filename: "yu01.pth", sizeBytes: 20, sha256: "a".repeat(64) },
        index: { filename: "yu01.index", sizeBytes: 30, sha256: "b".repeat(64) },
      },
    ],
  };
}

test("synthesizeWhaleSongCover：健康检查+声线+multipart 提交+轮询+下载并校验 WAV", async () => {
  const wav = wavBytes(0.3);
  const source = Buffer.from([1, 2, 3, 4, 5]);
  const wavSha = createHash("sha256").update(wav).digest("hex");
  const sourceSha = createHash("sha256").update(source).digest("hex");
  const calls: Array<{ url: string; init: any }> = [];
  let requestPayload: any;
  let sourceUpload: Blob | undefined;
  let pollCount = 0;
  const config: SingConfig = { ...SING_DEFAULTS, style: "whale-song", baseUrl: "http://engine.lan:9880", apiKey: "whale-token", timeoutMs: 30000 };
  const audio = await synthesizeWhaleSongCover(config, {
    sourceBytes: source,
    sourceName: "demo.mp3",
    keepHarmony: true,
    clipStartSec: 1.5,
    clipDurationSec: 12,
  }, {
    pollIntervalMs: 10,
    fetch: async (url: string, init: any) => {
      calls.push({ url, init });
      if (url === "http://engine.lan:9880/v1/health") return fakeResponse({ json: whaleHealthJson() });
      if (url === "http://engine.lan:9880/v1/voices") return fakeResponse({ json: whaleVoicesJson() });
      if (url === "http://engine.lan:9880/v1/cover-jobs") {
        assert.equal(init.method, "POST");
        assert.ok(init.headers["Idempotency-Key"]);
        assert.equal(init.body instanceof FormData, true);
        requestPayload = JSON.parse(String(init.body.get("request")));
        sourceUpload = init.body.get("source") as Blob;
        assert.equal(init.headers.Authorization, "Bearer whale-token");
        return fakeResponse({ status: 202, json: { jobId: "cv_test_job" } });
      }
      if (url === "http://engine.lan:9880/v1/cover-jobs/cv_test_job") {
        pollCount += 1;
        return fakeResponse({
          json: {
            id: "cv_test_job",
            status: pollCount < 2 ? "running" : "completed",
            progress: pollCount < 2 ? 40 : 100,
            stage: pollCount < 2 ? "converting" : "completed",
            result: { wav: { sizeBytes: wav.length, sha256: wavSha, durationSec: 0.3 } },
          },
        });
      }
      if (url === "http://engine.lan:9880/v1/cover-jobs/cv_test_job/wav") {
        return fakeResponse({ status: 200, bytes: wav, headers: { "content-type": "audio/wav", "x-whale-size-bytes": String(wav.length), "x-whale-sha256": wavSha, "x-whale-duration-sec": "0.3" } });
      }
      if (url === "http://engine.lan:9880/v1/cover-jobs/cv_test_job/mp3") return fakeResponse({ status: 404, json: {} });
      throw new Error("unexpected " + url);
    },
  });
  assert.equal(requestPayload.protocol, "whale-song-engine/v1");
  assert.equal(requestPayload.outputKind, "clip");
  assert.deepEqual(requestPayload.selection, { kind: "clip", startSec: 1.5, durationSec: 12 });
  assert.equal(requestPayload.jobId, requestPayload.jobId);
  assert.deepEqual(requestPayload.source, { filename: "demo.mp3", mimeType: "audio/mpeg", sizeBytes: source.length, sha256: sourceSha });
  assert.equal(requestPayload.voice.kind, "rvc");
  assert.equal(requestPayload.voice.id, "dfy");
  assert.equal(requestPayload.voice.name, "大肥鱼");
  assert.equal(requestPayload.voice.mountedId, "dfy");
  assert.equal(requestPayload.voice.modelSha256, "a".repeat(64));
  assert.equal(requestPayload.voice.indexSha256, "b".repeat(64));
  assert.deepEqual(requestPayload.processing, {
    keySemitones: 0,
    keepHarmony: true,
    eqAndDeartifact: true,
    loudnessTarget: true,
    instrumental: true,
  });
  assert.equal(Buffer.from(await sourceUpload!.arrayBuffer()).equals(source), true);
  assert.equal(audio.engine, "whale-song");
  assert.equal(audio.style, "whale-song");
  assert.equal(audio.voice, "大肥鱼");
  assert.equal(audio.voiceId, "dfy");
  assert.equal(audio.remoteJobId, "cv_test_job");
  assert.equal(audio.mime, "audio/wav");
  assert.equal(audio.seconds, 0.3);
  assert.equal(audio.bytes, wav.length);
  assert.deepEqual(Buffer.from(audio.base64, "base64"), wav);
  assert.ok(calls.every((call) => call.url.includes("127.0.0.1") || call.init.headers.Authorization === "Bearer whale-token"));
  assert.equal(calls.filter((call) => call.url.endsWith("/v1/cover-jobs")).length, 1);
  assert.equal(pollCount, 2);
});

test("synthesizeWhaleSongCover：优先 MP3，404 时回退 WAV；处理错误与校验失败", async () => {
  const wav = wavBytes(0.2);
  const mp3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(16, 7)]);
  const config: SingConfig = { ...SING_DEFAULTS, style: "whale-song", baseUrl: "http://engine.lan:9881", format: "mp3", timeoutMs: 30000 };
  const baseFetch = (options: { mp3?: boolean; status?: string; badHash?: boolean } = {}) => async (url: string, init: any) => {
    if (url.endsWith("/v1/health")) return fakeResponse({ json: whaleHealthJson() });
    if (url.endsWith("/v1/voices")) return fakeResponse({ json: whaleVoicesJson() });
    if (url.endsWith("/v1/cover-jobs")) {
      assert.equal(init.headers.Authorization, undefined, "无 apiKey 时不发送 Authorization");
      return fakeResponse({ status: 202, json: { jobId: "job-1" } });
    }
    if (url.endsWith("/v1/cover-jobs/job-1")) {
      return fakeResponse({ json: { id: "job-1", status: options.status ?? "completed", progress: 100, ...(options.status === "failed" ? { error: { code: "gpu_error", message: "CUDA 显存不足" } } : {}) } });
    }
    if (url.endsWith("/job-1/mp3")) {
      if (!options.mp3) return fakeResponse({ status: 404, json: {} });
      const sha = createHash("sha256").update(mp3).digest("hex");
      return fakeResponse({ bytes: mp3, headers: { "content-type": "audio/mpeg", "x-whale-size-bytes": String(mp3.length), "x-whale-sha256": sha } });
    }
    if (url.endsWith("/job-1/wav")) {
      const sha = options.badHash ? "0".repeat(64) : createHash("sha256").update(wav).digest("hex");
      return fakeResponse({ bytes: wav, headers: { "content-type": "audio/wav", "x-whale-size-bytes": String(wav.length), "x-whale-sha256": sha } });
    }
    throw new Error("unexpected " + url);
  };
  const mp3Result = await synthesizeWhaleSongCover(config, { sourceBytes: Buffer.from("abc"), sourceName: "a.mp3" }, { pollIntervalMs: 10, fetch: baseFetch({ mp3: true }) });
  assert.equal(mp3Result.mime, "audio/mpeg");
  assert.deepEqual(Buffer.from(mp3Result.base64, "base64"), mp3);
  const fallback = await synthesizeWhaleSongCover(config, { sourceBytes: Buffer.from("abc"), sourceName: "a.mp3" }, { pollIntervalMs: 10, fetch: baseFetch({ mp3: false }) });
  assert.equal(fallback.mime, "audio/wav");
  assert.equal(fallback.bytes, wav.length);
  await assert.rejects(
    () => synthesizeWhaleSongCover(config, { sourceBytes: Buffer.from("abc"), sourceName: "a.mp3" }, { pollIntervalMs: 10, fetch: baseFetch({ status: "failed" }) }),
    /翻唱失败（gpu_error：CUDA 显存不足）/,
  );
  await assert.rejects(
    () => synthesizeWhaleSongCover(config, { sourceBytes: Buffer.from("abc"), sourceName: "a.mp3" }, { pollIntervalMs: 10, fetch: baseFetch({ mp3: false, badHash: true }) }),
    /SHA-256.*响应头不一致/,
  );
  await assert.rejects(
    () => synthesizeWhaleSongCover({ ...config, timeoutMs: 1000 }, {
      sourceBytes: Buffer.from("abc"),
      sourceName: "a.mp3",
    }, {
      fetch: async (url: string, init: any) => {
        if (url.endsWith("/v1/health")) return fakeResponse({ json: whaleHealthJson() });
        if (url.endsWith("/v1/voices")) return fakeResponse({ json: whaleVoicesJson() });
        if (url.endsWith("/v1/cover-jobs")) return fakeResponse({ status: 202, json: { jobId: "job-1" } });
        if (url.endsWith("/v1/cover-jobs/job-1")) {
          await new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
          return fakeResponse({ status: 200, json: {} });
        }
        return fakeResponse({ status: 404, json: {} });
      },
    }),
    /翻唱超时/,
  );
});

test("probeWhaleSongEngine：401 鉴权错误、缺声线与协议/大小限制错误", async () => {
  const config: SingConfig = { ...SING_DEFAULTS, style: "whale-song", baseUrl: "http://engine.lan:9880" };
  await assert.rejects(
    () => probeWhaleSongEngine(config, { fetch: async () => fakeResponse({ status: 401, json: { error: { code: "unauthorized", message: "需要有效的访问令牌。" } } }) }),
    /HTTP 401.*鉴权失败.*需要有效的访问令牌/,
  );
  await assert.rejects(
    () => probeWhaleSongEngine(config, {
      fetch: async (url: string) => fakeResponse({ json: url.endsWith("/v1/health") ? whaleHealthJson() : { protocol: "whale-song-engine/v1", voices: [] } }),
    }).then(({ voices }) => selectWhaleSongVoice(voices)),
    /没有已挂载声线/,
  );
  const probed = await probeWhaleSongEngine(config, {
    fetch: async (url: string) => fakeResponse({ json: url.endsWith("/v1/health") ? whaleHealthJson(5) : whaleVoicesJson() }),
  });
  assert.equal(probed.health.version, "1.0.0");
  await assert.rejects(
    () => synthesizeWhaleSongCover(config, { sourceBytes: Buffer.from("123456"), sourceName: "a.mp3" }, {
      fetch: async (url: string) => fakeResponse({ json: url.endsWith("/v1/health") ? whaleHealthJson(5) : whaleVoicesJson() }),
    }),
    /超过引擎上限 5 字节/,
  );
  await assert.rejects(
    () => synthesizeWhaleSongCover(config, { sourceBytes: Buffer.alloc(0), sourceName: "a.mp3" }),
    /原曲音频为空/,
  );
});

void wavResponse;
