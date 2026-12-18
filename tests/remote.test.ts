/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULTS, sanitize, type Settings } from "../src/config.ts";
import { billingChars, normalizeTtsStyle, synthesizeTts, ttsLabel, type TtsConfig } from "../shared/tts.ts";
import { asrLabel, normalizeAsrLanguage, normalizeAsrStyle, transcribeRemoteAudio, type AsrConfig } from "../shared/asr.ts";
import { fakeResponse, wavBytes, wavResponse } from "./helpers.ts";

function ttsConfig(patch: Partial<Settings> = {}): TtsConfig {
  const s = sanitize(patch);
  return {
    style: s.ttsStyle,
    baseUrl: s.ttsBaseUrl,
    apiKey: s.ttsApiKey,
    model: s.ttsModel,
    voice: s.ttsVoice,
    language: s.ttsLanguage,
    seed: s.ttsSeed,
    timeoutMs: s.ttsTimeoutMs,
    maxChars: s.ttsMaxChars,
  };
}

function asrConfig(patch: Partial<Settings> = {}): AsrConfig {
  const s = sanitize(patch);
  return {
    style: s.asrStyle,
    baseUrl: s.asrBaseUrl,
    apiKey: s.asrApiKey,
    model: s.asrModel,
    language: s.asrLanguage,
    timeoutMs: s.asrTimeoutMs,
    ffmpegPath: s.ffmpegPath,
  };
}

test("TTS 风格归一化与标签", () => {
  assert.equal(normalizeTtsStyle("openai"), "openai");
  assert.equal(normalizeTtsStyle("deepseek"), "deepseek");
  assert.equal(normalizeTtsStyle("bad"), "zonos");
  assert.match(ttsLabel({ style: "zonos", baseUrl: "http://zonos3.lan", model: "", voice: "" }), /ZONOS 原生/);
  assert.match(ttsLabel({ style: "openai", baseUrl: "https://api.openai.com", model: "tts-1", voice: "alloy" }), /OpenAI 兼容/);
  assert.match(ttsLabel({ style: "deepseek", baseUrl: "https://api.deepseek.com", model: "", voice: "" }), /DeepSeek/);
  assert.equal(ttsLabel({ style: "zonos", baseUrl: "", model: "", voice: "" }), "未配置");
});

test("TTS ZONOS 原生：POST /v2/generate，请求体含 text/language/format/stream/seed/speaker_embedding_id", async () => {
  const calls: Array<{ url: string; init: any }> = [];
  const config = ttsConfig({ ttsStyle: "zonos", ttsBaseUrl: "http://zonos3.lan/", ttsSeed: 12345, ttsLanguage: "cmn" });
  const audio = await synthesizeTts(
    config,
    { text: "你好世界", voice: "voice-1", seed: 7 },
    {
      fetch: async (url: string, init: any) => {
        calls.push({ url, init });
        return wavResponse(0.5);
      },
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://zonos3.lan/v2/generate");
  assert.equal(calls[0].init.method, "POST");
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body, { text: "你好世界", language: "cmn", format: "wav", stream: false, speaker_embedding_id: "voice-1", seed: 7 });
  assert.equal("Authorization" in calls[0].init.headers, false);
  assert.equal(audio.engine, "zonos");
  assert.equal(audio.mime, "audio/wav");
  assert.equal(audio.voice, "voice-1");
  assert.equal(audio.bytes, wavBytes(0.5).length);
  assert.equal(Buffer.from(audio.base64, "base64").subarray(0, 4).toString("latin1"), "RIFF");
});

test("TTS ZONOS：留空音色不传 speaker_embedding_id，默认种子来自配置", async () => {
  let body: any;
  await synthesizeTts(
    ttsConfig({ ttsStyle: "zonos", ttsSeed: 42 }),
    { text: "测试" },
    {
      fetch: async (_url: string, init: any) => {
        body = JSON.parse(init.body);
        return wavResponse();
      },
    },
  );
  assert.equal("speaker_embedding_id" in body, false);
  assert.equal(body.seed, 42);
  assert.equal(body.language, "cmn");
});

test("TTS OpenAI 兼容：POST /v1/audio/speech，带 Bearer Key 与 model/voice/response_format", async () => {
  const calls: Array<{ url: string; init: any }> = [];
  const audio = await synthesizeTts(
    ttsConfig({ ttsStyle: "openai", ttsBaseUrl: "https://api.openai.com", ttsApiKey: "sk-test", ttsModel: "tts-1-hd", ttsVoice: "nova" }),
    { text: "hello" },
    {
      fetch: async (url: string, init: any) => {
        calls.push({ url, init });
        return wavResponse();
      },
    },
  );
  assert.equal(calls[0].url, "https://api.openai.com/v1/audio/speech");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-test");
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body, { model: "tts-1-hd", input: "hello", voice: "nova", response_format: "wav" });
  assert.equal(audio.engine, "openai");
  assert.equal(audio.voice, "nova");
});

