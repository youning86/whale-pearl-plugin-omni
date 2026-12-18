/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** ComfyUI 子插件核心：查询状态、提交工作流（默认文生图模板或自定义 workflow）、轮询并下载输出图片。 */
import { detailOf, describeFetchError, errorMessage, isRecord, normalizeBaseUrl, text, whole, bool } from "../../shared/http.ts";

export type ComfyConfig = {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  checkpoint: string;
  width: number;
  height: number;
  steps: number;
  cfg: number;
  sampler: string;
  scheduler: string;
  negativePrompt: string;
  timeoutMs: number;
  pollIntervalMs: number;
  outputDir: string;
  clientId: string;
};

export const COMFY_DEFAULTS: ComfyConfig = {
  enabled: true,
  baseUrl: "",
  apiKey: "",
  checkpoint: "",
  width: 512,
  height: 512,
  steps: 20,
  cfg: 7,
  sampler: "euler",
  scheduler: "normal",
  negativePrompt: "",
  timeoutMs: 600000,
  pollIntervalMs: 1000,
  outputDir: "comfy",
  clientId: "whalelife-omni",
};

function safeDir(value: unknown, fallback: string): string {
  const raw = text(value, fallback, 300).trim().replace(/\\/g, "/");
  const parts = raw.split("/").filter((part) => part && part !== ".");
  if (!parts.length) return fallback;
  if (parts.some((part) => part === ".." || part.includes(":"))) return fallback;
  return parts.join("/");
}

export function normalizeComfyConfig(raw: unknown): ComfyConfig {
  const source = isRecord(raw) ? raw : {};
  const cfgNumber = Number(source.cfg ?? COMFY_DEFAULTS.cfg);
  return {
    enabled: bool(source.enabled, COMFY_DEFAULTS.enabled),
    baseUrl: normalizeBaseUrl(source.baseUrl),
    apiKey: text(source.apiKey, "", 500).trim(),
    checkpoint: text(source.checkpoint, "", 300).trim(),
    width: whole(source.width, COMFY_DEFAULTS.width, 64, 2048),
    height: whole(source.height, COMFY_DEFAULTS.height, 64, 2048),
    steps: whole(source.steps, COMFY_DEFAULTS.steps, 1, 100),
    cfg: Number.isFinite(cfgNumber) ? Math.min(30, Math.max(0, cfgNumber)) : COMFY_DEFAULTS.cfg,
    sampler: text(source.sampler, COMFY_DEFAULTS.sampler, 80).trim() || COMFY_DEFAULTS.sampler,
    scheduler: text(source.scheduler, COMFY_DEFAULTS.scheduler, 80).trim() || COMFY_DEFAULTS.scheduler,
    negativePrompt: text(source.negativePrompt, "", 4000),
    timeoutMs: whole(source.timeoutMs, COMFY_DEFAULTS.timeoutMs, 5000, 3600000),
    pollIntervalMs: whole(source.pollIntervalMs, COMFY_DEFAULTS.pollIntervalMs, 200, 10000),
    outputDir: safeDir(source.outputDir, COMFY_DEFAULTS.outputDir),
    clientId: text(source.clientId, COMFY_DEFAULTS.clientId, 80).trim() || COMFY_DEFAULTS.clientId,
  };
}

export type ComfyFetch = (url: string, init?: any) => Promise<any>;

async function errorOf(response: any): Promise<string> {
  const raw = await response.text?.().catch?.(() => "") ?? "";
  let parsed: any = raw;
  try { parsed = raw ? JSON.parse(raw) : null; } catch { /* keep raw */ }
  return detailOf(parsed) || raw.slice(0, 240);
}

function headersOf(config: ComfyConfig, json = false): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (json) headers["Content-Type"] = "application/json";
  if (config.apiKey.trim()) headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  return headers;
}

