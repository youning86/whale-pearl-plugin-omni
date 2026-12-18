/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildWorkflow,
  comfyGenerate,
  comfyStatus,
  COMFY_DEFAULTS,
  detectCheckpoint,
  normalizeComfyConfig,
  type ComfyConfig,
} from "../sub/comfy/comfy.ts";
import { fakeResponse } from "./helpers.ts";

function cfg(patch: Partial<ComfyConfig> = {}): ComfyConfig {
  return { ...COMFY_DEFAULTS, baseUrl: "http://comfy.lan:8188", pollIntervalMs: 200, ...patch };
}

test("normalizeComfyConfig：默认值、地址归一化、数值夹紧与目录清理", () => {
  const defaults = normalizeComfyConfig(undefined);
  assert.equal(defaults.baseUrl, "");
  assert.equal(defaults.width, 512);
  assert.equal(defaults.height, 512);
  assert.equal(defaults.steps, 20);
  assert.equal(defaults.outputDir, "comfy");
  assert.equal(defaults.clientId, "whalelife-omni");

  const custom = normalizeComfyConfig({
    enabled: false,
    baseUrl: "http://192.168.1.4:8188/",
    apiKey: "comfy-key",
    checkpoint: "model.safetensors",
    width: 10,
    height: 99999,
    steps: 500,
    cfg: 99,
    sampler: "",
    scheduler: "",
    timeoutMs: 1,
    pollIntervalMs: 1,
    outputDir: "../escape",
    clientId: "",
  });
  assert.equal(custom.enabled, false);
  assert.equal(custom.baseUrl, "http://192.168.1.4:8188");
  assert.equal(custom.apiKey, "comfy-key");
  assert.equal(custom.width, 64);
  assert.equal(custom.height, 2048);
  assert.equal(custom.steps, 100);
  assert.equal(custom.cfg, 30);
  assert.equal(custom.sampler, "euler");
  assert.equal(custom.scheduler, "normal");
  assert.equal(custom.timeoutMs, 5000);
  assert.equal(custom.pollIntervalMs, 200);
  assert.equal(custom.outputDir, "comfy");
  assert.equal(custom.clientId, "whalelife-omni");
  assert.equal(normalizeComfyConfig({ outputDir: "images\\comfy/" }).outputDir, "images/comfy");
});

test("buildWorkflow：生成标准 Checkpoint+KSampler 工作流并应用参数", () => {
  const { workflow, seed, checkpoint } = buildWorkflow(cfg(), {
    prompt: "a cat",
    negativePrompt: "lowres",
    width: 640,
    height: 480,
    steps: 12,
    cfg: 8.5,
    sampler: "dpmpp_2m",
    scheduler: "karras",
    seed: 99,
    checkpoint: "cat-v1.safetensors",
  });
  assert.equal(seed, 99);
  assert.equal(checkpoint, "cat-v1.safetensors");
  assert.equal(workflow["1"].class_type, "CheckpointLoaderSimple");
  assert.equal(workflow["1"].inputs.ckpt_name, "cat-v1.safetensors");
  assert.equal(workflow["2"].inputs.text, "a cat");
  assert.equal(workflow["3"].inputs.text, "lowres");
  assert.deepEqual(workflow["4"].inputs, { width: 640, height: 480, batch_size: 1 });
  assert.equal(workflow["5"].inputs.seed, 99);
  assert.equal(workflow["5"].inputs.steps, 12);
  assert.equal(workflow["5"].inputs.cfg, 8.5);
  assert.equal(workflow["5"].inputs.sampler_name, "dpmpp_2m");
  assert.equal(workflow["5"].inputs.scheduler, "karras");
  assert.deepEqual(workflow["5"].inputs.positive, ["2", 0]);
  assert.deepEqual(workflow["5"].inputs.model, ["1", 0]);
  assert.equal(workflow["6"].class_type, "VAEDecode");
  assert.equal(workflow["7"].class_type, "SaveImage");
});

