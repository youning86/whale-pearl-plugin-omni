/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 测试共用替身：上下文、WAV、HTTP 响应与请求模拟。 */
import assert from "node:assert/strict";

export function wavBytes(seconds = 0.5, rate = 16000, channels = 1, bits = 16): Buffer {
  const samples = Math.max(1, Math.round(seconds * rate));
  const bytesPerSample = bits / 8;
  const data = Buffer.alloc(samples * channels * bytesPerSample);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * bytesPerSample, 28);
  header.writeUInt16LE(channels * bytesPerSample, 32);
  header.writeUInt16LE(bits, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

export type FakeResponseInit = {
  status?: number;
  json?: unknown;
  text?: string;
  bytes?: Uint8Array;
  headers?: Record<string, string>;
  arrayBufferError?: Error;
};

export function fakeResponse(init: FakeResponseInit = {}): any {
  const status = init.status ?? 200;
  const headerMap = new Map<string, string>();
  for (const [key, value] of Object.entries(init.headers ?? {})) headerMap.set(key.toLowerCase(), value);
  const bytes = init.bytes;
  const json = init.json;
  const rawText = init.text ?? (json !== undefined ? JSON.stringify(json) : bytes ? Buffer.from(bytes).toString("utf8") : "");
  if (!headerMap.has("content-type")) {
    if (json !== undefined) headerMap.set("content-type", "application/json; charset=utf-8");
    else if (init.text !== undefined) headerMap.set("content-type", "text/plain; charset=utf-8");
  }
  const out: any = {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headerMap.get(String(name).toLowerCase()) ?? null },
    async text() { return rawText; },
    async json() {
      if (json !== undefined) return json;
      return JSON.parse(rawText);
    },
    async arrayBuffer() {
      if (init.arrayBufferError) throw init.arrayBufferError;
      if (bytes) {
        const copy = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(copy).set(bytes);
        return copy;
      }
      const buf = Buffer.from(rawText, "utf8");
      const copy = new ArrayBuffer(buf.length);
      new Uint8Array(copy).set(buf);
      return copy;
    },
  };
  return out;
}

export function wavResponse(seconds = 0.3, headers: Record<string, string> = {}): any {
  return fakeResponse({
    status: 200,
    bytes: new Uint8Array(wavBytes(seconds)),
    headers: { "content-type": "audio/wav", ...headers },
  });
}

export function makeCtx(extra: {
  configs?: Record<string, any>;
  services?: Record<string, any>;
  /** true：模拟支持 registerMultimodal 的新宿主；函数：自定义 registerMultimodal 实现（用于注入失败/计数）。 */
  multimodal?: boolean | ((tool: any) => () => void);
} = {}) {
  const configs = new Map<string, any>(Object.entries(extra.configs ?? {}));
  const tools = new Map<string, any>();
  const multimodalCalls: string[] = [];
  const pages = new Map<string, { handler: any; entry?: any }>();
  const apis = new Map<string, any>();
  const services = new Map<string, any>(Object.entries(extra.services ?? {}));
  const events = new Map<string, Array<(payload: any) => any>>();
  const emitted: Array<{ event: string; payload: any }> = [];
  const cleanups: Array<() => any> = [];
  const logs: Array<{ level: string; message: string; detail?: unknown }> = [];
  const controller = new AbortController();
  const logger = {
    info: (message: string, detail?: unknown) => logs.push({ level: "info", message, detail }),
    warn: (message: string, detail?: unknown) => logs.push({ level: "warn", message, detail }),
    error: (message: string, detail?: unknown) => logs.push({ level: "error", message, detail }),
  };
  const ctx: any = {
    apiVersion: "1.0.0",
    logger,
    signal: controller.signal,
    config: {
      async read<T = any>(file = "config.json"): Promise<T> {
        if (!configs.has(file)) throw new Error("ENOENT: " + file);
        return structuredClone(configs.get(file));
      },
      async save<T>(file: string, value: T): Promise<void> {
        configs.set(file, structuredClone(value));
      },
    },
    web: {
      page(path: string, handler: any, entry?: any) {
        pages.set(path, { handler, entry });
        return () => pages.delete(path);
      },
      api(path: string, handler: any) {
        apis.set(path, handler);
        return () => apis.delete(path);
      },
    },
    tools: {
      register(tool: any) {
        if (tools.has(tool.name)) throw new Error("工具已注册：" + tool.name);
        tools.set(tool.name, tool);
        return () => { if (tools.get(tool.name) === tool) tools.delete(tool.name); };
      },
      ...(extra.multimodal === true ? {
        registerMultimodal(tool: any) {
          if (tools.has(tool.name)) throw new Error("工具已注册：" + tool.name);
          multimodalCalls.push(tool.name);
          tools.set(tool.name, tool);
          return () => { if (tools.get(tool.name) === tool) tools.delete(tool.name); };
        },
      } : typeof extra.multimodal === "function" ? {
        registerMultimodal: extra.multimodal,
      } : {}),
    },
    provide(name: string, value: unknown) {
      services.set(name, value);
    },
    get(name: string, _strict = false) {
      return services.get(name);
    },
    effect<T>(fn: () => T): T {
      const value = fn();
      if (typeof value === "function") cleanups.push(value as any);
      return value;
    },
    on(name: string, handler: (payload: any) => any) {
      const list = events.get(name) ?? [];
      list.push(handler);
      events.set(name, list);
      return () => {
        const current = events.get(name);
        if (!current) return;
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    emit(name: string, payload: unknown) {
      emitted.push({ event: name, payload: structuredClone(payload) });
      for (const handler of [...(events.get(name) ?? [])]) handler(structuredClone(payload));
    },
  };
  const fire = async (name: string, payload: any) => {
    for (const handler of [...(events.get(name) ?? [])]) await handler(structuredClone(payload));
  };
  const dispose = (): Promise<void> => {
    const pending: Array<Promise<unknown>> = [];
    while (cleanups.length) {
      const fn = cleanups.pop();
      try {
        const value = fn?.();
        if (value && typeof (value as any).then === "function") pending.push(Promise.resolve(value).catch(() => undefined));
      } catch { /* 忽略 */ }
    }
    controller.abort();
    return Promise.allSettled(pending).then(() => undefined);
  };
  return { ctx, configs, tools, multimodalCalls, pages, apis, services, events, emitted, logs, fire, dispose, controller };
}

export type CapturedResponse = { status: number; headers: Record<string, string>; body: string; json: () => any };

export function fakeReq(body?: unknown, headers: Record<string, string> = {}): any {
  const chunks: Buffer[] = [];
  if (body !== undefined) {
    if (Buffer.isBuffer(body) || body instanceof Uint8Array || typeof body === "string") chunks.push(Buffer.from(body as any));
    else chunks.push(Buffer.from(JSON.stringify(body), "utf8"));
  }
  return {
    headers: Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])),
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) if (chunk.length) yield chunk;
    },
  };
}

