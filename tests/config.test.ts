/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULTS,
  featureEnabled,
  featureFlags,
  mergeSettings,
  redacted,
  sanitize,
} from "../src/config.ts";

test("sanitize：空输入返回默认值，四大功能默认全部启用", () => {
  const settings = sanitize(undefined);
  assert.deepEqual(settings, DEFAULTS);
  assert.equal(settings.listenEnabled, true);
  assert.equal(settings.speakEnabled, true);
  assert.equal(settings.readEnabled, true);
  assert.equal(settings.writeEnabled, true);
});

test("sanitize：四大功能开关互相独立", () => {
  const settings = sanitize({ listenEnabled: false, speakEnabled: true, readEnabled: false, writeEnabled: false });
  assert.deepEqual(featureFlags(settings), { listen: false, speak: true, read: false, write: false });
  assert.equal(featureEnabled(settings, "listen"), false);
  assert.equal(featureEnabled(settings, "speak"), true);
  assert.equal(featureEnabled(settings, "read"), false);
  assert.equal(featureEnabled(settings, "write"), false);
});

test("sanitize：非布尔开关回退默认值", () => {
  const settings = sanitize({ listenEnabled: "false", speakEnabled: 0, readEnabled: null, writeEnabled: 1 });
  assert.equal(settings.listenEnabled, true);
  assert.equal(settings.speakEnabled, true);
  assert.equal(settings.readEnabled, true);
  assert.equal(settings.writeEnabled, true);
});

test("sanitize：无效地址回退、风格归一化、数值夹紧", () => {
  const settings = sanitize({
    ttsStyle: "OPENAI",
    ttsBaseUrl: "ftp://bad",
    ttsMaxChars: 999999,
    ttsSeed: -5,
    asrStyle: "deepseek",
    asrBaseUrl: "http://zonos3.lan/",
    asrLanguage: "zh_CN",
    readBaseUrl: "not a url",
    readMaxFrames: 99,
    workspaceRoot: "/tmp/work",
    shellTimeoutMs: 10,
    defaultPeer: "private:12345",
  });
  assert.equal(settings.ttsStyle, "openai");
  assert.equal(settings.ttsBaseUrl, DEFAULTS.ttsBaseUrl);
  assert.equal(settings.ttsMaxChars, 10000);
  assert.equal(settings.ttsSeed, 0);
  assert.equal(settings.asrStyle, "deepseek");
  assert.equal(settings.asrBaseUrl, "http://zonos3.lan");
  assert.equal(settings.asrLanguage, "zh");
  assert.equal(settings.readBaseUrl, "");
  assert.equal(settings.readMaxFrames, 8);
  assert.equal(settings.workspaceRoot, "/tmp/work");
  assert.equal(settings.shellTimeoutMs, 1000);
  assert.equal(settings.defaultPeer, "private:12345");
});

test("sanitize：未知 TTS 风格回退 zonos，未知 ASR 风格回退 openai；ZONOS 是默认 ASR 风格", () => {
  assert.equal(DEFAULTS.asrStyle, "zonos");
  assert.equal(sanitize({}).asrStyle, "zonos");
  assert.equal(sanitize({ asrStyle: "ZONOS" }).asrStyle, "zonos");
  assert.equal(sanitize({ asrStyle: "zonos3" }).asrStyle, "zonos");
  assert.equal(sanitize({ asrStyle: "openai" }).asrStyle, "openai");
  const settings = sanitize({ ttsStyle: "unknown", asrStyle: "unknown" });
  assert.equal(settings.ttsStyle, "zonos");
  assert.equal(settings.asrStyle, "openai");
});

test("sanitize：非法 defaultPeer 被清空", () => {
  assert.equal(sanitize({ defaultPeer: "qq:123" }).defaultPeer, "");
  assert.equal(sanitize({ defaultPeer: "group:abc" }).defaultPeer, "");
  assert.equal(sanitize({ defaultPeer: "group:123456" }).defaultPeer, "group:123456");
  assert.equal(sanitize({ defaultPeer: "private:123:456" }).defaultPeer, "private:123:456");
});

test("sanitize：未知字段被丢弃，不落入配置", () => {
  const settings = sanitize({ evil: "__proto__", ttsApiKey: "sk-1", extra: true });
  assert.equal("evil" in settings, false);
  assert.equal("extra" in settings, false);
  assert.equal(settings.ttsApiKey, "sk-1");
});

test("redacted：密钥脱敏并暴露 hasXxxKey 标记", () => {
  const settings = sanitize({ asrApiKey: "a-key", ttsApiKey: "", readApiKey: "r-key" });
  const view = redacted(settings);
  assert.equal(view.asrApiKey, "");
  assert.equal(view.ttsApiKey, "");
  assert.equal(view.readApiKey, "");
  assert.equal(view.hasAsrKey, true);
  assert.equal(view.hasTtsKey, false);
  assert.equal(view.hasReadKey, true);
  // 原对象不受影响
  assert.equal(settings.asrApiKey, "a-key");
});