test("buildWorkflow：缺 prompt/checkpoint 报错，负种子归一化，参数夹紧", () => {
  assert.throws(() => buildWorkflow(cfg({ checkpoint: "m" }), { prompt: "  " }), /缺少参数 prompt/);
  assert.throws(() => buildWorkflow(cfg(), { prompt: "cat" }), /未配置 checkpoint/);
  const { workflow, seed } = buildWorkflow(cfg({ checkpoint: "m", cfg: 7 }), {
    prompt: "cat",
    seed: -123,
    width: 1,
    height: 9999,
    steps: 0,
    cfg: 100,
  });
  assert.equal(seed, 123);
  assert.equal(workflow["4"].inputs.width, 64);
  assert.equal(workflow["4"].inputs.height, 2048);
  assert.equal(workflow["5"].inputs.steps, 1);
  assert.equal(workflow["5"].inputs.cfg, 30);
  assert.equal(workflow["3"].inputs.text, COMFY_DEFAULTS.negativePrompt);
});

test("buildWorkflow：自定义 workflow 原样返回", () => {
  const workflow = { "10": { class_type: "SaveImage", inputs: {} } };
  const out = buildWorkflow(cfg({ checkpoint: "cfgm" }), { workflow, seed: 5, checkpoint: "override" });
  assert.equal(out.workflow, workflow);
  assert.equal(out.seed, 5);
  assert.equal(out.checkpoint, "override");
  const fromCfg = buildWorkflow(cfg({ checkpoint: "cfgm" }), { workflow });
  assert.equal(fromCfg.checkpoint, "cfgm");
  assert.equal(fromCfg.seed, 0);
});

test("comfyStatus：在线返回设备与队列，离线/HTTP 错误返回 online=false", async () => {
  const calls: string[] = [];
  const online = await comfyStatus(cfg({ apiKey: "ck" }), {
    fetch: async (url: string, init: any) => {
      calls.push(url);
      if (url.endsWith("/system_stats")) {
        assert.equal(init.headers.Authorization, "Bearer ck");
        return fakeResponse({ status: 200, json: { devices: [{ name: "cuda:0 RTX 2080 Ti" }] } });
      }
      if (url.endsWith("/queue")) return fakeResponse({ status: 200, json: { queue_running: [], queue_pending: [] } });
      throw new Error("unexpected " + url);
    },
  });
  assert.equal(online.online, true);
  assert.match(online.detail, /RTX 2080 Ti/);
  assert.deepEqual(online.queue, { queue_running: [], queue_pending: [] });
  assert.deepEqual(calls, ["http://comfy.lan:8188/system_stats", "http://comfy.lan:8188/queue"]);

  const httpError = await comfyStatus(cfg(), {
    fetch: async () => fakeResponse({ status: 500, json: { error: "boom" } }),
  });
  assert.equal(httpError.online, false);
  assert.match(httpError.detail, /HTTP 500/);
  assert.match(httpError.detail, /boom/);

  const refused = await comfyStatus(cfg(), {
    fetch: async () => { throw new Error("connect ECONNREFUSED"); },
  });
  assert.equal(refused.online, false);
  assert.match(refused.detail, /ECONNREFUSED/);

  await assert.rejects(() => comfyStatus(cfg({ baseUrl: "" })), /ComfyUI 地址未配置/);
});

test("detectCheckpoint：读取 /object_info/CheckpointLoaderSimple 的首个 checkpoint", async () => {
  let called = "";
  const name = await detectCheckpoint(cfg(), {
    fetch: async (url: string) => {
      called = url;
      return fakeResponse({ json: { CheckpointLoaderSimple: { input: { required: { ckpt_name: [["a.safetensors", "b.safetensors"]] } } } } });
    },
  });
  assert.equal(name, "a.safetensors");
  assert.equal(called, "http://comfy.lan:8188/object_info/CheckpointLoaderSimple");
  await assert.rejects(
    () => detectCheckpoint(cfg(), { fetch: async () => fakeResponse({ json: { CheckpointLoaderSimple: { input: { required: { ckpt_name: [[]] } } } } }) }),
    /没有返回可用 checkpoint/,
  );
  await assert.rejects(
    () => detectCheckpoint(cfg(), { fetch: async () => fakeResponse({ status: 401, json: { error: { message: "unauthorized" } } }) }),
    /HTTP 401.*unauthorized/,
  );
});

