/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { DEFAULTS, sanitize, type Settings } from "../src/config.ts";
import {
  analyzeVideo,
  callReadModel,
  extractPdfText,
  guessReadKind,
  loadReadSource,
  parseFfmpegDuration,
  readMedia,
  sniffImageMime,
  type ReadOptions,
} from "../src/read.ts";
import { fakeResponse, wavBytes } from "./helpers.ts";

function settingsOf(patch: Partial<Settings> = {}, workspaceRoot = ""): Settings {
  return sanitize({ ...patch, workspaceRoot });
}

function pdfWith(streamBytes: Buffer, compress = false, extraDict = ""): Buffer {
  const data = compress ? deflateSync(streamBytes) : streamBytes;
  const dict = `<< /Length ${data.length}${compress ? " /Filter /FlateDecode" : ""}${extraDict} >>`;
  const head = Buffer.from(`%PDF-1.4\n1 0 obj\n${dict}\nstream\n`, "latin1");
  const tail = Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1");
  return Buffer.concat([head, data, tail]);
}

test("sniffImageMime：按魔数识别 PNG/JPEG/GIF/WebP/BMP，并回退扩展名", () => {
  assert.equal(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png");
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniffImageMime(Buffer.from("GIF89a", "latin1")), "image/gif");
  assert.equal(sniffImageMime(Buffer.from("RIFF1234WEBP", "latin1")), "image/webp");
  assert.equal(sniffImageMime(Buffer.from("BM1234", "latin1")), "image/bmp");
  assert.equal(sniffImageMime(Buffer.from("xxxx"), "cat.webp"), "image/webp");
  assert.equal(sniffImageMime(Buffer.from("xxxx"), "cat.txt"), null);
});

test("guessReadKind：按魔数和扩展名判断 pdf/image/video/text", () => {
  assert.equal(guessReadKind("a.bin", Buffer.from("%PDF-1.7")), "pdf");
  assert.equal(guessReadKind("a.png", Buffer.from("x")), "image");
  assert.equal(guessReadKind("a.mp4", Buffer.from("x")), "video");
  assert.equal(guessReadKind("a.bin", Buffer.from("\x00\x00\x00\x18ftypmp42", "latin1")), "video");
  assert.equal(guessReadKind("a.mkv", Buffer.from("\x1a\x45\xdf\xa3", "latin1")), "video");
  assert.equal(guessReadKind("a.md", Buffer.from("# 标题")), "text");
  assert.equal(guessReadKind("a.unknownext", Buffer.from("hello")), "text");
});

test("extractPdfText：提取未压缩内容流中的 Tj 文本", () => {
  const pdf = pdfWith(Buffer.from("BT /F1 12 Tf 72 720 Td (Hello World) Tj 0 -14 Td (Second line) Tj ET", "latin1"));
  const text = extractPdfText(new Uint8Array(pdf));
  assert.match(text, /Hello World/);
  assert.match(text, /Second line/);
});

test("extractPdfText：支持 FlateDecode 压缩流与十六进制 UTF-16BE 中文", () => {
  const content = Buffer.concat([
    Buffer.from("BT /F1 12 Tf (", "latin1"),
    Buffer.from([0xfe, 0xff, 0x4f, 0x60, 0x59, 0x7d]),
    Buffer.from(") Tj ET", "latin1"),
  ]);
  const text = extractPdfText(new Uint8Array(pdfWith(content, true)));
  assert.match(text, /你好/);
});

test("extractPdfText：TJ 数组、转义字符与空 PDF", () => {
  const pdf = pdfWith(Buffer.from("BT [(Hello) -250 (World)] TJ (a\\(b\\)c\\n) Tj ET", "latin1"));
  const text = extractPdfText(new Uint8Array(pdf));
  assert.match(text, /HelloWorld/);
  assert.match(text, /a\(b\)c/);
  assert.equal(extractPdfText(new Uint8Array(Buffer.from("%PDF-1.4\nno streams"))), "");
});