test("TTS OpenAI 兼容：服务返回 JSON base64 音频也能解析", async () => {
  const wav = wavBytes(0.2);
  const audio = await synthesizeTts(
    ttsConfig({ ttsStyle: "openai", ttsBaseUrl: "https://gw.example.com", ttsApiKey: "" }),
    { text: "hi" },
    {
      fetch: async () => fakeResponse({ status: 200, json: { audio_base64: wav.toString("base64") } }),
    },
  );
  assert.equal(audio.bytes, wav.length);
  assert.deepEqual(Buffer.from(audio.base64, "base64"), wav);
});

test("TTS DeepSeek：POST /v1/tools/tts，voice 只能是 stella/tide，校验计费字符与体积上限", async () => {
  const calls: Array<{ url: string; init: any }> = [];
  const audio = await synthesizeTts(
    ttsConfig({ ttsStyle: "deepseek", ttsBaseUrl: "https://api.deepseek.com", ttsApiKey: "ds-key", ttsVoice: "unknown" }),
    { text: "你好" },
    {
      fetch: async (url: string, init: any) => {
        calls.push({ url, init });
        return wavResponse(0.2);
      },
    },
  );
  assert.equal(calls[0].url, "https://api.deepseek.com/v1/tools/tts");
  assert.equal(calls[0].init.headers.Authorization, "Bearer ds-key");
  assert.deepEqual(JSON.parse(calls[0].init.body), { text: "你好", voice_id: "stella", format: "wav", filter_markdown: true });
  assert.equal(audio.voice, "deepseek:stella");
  assert.equal(billingChars("你好abc"), 7);

  const onlyTide = await synthesizeTts(
    ttsConfig({ ttsStyle: "deepseek", ttsBaseUrl: "https://api.deepseek.com", ttsApiKey: "ds-key" }),
    { text: "hi", voice: "tide" },
    { fetch: async () => wavResponse(0.2) },
  );
  assert.equal(onlyTide.voice, "deepseek:tide");

  await assert.rejects(
    () => synthesizeTts(
      ttsConfig({ ttsStyle: "deepseek", ttsBaseUrl: "https://api.deepseek.com", ttsApiKey: "ds-key", ttsMaxChars: 10000 }),
      { text: "字".repeat(5001) },
      { fetch: async () => wavResponse(0.2) },
    ),
    /10000/,
  );

});