test("comfyGenerate：提交工作流、轮询 history、下载输出图片，并自动检测 checkpoint", async () => {
  const calls: Array<{ url: string; method: string; body?: any; auth?: string }> = [];
  let historyCalls = 0;
  const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const result = await comfyGenerate(cfg({ apiKey: "ck", outputDir: "comfy" }), { prompt: "a dog", seed: 7 }, {
    fetch: async (url: string, init: any) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body ? JSON.parse(init.body) : undefined, auth: init?.headers?.Authorization });
      if (url.endsWith("/object_info/CheckpointLoaderSimple")) {
        return fakeResponse({ json: { CheckpointLoaderSimple: { input: { required: { ckpt_name: [["auto.safetensors"]] } } } } });
      }
      if (url.endsWith("/prompt")) return fakeResponse({ json: { prompt_id: "pid-1" } });
      if (url.endsWith("/history/pid-1")) {
        historyCalls += 1;
        if (historyCalls === 1) return fakeResponse({ json: {} });
        return fakeResponse({
          json: {
            "pid-1": {
              outputs: { "7": { images: [{ filename: "out_01.png", subfolder: "whalelife/omni", type: "output" }] } },
            },
          },
        });
      }
      if (url.startsWith("http://comfy.lan:8188/view?")) {
        const parsed = new URL(url);
        assert.equal(parsed.searchParams.get("filename"), "out_01.png");
        assert.equal(parsed.searchParams.get("subfolder"), "whalelife/omni");
        assert.equal(parsed.searchParams.get("type"), "output");
        return fakeResponse({ status: 200, bytes: imageBytes, headers: { "content-type": "image/png" } });
      }
      throw new Error("unexpected " + url);
    },
  });
  assert.equal(result.promptId, "pid-1");
  assert.equal(result.checkpoint, "auto.safetensors");
  assert.equal(result.seed, 7);
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].filename, "out_01.png");
  assert.deepEqual(result.images[0].bytes, imageBytes);
  assert.equal(historyCalls, 2);
  const submit = calls.find((call) => call.url.endsWith("/prompt"));
  assert.equal(submit?.method, "POST");
  assert.equal(submit?.auth, "Bearer ck");
  assert.equal(submit?.body.prompt["1"].inputs.ckpt_name, "auto.safetensors");
  assert.equal(submit?.body.prompt["2"].inputs.text, "a dog");
  assert.equal(submit?.body.prompt["5"].inputs.seed, 7);
  assert.equal(submit?.body.client_id, "whalelife-omni");
  assert.equal(calls[0].url, "http://comfy.lan:8188/object_info/CheckpointLoaderSimple");
});

test("comfyGenerate：使用配置的 checkpoint 时不调用 object_info；自定义 workflow 直接提交", async () => {
  const calls: string[] = [];
  const result = await comfyGenerate(cfg({ checkpoint: "cfg.safetensors" }), { prompt: "p" }, {
    fetch: async (url: string, init: any) => {
      calls.push(url);
      if (url.endsWith("/prompt")) {
        const body = JSON.parse(init.body);
        assert.equal(body.prompt["1"].inputs.ckpt_name, "cfg.safetensors");
        return fakeResponse({ json: { prompt_id: "p2" } });
      }
      if (url.endsWith("/history/p2")) return fakeResponse({ json: { p2: { outputs: { "9": { images: [{ filename: "x.png" }] } } } } });
      if (url.startsWith("http://comfy.lan:8188/view?")) return fakeResponse({ status: 200, bytes: new Uint8Array([1, 2]) });
      throw new Error("unexpected " + url);
    },
  });
  assert.equal(result.checkpoint, "cfg.safetensors");
  assert.equal(calls.some((url) => url.includes("object_info")), false);

  const custom = { "1": { class_type: "Tiny", inputs: {} } };
  let submitted: any;
  const customResult = await comfyGenerate(cfg(), { workflow: custom, seed: 3 }, {
    fetch: async (url: string, init: any) => {
      if (url.endsWith("/prompt")) {
        submitted = JSON.parse(init.body);
        return fakeResponse({ json: { prompt_id: "p3" } });
      }
      if (url.endsWith("/history/p3")) return fakeResponse({ json: { p3: { outputs: { "1": { images: [{ filename: "c.png", type: "temp" }] } } } } });
      if (url.startsWith("http://comfy.lan:8188/view?")) return fakeResponse({ status: 200, bytes: new Uint8Array([9]) });
      throw new Error("unexpected " + url);
    },
  });
  assert.deepEqual(submitted.prompt, custom);
  assert.equal(customResult.seed, 3);
  assert.equal(customResult.images.length, 1);
});