function baseOf(config: ComfyConfig): string {
  const base = normalizeBaseUrl(config.baseUrl);
  if (!base) throw new Error("ComfyUI 地址未配置：请在子插件设置里填写 baseUrl（例如 http://192.168.1.4:8188）");
  return base;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveDelay, rejectDelay) => {
    if (signal?.aborted) return rejectDelay(new Error("已取消"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveDelay();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectDelay(new Error("已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type ComfyStatus = { online: boolean; detail: string; system?: any; queue?: any };

export async function comfyStatus(
  config: ComfyConfig,
  options: { signal?: AbortSignal; fetch?: ComfyFetch; timeoutMs?: number } = {},
): Promise<ComfyStatus> {
  const base = baseOf(config);
  const fetchImpl: ComfyFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 15000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const statsRes = await fetchImpl(`${base}/system_stats`, { method: "GET", headers: headersOf(config), signal });
    if (!statsRes.ok) {
      return { online: false, detail: `system_stats HTTP ${statsRes.status}：${await errorOf(statsRes)}` };
    }
    const system = await statsRes.json().catch(() => ({}));
    let queue: any = null;
    try {
      const queueRes = await fetchImpl(`${base}/queue`, { method: "GET", headers: headersOf(config), signal });
      if (queueRes.ok) queue = await queueRes.json().catch(() => null);
    } catch { /* queue 可选 */ }
    const devices = Array.isArray(system?.devices) ? system.devices : [];
    const deviceText = devices.map((device: any) => device?.name).filter(Boolean).join("、");
    return {
      online: true,
      detail: `ComfyUI 在线${deviceText ? `（${deviceText}）` : ""}`,
      system,
      ...(queue ? { queue } : {}),
    };
  } catch (error) {
    if (options.signal?.aborted) throw new Error("已取消");
    if (timeout.aborted) return { online: false, detail: "ComfyUI 状态查询超时" };
    return { online: false, detail: describeFetchError(error) };
  }
}

export async function detectCheckpoint(
  config: ComfyConfig,
  options: { signal?: AbortSignal; fetch?: ComfyFetch; timeoutMs?: number } = {},
): Promise<string> {
  const base = baseOf(config);
  const fetchImpl: ComfyFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 20000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: any;
  try {
    response = await fetchImpl(`${base}/object_info/CheckpointLoaderSimple`, { method: "GET", headers: headersOf(config), signal });
  } catch (error) {
    throw new Error("查询 ComfyUI checkpoint 列表失败：" + describeFetchError(error));
  }
  if (!response.ok) throw new Error(`查询 ComfyUI checkpoint 列表失败（HTTP ${response.status}）：${await errorOf(response)}`);
  const body = await response.json().catch(() => null);
  const list = body?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
  if (Array.isArray(list) && typeof list[0] === "string" && list[0]) return list[0];
  throw new Error("ComfyUI 没有返回可用 checkpoint，请在设置里填写 checkpoint 名称");
}

export function buildWorkflow(config: ComfyConfig, input: {
  prompt?: unknown;
  negativePrompt?: unknown;
  width?: unknown;
  height?: unknown;
  steps?: unknown;
  cfg?: unknown;
  sampler?: unknown;
  scheduler?: unknown;
  seed?: unknown;
  checkpoint?: unknown;
  workflow?: unknown;
}): { workflow: Record<string, any>; seed: number; checkpoint: string } {
  if (isRecord(input.workflow)) {
    const seed = typeof input.seed === "number" && Number.isFinite(input.seed) ? Math.trunc(input.seed) : 0;
    return { workflow: input.workflow, seed, checkpoint: String(input.checkpoint ?? config.checkpoint ?? "") };
  }
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) throw new Error("缺少参数 prompt（或提供自定义 workflow 对象）");
  const checkpoint = String(input.checkpoint ?? "").trim() || config.checkpoint.trim();
  if (!checkpoint) throw new Error("未配置 checkpoint：请在设置里填写，或调用时传 checkpoint，或使用自动检测");
  const negative = typeof input.negativePrompt === "string" ? input.negativePrompt : config.negativePrompt;
  const width = whole(input.width, config.width, 64, 2048);
  const height = whole(input.height, config.height, 64, 2048);
  const steps = whole(input.steps, config.steps, 1, 100);
  const cfg = Number(input.cfg ?? config.cfg);
  const sampler = typeof input.sampler === "string" && input.sampler.trim() ? input.sampler.trim() : config.sampler;
  const scheduler = typeof input.scheduler === "string" && input.scheduler.trim() ? input.scheduler.trim() : config.scheduler;
  const seed = typeof input.seed === "number" && Number.isFinite(input.seed)
    ? Math.trunc(Math.abs(input.seed)) % 2147483647
    : Math.floor(Math.random() * 2147483647);
  const workflow = {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: checkpoint } },
    "2": { class_type: "CLIPTextEncode", inputs: { text: prompt, clip: ["1", 1] } },
    "3": { class_type: "CLIPTextEncode", inputs: { text: negative, clip: ["1", 1] } },
    "4": { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } },
    "5": {
      class_type: "KSampler",
      inputs: {
        seed,
        steps,
        cfg: Number.isFinite(cfg) ? Math.min(30, Math.max(0, cfg)) : config.cfg,
        sampler_name: sampler,
        scheduler,
        denoise: 1,
        model: ["1", 0],
        positive: ["2", 0],
        negative: ["3", 0],
        latent_image: ["4", 0],
      },
    },
    "6": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
    "7": { class_type: "SaveImage", inputs: { filename_prefix: "whalelife/omni", images: ["6", 0] } },
  };
  return { workflow, seed, checkpoint };
}

