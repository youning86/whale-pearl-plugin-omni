/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  extractVideoVisuals,
  gridDifference,
  jpegSize,
  resolveVideoRange,
  selectFrameSamples,
  suggestFocus,
  validateCrop,
} from "../src/video.ts";

const GRID_W = 64;
const GRID_H = 36;
const GRID_BYTES = GRID_W * GRID_H * 3;

function gridOf(value: number): Uint8Array {
  return new Uint8Array(GRID_BYTES).fill(value);
}

function paintBlock(grid: Uint8Array, x0: number, x1: number, y0: number, y1: number, value: number): void {
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const at = (y * GRID_W + x) * 3;
      grid[at] = value;
      grid[at + 1] = value;
      grid[at + 2] = value;
    }
  }
}

function fakeJpeg(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(24);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xc0;
  bytes.writeUInt16BE(17, 4);
  bytes[6] = 8;
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  return bytes;
}

function findFfmpeg(): string | null {
  const candidates = [process.env.FFMPEG_PATH, "D:\\ffmpeg-7.1.1\\bin\\ffmpeg.exe", "ffmpeg"].filter(Boolean) as string[];
  for (const candidate of candidates) {
    if (candidate !== "ffmpeg" && !existsSync(candidate)) continue;
    const result = spawnSync(candidate, ["-version"], { stdio: "ignore", windowsHide: true });
    if (result.status === 0) return candidate;
  }
  return null;
}

test("validateCrop：接受 0–1 比例区域，拒绝越界/缺失/非数字字段", () => {
  assert.equal(validateCrop(undefined), undefined);
  assert.equal(validateCrop(null), undefined);
  const crop = { x: 0.25, y: 0.1, width: 0.5, height: 0.75 };
  assert.deepEqual(validateCrop(crop), crop);
  assert.deepEqual(validateCrop({ x: 0, y: 0, width: 1, height: 1 }), { x: 0, y: 0, width: 1, height: 1 });
  for (const bad of [
    "x", [], {}, { x: 0, y: 0, width: 0, height: 1 }, { x: -0.1, y: 0, width: 0.5, height: 0.5 },
    { x: 0.8, y: 0, width: 0.5, height: 0.5 }, { x: 0, y: 0.9, width: 0.5, height: 0.5 },
    { x: NaN, y: 0, width: 0.5, height: 0.5 }, { x: "0", y: 0, width: 0.5, height: 0.5 },
    { x: 0, y: 0, width: 1.2, height: 0.5 },
  ]) {
    assert.throws(() => validateCrop(bad), /crop/, JSON.stringify(bad));
  }
});