test("comfyGenerate：节点错误、执行错误、无输出图片、下载失败与超时", async () => {
  await assert.rejects(
    () => comfyGenerate(cfg({ checkpoint: "m" }), { prompt: "x" }, {
      fetch: async () => fakeResponse({ json: { prompt_id: "bad", node_errors: { "2": { message: "bad node" } } } }),
    }),
    /节点校验失败.*bad node/,
  );
  await assert.rejects(
    () => comfyGenerate(cfg({ checkpoint: "m" }), { prompt: "x" }, {
      fetch: async (url: string) => {
        if (url.endsWith("/prompt")) return fakeResponse({ json: { prompt_id: "p" } });
        if (url.endsWith("/history/p")) {
          return fakeResponse({ json: { p: { status: { status_str: "error", completed: false, messages: [["execution_error", { exception_message: "CUDA OOM" }]] } } } });
        }
        throw new Error("unexpected " + url);
      },
    }),
    /执行工作流失败.*execution_error.*CUDA OOM/,
  );
  await assert.rejects(
    () => comfyGenerate(cfg({ checkpoint: "m" }), { prompt: "x" }, {
      fetch: async (url: string) => {
        if (url.endsWith("/prompt")) return fakeResponse({ json: { prompt_id: "p" } });
        if (url.endsWith("/history/p")) return fakeResponse({ json: { p: { outputs: {} } } });
        throw new Error("unexpected " + url);
      },
    }),
    /没有输出图片/,
  );
  await assert.rejects(
    () => comfyGenerate(cfg({ checkpoint: "m" }), { prompt: "x" }, {
      fetch: async (url: string) => {
        if (url.endsWith("/prompt")) return fakeResponse({ json: { prompt_id: "p" } });
        if (url.endsWith("/history/p")) return fakeResponse({ json: { p: { outputs: { "7": { images: [{ filename: "f.png" }] } } } } });
        return fakeResponse({ status: 404, text: "missing" });
      },
    }),
    /下载 ComfyUI 图片失败（HTTP 404）/,
  );
  await assert.rejects(
    () => comfyGenerate(cfg({ checkpoint: "m", timeoutMs: 250, pollIntervalMs: 50 }), { prompt: "x" }, {
      fetch: async (url: string) => {
        if (url.endsWith("/prompt")) return fakeResponse({ json: { prompt_id: "p" } });
        if (url.endsWith("/history/p")) return fakeResponse({ json: {} });
        throw new Error("unexpected " + url);
      },
    }),
    /生成超时/,
  );
  await assert.rejects(
    () => comfyGenerate(cfg({ checkpoint: "m" }), { prompt: "x" }, {
      fetch: async () => fakeResponse({ status: 503, json: { error: "busy" } }),
    }),
    /提交 ComfyUI 工作流失败（HTTP 503）：busy/,
  );
});

test("comfyGenerate：无 prompt_id 时报错；取消信号中止等待", async () => {
  await assert.rejects(
    () => comfyGenerate(cfg({ checkpoint: "m" }), { prompt: "x" }, { fetch: async () => fakeResponse({ json: { error: "invalid" } }) }),
    /没有返回 prompt_id/,
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => comfyGenerate(cfg({ checkpoint: "m" }), { prompt: "x" }, { signal: controller.signal, fetch: async () => fakeResponse({ json: { prompt_id: "p" } }) }),
    /已取消/,
  );
});