export type ComfyImage = { filename: string; subfolder: string; type: string; bytes: Uint8Array };

export type ComfyResult = {
  promptId: string;
  checkpoint: string;
  seed: number;
  images: ComfyImage[];
  outputs: Record<string, any>;
};

export async function comfyGenerate(
  config: ComfyConfig,
  input: Record<string, any>,
  options: { signal?: AbortSignal; fetch?: ComfyFetch } = {},
): Promise<ComfyResult> {
  const base = baseOf(config);
  const fetchImpl: ComfyFetch = options.fetch ?? ((url, init) => fetch(url, init));
  let built: { workflow: Record<string, any>; seed: number; checkpoint: string };
  if (isRecord(input.workflow)) {
    built = buildWorkflow(config, input);
  } else {
    let checkpoint = String(input.checkpoint ?? "").trim() || config.checkpoint.trim();
    if (!checkpoint) checkpoint = await detectCheckpoint(config, options);
    built = buildWorkflow(config, { ...input, checkpoint });
  }
  const deadline = Date.now() + config.timeoutMs;
  const requestSignal = (timeoutMs: number) => {
    const timeout = AbortSignal.timeout(Math.max(1000, timeoutMs));
    return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  };
  let submitRes: any;
  try {
    submitRes = await fetchImpl(`${base}/prompt`, {
      method: "POST",
      headers: headersOf(config, true),
      body: JSON.stringify({ prompt: built.workflow, client_id: config.clientId }),
      signal: requestSignal(30000),
    });
  } catch (error) {
    if (options.signal?.aborted) throw new Error("已取消");
    throw new Error("提交 ComfyUI 工作流失败：" + describeFetchError(error));
  }
  if (!submitRes.ok) throw new Error(`提交 ComfyUI 工作流失败（HTTP ${submitRes.status}）：${await errorOf(submitRes)}`);
  const submitted = await submitRes.json().catch(() => null);
  const promptId = typeof submitted?.prompt_id === "string" ? submitted.prompt_id : "";
  if (!promptId) throw new Error("ComfyUI 没有返回 prompt_id：" + (detailOf(submitted) || "未知响应"));
  if (submitted?.node_errors && isRecord(submitted.node_errors) && Object.keys(submitted.node_errors).length) {
    throw new Error("ComfyUI 工作流节点校验失败：" + JSON.stringify(submitted.node_errors).slice(0, 500));
  }

  let outputs: Record<string, any> = {};
  for (;;) {
    if (options.signal?.aborted) throw new Error("已取消");
    if (Date.now() > deadline) throw new Error(`ComfyUI 生成超时（${Math.round(config.timeoutMs / 1000)} 秒），prompt_id=${promptId}`);
    let historyRes: any;
    try {
      historyRes = await fetchImpl(`${base}/history/${encodeURIComponent(promptId)}`, {
        method: "GET",
        headers: headersOf(config),
        signal: requestSignal(Math.min(30000, Math.max(3000, deadline - Date.now()))),
      });
    } catch (error) {
      if (options.signal?.aborted) throw new Error("已取消");
      throw new Error("查询 ComfyUI 历史失败：" + describeFetchError(error));
    }
    if (!historyRes.ok) throw new Error(`查询 ComfyUI 历史失败（HTTP ${historyRes.status}）：${await errorOf(historyRes)}`);
    const history = await historyRes.json().catch(() => null);
    const entry = isRecord(history) && isRecord(history[promptId]) ? history[promptId]
      : isRecord(history) && isRecord(history.prompt_id) ? history.prompt_id
      : null;
    if (entry) {
      const status = isRecord(entry.status) ? entry.status : null;
      const statusStr = typeof status?.status_str === "string" ? status.status_str : "";
      if (statusStr === "error" || (status && status.completed === false && Array.isArray(status.messages) && status.messages.some((m: any) => Array.isArray(m) && m[0] === "execution_error"))) {
        const detail = Array.isArray(status?.messages)
          ? status.messages.map((m: any) => Array.isArray(m) ? `${String(m[0])}: ${JSON.stringify(m[1]).slice(0, 200)}` : String(m)).join("；")
          : "";
        throw new Error(`ComfyUI 执行工作流失败${detail ? `：${detail}` : ""}`);
      }
      outputs = isRecord(entry.outputs) ? entry.outputs : {};
      break;
    }
    await delay(config.pollIntervalMs, options.signal);
  }

  const descriptors: Array<{ filename: string; subfolder: string; type: string }> = [];
  for (const nodeOutput of Object.values(outputs)) {
    if (!isRecord(nodeOutput) || !Array.isArray(nodeOutput.images)) continue;
    for (const image of nodeOutput.images) {
      if (!isRecord(image) || typeof image.filename !== "string" || !image.filename) continue;
      descriptors.push({
        filename: image.filename,
        subfolder: typeof image.subfolder === "string" ? image.subfolder : "",
        type: typeof image.type === "string" ? image.type : "output",
      });
    }
  }
  if (!descriptors.length) throw new Error("ComfyUI 工作流已执行完成，但没有输出图片");
  const images: ComfyImage[] = [];
  for (const item of descriptors) {
    const query = new URLSearchParams({ filename: item.filename, subfolder: item.subfolder, type: item.type });
    let download: any;
    try {
      download = await fetchImpl(`${base}/view?${query.toString()}`, {
        method: "GET",
        headers: { ...headersOf(config), Accept: "*/*" },
        signal: requestSignal(60000),
      });
    } catch (error) {
      if (options.signal?.aborted) throw new Error("已取消");
      throw new Error("下载 ComfyUI 图片失败：" + describeFetchError(error));
    }
    if (!download.ok) throw new Error(`下载 ComfyUI 图片失败（HTTP ${download.status}）：${await errorOf(download)}`);
    const bytes = new Uint8Array(await download.arrayBuffer());
    if (!bytes.length) throw new Error("ComfyUI 返回了空图片");
    images.push({ ...item, bytes });
  }
  return {
    promptId,
    checkpoint: built.checkpoint,
    seed: built.seed,
    images,
    outputs,
  };
}

export { errorMessage };