test("resolveVideoRange：默认 30 秒、单段上限 60 秒、续看、atSeconds 单帧与错误边界", () => {
  assert.deepEqual(resolveVideoRange({}, 100), { fromSeconds: 0, toSeconds: 30 });
  assert.deepEqual(resolveVideoRange({}, 5.2), { fromSeconds: 0, toSeconds: 5.2 });
  assert.deepEqual(resolveVideoRange({ fromSeconds: 40 }, 100), { fromSeconds: 40, toSeconds: 70 });
  assert.deepEqual(resolveVideoRange({ fromSeconds: 90 }, 100), { fromSeconds: 90, toSeconds: 100 });
  assert.deepEqual(resolveVideoRange({ fromSeconds: 40, toSeconds: 100 }, 100), { fromSeconds: 40, toSeconds: 100 });
  assert.deepEqual(resolveVideoRange({ fromSeconds: 10, toSeconds: 100 }, 100), { fromSeconds: 10, toSeconds: 70 });
  assert.deepEqual(resolveVideoRange({ toSeconds: 100 }, 100), { fromSeconds: 0, toSeconds: 60 });
  assert.deepEqual(resolveVideoRange({ fromSeconds: 10, toSeconds: 20 }, 100), { fromSeconds: 10, toSeconds: 20 });
  assert.deepEqual(resolveVideoRange({ fromSeconds: 10, toSeconds: 500 }, 100), { fromSeconds: 10, toSeconds: 70 });
  assert.deepEqual(resolveVideoRange({ fromSeconds: 1.23456, toSeconds: 2.34567 }, 10), { fromSeconds: 1.235, toSeconds: 2.346 });
  assert.deepEqual(resolveVideoRange({ atSeconds: 2.5 }, 10), { fromSeconds: 2.5, toSeconds: 2.5, atSeconds: 2.5 });
  assert.deepEqual(resolveVideoRange({ fromSeconds: 0, atSeconds: undefined }, 10), { fromSeconds: 0, toSeconds: 10 });
  assert.deepEqual(resolveVideoRange({ fromSeconds: null, toSeconds: null }, 10), { fromSeconds: 0, toSeconds: 10 });

  assert.throws(() => resolveVideoRange({ atSeconds: 10 }, 10), /atSeconds 超出/);
  assert.throws(() => resolveVideoRange({ atSeconds: -0.1 }, 10), /atSeconds 超出/);
  assert.throws(() => resolveVideoRange({ atSeconds: "1" }, 10), /atSeconds 必须是数字/);
  assert.throws(() => resolveVideoRange({ atSeconds: 1, fromSeconds: 0 }, 10), /不能与 fromSeconds/);
  assert.throws(() => resolveVideoRange({ atSeconds: 1, toSeconds: 2 }, 10), /不能与 fromSeconds/);
  assert.throws(() => resolveVideoRange({ fromSeconds: -1 }, 10), /fromSeconds 必须是非负数字/);
  assert.throws(() => resolveVideoRange({ fromSeconds: 10 }, 10), /fromSeconds 超出/);
  assert.throws(() => resolveVideoRange({ fromSeconds: "1" }, 10), /fromSeconds 必须是非负数字/);
  assert.throws(() => resolveVideoRange({ toSeconds: 0 }, 10), /toSeconds 必须是正数/);
  assert.throws(() => resolveVideoRange({ toSeconds: 2, fromSeconds: 3 }, 10), /时间段无效/);
  assert.throws(() => resolveVideoRange({ toSeconds: NaN }, 10), /toSeconds 必须是正数/);
});

test("jpegSize：解析 SOF 宽高，非法/截断数据返回 null", () => {
  assert.deepEqual(jpegSize(fakeJpeg(1280, 720)), { width: 1280, height: 720 });
  assert.deepEqual(jpegSize(fakeJpeg(64, 36)), { width: 64, height: 36 });
  assert.equal(jpegSize(Buffer.from("not a jpeg")), null);
  assert.equal(jpegSize(Buffer.from([0xff, 0xd8, 0xff])), null);
  const truncated = fakeJpeg(640, 480).subarray(0, 8);
  assert.equal(jpegSize(truncated), null);
});

test("gridDifference：平均绝对差归一化到 0–1，长度不一致报错", () => {
  const a = gridOf(100);
  assert.equal(gridDifference(a, a), 0);
  assert.ok(Math.abs(gridDifference(a, gridOf(125)) - 25 / 255) < 1e-9);
  assert.ok(Math.abs(gridDifference(a, gridOf(0)) - 100 / 255) < 1e-9);
  assert.throws(() => gridDifference(new Uint8Array(3), new Uint8Array(6)), /采样网格无效/);
  assert.throws(() => gridDifference(new Uint8Array(0), new Uint8Array(0)), /采样网格无效/);
});