test("mergeSettings：留空的密钥保持原值，clearXxxKey 才清除", () => {
  const current = sanitize({ asrApiKey: "asr-secret", ttsApiKey: "tts-secret", readApiKey: "read-secret" });
  const kept = mergeSettings(current, { asrApiKey: "", ttsApiKey: "   ", speakEnabled: false });
  assert.equal(kept.asrApiKey, "asr-secret");
  assert.equal(kept.ttsApiKey, "tts-secret");
  assert.equal(kept.readApiKey, "read-secret");
  assert.equal(kept.speakEnabled, false);
  const updated = mergeSettings(kept, { ttsApiKey: " new-tts " });
  assert.equal(updated.ttsApiKey, "new-tts");
  const cleared = mergeSettings(updated, { clearAsrApiKey: true, clearReadApiKey: true });
  assert.equal(cleared.asrApiKey, "");
  assert.equal(cleared.readApiKey, "");
  assert.equal(cleared.ttsApiKey, "new-tts");
  // clear 标记不落盘
  assert.equal("clearAsrApiKey" in cleared, false);
});

test("mergeSettings：非对象 patch 不破坏当前设置", () => {
  const current = sanitize({ writeEnabled: false, workspaceRoot: "/data/ws" });
  const next = mergeSettings(current, null);
  assert.equal(next.writeEnabled, false);
  assert.equal(next.workspaceRoot, "/data/ws");
});

test("sanitize：主模型读图复选框、视频画面准备、媒体配额新字段默认值与边界", () => {
  assert.deepEqual(
    {
      readUseMainModel: DEFAULTS.readUseMainModel,
      readDetail: DEFAULTS.readDetail,
      readLayout: DEFAULTS.readLayout,
      readFocus: DEFAULTS.readFocus,
      readSampleFps: DEFAULTS.readSampleFps,
      readMaxBytes: DEFAULTS.readMaxBytes,
      readMaxInlineBytes: DEFAULTS.readMaxInlineBytes,
      readMaxFrames: DEFAULTS.readMaxFrames,
      mediaTtlSeconds: DEFAULTS.mediaTtlSeconds,
      mediaMaxMiB: DEFAULTS.mediaMaxMiB,
      mediaTotalMiB: DEFAULTS.mediaTotalMiB,
      ffmpegPath: DEFAULTS.ffmpegPath,
    },
    {
      readUseMainModel: true,
      readDetail: "auto",
      readLayout: "frames",
      readFocus: "whole",
      readSampleFps: 2,
      readMaxBytes: 64 * 1024 * 1024,
      readMaxInlineBytes: 12 * 1024 * 1024,
      readMaxFrames: 8,
      mediaTtlSeconds: 1800,
      mediaMaxMiB: 64,
      mediaTotalMiB: 256,
      ffmpegPath: "",
    },
  );
  const fallback = sanitize({
    readUseMainModel: "false",
    readDetail: "ultra",
    readLayout: "grid",
    readFocus: "face",
    readSampleFps: 3,
    readMaxFrames: 1,
    mediaTtlSeconds: 5,
    mediaMaxMiB: 0,
    mediaTotalMiB: 999999,
  });
  assert.equal(fallback.readUseMainModel, true, "非布尔复选框值回退默认 true");
  assert.equal(fallback.readDetail, "auto");
  assert.equal(fallback.readLayout, "frames");
  assert.equal(fallback.readFocus, "whole");
  assert.equal(fallback.readSampleFps, 2);
  assert.equal(fallback.readMaxFrames, 2);
  assert.equal(fallback.mediaTtlSeconds, 30);
  assert.equal(fallback.mediaMaxMiB, 1);
  assert.equal(fallback.mediaTotalMiB, 1024);
  const clamped = sanitize({
    readUseMainModel: false,
    readDetail: "detail",
    readLayout: "sheet",
    readFocus: "auto",
    readSampleFps: 6,
    readMaxFrames: 99,
    readMaxBytes: 999999999999,
    mediaTtlSeconds: 999999,
    mediaMaxMiB: 256,
    mediaTotalMiB: 10,
  });
  assert.equal(clamped.readUseMainModel, false);
  assert.equal(clamped.readDetail, "detail");
  assert.equal(clamped.readLayout, "sheet");
  assert.equal(clamped.readFocus, "auto");
  assert.equal(clamped.readSampleFps, 6);
  assert.equal(clamped.readMaxFrames, 8);
  assert.equal(clamped.readMaxBytes, 500 * 1024 * 1024);
  assert.equal(clamped.mediaTtlSeconds, 7200);
  assert.equal(clamped.mediaMaxMiB, 256);
  assert.equal(clamped.mediaTotalMiB, 256, "总容量不得低于单文件上限");
});
