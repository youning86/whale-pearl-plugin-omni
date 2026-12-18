/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSvgConfig, safeSvgFilename, SVG_DEFAULTS, validateSvg } from "../sub/svg/svg.ts";

const VALID = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#f00"/></svg>';

test("validateSvg：接受合法 SVG，提取宽高与 viewBox，末尾补换行", () => {
  const { svg, info } = validateSvg(VALID, 1024 * 1024);
  assert.equal(svg, VALID + "\n");
  assert.equal(info.width, "120");
  assert.equal(info.height, "80");
  assert.equal(info.viewBox, "0 0 120 80");
  assert.equal(info.bytes, Buffer.byteLength(VALID, "utf8"));
});

test("validateSvg：无宽高属性时只返回字节数", () => {
  const { info } = validateSvg("<svg xmlns='http://www.w3.org/2000/svg'><circle r='5'/></svg>", 1024);
  assert.equal(info.width, undefined);
  assert.equal(info.height, undefined);
  assert.equal(info.viewBox, undefined);
});

test("validateSvg：拒绝空内容、非字符串、缺少根元素或闭合标签", () => {
  assert.throws(() => validateSvg(123, 1024), /必须是字符串/);
  assert.throws(() => validateSvg("   ", 1024), /内容为空/);
  assert.throws(() => validateSvg("<div>hi</div>", 1024), /完整的 <svg/);
  assert.doesNotThrow(() => validateSvg("<svg><rect/></svg>", 1024));
  assert.throws(() => validateSvg("<svg><rect/>", 1024), /必须包含完整/);
});

test("validateSvg：拒绝 script、事件属性、javascript:、DOCTYPE/ENTITY", () => {
  const base = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;
  assert.throws(() => validateSvg(base("<script>alert(1)</script>"), 1024), /<script>/);
  assert.throws(() => validateSvg(base('<SCRIPT>alert(1)</SCRIPT>'), 1024), /<script>/);
  assert.throws(() => validateSvg('<svg onload="alert(1)"></svg>', 1024), /on\* 事件/);
  assert.throws(() => validateSvg(base('<rect onclick = "x()"/>'), 1024), /on\* 事件/);
  assert.throws(() => validateSvg(base('<a href="javascript:alert(1)"><text>x</text></a>'), 1024), /javascript:/);
  assert.throws(() => validateSvg('<!DOCTYPE svg [<!ENTITY x "y">]><svg></svg>', 1024), /DOCTYPE/);
  assert.throws(() => validateSvg('<svg><!ENTITY x "y"></svg>', 1024), /DOCTYPE|ENTITY/);
  // 不误伤正常属性名
  assert.doesNotThrow(() => validateSvg(base('<rect stroke-linejoin="round" data-owner="me" font-size="12"/>'), 1024));
});

test("validateSvg：超过大小上限被拒绝（按 UTF-8 字节计）", () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg">${"中".repeat(400)}</svg>`;
  assert.ok(Buffer.byteLength(svg, "utf8") > 1024);
  assert.throws(() => validateSvg(svg, 1024), /超过上限 1024/);
  assert.doesNotThrow(() => validateSvg(svg, 5000));
});

test("safeSvgFilename：自动补 .svg、允许中文，拒绝路径与非法字符", () => {
  assert.equal(safeSvgFilename("cat"), "cat.svg");
  assert.equal(safeSvgFilename("cat.SVG"), "cat.SVG");
  assert.equal(safeSvgFilename("我的画-1_2.svg"), "我的画-1_2.svg");
  assert.throws(() => safeSvgFilename("../cat"), /不能包含路径/);
  assert.throws(() => safeSvgFilename("a/b.svg"), /不能包含路径/);
  assert.throws(() => safeSvgFilename("a\\b.svg"), /不能包含路径/);
  assert.throws(() => safeSvgFilename("cat?x.svg"), /不支持的字符/);
  assert.throws(() => safeSvgFilename("a b.svg"), /不支持的字符/);
  assert.throws(() => safeSvgFilename("x".repeat(130)), /过长/);
  const auto = safeSvgFilename(undefined, Date.UTC(2026, 0, 2, 3, 4, 5));
  assert.match(auto, /^omni-svg-2026-01-02T03-04-05-[a-z0-9]+\.svg$/);
});

test("normalizeSvgConfig：默认值、目录清理与越界目录回退", () => {
  assert.deepEqual(normalizeSvgConfig(undefined), SVG_DEFAULTS);
  const normalized = normalizeSvgConfig({ enabled: false, outputDir: "drawings\\daily/", maxBytes: 10 });
  assert.equal(normalized.enabled, false);
  assert.equal(normalized.outputDir, "drawings/daily");
  assert.equal(normalized.maxBytes, 1024);
  assert.equal(normalizeSvgConfig({ outputDir: "../etc" }).outputDir, "svg");
  assert.equal(normalizeSvgConfig({ outputDir: "C:/windows" }).outputDir, "svg");
  assert.equal(normalizeSvgConfig({ outputDir: "./" }).outputDir, "svg");
  assert.equal(normalizeSvgConfig({ outputDir: "a/../b" }).outputDir, "svg");
});