test("selectFrameSamples：场景切换、累计运动、8 秒兜底、首尾保留", () => {
  const cutResult = selectFrameSamples(
    [gridOf(100), gridOf(100), gridOf(100), gridOf(200), gridOf(200), gridOf(200)],
    [0, 0.5, 1, 1.5, 2, 2.5],
    8,
  );
  assert.deepEqual(cutResult.samples.map((s) => [s.atSeconds, s.reason]), [[0, "first"], [1.5, "cut"], [2.5, "last"]]);
  assert.equal(cutResult.omittedCandidates, 0);
  assert.ok(cutResult.samples.find((s) => s.reason === "cut")!.score >= 0.18);

  const motionResult = selectFrameSamples(
    [gridOf(100), gridOf(125), gridOf(150), gridOf(175), gridOf(200), gridOf(225)],
    [0, 0.5, 1, 1.5, 2, 2.5],
    8,
  );
  assert.deepEqual(motionResult.samples.map((s) => [s.atSeconds, s.reason]), [[0, "first"], [2.5, "motion"]]);

  const constant = Array.from({ length: 21 }, () => gridOf(90));
  const times = Array.from({ length: 21 }, (_, i) => i);
  const floorResult = selectFrameSamples(constant, times, 8);
  assert.deepEqual(floorResult.samples.map((s) => [s.atSeconds, s.reason]), [[0, "first"], [8, "floor"], [16, "floor"], [20, "last"]]);

  // 单帧 / 空输入
  assert.deepEqual(selectFrameSamples([gridOf(10)], [0], 8).samples.map((s) => [s.atSeconds, s.reason]), [[0, "first"]]);
  assert.deepEqual(selectFrameSamples([], [], 8), { samples: [], omittedCandidates: 0 });
  assert.throws(() => selectFrameSamples([gridOf(1)], [], 8), /采样参数无效/);
  assert.throws(() => selectFrameSamples([gridOf(1)], [0], 1), /采样参数无效/);
  assert.throws(() => selectFrameSamples([gridOf(1), gridOf(1)], [0, 0], 8), /采样参数无效/);
});

test("selectFrameSamples：候选过多时保留首尾并按时间分桶限流", () => {
  const grids = Array.from({ length: 21 }, (_, i) => gridOf(i % 2 === 0 ? 0 : 200));
  const times = Array.from({ length: 21 }, (_, i) => i);
  const limited = selectFrameSamples(grids, times, 4);
  assert.equal(limited.samples.length, 4);
  assert.equal(limited.samples[0].atSeconds, 0);
  assert.equal(limited.samples[0].reason, "first");
  assert.equal(limited.samples.at(-1)!.atSeconds, 20);
  assert.equal(limited.omittedCandidates, 17);
  for (let i = 1; i < limited.samples.length; i += 1) assert.ok(limited.samples[i].atSeconds > limited.samples[i - 1].atSeconds);
  const minimal = selectFrameSamples(grids, times, 2);
  assert.deepEqual(minimal.samples.map((s) => [s.atSeconds, s.reason]), [[0, "first"], [20, "cut"]]);
  assert.equal(minimal.omittedCandidates, 19);
});

test("suggestFocus：持续局部变化给出带余量的裁剪框与代表时刻；整体/零散/样本不足时不建议", () => {
  const grids: Uint8Array[] = [];
  const times: number[] = [];
  for (let i = 0; i < 9; i += 1) {
    const grid = gridOf(20);
    paintBlock(grid, 20, 30, 10, 18, Math.min(255, 40 + i * 25));
    grids.push(grid);
    times.push(i * 0.5);
  }
  const decision = suggestFocus(grids, times);
  assert.match(decision.reason, /持续局部变化/);
  assert.ok(decision.suggestion);
  // 方块 [20,30)×[10,18) 外扩一格网格：x=19/64 width=12/64，y=9/36 height=10/36
  assert.ok(Math.abs(decision.suggestion!.crop.x - 19 / 64) < 1e-9);
  assert.ok(Math.abs(decision.suggestion!.crop.y - 9 / 36) < 1e-9);
  assert.ok(Math.abs(decision.suggestion!.crop.width - 12 / 64) < 1e-9);
  assert.ok(Math.abs(decision.suggestion!.crop.height - 10 / 36) < 1e-9);
  assert.equal(decision.suggestion!.atSeconds, 4);
  const validated = validateCrop(decision.suggestion!.crop)!;
  assert.deepEqual(validated, decision.suggestion!.crop);

  // 整体场景切换（所有像素都变）不算局部变化
  const globalGrids = [gridOf(20), gridOf(80), gridOf(140), gridOf(200)];
  const globalDecision = suggestFocus(globalGrids, [0, 1, 2, 3]);
  assert.equal(globalDecision.suggestion, undefined);
  assert.match(globalDecision.reason, /保留全景/);

  // 单像素细小变化被过滤
  const tiny: Uint8Array[] = [gridOf(100), gridOf(100), gridOf(100)];
  tiny[1][0] = 160;
  tiny[2][0] = 220;
  const tinyDecision = suggestFocus(tiny, [0, 1, 2]);
  assert.equal(tinyDecision.suggestion, undefined);
  assert.match(tinyDecision.reason, /过于细小或零散|保留全景/);

  assert.match(suggestFocus([gridOf(1), gridOf(1)], [0, 1]).reason, /样本不足/);
  assert.throws(() => suggestFocus([new Uint8Array(3)], [0]), /Invalid focus grid/);
});

