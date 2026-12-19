/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply } from "../index.ts";
import { DEFAULTS } from "../src/config.ts";
import { callHandler, makeCtx } from "./helpers.ts";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-body")]);

function findFfmpeg(): string | null {
  const candidates = [process.env.FFMPEG_PATH, "D:\\ffmpeg-7.1.1\\bin\\ffmpeg.exe", "ffmpeg"].filter(Boolean) as string[];
  for (const candidate of candidates) {
    if (candidate !== "ffmpeg" && !existsSync(candidate)) continue;
    const result = spawnSync(candidate, ["-version"], { stdio: "ignore", windowsHide: true });
    if (result.status === 0) return candidate;
  }
  return null;
}

function parseNativeError(result: any): string {
  assert.equal(Array.isArray(result.content), true);
  assert.equal(result.content[0].type, "text");
  const parsed = JSON.parse(result.content[0].text);
  assert.equal(parsed.status, "error");
  return parsed.error;
}

test("原生多模态：勾选「优先用主模型读图」且宿主支持时通过 registerMultimodal 注册，工具字段/页面/状态完整", async () => {
  const h = makeCtx({ configs: { "config.json": { ...DEFAULTS } }, multimodal: true });
  await apply(h.ctx);
  assert.equal(h.multimodalCalls.includes("omni_read"), true);
  const tool = h.tools.get("omni_read");
  assert.match(tool.description, /原生多模态模式/);
  const props = tool.schema.properties;
  for (const key of ["mediaRef", "path", "url", "base64", "kind", "prompt", "fromSeconds", "toSeconds", "atSeconds", "detail", "layout", "focus", "maxFrames", "sampleFps", "crop"]) {
    assert.ok(props[key], `omni_read schema 应包含 ${key}`);
  }
  assert.deepEqual(props.detail.enum, ["auto", "overview", "detail"]);
  assert.equal(props.maxFrames.minimum, 2);
  assert.equal(props.maxFrames.maximum, 8);
  assert.deepEqual(props.sampleFps.enum, [1, 2, 4, 6]);
  assert.deepEqual(props.crop.required, ["x", "y", "width", "height"]);
  assert.equal(tool.schema.additionalProperties, false);

  const status = await h.tools.get("omni_status").run({});
  assert.equal(status.read.useMainModel, true);
  assert.equal(status.read.toolMode, "native");
  assert.equal(status.read.nativeSupported, true);
  assert.equal("readMode" in status.read, false);
  assert.equal(status.read.detail, "auto");
  assert.equal(status.read.layout, "frames");
  assert.equal(status.read.focus, "whole");
  assert.equal(status.read.maxFrames, 8);
  assert.equal(status.read.sampleFps, 2);
  assert.deepEqual(status.media, { items: 0, bytes: 0, ttlSeconds: 1800, maxMiB: 64, totalMiB: 256 });
  assert.equal(status.warnings, undefined, "原生模式不依赖远端读模型配置，不应提示缺少读模型地址");

  const page = await callHandler(h.pages.get("/plugins/omni/")!.handler);
  for (const id of ["readUseMainModel", "readDetail", "readLayout", "readFocus", "readSampleFps", "mediaTtlSeconds", "mediaMaxMiB", "mediaTotalMiB", "retryBtn", "applyState"]) {
    assert.ok(page.body.includes(`id="${id}"`), `设置页应包含 ${id}`);
  }
  assert.equal(page.body.includes('id="readMode"'), false, "原理解模式下拉框已由主模型读图复选框取代");
  assert.match(page.body, /<input id="readUseMainModel" type="checkbox" checked>/);
  assert.match(page.body, /优先用主模型读图/);
  assert.match(page.body, /视频一律先由 ffmpeg 抽帧成 JPEG 再按读图路径处理/);
  assert.match(page.body, /保存并应用/);
  assert.match(page.body, /重试应用已保存设置/);
  assert.match(page.body, /api\/apply/);
  assert.match(page.body, /applyError/);
  assert.match(page.body, /<option value="frames" selected>frames/);
  assert.match(page.body, /<option value="whole" selected>whole/);
  assert.match(page.body, /<option value="2" selected>2<\/option>/);
  assert.match(page.body, /let revision="[a-f0-9]{64}"/);
  await h.dispose();
});