export function fakeRes(): { res: any; result: () => CapturedResponse } {
  let status = 0;
  let headers: Record<string, string> = {};
  let body = "";
  const res: any = {
    writeHead(code: number, values: Record<string, string> = {}) {
      status = code;
      headers = {};
      for (const [key, value] of Object.entries(values)) headers[key.toLowerCase()] = String(value);
      return res;
    },
    setHeader(name: string, value: string) {
      headers[String(name).toLowerCase()] = String(value);
    },
    end(chunk?: any) {
      if (chunk !== undefined) body += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    },
  };
  return {
    res,
    result: () => ({ status, headers, body, json: () => JSON.parse(body) }),
  };
}

export async function callHandler(handler: any, body?: unknown, headers: Record<string, string> = {}): Promise<CapturedResponse> {
  const { res, result } = fakeRes();
  await handler(fakeReq(body, headers), res, { signal: new AbortController().signal });
  return result();
}

/** 子插件设置页：启用复选框应紧跟在页面标题下方，且不在表单卡片内。 */
export function assertEnabledUnderTitle(body: string, options: { title: string; label: string; checked: boolean }): void {
  const h1 = `<h1>${options.title}</h1>`;
  const formIndex = body.indexOf("<form");
  assert.ok(formIndex > 0, "页面应包含配置表单");
  const beforeForm = body.slice(0, formIndex);
  const titleIndex = beforeForm.indexOf(h1);
  assert.ok(titleIndex >= 0, `页面应包含标题 ${options.title}`);
  const expected = `${h1}\n<div class="title-enable"><label class="enable-line"><input id="f_enabled" type="checkbox"${options.checked ? " checked" : ""}> <span>${options.label}</span></label><span id="enableMsg" class="enable-msg" role="status" aria-live="polite"></span></div>`;
  assert.ok(beforeForm.includes(expected), `标题下方应直接显示启用复选框：${options.title}`);
  const introIndex = beforeForm.indexOf('<p class="muted">', titleIndex);
  assert.ok(titleIndex < beforeForm.indexOf('id="f_enabled"') && beforeEach(introIndex, beforeForm.indexOf('id="f_enabled"')), "启用复选框应位于标题与介绍文字之间");
  assert.equal(body.slice(formIndex).includes('id="f_enabled"'), false, "启用复选框不应留在表单卡片里");
}

function beforeEach(introIndex: number, targetIndex: number): boolean {
  return introIndex < 0 || targetIndex < introIndex;
}