test("extractVideoVisuals（真实 ffmpeg）：智能选帧、拼图、时间分段、单帧裁剪、自动聚焦与预算", async (t) => {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) {
    t.skip("本机没有可用 ffmpeg，跳过真实视频画面准备测试");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "omni-visual-"));
  try {
    const video = join(dir, "sample.mp4");
    const made = spawnSync(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=2.4:size=800x600:rate=10",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", video,
    ], { windowsHide: true });
    if (made.status !== 0 || !existsSync(video)) {
      t.skip("ffmpeg 无法生成本地测试视频");
      return;
    }

    const duration = 2.4;
    // 默认：概览多帧独立输出，首尾保留，覆盖信息完整；无效 sampleFps 回退默认 2
    const basic = await extractVideoVisuals(ffmpeg, video, duration, { maxFrames: 4, sampleFps: 254 as any });
    assert.equal(basic.detail, "overview");
    assert.equal(basic.layout, "frames");
    assert.ok(basic.frames.length >= 2 && basic.frames.length <= 4);
    assert.equal(basic.images.length, basic.frames.length);
    assert.equal(basic.frames[0].atSeconds, 0);
    assert.equal(basic.frames[0].reason, "first");
    assert.ok(basic.frames.at(-1)!.atSeconds! > 0 && basic.frames.at(-1)!.atSeconds! <= duration);
    assert.equal(basic.coverage.timelineComplete, false);
    assert.equal(basic.coverage.audioIncluded, false);
    assert.equal(basic.coverage.sampled, true);
    assert.equal(basic.coverage.sampleIntervalSeconds, 0.5);
    assert.equal(basic.coverage.fromSeconds, 0);
    assert.equal(basic.coverage.toSeconds, duration);
    assert.equal(basic.coverage.nextFromSeconds, null);
    assert.deepEqual(basic.coverage.selectedTimes, basic.frames.map((f) => f.atSeconds));
    assert.ok(basic.frames.every((f, i) => f.index === i && f.role === "overview" && f.atSeconds! >= 0 && f.atSeconds! <= duration));
    for (const image of basic.images) {
      assert.equal(image.mime, "image/jpeg");
      assert.ok(image.bytes > 0 && image.bytes <= 4 * 1024 * 1024);
      const bytes = Buffer.from(image.base64, "base64");
      assert.equal(bytes.length, image.bytes);
      assert.deepEqual(jpegSize(bytes), { width: image.width, height: image.height });
      assert.ok(image.width <= 640 && image.height <= 640);
      assert.equal(image.width, 640);
      assert.equal(image.height, 480);
    }

    // 时间段续看：第一段覆盖 0.4–1.2 秒并给出 nextFromSeconds=1.2，第二段从 1.2 秒继续
    const firstSpan = await extractVideoVisuals(ffmpeg, video, duration, { fromSeconds: 0.4, toSeconds: 1.2, maxFrames: 3 });
    assert.equal(firstSpan.coverage.fromSeconds, 0.4);
    assert.equal(firstSpan.coverage.toSeconds, 1.2);
    assert.equal(firstSpan.coverage.nextFromSeconds, 1.2);
    assert.ok(firstSpan.frames.length >= 1 && firstSpan.frames.every((f) => f.atSeconds! >= 0.4 && f.atSeconds! <= 1.2));
    assert.equal(firstSpan.frames[0].atSeconds, 0.4);
    assert.equal(firstSpan.frames[0].reason, "first");
    const secondSpan = await extractVideoVisuals(ffmpeg, video, duration, { fromSeconds: firstSpan.coverage.nextFromSeconds!, toSeconds: 2.3, maxFrames: 3 });
    assert.equal(secondSpan.coverage.fromSeconds, 1.2);
    assert.equal(secondSpan.coverage.toSeconds, 2.3);
    assert.equal(secondSpan.coverage.nextFromSeconds, 2.3);
    assert.ok(secondSpan.frames.length >= 1 && secondSpan.frames.every((f) => f.atSeconds! >= 1.2 && f.atSeconds! <= 2.3));
    assert.equal(secondSpan.frames[0].atSeconds, 1.2);

    // 拼图：多帧合并为一张，返回每个画面的时间与矩形元数据
    const sheet = await extractVideoVisuals(ffmpeg, video, duration, {
      maxFrames: 4, sampleFps: 2, layout: "sheet", fromSeconds: 0.5, toSeconds: 2.0, detail: "detail",
    });
    assert.equal(sheet.layout, "sheet");
    assert.equal(sheet.images.length, 1);
    assert.ok(sheet.sheet);
    const sheetMeta = sheet.sheet!;
    assert.equal(sheetMeta.cols >= 1, true);
    assert.equal(sheetMeta.rows >= 1, true);
    assert.equal(sheetMeta.cols * sheetMeta.rows >= sheet.frames.length, true);
    const sheetImage = sheet.images[0];
    assert.equal(sheetImage.width, sheetMeta.width);
    assert.equal(sheetImage.height, sheetMeta.height);
    assert.ok(sheetImage.bytes <= 4 * 1024 * 1024);
    assert.deepEqual(jpegSize(Buffer.from(sheetImage.base64, "base64")), { width: sheetMeta.width, height: sheetMeta.height });
    assert.ok(sheet.frames.length >= 2 && sheet.frames.length <= 4);
    assert.deepEqual(sheet.coverage.fromSeconds, 0.5);
    assert.deepEqual(sheet.coverage.toSeconds, 2);
    assert.equal(sheet.coverage.nextFromSeconds, 2);
    assert.ok(sheet.frames.every((f) => f.rect && f.rect.width > 0 && f.rect.height > 0 && f.atSeconds! >= 0.5 && f.atSeconds! <= 2));
    assert.equal(sheet.frames[0].rect!.x, 0);
    assert.equal(sheet.frames[0].rect!.y, 0);
    assert.equal(new Set(sheet.frames.map((f) => `${f.rect!.x},${f.rect!.y}`)).size, sheet.frames.length);
    assert.equal(Math.max(...sheet.frames.map((f) => f.rect!.x + f.rect!.width)), sheetMeta.width);
    assert.equal(Math.max(...sheet.frames.map((f) => f.rect!.y + f.rect!.height)), sheetMeta.height);
    // 拼图中的单帧被限制在长边 640 内
    for (const frame of sheet.frames) {
      assert.ok(frame.width <= 640 && frame.height <= 640);
      assert.ok(frame.width <= frame.rect!.width && frame.height <= frame.rect!.height);
    }

    // 单帧 AtSeconds + 手动裁剪 + detail；不采样、不处理音频
    const crop = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
    const single = await extractVideoVisuals(ffmpeg, video, duration, { atSeconds: 0.8, detail: "detail", crop, focus: "auto" });
    assert.equal(single.detail, "detail");
    assert.equal(single.layout, "frames");
    assert.deepEqual(single.crop, crop);
    assert.equal(single.focus.applied, false);
    assert.equal(single.frames.length, 1);
    assert.deepEqual(single.frames[0], {
      index: 0, atSeconds: 0.8, reason: "at", role: "overview", crop, width: 1280, height: 960,
    });
    assert.equal(single.coverage.sampled, false);
    assert.equal(single.coverage.sampleIntervalSeconds, null);
    assert.equal(single.coverage.audioIncluded, false);
    assert.equal(single.coverage.nextFromSeconds, null);
    assert.deepEqual(single.coverage.selectedTimes, [0.8]);
    assert.equal(single.images.length, 1);
    assert.equal(single.images[0].width, 1280);
    assert.equal(single.images[0].height, 960);
    assert.deepEqual(jpegSize(Buffer.from(single.images[0].base64, "base64")), { width: 1280, height: 960 });

    // detail=auto：单帧自动细看（1280），时间段自动概览（640）
    const autoSingle = await extractVideoVisuals(ffmpeg, video, duration, { atSeconds: 0.8 });
    assert.equal(autoSingle.detail, "detail");
    assert.equal(autoSingle.images[0].width, 1280);
    const autoRange = await extractVideoVisuals(ffmpeg, video, duration, { maxFrames: 2 });
    assert.equal(autoRange.detail, "overview");
    assert.equal(autoRange.images[0].width, 640);

    // 自动聚焦：持续局部变化追加一张细节图（保留全景），细节图计入帧预算
    const focused = await extractVideoVisuals(ffmpeg, video, duration, { maxFrames: 5, focus: "auto", sampleFps: 2 });
    assert.equal(focused.focus.mode, "auto");
    assert.equal(focused.focus.applied, true);
    assert.match(focused.focus.reason, /持续局部变化/);
    const focusFrames = focused.frames.filter((f) => f.role === "focus");
    assert.equal(focusFrames.length, 1);
    assert.ok(focusFrames[0].crop && focusFrames[0].crop.width > 0 && focusFrames[0].crop.width <= 1);
    assert.ok(focused.frames.some((f) => f.role === "overview"));
    assert.ok(focused.frames.length >= 3 && focused.frames.length <= 5);
    assert.equal(focused.images.length, focused.frames.length);
    const focusImage = focused.images[focusFrames[0].index];
    assert.equal(focusImage.width, 1280);
    assert.ok(focusImage.width <= 1280 && focusImage.height <= 1280);

    // 预算不足（maxFrames=2）时优先首尾全景，不追加细节图
    const tight = await extractVideoVisuals(ffmpeg, video, duration, { maxFrames: 2, focus: "auto" });
    assert.equal(tight.focus.mode, "auto");
    assert.equal(tight.focus.applied, false);
    assert.match(tight.focus.reason, /预算/);
    assert.equal(tight.frames.length, 2);
    assert.ok(tight.frames.every((f) => f.role === "overview"));
    assert.equal(tight.frames[0].atSeconds, 0);
    assert.ok(tight.frames[1].atSeconds! > 0);

    // 手动 crop 优先于自动聚焦
    const manual = await extractVideoVisuals(ffmpeg, video, duration, { maxFrames: 3, focus: "auto", crop });
    assert.equal(manual.focus.applied, false);
    assert.match(manual.focus.reason, /手动裁剪/);
    assert.ok(manual.frames.every((f) => f.crop && f.crop.x === crop.x && f.role === "overview"));

    // 单帧不能与时间段同用；crop 越界在调用 ffmpeg 前拒绝
    await assert.rejects(() => extractVideoVisuals(ffmpeg, video, duration, { atSeconds: 1, fromSeconds: 0 }), /不能与 fromSeconds/);
    await assert.rejects(() => extractVideoVisuals(ffmpeg, video, duration, { atSeconds: 5 }), /atSeconds 超出/);
    await assert.rejects(() => extractVideoVisuals(ffmpeg, video, duration, { crop: { x: 0.8, y: 0, width: 0.5, height: 0.5 } }), /crop 区域超出/);
    await assert.rejects(() => extractVideoVisuals(ffmpeg, video, duration, { crop: "bad" }), /crop/);
    await assert.rejects(() => extractVideoVisuals(ffmpeg, join(dir, "missing.mp4"), 2), /视频采样失败|视频抽帧失败/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