test("主模型读图复选框：取消勾选始终走远端 JSON；勾选且宿主支持走原生；旧宿主自动回退远端模型", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-mode-"));
  try {
    // 新宿主支持 registerMultimodal：复选框决定是否使用主模型能力
    const h = makeCtx({
      configs: { "config.json": { ...DEFAULTS, readUseMainModel: false, workspaceRoot: dir } },
      multimodal: true,
    });
    await apply(h.ctx);
    assert.equal(h.multimodalCalls.length, 0, "取消勾选时不使用原生多模态注册");
    let status = await h.tools.get("omni_status").run({});
    assert.equal(status.read.useMainModel, false);
    assert.equal(status.read.nativeSupported, true);
    assert.equal(status.read.toolMode, "remote");
    assert.ok(status.warnings?.some((line: string) => line.includes("未配置远端多模态模型地址")));
    let tool = h.tools.get("omni_read");
    assert.match(tool.description, /远端模型 JSON 模式/);
    const textResult = await tool.run({ base64: Buffer.from("hello").toString("base64"), kind: "text" });
    assert.equal(textResult.status, "ok");
    assert.equal(textResult.text, "hello");
    assert.equal("content" in textResult, false);

    // 勾选：重新注册为原生多模态，图片直接交主模型（即使远端模型未配置也能读取）
    let res = await callHandler(h.apis.get("/plugins/omni/api/config"), { readUseMainModel: true });
    assert.equal(res.status, 200);
    assert.equal(res.json().applied, true);
    assert.ok(h.multimodalCalls.length >= 1);
    assert.match(h.tools.get("omni_read").description, /原生多模态模式/);
    status = await h.tools.get("omni_status").run({});
    assert.equal(status.read.useMainModel, true);
    assert.equal(status.read.toolMode, "native");
    assert.equal(status.warnings, undefined, "原生多模态可用时不提示缺少远端读模型配置");
    const nativeResult = await h.tools.get("omni_read").run({ base64: PNG.toString("base64"), kind: "image" });
    assert.equal(nativeResult.receipt.outcome, "ok");
    assert.equal(nativeResult.content[1].mimeType, "image/png");

    // 再取消勾选：恢复远端 JSON 工具，读图走远端模型（未配置时明确报错，不再使用主模型图片块）
    res = await callHandler(h.apis.get("/plugins/omni/api/config"), { readUseMainModel: false });
    assert.equal(res.status, 200);
    tool = h.tools.get("omni_read");
    assert.match(tool.description, /远端模型 JSON 模式/);
    status = await h.tools.get("omni_status").run({});
    assert.equal(status.read.useMainModel, false);
    assert.equal(status.read.toolMode, "remote");
    const remoteImage = await tool.run({ base64: PNG.toString("base64"), kind: "image" });
    assert.equal(remoteImage.status, "error");
    assert.match(remoteImage.error, /未配置读模型/);
    assert.equal("content" in remoteImage, false);
    await h.dispose();

    // 旧宿主（没有 registerMultimodal）：复选框即使勾选也自动回退远端 JSON，不报「不支持」错误
    const h2 = makeCtx({ configs: { "config.json": { ...DEFAULTS, readUseMainModel: true, workspaceRoot: dir } } });
    await apply(h2.ctx);
    assert.equal(typeof (h2.ctx.tools as any).registerMultimodal, "undefined");
    assert.equal(h2.multimodalCalls.length, 0);
    const status2 = await h2.tools.get("omni_status").run({});
    assert.equal(status2.read.useMainModel, true);
    assert.equal(status2.read.nativeSupported, false);
    assert.equal(status2.read.toolMode, "remote");
    assert.ok(status2.warnings.some((line: string) => line.includes("registerMultimodal") && line.includes("回退")));
    assert.ok(status2.warnings.some((line: string) => line.includes("未配置远端多模态模型地址")));
    assert.match(h2.tools.get("omni_read").description, /远端模型 JSON 模式/);
    const text2 = await h2.tools.get("omni_read").run({ base64: Buffer.from("hello").toString("base64"), kind: "text" });
    assert.equal(text2.status, "ok");
    assert.equal(text2.text, "hello");
    const image2 = await h2.tools.get("omni_read").run({ base64: PNG.toString("base64"), kind: "image" });
    assert.equal(image2.status, "error");
    assert.match(image2.error, /未配置读模型/, "旧宿主应回退远端模型，而不是报 registerMultimodal 不支持");
    await h2.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("原生多模态输出：图片块、PDF/文本资料（不调远端模型）、超长文本限流、错误不抛异常、视频帧", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omni-native-"));
  const ffmpeg = findFfmpeg();
  let videoReady = false;
  if (ffmpeg) {
    const made = spawnSync(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=1.0:size=320x240:rate=10",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", join(dir, "clip.mp4"),
    ], { windowsHide: true });
    videoReady = made.status === 0 && existsSync(join(dir, "clip.mp4"));
  }
  try {
    // 远端读模型地址故意指向不可达地址：原生模式全程不得调用它
    const h = makeCtx({
      configs: {
        "config.json": {
          ...DEFAULTS,
          workspaceRoot: dir,
          readUseMainModel: true,
          readBaseUrl: "http://127.0.0.1:1",
          readModel: "vision-never-called",
          readMaxChars: 100000,
          ...(ffmpeg ? { ffmpegPath: ffmpeg } : {}),
        },
      },
      multimodal: true,
    });
    await apply(h.ctx);
    const tool = h.tools.get("omni_read");

    // 1) 原生图片块
    const pngBytes = Buffer.concat([PNG, Buffer.from("-extra")]);
    const imageResult = await tool.run({ base64: pngBytes.toString("base64"), kind: "image", prompt: "这是什么？" });
    assert.equal(imageResult.receipt.action, "omni_read");
    assert.equal(imageResult.receipt.outcome, "ok");
    assert.equal(imageResult.receipt.mode, "native");
    assert.equal(imageResult.receipt.kind, "image");
    assert.equal(imageResult.receipt.images, 1);
    assert.equal(imageResult.content.length, 2);
    assert.equal(imageResult.content[0].type, "text");
    const meta = JSON.parse(imageResult.content[0].text);
    assert.equal(meta.kind, "image");
    assert.equal(meta.question, "这是什么？");
    assert.equal(meta.imageCount, 1);
    assert.match(meta.instruction, /外部资料/);
    assert.match(meta.instruction, /不要臆测/);
    const imagePart = imageResult.content[1];
    assert.equal(imagePart.type, "image");
    assert.equal(imagePart.mimeType, "image/png");
    assert.equal(imagePart.detail, "auto");
    assert.equal(imagePart.data instanceof Uint8Array, true);
    assert.deepEqual(Buffer.from(imagePart.data), pngBytes);

    // 1b) 服务调用方可显式请求原生资料（如消息渠道中心把视频抽帧附给主模型）
    const service = h.services.get("omni");
    const serviceNative = await service.read({ base64: PNG.toString("base64"), kind: "image" }, { native: true });
    assert.equal(serviceNative.text, "");
    assert.equal(serviceNative.native.images.length, 1);
    assert.equal(serviceNative.native.images[0].mime, "image/png");

    // 2) 原生不支持的 GIF：返回文本错误，不抛异常
    const gifResult = await tool.run({ base64: Buffer.from("GIF89a....", "latin1").toString("base64"), kind: "image" });
    assert.equal(gifResult.receipt.outcome, "failed");
    assert.match(parseNativeError(gifResult), /仅支持 PNG \/ JPEG \/ WebP/);

    // 3) 伪装成 .png 的非法签名：工具内校验拦截，避免宿主在返回后拒绝
    const badPng = await tool.run({ base64: Buffer.from("not-a-real-png").toString("base64"), filename: "fake.png", kind: "image" });
    assert.equal(badPng.receipt.outcome, "failed");
    assert.match(parseNativeError(badPng), /格式不一致/);
    assert.equal(badPng.content.some((part: any) => part.type === "image"), false);

    // 4) 文本：不调用远端模型，直接作为文本资料交给主模型；超过 60 KiB 上限会安全截断
    const longText = "HEAD-" + "x".repeat(70000);
    await writeFile(join(dir, "note.txt"), longText, "utf8");
    const textResult = await tool.run({ path: "note.txt", prompt: "总结" });
    assert.equal(textResult.receipt.outcome, "ok");
    assert.equal(textResult.receipt.truncated, true);
    assert.equal(textResult.content.length, 1);
    const textBody: string = textResult.content[0].text;
    assert.ok(Buffer.byteLength(textBody, "utf8") <= 65536);
    const split = textBody.indexOf("\n\n--- 文件内容");
    assert.ok(split > 0);
    const textMeta = JSON.parse(textBody.slice(0, split));
    assert.equal(textMeta.kind, "text");
    assert.equal(textMeta.question, "总结");
    assert.equal(textMeta.chars, longText.length);
    assert.equal(textMeta.truncated, false);
    assert.match(textBody, /HEAD-/);
    assert.match(textBody, /内容超过原生多模态文字上限/);

    // 5) PDF：原生模式直接返回提取文本，不经过远端模型
    const pdf = "%PDF-1.4\n1 0 obj\n<< /Length 37 >>\nstream\nBT (Hello Native PDF) Tj ET\nendstream\nendobj\n%%EOF\n";
    await writeFile(join(dir, "mini.pdf"), pdf, "utf8");
    const pdfResult = await tool.run({ path: "mini.pdf", prompt: "提取重点" });
    assert.equal(pdfResult.receipt.outcome, "ok");
    assert.equal(pdfResult.content.length, 1);
    const pdfBody: string = pdfResult.content[0].text;
    const pdfSplit = pdfBody.indexOf("\n\n--- 文件内容");
    const pdfMeta = JSON.parse(pdfBody.slice(0, pdfSplit));
    assert.equal(pdfMeta.kind, "pdf");
    assert.equal(pdfMeta.question, "提取重点");
    assert.match(pdfBody, /Hello Native PDF/);
    assert.equal(pdfResult.receipt.truncated, undefined);

    // 6) 原生视频帧：ffmpeg 抽单帧为 JPEG 图片块，带时间/裁剪元数据
    if (videoReady) {
      const videoResult = await tool.run({ path: "clip.mp4", atSeconds: 0.4, prompt: "画面是什么？" });
      assert.equal(videoResult.receipt.outcome, "ok");
      assert.equal(videoResult.receipt.kind, "video");
      assert.equal(videoResult.receipt.mode, "native");
      assert.equal(videoResult.receipt.images, 1);
      assert.equal(videoResult.receipt.frames, 1);
      assert.ok(videoResult.receipt.durationSeconds >= 0.9);
      assert.equal(videoResult.content.length, 2);
      const videoMeta = JSON.parse(videoResult.content[0].text);
      assert.equal(videoMeta.kind, "video");
      assert.equal(videoMeta.question, "画面是什么？");
      assert.equal(videoMeta.coverage.sampled, false);
      assert.equal(videoMeta.coverage.audioIncluded, false);
      assert.equal(videoMeta.coverage.timelineComplete, false);
      assert.deepEqual(videoMeta.coverage.selectedTimes, [0.4]);
      assert.equal(videoMeta.frames.length, 1);
      assert.equal(videoMeta.frames[0].reason, "at");
      assert.equal(videoMeta.frames[0].atSeconds, 0.4);
      const framePart = videoResult.content[1];
      assert.equal(framePart.type, "image");
      assert.equal(framePart.mimeType, "image/jpeg");
      assert.equal(framePart.detail, "high");
      assert.equal(framePart.data instanceof Uint8Array, true);
      assert.deepEqual([...framePart.data.subarray(0, 3)], [0xff, 0xd8, 0xff]);
      assert.ok(framePart.data.byteLength <= 4 * 1024 * 1024);
    } else {
      t.diagnostic("本机没有可用 ffmpeg，跳过原生视频帧断言");
    }
    await h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("媒体引用：服务 offerMedia/describeMedia/releaseMedia、可信 session.id 读取、应用设置后旧引用全部失效", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-media-service-"));
  try {
    const h = makeCtx({
      configs: { "config.json": { ...DEFAULTS, workspaceRoot: dir, readUseMainModel: true } },
      multimodal: true,
    });
    await apply(h.ctx);
    const service = h.services.get("omni");
    const bytes = Buffer.from("来自来源插件的文本");
    const offered = await service.offerMedia({
      sessionId: "sess-1",
      base64: bytes.toString("base64"),
      mime: "text/plain",
      filename: "from-source.txt",
    });
    assert.match(offered.mediaRef, /^omni_[a-f0-9]{48}$/);
    assert.deepEqual(offered.info, { mime: "text/plain", bytes: bytes.length, filename: "from-source.txt" });
    assert.equal(JSON.stringify(await service.mediaStatus()).includes(offered.mediaRef), false);
    assert.equal((await service.mediaStatus()).items, 1);
    assert.equal((await service.mediaStatus()).bytes, bytes.length);
    assert.deepEqual(await service.describeMedia({ sessionId: "sess-1", mediaRef: offered.mediaRef }), offered);
    await assert.rejects(() => service.describeMedia({ sessionId: "sess-2", mediaRef: offered.mediaRef }), /媒体引用无效/);

    // 服务 read：支持 input.sessionId 或 options.sessionId
    let result = await service.read({ mediaRef: offered.mediaRef, sessionId: "sess-1" });
    assert.equal(result.kind, "text");
    assert.equal(result.text, "来自来源插件的文本");
    assert.equal(result.filename, "from-source.txt");
    result = await service.read({ mediaRef: offered.mediaRef }, { sessionId: "sess-1" });
    assert.equal(result.text, "来自来源插件的文本");
    await assert.rejects(() => service.read({ mediaRef: offered.mediaRef }), /需要可信会话 ID/);

    const tool = h.tools.get("omni_read");
    // 工具必须使用宿主传入的 session.id，不信任模型提供的 sessionId
    let denied = await tool.run({ mediaRef: offered.mediaRef });
    assert.equal(denied.receipt.outcome, "failed");
    assert.match(parseNativeError(denied), /需要可信会话 ID/);
    denied = await tool.run({ mediaRef: offered.mediaRef, sessionId: "sess-1" });
    assert.equal(denied.receipt.outcome, "failed");
    assert.match(parseNativeError(denied), /需要可信会话 ID/);
    denied = await tool.run({ mediaRef: offered.mediaRef }, { id: "sess-2" });
    assert.match(parseNativeError(denied), /媒体引用无效/);
    denied = await tool.run({ mediaRef: offered.mediaRef, path: "x.txt" }, { id: "sess-1" });
    assert.match(parseNativeError(denied), /不能与 path \/ url \/ base64 同时使用/);

    // 正确会话：文本资料
    const ok = await tool.run({ mediaRef: offered.mediaRef }, { id: "sess-1" });
    assert.equal(ok.receipt.outcome, "ok");
    assert.equal(ok.content.length, 1);
    assert.match(ok.content[0].text, /来自来源插件的文本/);
    const split = ok.content[0].text.indexOf("\n\n--- 文件内容");
    const meta = JSON.parse(ok.content[0].text.slice(0, split));
    assert.equal(meta.kind, "text");
    assert.equal(meta.filename, "from-source.txt");

    // 图片引用：走原生图片块
    const png = Buffer.concat([PNG, Buffer.from("-media")]);
    const imgOffer = await service.offerMedia({ sessionId: "sess-1", base64: png.toString("base64"), mime: "image/png" });
    const imgRes = await tool.run({ mediaRef: imgOffer.mediaRef, prompt: "看图" }, { id: "sess-1" });
    assert.equal(imgRes.receipt.outcome, "ok");
    assert.equal(imgRes.content.length, 2);
    assert.equal(imgRes.content[1].type, "image");
    assert.equal(imgRes.content[1].mimeType, "image/png");
    assert.deepEqual(Buffer.from(imgRes.content[1].data), png);

    // release 立即失效
    const released = await service.releaseMedia({ sessionId: "sess-1", mediaRef: offered.mediaRef });
    assert.equal(released.released, true);
    await assert.rejects(() => service.describeMedia({ sessionId: "sess-1", mediaRef: offered.mediaRef }), /媒体引用无效/);
    denied = await tool.run({ mediaRef: offered.mediaRef }, { id: "sess-1" });
    assert.equal(denied.receipt.outcome, "failed");
    assert.match(parseNativeError(denied), /媒体引用无效/);
    await assert.rejects(() => service.releaseMedia({ sessionId: "sess-1", mediaRef: offered.mediaRef }), /媒体引用无效/);

    // 应用新设置：清空全部旧引用（包括仍在的图片引用），新引用按新 TTL 生效
    const saved = await callHandler(h.apis.get("/plugins/omni/api/config"), { mediaTtlSeconds: 900 });
    assert.equal(saved.status, 200);
    assert.equal(saved.json().applied, true);
    await assert.rejects(() => service.describeMedia({ sessionId: "sess-1", mediaRef: imgOffer.mediaRef }), /媒体引用无效/);
    // 应用后工具已重新注册；用新作用域的工具读取旧引用应报媒体引用无效
    const freshTool = h.tools.get("omni_read");
    assert.notEqual(freshTool, tool);
    denied = await freshTool.run({ mediaRef: imgOffer.mediaRef }, { id: "sess-1" });
    assert.equal(denied.receipt.outcome, "failed");
    assert.match(parseNativeError(denied), /媒体引用无效/);
    assert.equal((await service.mediaStatus()).items, 0);

    const fresh = await service.offerMedia({ sessionId: "sess-2", base64: bytes.toString("base64"), mime: "text/plain" });
    const ttlSeconds = (new Date(fresh.expiresAt).getTime() - Date.now()) / 1000;
    assert.ok(ttlSeconds > 890 && ttlSeconds <= 900, `TTL 应约为 900 秒，实际 ${ttlSeconds}`);
    assert.equal((await service.mediaStatus()).ttlSeconds, 900);
    assert.equal((await service.mediaStatus()).items, 1);
    await service.releaseMedia({ sessionId: "sess-2", mediaRef: fresh.mediaRef });
    assert.equal((await service.mediaStatus()).items, 0);
    await h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("保存并应用：revision 冲突、串行保存不丢字段、apply:false 后查询/重试应用、广播时机", async () => {
  const h = makeCtx({ configs: { "config.json": { ...DEFAULTS } } });
  await apply(h.ctx);
  const api = h.apis.get("/plugins/omni/api/config");
  const applyApi = h.apis.get("/plugins/omni/api/apply");
  const events: any[] = [];
  h.ctx.on("plugin:omni:settings-changed", (payload: any) => events.push(payload));
  const status0 = await callHandler(h.apis.get("/plugins/omni/api/status"));
  const rev0 = status0.json().meta.revision;
  assert.match(rev0, /^[a-f0-9]{64}$/);
  assert.equal(status0.json().meta.appliedRevision, rev0);
  assert.equal(status0.json().meta.pendingReload, false);
  assert.equal(status0.json().meta.applyError, null);
  assert.equal(events.length, 0);

  // 正常保存并立即应用
  let res = await callHandler(api, { writeEnabled: false, revision: rev0, apply: true });
  assert.equal(res.status, 200);
  let body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.saved, true);
  assert.equal(body.applied, true);
  assert.equal(body.reloadRequired, false);
  const rev1 = body.revision;
  assert.notEqual(rev1, rev0);
  assert.equal(body.meta.revision, rev1);
  assert.equal(body.meta.appliedRevision, rev1);
  assert.equal(body.meta.pendingReload, false);
  assert.equal(h.tools.has("omni_shell_exec"), false);
  assert.equal(h.configs.get("config.json").writeEnabled, false);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { features: { listen: true, speak: true, read: true, write: false } });

  // 旧 revision 冲突：不保存、不应用、不广播
  res = await callHandler(api, { writeEnabled: true, revision: rev0 });
  assert.equal(res.status, 400);
  body = res.json();
  assert.equal(body.ok, false);
  assert.equal(body.saved, false);
  assert.equal(body.applied, false);
  assert.equal(body.code, "conflict");
  assert.equal(body.revision, rev1);
  assert.equal(body.meta.revision, rev1);
  assert.equal(h.configs.get("config.json").writeEnabled, false);
  assert.equal(h.tools.has("omni_shell_exec"), false);
  assert.equal(events.length, 1);

  // 串行保存：并发请求（不带 revision，保持旧 API 兼容）按顺序合并，不丢字段
  const [r1, r2] = await Promise.all([
    callHandler(api, { ttsVoice: "voice-a" }),
    callHandler(api, { ttsMaxChars: 333 }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const saved = h.configs.get("config.json");
  assert.equal(saved.ttsVoice, "voice-a");
  assert.equal(saved.ttsMaxChars, 333);
  assert.notEqual(r1.json().revision, r2.json().revision);
  const rev2 = r2.json().revision;
  assert.equal(events.length, 3, "两次并发保存各自应用并广播");

  // apply:false：只保存不生效；运行中的工具仍使用旧设置，可查询待应用状态
  res = await callHandler(api, { readUseMainModel: false, apply: false, revision: rev2 });
  assert.equal(res.status, 200);
  body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.saved, true);
  assert.equal(body.applied, false);
  assert.equal(body.reloadRequired, true);
  const rev3 = body.revision;
  assert.notEqual(rev3, rev2);
  assert.equal(body.meta.revision, rev3);
  assert.equal(body.meta.appliedRevision, rev2);
  assert.equal(body.meta.pendingReload, true);
  assert.equal(body.meta.applyError, null);
  assert.equal(body.config.readUseMainModel, false);
  assert.equal((await h.tools.get("omni_status").run({})).read.useMainModel, true, "未应用时运行中的设置仍是旧值");
  assert.equal(h.configs.get("config.json").readUseMainModel, false);
  assert.equal(events.length, 3, "apply:false 不广播");

  // 重试应用：旧 revision 冲突；正确 revision 成功并广播，重复应用幂等
  res = await callHandler(applyApi, { revision: rev2 });
  assert.equal(res.status, 400);
  assert.equal(res.json().code, "conflict");
  assert.equal(res.json().saved, false);
  res = await callHandler(applyApi, { revision: rev3 });
  assert.equal(res.status, 200);
  body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.saved, true);
  assert.equal(body.applied, true);
  assert.equal(body.reloadRequired, false);
  assert.equal(body.meta.pendingReload, false);
  assert.equal(body.meta.appliedRevision, rev3);
  assert.equal((await h.tools.get("omni_status").run({})).read.useMainModel, false);
  assert.equal(events.length, 4);
  res = await callHandler(applyApi, { revision: rev3 });
  assert.equal(res.status, 200);
  assert.equal(res.json().applied, true);
  assert.equal(events.length, 4, "已应用且无错误时重试幂等，不重复广播");
  await h.dispose();
});

test("应用失败：保留已保存配置与重试入口、撤销全部工具入口，修复后重试应用成功", async () => {
  let h!: ReturnType<typeof makeCtx>;
  let failNext = false;
  const registerCalls: string[] = [];
  h = makeCtx({
    configs: { "config.json": { ...DEFAULTS, readUseMainModel: true } },
    multimodal: (tool: any) => {
      if (failNext) {
        failNext = false;
        throw new Error("模拟原生多模态注册失败");
      }
      if (h.tools.has(tool.name)) throw new Error("工具已注册：" + tool.name);
      registerCalls.push(tool.name);
      h.tools.set(tool.name, tool);
      return () => { if (h.tools.get(tool.name) === tool) h.tools.delete(tool.name); };
    },
  });
  await apply(h.ctx);
  const api = h.apis.get("/plugins/omni/api/config");
  const applyApi = h.apis.get("/plugins/omni/api/apply");
  const events: any[] = [];
  h.ctx.on("plugin:omni:settings-changed", (payload: any) => events.push(payload));
  assert.equal(h.tools.size, 9);
  assert.equal(registerCalls.at(-1), "omni_read");
  const rev0 = (await callHandler(h.apis.get("/plugins/omni/api/status"))).json().meta.revision;

  failNext = true;
  let res = await callHandler(api, { readFocus: "auto", revision: rev0 });
  assert.equal(res.status, 400);
  let body = res.json();
  assert.equal(body.ok, false);
  assert.equal(body.saved, true);
  assert.equal(body.applied, false);
  assert.equal(body.reloadRequired, true);
  assert.equal(body.code, "apply_failed");
  assert.match(body.error, /模拟原生多模态注册失败/);
  const rev1 = body.revision;
  assert.notEqual(rev1, rev0);
  assert.equal(body.meta.revision, rev1);
  assert.equal(body.meta.appliedRevision, null);
  assert.equal(body.meta.pendingReload, true);
  assert.match(body.meta.applyError.error, /模拟原生多模态注册失败/);
  // 配置已落盘，但旧/半注册工具全部撤销，不留下半应用状态
  assert.equal(h.configs.get("config.json").readFocus, "auto");
  assert.equal(h.tools.size, 0);
  assert.equal(events.length, 0, "应用失败不广播");
  const failedStatus = await callHandler(h.apis.get("/plugins/omni/api/status"));
  assert.equal(failedStatus.json().meta.pendingReload, true);
  assert.equal(failedStatus.json().meta.appliedRevision, null);

  // 重试应用（修复后）
  res = await callHandler(applyApi, { revision: rev1 });
  assert.equal(res.status, 200);
  body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.saved, true);
  assert.equal(body.applied, true);
  assert.equal(body.reloadRequired, false);
  assert.equal(body.meta.pendingReload, false);
  assert.equal(body.meta.appliedRevision, rev1);
  assert.equal(body.meta.applyError, null);
  assert.equal(h.tools.size, 9);
  const statusTool = h.tools.get("omni_status");
  assert.equal(statusTool !== undefined, true);
  const status = await statusTool.run({});
  assert.equal(status.read.focus, "auto");
  assert.equal(status.read.toolMode, "native");
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { features: { listen: true, speak: true, read: true, write: true } });
  await h.dispose();
});

test("应用设置：撤销旧工具入口、取消在途调用并等待结束后才完成保存", async () => {
  let markReceived!: () => void;
  const received = new Promise<void>((resolve) => { markReceived = resolve; });
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      markReceived();
      // 故意不响应，等待插件取消在途请求
    });
    void res;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const h = makeCtx({
    configs: {
      "config.json": { ...DEFAULTS, ttsBaseUrl: `http://127.0.0.1:${port}`, ttsTimeoutMs: 60000 },
    },
  });
  await apply(h.ctx);
  const oldTool = h.tools.get("omni_speak");
  const pendingCall = oldTool.run({ text: "慢请求" });
  await received;

  const savePromise = callHandler(h.apis.get("/plugins/omni/api/config"), { ttsMaxChars: 201 });
  const callResult = await pendingCall;
  assert.equal(callResult.status, "error");
  assert.match(callResult.error, /已取消或设置已更新/);

  const saveResult = await savePromise;
  assert.equal(saveResult.status, 200);
  assert.equal(saveResult.json().applied, true);
  assert.equal(saveResult.json().reloadRequired, false);
  assert.equal(h.configs.get("config.json").ttsMaxChars, 201);

  // 应用完成后，旧定义直接再调用仍会被取消，不会发起新请求
  const stale = await oldTool.run({ text: "再试" });
  assert.equal(stale.status, "error");
  assert.match(stale.error, /已取消或设置已更新/);

  await h.dispose();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