test("callReadModel：POST /v1/chat/completions，解析 string / 数组 content / output_text", async () => {
  const calls: Array<{ url: string; init: any }> = [];
  const settings = settingsOf({ readBaseUrl: "https://llm.example.com/", readApiKey: "rk", readModel: "vision-1" });
  const text = await callReadModel(settings, [{ role: "user", content: "你好" }], {
    fetch: async (url: string, init: any) => {
      calls.push({ url, init });
      return fakeResponse({ status: 200, json: { choices: [{ message: { content: " 回答 " } }] } });
    },
  });
  assert.equal(text, "回答");
  assert.equal(calls[0].url, "https://llm.example.com/v1/chat/completions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer rk");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, "vision-1");
  assert.equal(body.stream, false);
  assert.deepEqual(body.messages, [{ role: "user", content: "你好" }]);

  const arrayText = await callReadModel(settings, [], {
    fetch: async () => fakeResponse({ status: 200, json: { choices: [{ message: { content: [{ type: "text", text: "A" }, { type: "text", text: "B" }] } }] } }),
  });
  assert.equal(arrayText, "AB");

  const alt = await callReadModel(settings, [], {
    fetch: async () => fakeResponse({ status: 200, json: { output_text: "alt" } }),
  });
  assert.equal(alt, "alt");
});

test("callReadModel：未配置、HTTP 错误、无文本内容", async () => {
  await assert.rejects(() => callReadModel(settingsOf({ readBaseUrl: "" }), []), /未配置读模型/);
  await assert.rejects(
    () => callReadModel(settingsOf({ readBaseUrl: "https://x.test", readModel: "m" }), [], {
      fetch: async () => fakeResponse({ status: 401, json: { error: { message: "bad key" } } }),
    }),
    /HTTP 401.*bad key/,
  );
  await assert.rejects(
    () => callReadModel(settingsOf({ readBaseUrl: "https://x.test", readModel: "m" }), [], {
      fetch: async () => fakeResponse({ status: 200, json: { choices: [] } }),
    }),
    /没有文本内容/,
  );
});