test("TTS 错误：超长文本、空文本、无效地址、HTTP 错误提示与 JSON 无音频", async () => {
  await assert.rejects(() => synthesizeTts(ttsConfig({ ttsMaxChars: 20 }), { text: "字".repeat(21) }), /超过上限 20/);
  await assert.rejects(() => synthesizeTts(ttsConfig(), { text: "   " }), /没有要朗读的文本/);
  await assert.rejects(() => synthesizeTts({ ...ttsConfig(), baseUrl: "not-url" }, { text: "hi" }), /TTS 地址无效/);

  await assert.rejects(
    () => synthesizeTts(ttsConfig(), { text: "hi" }, { fetch: async () => fakeResponse({ status: 401, json: { error: { message: "bad key" } } }) }),
    /HTTP 401.*鉴权失败.*bad key/,
  );
  await assert.rejects(
    () => synthesizeTts(ttsConfig(), { text: "hi" }, { fetch: async () => fakeResponse({ status: 404, json: { detail: "not found" } }) }),
    /HTTP 404.*接口不存在/,
  );
  await assert.rejects(
    () => synthesizeTts(ttsConfig(), { text: "hi" }, { fetch: async () => fakeResponse({ status: 200, json: { ok: true } }) }),
    /没有音频数据/,
  );
  await assert.rejects(
    () => synthesizeTts(ttsConfig(), { text: "hi" }, { fetch: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:1"); } }),
    /TTS 请求失败.*ECONNREFUSED/,
  );
});

test("TTS DeepSeek：返回非 WAV 时报错", async () => {
  await assert.rejects(
    () => synthesizeTts(
      ttsConfig({ ttsStyle: "deepseek", ttsBaseUrl: "https://api.deepseek.com", ttsApiKey: "k" }),
      { text: "hi" },
      { fetch: async () => fakeResponse({ status: 200, bytes: new Uint8Array([1, 2, 3, 4]), headers: { "content-type": "audio/wav" } }) },
    ),
    /不是合法 WAV/,
  );
});

test("TTS ZONOS：422 校验数组 detail 能拼成可读原因，过短/非 WAV 响应判失败", async () => {
  await assert.rejects(
    () => synthesizeTts(
      ttsConfig({ ttsStyle: "zonos", ttsBaseUrl: "http://zonos3.lan" }),
      { text: "hi", voice: "missing-voice" },
      { fetch: async () => fakeResponse({ status: 422, json: { detail: [{ loc: ["body", "speaker_embedding_id"], msg: "unknown voice" }] } }) },
    ),
    (error: any) => /HTTP 422/.test(error.message) && /参数无效/.test(error.message) && /body\.speaker_embedding_id: unknown voice/.test(error.message),
  );
  await assert.rejects(
    () => synthesizeTts(
      ttsConfig({ ttsStyle: "zonos", ttsBaseUrl: "http://zonos3.lan" }),
      { text: "hi" },
      { fetch: async () => fakeResponse({ status: 200, bytes: new Uint8Array(10), headers: { "content-type": "audio/wav" } }) },
    ),
    /返回的音频为空（10 字节）/,
  );
  await assert.rejects(
    () => synthesizeTts(
      ttsConfig({ ttsStyle: "zonos", ttsBaseUrl: "http://zonos3.lan" }),
      { text: "hi" },
      { fetch: async () => fakeResponse({ status: 200, bytes: new Uint8Array(64).fill(7), headers: { "content-type": "audio/wav" } }) },
    ),
    /ZONOS TTS 返回的不是合法 WAV/,
  );
});

test("ASR 风格/语言归一化与标签", () => {
  assert.equal(normalizeAsrStyle("zonos"), "zonos");
  assert.equal(normalizeAsrStyle("ZONOS3"), "zonos");
  assert.equal(normalizeAsrStyle("deepseek"), "deepseek");
  assert.equal(normalizeAsrStyle("whatever"), "openai");
  assert.equal(normalizeAsrLanguage("zh_CN"), "zh");
  assert.equal(normalizeAsrLanguage("cmn"), "zh");
  assert.equal(normalizeAsrLanguage("cantonese"), "yue");
  assert.equal(normalizeAsrLanguage("fr"), "auto");
  assert.equal(normalizeAsrLanguage("", "zh"), "zh");
  assert.match(asrLabel({ style: "zonos", baseUrl: "http://zonos3.lan", model: "sensevoice" }), /ZONOS 本地.*sensevoice/);
  assert.match(asrLabel({ style: "openai", baseUrl: "http://zonos3.lan", model: "sensevoice" }), /OpenAI 兼容/);
  assert.match(asrLabel({ style: "deepseek", baseUrl: "https://api.deepseek.com", model: "" }), /DeepSeek/);
  assert.equal(asrLabel({ style: "openai", baseUrl: "", model: "" }), "未配置");
  assert.equal(asrLabel({ style: "zonos", baseUrl: "", model: "" }), "未配置");
});

test("ASR ZONOS 本地：POST /v1/audio/transcriptions（model/language/verbose_json），不带 Key，解析 duration 与 request_id", async () => {
  const calls: Array<{ url: string; init: any }> = [];
  const wav = new Uint8Array(wavBytes(0.4));
  const result = await transcribeRemoteAudio(
    asrConfig({ asrStyle: "zonos", asrBaseUrl: "http://zonos3.lan/", asrApiKey: "should-not-send", asrModel: "sensevoice", asrLanguage: "cmn" }),
    wav,
    {
      fetch: async (url: string, init: any) => {
        calls.push({ url, init });
        return fakeResponse({ status: 200, json: { task: "transcribe", language: "zh", duration: 1.234, text: " 本地识别结果 ", request_id: "zr-1" } });
      },
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://zonos3.lan/v1/audio/transcriptions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal("Authorization" in calls[0].init.headers, false, "ZONOS 本地 ASR 不发送 API Key");
  const form = calls[0].init.body as FormData;
  assert.equal(form.get("model"), "sensevoice");
  assert.equal(form.get("language"), "zh", "cmn 应映射成 ZONOS 接口接受的 zh");
  assert.equal(form.get("response_format"), "verbose_json");
  assert.equal(form.get("file") !== null, true);
  assert.equal(result.text, "本地识别结果");
  assert.equal(result.durationMs, 1234);
  assert.equal(result.requestId, "zr-1");
  assert.equal(result.engine, "zonos");
});

test("ASR ZONOS 本地：auto 语言也显式传递，duration_ms 与默认模型生效", async () => {
  let form: FormData | undefined;
  const result = await transcribeRemoteAudio(
    asrConfig({ asrStyle: "zonos", asrBaseUrl: "http://zonos3.lan", asrModel: "  ", asrLanguage: "auto" }),
    new Uint8Array(wavBytes(0.1)),
    {
      fetch: async (_url: string, init: any) => {
        form = init.body;
        return fakeResponse({ status: 200, json: { text: "自动识别", duration_ms: 500 } });
      },
    },
  );
  assert.equal(form?.get("model"), "sensevoice");
  assert.equal(form?.get("language"), "auto");
  assert.equal(form?.get("response_format"), "verbose_json");
  assert.equal(result.durationMs, 500);
  assert.equal(result.requestId, "");
  assert.equal(result.engine, "zonos");
});

test("ASR ZONOS 本地：SILK 先用内置解码器转成 WAV 再上传，语言取请求覆盖", async () => {
  const { encode } = await import(new URL("../vendor/silk-wasm/index.mjs", import.meta.url).href);
  const silk = await encode(wavBytes(1, 24000), 0);
  let form: FormData | undefined;
  let url = "";
  const result = await transcribeRemoteAudio(
    asrConfig({ asrStyle: "zonos", asrBaseUrl: "http://zonos3.lan", asrLanguage: "auto" }),
    new Uint8Array(silk.data),
    {
      language: "ja",
      fetch: async (target: string, init: any) => {
        url = target;
        form = init.body;
        return fakeResponse({ status: 200, json: { text: "ローカル認識", duration: 0.5 } });
      },
    },
  );
  assert.equal(url, "http://zonos3.lan/v1/audio/transcriptions");
  assert.equal(form?.get("language"), "ja");
  const file = form?.get("file") as any;
  assert.equal(file.type, "audio/wav");
  const uploaded = new Uint8Array(await file.arrayBuffer());
  assert.equal(Buffer.from(uploaded.subarray(0, 4)).toString("latin1"), "RIFF");
  assert.equal(Buffer.from(uploaded.subarray(8, 12)).toString("latin1"), "WAVE");
  assert.equal(result.text, "ローカル認識");
  assert.equal(result.durationMs, 500);
});

test("ASR ZONOS 本地：错误码映射（404/503/413/400）带可读提示与服务端 detail", async () => {
  for (const [status, hint] of [[404, /旧版镜像|--only tts/], [503, /ASR 未启用|模型/], [413, /上传上限/], [400, /格式|请求无效/]] as const) {
    await assert.rejects(
      () => transcribeRemoteAudio(
        asrConfig({ asrStyle: "zonos", asrBaseUrl: "http://zonos3.lan" }),
        new Uint8Array(wavBytes(0.1)),
        { fetch: async () => fakeResponse({ status, json: { error: { message: "server said " + status } } }) },
      ),
      (error: any) => /ZONOS ASR 失败（HTTP /.test(error.message) && hint.test(error.message) && new RegExp("server said " + status).test(error.message),
    );
  }
});

test("ASR ZONOS 本地：网络错误给出可读原因，空音频不发请求", async () => {
  const empty = asrConfig({ asrStyle: "zonos", asrBaseUrl: "http://zonos3.lan" });
  let called = 0;
  await assert.rejects(
    () => transcribeRemoteAudio(empty, new Uint8Array(), { fetch: async () => { called += 1; return fakeResponse(); } }),
    /音频为空/,
  );
  assert.equal(called, 0);
  await assert.rejects(
    () => transcribeRemoteAudio(empty, new Uint8Array(wavBytes(0.1)), { fetch: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:1"); } }),
    /ZONOS ASR 请求失败.*ECONNREFUSED/,
  );
});

test("ASR OpenAI 兼容：POST /v1/audio/transcriptions，FormData 带 file/model/language/response_format", async () => {
  const calls: Array<{ url: string; init: any }> = [];
  const wav = new Uint8Array(wavBytes(0.4));
  const result = await transcribeRemoteAudio(
    asrConfig({ asrStyle: "openai", asrBaseUrl: "http://zonos3.lan", asrApiKey: "asr-key", asrModel: "sensevoice", asrLanguage: "auto" }),
    wav,
    {
      fetch: async (url: string, init: any) => {
        calls.push({ url, init });
        return fakeResponse({ status: 200, json: { text: " 你好，世界 ", duration: 0.4, request_id: "req-1" } });
      },
    },
  );
  assert.equal(calls[0].url, "http://zonos3.lan/v1/audio/transcriptions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer asr-key");
  const form = calls[0].init.body as FormData;
  assert.equal(form.get("model"), "sensevoice");
  assert.equal(form.get("language"), null);
  assert.equal(form.get("response_format"), "json");
  const file = form.get("file") as File;
  assert.equal(file.name, "speech.wav");
  assert.equal(file.size, wav.length);
  assert.equal(result.text, "你好，世界");
  assert.equal(result.durationMs, 400);
  assert.equal(result.requestId, "req-1");
  assert.equal(result.engine, "openai");
});

test("ASR OpenAI 兼容：指定语言时带上 language", async () => {
  let form: FormData | undefined;
  await transcribeRemoteAudio(
    asrConfig({ asrStyle: "openai", asrBaseUrl: "https://asr.example.com/v1" }),
    new Uint8Array(wavBytes(0.1)),
    {
      language: "ja",
      fetch: async (_url: string, init: any) => {
        form = init.body;
        return fakeResponse({ status: 200, json: { text: "こんにちは" } });
      },
    },
  );
  assert.equal(form?.get("language"), "ja");
});

test("ASR DeepSeek：POST /v1/tools/asr；不传 model/language/response_format 表单字段", async () => {
  const calls: Array<{ url: string; init: any }> = [];
  const result = await transcribeRemoteAudio(
    asrConfig({ asrStyle: "deepseek", asrBaseUrl: "https://api.deepseek.com", asrApiKey: "ds-key" }),
    new Uint8Array(wavBytes(0.5)),
    {
      fetch: async (url: string, init: any) => {
        calls.push({ url, init });
        return fakeResponse({ status: 200, json: { text: "转写结果" } });
      },
    },
  );
  assert.equal(calls[0].url, "https://api.deepseek.com/v1/tools/asr");
  assert.equal(calls[0].init.headers.Authorization, "Bearer ds-key");
  const form = calls[0].init.body as FormData;
  assert.equal(form.get("model"), null);
  assert.equal(form.get("response_format"), null);
  assert.equal((form.get("file") as File).name, "speech.wav");
  assert.equal(result.text, "转写结果");
  assert.equal(result.engine, "deepseek");
});

test("ASR：错误提示、空音频、非 JSON 响应与超时（OpenAI 兼容风格）", async () => {
  const wav = new Uint8Array(wavBytes(0.1));
  const openai = asrConfig({ asrStyle: "openai", asrBaseUrl: "https://asr.example.com" });
  await assert.rejects(() => transcribeRemoteAudio(openai, new Uint8Array()), /音频为空/);
  await assert.rejects(() => transcribeRemoteAudio({ ...openai, baseUrl: "" }, wav), /ASR 地址无效/);
  await assert.rejects(
    () => transcribeRemoteAudio(openai, wav, { fetch: async () => fakeResponse({ status: 401, json: { error: "unauthorized" } }) }),
    /HTTP 401.*鉴权失败.*unauthorized/,
  );
  await assert.rejects(
    () => transcribeRemoteAudio(openai, wav, { fetch: async () => fakeResponse({ status: 413, text: "too large" }) }),
    /HTTP 413.*上传大小上限/,
  );
  await assert.rejects(
    () => transcribeRemoteAudio(openai, wav, { fetch: async () => fakeResponse({ status: 200, text: "<html>oops</html>" }) }),
    /非 JSON 响应/,
  );
  await assert.rejects(
    () => transcribeRemoteAudio(openai, wav, { fetch: async () => fakeResponse({ status: 200, json: { ok: true } }) }),
    /没有 text 字段/,
  );
  await assert.rejects(
    () => transcribeRemoteAudio(openai, wav, { fetch: async () => { throw new Error("ETIMEDOUT x"); } }),
    /ASR 请求失败.*ETIMEDOUT/,
  );
});

test("ASR：取消信号会中止为「已取消」", async () => {
  const controller = new AbortController();
  const pending = transcribeRemoteAudio(asrConfig({ asrStyle: "openai" }), new Uint8Array(wavBytes(0.1)), {
    signal: controller.signal,
    fetch: async (_url: string, init: any) => await new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      controller.abort();
    }),
  });
  await assert.rejects(() => pending, /已取消/);
});

test("默认配置使用远程 ZONOS 地址、ZONOS 作为默认风格且不带 apiKey", () => {
  assert.equal(DEFAULTS.ttsBaseUrl, "http://zonos3.lan");
  assert.equal(DEFAULTS.asrBaseUrl, "http://zonos3.lan");
  assert.equal(DEFAULTS.ttsStyle, "zonos");
  assert.equal(DEFAULTS.asrStyle, "zonos");
});