test("readMedia：文本文件无 prompt 直接返回，支持截断", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-read-"));
  try {
    await writeFile(join(dir, "note.txt"), "第一行\n第二行 hello", "utf8");
    const settings = settingsOf({ readMaxChars: 500 }, dir);
    const options: ReadOptions = { workspaceRoot: dir };
    const full = await readMedia({ path: "note.txt" }, settings, options);
    assert.equal(full.kind, "text");
    assert.equal(full.filename, "note.txt");
    assert.equal(full.text, "第一行\n第二行 hello");
    assert.equal(full.truncated, false);

    const short = { ...settings, readMaxChars: 3 };
    const clipped = await readMedia({ path: join(dir, "note.txt") }, short, options);
    assert.equal(clipped.text, "第一行");
    assert.equal(clipped.truncated, true);
    assert.equal(clipped.chars, "第一行\n第二行 hello".length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readMedia：文本传 prompt 交给读模型并带上原文", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-read-"));
  try {
    await writeFile(join(dir, "note.md"), "今天天气晴朗。", "utf8");
    const settings = settingsOf({ readBaseUrl: "https://llm.example.com", readModel: "m" }, dir);
    let sent: any;
    const result = await readMedia({ path: "note.md", prompt: "总结一下" }, settings, {
      workspaceRoot: dir,
      fetch: async (_url: string, init: any) => {
        sent = JSON.parse(init.body);
        return fakeResponse({ status: 200, json: { choices: [{ message: { content: "晴朗" } }] } });
      },
    });
    assert.equal(result.kind, "text");
    assert.equal(result.text, "晴朗");
    const content = sent.messages[0].content as string;
    assert.match(content, /总结一下/);
    assert.match(content, /今天天气晴朗/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readMedia：PDF 自动识别并提取文本；传 prompt 时发给读模型", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-read-"));
  try {
    const pdf = pdfWith(Buffer.from("BT (PDF content about cats) Tj ET", "latin1"), true);
    await writeFile(join(dir, "doc.pdf"), pdf);
    const settings = settingsOf({ readBaseUrl: "https://llm.example.com", readModel: "m" }, dir);
    const plain = await readMedia({ path: "doc.pdf" }, settings, { workspaceRoot: dir });
    assert.equal(plain.kind, "pdf");
    assert.match(plain.text, /PDF content about cats/);
    assert.equal(plain.chars, plain.text.length);

    let sent: any;
    const asked = await readMedia({ path: "doc.pdf", prompt: "这在讲什么？" }, settings, {
      workspaceRoot: dir,
      fetch: async (_url: string, init: any) => {
        sent = JSON.parse(init.body);
        return fakeResponse({ status: 200, json: { choices: [{ message: { content: "关于猫" } }] } });
      },
    });
    assert.equal(asked.text, "关于猫");
    assert.match(sent.messages[0].content, /PDF content about cats/);

    await writeFile(join(dir, "scan.pdf"), "%PDF-1.4\n(no text stream here)");
    await assert.rejects(() => readMedia({ path: "scan.pdf" }, settings, { workspaceRoot: dir }), /没有提取到文本/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readMedia：图片走多模态模型，请求体带 data URL 与问题", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-read-"));
  try {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake-png-body")]);
    await writeFile(join(dir, "cat.png"), png);
    const settings = settingsOf({ readBaseUrl: "https://llm.example.com", readModel: "vision-1", readApiKey: "k" }, dir);
    let sent: any;
    const result = await readMedia({ path: "cat.png", prompt: "图里是什么？" }, settings, {
      workspaceRoot: dir,
      fetch: async (url: string, init: any) => {
        assert.equal(url, "https://llm.example.com/v1/chat/completions");
        sent = JSON.parse(init.body);
        return fakeResponse({ status: 200, json: { choices: [{ message: { content: "一只猫" } }] } });
      },
    });
    assert.equal(result.kind, "image");
    assert.equal(result.text, "一只猫");
    const parts = sent.messages[0].content;
    assert.equal(parts[0].type, "text");
    assert.equal(parts[0].text, "图里是什么？");
    assert.equal(parts[1].type, "image_url");
    assert.equal(parts[1].image_url.url, `data:image/png;base64,${png.toString("base64")}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readMedia：base64 data URL、类型覆盖与空/超限校验", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-read-"));
  try {
    const settings = settingsOf({ readBaseUrl: "https://llm.example.com", readModel: "m", readMaxBytes: 64, readMaxInlineBytes: 1024 * 1024 }, dir);
    const text = await readMedia({ base64: "data:text/plain;base64," + Buffer.from("hello base64").toString("base64"), kind: "text" }, settings, { workspaceRoot: dir });
    assert.equal(text.text, "hello base64");

    await assert.rejects(
      () => readMedia({ base64: Buffer.alloc(1025, 0x41).toString("base64"), kind: "text" }, settings, { workspaceRoot: dir }),
      /超过读取上限 1024/,
    );
    await assert.rejects(() => readMedia({ base64: "" }, settings, { workspaceRoot: dir }), /缺少 path、url 或 base64/);
    await assert.rejects(() => readMedia({ path: "missing.txt" }, settings, { workspaceRoot: dir }), /读取文件失败/);
    await assert.rejects(
      () => readMedia({ base64: Buffer.from([1, 2, 0, 3]).toString("base64"), kind: "text" }, settings, { workspaceRoot: dir }),
      /二进制文件/,
    );
    await assert.rejects(
      () => readMedia(
        { base64: Buffer.from([0xff, 0xd8, 0xff, 1]).toString("base64"), kind: "image" },
        { ...settings, readBaseUrl: "https://x.test", readModel: "m", readMaxInlineBytes: 2 },
        { workspaceRoot: dir },
      ),
      /超过内联上限/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadReadSource：仅允许 http/https URL，检查下载大小与 HTTP 错误", async () => {
  const base = { workspaceRoot: ".", maxBytes: 1024 };
  await assert.rejects(() => loadReadSource({ url: "file:///etc/passwd" }, base), /只支持 http\/https/);
  await assert.rejects(
    () => loadReadSource({ url: "https://x.test/a.png" }, { ...base, fetch: async () => fakeResponse({ status: 404 }) }),
    /下载失败：HTTP 404/,
  );
  await assert.rejects(
    () => loadReadSource({ url: "https://x.test/a.png" }, { ...base, maxBytes: 3, fetch: async () => fakeResponse({ status: 200, bytes: new Uint8Array([1, 2, 3, 4]) }) }),
    /超过读取上限/,
  );
  const ok = await loadReadSource({ url: "https://x.test/dir/%E5%9B%BE.png?x=1" }, {
    ...base,
    fetch: async () => fakeResponse({ status: 200, bytes: new Uint8Array([1, 2, 3]), headers: { "content-type": "image/png" } }),
  });
  assert.equal(ok.filename, "图.png");
  assert.equal(ok.bytes.length, 3);
});

test("parseFfmpegDuration：解析 Duration 行", () => {
  assert.equal(parseFfmpegDuration("Input #0, mov\n  Duration: 00:00:05.50, start: 0.0"), 5.5);
  assert.equal(parseFfmpegDuration("  Duration: 01:02:03.25, bitrate"), 3723.25);
  assert.equal(parseFfmpegDuration("no duration"), null);
});

test("analyzeVideo：ffmpeg 不存在时给出明确错误", async () => {
  const settings = settingsOf({ ffmpegPath: "definitely-not-a-real-ffmpeg-binary-xyz" });
  await assert.rejects(
    () => analyzeVideo({ bytes: new Uint8Array([0, 0, 0, 1]), filename: "v.mp4" }, settings, "", { workspaceRoot: "." }),
    /读取视频信息失败/,
  );
});

function findFfmpeg(): string | null {
  const candidates = [
    process.env.FFMPEG_PATH,
    "D:\\ffmpeg-7.1.1\\bin\\ffmpeg.exe",
    "ffmpeg",
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    if (candidate !== "ffmpeg" && !existsSync(candidate)) continue;
    const result = spawnSync(candidate, ["-version"], { stdio: "ignore", windowsHide: true });
    if (result.status === 0) return candidate;
  }
  return null;
}

test("analyzeVideo：真实 ffmpeg 抽帧 + 音频转写 + 模型总结（有 ffmpeg 时运行）", async (t) => {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) {
    t.skip("本机没有可用 ffmpeg，跳过真实视频测试");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "omni-video-"));
  try {
    const videoPath = join(dir, "sample.mp4");
    const made = spawnSync(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=1.2:size=160x120:rate=10",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2",
      "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", videoPath,
    ], { windowsHide: true });
    if (made.status !== 0 || !existsSync(videoPath)) {
      t.skip("ffmpeg 无法生成本地测试视频");

      return;
    }
    const settings = settingsOf({
      ffmpegPath: ffmpeg,
      listenEnabled: true,
      asrBaseUrl: "https://asr.example.com",
      asrApiKey: "ak",
      readBaseUrl: "https://llm.example.com",
      readModel: "vision-1",
      readMaxFrames: 3,
      readMaxInlineBytes: 12 * 1024 * 1024,
    }, dir);
    let modelBody: any;
    let asrCalled = false;
    const result = await readMedia({ path: "sample.mp4", prompt: "描述视频" }, settings, {
      workspaceRoot: dir,
      fetch: async (url: string, init: any) => {
        if (url.endsWith("/v1/audio/transcriptions")) {
          asrCalled = true;
          assert.equal(init.body instanceof FormData, true);
          return fakeResponse({ status: 200, json: { text: "背景是测试音" } });
        }
        if (url.endsWith("/v1/chat/completions")) {
          modelBody = JSON.parse(init.body);
          return fakeResponse({ status: 200, json: { choices: [{ message: { content: "彩条测试画面" } }] } });
        }
        throw new Error("unexpected url " + url);
      },
    });
    assert.equal(result.kind, "video");
    assert.equal(result.text, "彩条测试画面");
    assert.equal(result.transcript, "背景是测试音");
    assert.ok((result.frames ?? 0) >= 2 && (result.frames ?? 0) <= 3, `智能选帧数应在 2–3，实际 ${result.frames}`);
    assert.ok((result.durationSeconds ?? 0) >= 1);
    assert.equal(asrCalled, true);
    assert.equal(result.detail, "overview");
    assert.equal(result.layout, "frames");
    assert.ok(result.coverage && result.coverage.timelineComplete === false);
    assert.equal(result.coverage?.audioIncluded, false);
    const parts = modelBody.messages[0].content;
    assert.equal(parts[0].type, "text");
    assert.match(parts[0].text, /描述视频/);
    assert.match(parts[0].text, /背景是测试音/);
    const images = parts.filter((part: any) => part.type === "image_url");
    assert.equal(images.length, result.frames);
    assert.ok(images.every((part: any) => part.image_url.url.startsWith("data:image/jpeg;base64,")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readMedia：未配置读模型且 ASR 禁用时读视频报错", async () => {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) return;
  const dir = await mkdtemp(join(tmpdir(), "omni-video-"));
  try {
    const videoPath = join(dir, "sample.mp4");
    const made = spawnSync(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=0.6:size=64x64:rate=5",
      "-pix_fmt", "yuv420p", videoPath,
    ], { windowsHide: true });
    if (made.status !== 0) return;
    const settings = settingsOf({ ffmpegPath: ffmpeg, listenEnabled: false, readBaseUrl: "", readMaxFrames: 2 }, dir);
    await assert.rejects(() => readMedia({ path: "sample.mp4" }, settings, { workspaceRoot: dir }), /未配置读模型/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// 确保导出仍可用（供其它模块使用）
void DEFAULTS;
void wavBytes;
