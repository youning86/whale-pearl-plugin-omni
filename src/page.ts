/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 听说读写主设置页：左侧竖向选项卡（听/说/读/写），右侧显示对应功能开关与参数。 */
import type { PluginContext } from "../shared/context.ts";
import { escapeHtml, errorMessage, jsonReply, readBody } from "../shared/http.ts";
import { ASR_LANGUAGE_CODES } from "../shared/asr.ts";
import { redacted, type RedactedSettings, type Settings } from "./config.ts";
import type { ProbeInput, ProbeResult } from "./probe.ts";

export const BASE = "/plugins/omni/";
const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'";

const STYLE = [
  ":root{color-scheme:light dark}",
  "*{box-sizing:border-box}",
  "html,body{min-height:100%}",
  "body{margin:0;font:14px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;background:Canvas;color:CanvasText}",
  ".layout{display:grid;grid-template-columns:224px minmax(0,1fr);gap:0;align-items:stretch;min-height:100vh;margin:0;padding:0}",
  ".content{min-width:0;max-width:1080px;padding:24px 30px 72px}",
  ".tabs{position:sticky;top:0;align-self:start;height:100vh;min-height:100vh;display:flex;flex-direction:column;gap:6px;padding:18px 10px;border:0;border-right:1px solid color-mix(in srgb,CanvasText 12%,transparent);border-radius:0;background:color-mix(in srgb,CanvasText 2%,Canvas);overflow-y:auto}",
  ".tab{display:flex;align-items:center;gap:12px;width:100%;padding:14px 14px;border:1px solid transparent;border-radius:9px;background:transparent;color:CanvasText;text-align:left;font:inherit;font-weight:500;cursor:pointer}",
  ".tab:hover{background:color-mix(in srgb,CanvasText 6%,Canvas)}",
  ".tab:focus-visible{outline:2px solid #1f6feb;outline-offset:-2px}",
  ".tab[aria-selected='true']{background:color-mix(in srgb,#5b5bd6 11%,Canvas);border-color:transparent;color:#1f6feb}",
  ".tab-icon{width:20px;height:20px;flex:none;color:GrayText}",
  ".tab[aria-selected='true'] .tab-icon{color:#1f6feb}",
  ".tab-text{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}",
  ".tab-title{display:flex;align-items:center;gap:7px;font-size:15px;font-weight:600;line-height:1.35}",
  ".tab-sub{font-size:12px;line-height:1.35;color:GrayText;font-weight:400}",
  ".tab[aria-selected='true'] .tab-sub{color:color-mix(in srgb,#1f6feb 78%,CanvasText)}",
  ".dot{width:7px;height:7px;border-radius:50%;background:#1a7f37;flex:none}",
  ".dot.off{background:GrayText;opacity:.7}",
  ".page-head{margin:0 0 4px}",
  "h1{font-size:20px;margin:0 0 4px}",
  "h2{font-size:16px;margin:0}",
  ".panel-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:4px}",
  ".muted{color:GrayText}",
  ".card{border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;padding:16px 18px;margin:14px 0}",
  ".panel[hidden]{display:none}",
  ".grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px 16px;margin-top:10px}",
  ".row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}",
  "label.field{display:block;margin:8px 0 4px;font-size:12.5px;font-weight:600}",
  "label.check{display:flex;align-items:center;gap:7px;margin:8px 0;font-weight:500;cursor:pointer}",
  ".title-enable{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;margin:8px 0 8px}",
  ".enable-line{display:inline-flex;align-items:center;gap:8px;font-weight:600;font-size:14px;cursor:pointer;margin:0}",
  ".enable-line[hidden]{display:none}",
  ".enable-msg{margin:0;font-size:12.5px;min-height:0;color:GrayText}",
  ".enable-msg.ok{color:#1a7f37}.enable-msg.bad{color:#cf222e}",
  "input[type=text],input[type=password],input[type=number],select,textarea{width:100%;padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:Canvas;color:CanvasText;font:inherit}",
  "input[type=checkbox]{width:16px;height:16px;flex:none}",
  "button{padding:8px 14px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:color-mix(in srgb,CanvasText 8%,Canvas);color:CanvasText;font:inherit;cursor:pointer}",
  "button.primary{background:#1f6feb;border-color:#1f6feb;color:#fff}",
  "button:disabled{opacity:.5;cursor:default}",
  ".hint{font-size:12px;color:GrayText;margin:4px 0 0}",
  ".msg{margin:0;font-size:13px;min-height:20px}",
  ".ok{color:#1a7f37}.bad{color:#cf222e}.warn{color:#9a6700}",
  "code{font-family:ui-monospace,Consolas,monospace;font-size:12px}",
  ".savebar{position:sticky;bottom:10px;z-index:2;margin-top:16px;padding:10px 14px;border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;background:Canvas;box-shadow:0 4px 16px color-mix(in srgb,CanvasText 10%,transparent)}",
  ".probe-row{margin-top:6px}.probe-row button{white-space:nowrap}.probe-msg{flex:1 1 260px;margin:0}",
  "@media (max-width:760px){.layout{grid-template-columns:1fr;min-height:0}.tabs{position:static;height:auto;min-height:0;flex-direction:row;overflow-x:auto;border-right:0;border-bottom:1px solid color-mix(in srgb,CanvasText 12%,transparent);padding:8px}.tab{width:auto;min-width:132px;padding:10px 12px;gap:8px}.tab-sub{display:none}.content{padding:16px 14px 48px}}",
].join("");

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function options(values: readonly string[], selected: string, labels: Record<string, string> = {}): string {
  return values.map((value) => `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(labels[value] ?? value)}</option>`).join("");
}

function input(id: string, label: string, value: string | number, type = "text", extra = ""): string {
  return `<div><label class="field" for="${id}">${escapeHtml(label)}</label><input id="${id}" type="${type}" value="${escapeHtml(value)}" ${extra}></div>`;
}

function checkbox(id: string, label: string, checked: boolean): string {
  return `<label class="check"><input id="${id}" type="checkbox"${checked ? " checked" : ""}> ${escapeHtml(label)}</label>`;
}

type TabDef = { key: "listen" | "speak" | "read" | "write"; label: string; sub: string };

const TABS: TabDef[] = [
  { key: "listen", label: "听", sub: "远程 ASR 语音识别" },
  { key: "speak", label: "说", sub: "远程 TTS · 唱歌" },
  { key: "read", label: "读", sub: "图片 · 视频 · PDF · 文本" },
  { key: "write", label: "写", sub: "文件 · Shell · 扩展" },
];

export type ApplyMeta = {
  revision: string;
  appliedRevision: string | null;
  applying: boolean;
  pendingReload: boolean;
  applyError: { code: string; error: string } | null;
};

function renderPage(view: RedactedSettings, snapshot: { workspaceRoot: string; canSendVoice: boolean; meta: ApplyMeta }): string {
  const keyHint = (has: boolean) => has ? "已保存，留空保持不变" : "尚未填写";
  const asrLangLabels: Record<string, string> = { auto: "auto（自动识别）" };

  const icons: Record<TabDef["key"], string> = {
    listen: '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="14" width="4" height="6" rx="1.5"/><rect x="17" y="14" width="4" height="6" rx="1.5"/>',
    speak: '<path d="M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/><path d="M9 21h6"/>',
    read: '<path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H11v17H4.5A2.5 2.5 0 0 1 2 17.5Z"/><path d="M22 5.5A2.5 2.5 0 0 0 19.5 3H13v17h6.5a2.5 2.5 0 0 0 2.5-2.5Z"/>',
    write: '<path d="M4 20h4L19 9l-4-4L4 16Z"/><path d="M13.5 6.5l4 4"/>',
  };
  const tabButtons = TABS.map((tab, index) => `<button type="button" class="tab" role="tab" id="tab-${tab.key}" data-tab="${tab.key}" aria-controls="panel-${tab.key}" aria-selected="${index === 0 ? "true" : "false"}">
<svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[tab.key]}</svg>
<span class="tab-text"><span class="tab-title"><span class="dot" data-dot="${tab.key}" aria-hidden="true"></span>${escapeHtml(tab.label)}</span><span class="tab-sub">${escapeHtml(tab.sub)}</span></span>
</button>`).join("\n");

  const panel = (key: TabDef["key"], title: string, body: string): string => `<section id="panel-${key}" class="card panel" data-panel="${key}" role="tabpanel" aria-labelledby="tab-${key}"${key === "listen" ? "" : " hidden"} tabindex="0">
<div class="panel-head"><h2>${escapeHtml(title)}</h2></div>
${body}
</section>`;

  const enableDefs: Array<{ key: TabDef["key"]; checked: boolean; labelHtml: string; hint: string }> = [
    { key: "listen", checked: view.listenEnabled, labelHtml: "启用「听」· ASR（注册 <code>omni_transcribe</code>）", hint: "关闭后该功能对应的工具会被卸载，模型看不到也无法调用。" },
    { key: "speak", checked: view.speakEnabled, labelHtml: "启用「说」· TTS（含子插件「唱歌」）", hint: "关闭后 omni_speak 卸下，子插件「唱歌」的 omni_sing 工具同步隐藏。" },
    { key: "read", checked: view.readEnabled, labelHtml: "启用「读」· 图片 / 视频 / PDF / 文本（注册 <code>omni_read</code>）", hint: "关闭后 omni_read 卸下；读视频时也不会调用 ASR 转写。" },
    { key: "write", checked: view.writeEnabled, labelHtml: "启用「写」· 文件 / Shell（含 SVG 绘画、ComfyUI、Git 仓库子插件）", hint: "关闭后文件与 Shell 工具卸下；子插件 SVG 绘画、ComfyUI、Git 仓库 的工具也会同步隐藏。" },
  ];
  const enableLabels = enableDefs.map((item) => `<label class="enable-line" data-enable-for="${item.key}"${item.key === "listen" ? "" : " hidden"}><input id="${item.key}Enabled" type="checkbox"${item.checked ? " checked" : ""}> <span>${item.labelHtml}</span></label>`).join("\n");
  const enableHints = enableDefs.map((item) => `<p class="hint enable-hint" data-enable-hint="${item.key}"${item.key === "listen" ? "" : " hidden"}>${escapeHtml(item.hint)}</p>`).join("\n");

  const modelSelect = (id: string, label: string, selected: string, defaults: string[]): string => {
    const values = [...new Set([selected, ...defaults].filter((value) => typeof value === "string" && value !== ""))];
    return `<div><label class="field" for="${id}">${escapeHtml(label)}</label><select id="${id}">${options(values.length ? values : [""], selected || values[0] || "")}</select></div>`;
  };
  const ttsVoiceField = `<div><label class="field" for="ttsVoice">默认音色 / 声音</label><select id="ttsVoice">${options(["", ...(view.ttsVoice ? [view.ttsVoice] : [])], view.ttsVoice, { "": "留空（默认 / 种子音色）" })}</select></div>`;

  const listenBody = `<div class="grid">
<div><label class="field" for="asrStyle">接口风格</label><select id="asrStyle">${options(["zonos", "openai", "deepseek"], view.asrStyle, { zonos: "ZONOS 本地 /v1/audio/transcriptions（SenseVoice，无需 Key）", openai: "OpenAI 兼容 /v1/audio/transcriptions", deepseek: "DeepSeek /v1/tools/asr" })}</select></div>
${input("asrBaseUrl", "ASR 服务地址", view.asrBaseUrl, "text", 'placeholder="192.168.1.4:1919 / zonos3.lan / https://api.deepseek.com"')}
<div><label class="field" for="asrApiKey">ASR API Key / 令牌</label><input id="asrApiKey" type="password" autocomplete="off" value="" placeholder="${escapeHtml(keyHint(view.hasAsrKey))}"><label class="check"><input id="clearAsrApiKey" type="checkbox"> 清除已保存的 ASR API Key</label></div>
<div class="row probe-row"><button id="asrProbeBtn" type="button">测试连接并获取模型</button><span id="asrProbeMsg" class="hint probe-msg" role="status" aria-live="polite">填好服务地址与令牌后点击测试；获取到的模型会进入下方下拉框。</span></div>
${modelSelect("asrModel", "ASR 模型（ZONOS / OpenAI 风格）", view.asrModel, ["sensevoice", "whisper-1"])}
<div><label class="field" for="asrLanguage">ASR 语言</label><select id="asrLanguage">${options(ASR_LANGUAGE_CODES, view.asrLanguage, asrLangLabels)}</select></div>
${input("asrTimeoutMs", "ASR 超时（毫秒）", view.asrTimeoutMs, "number", 'min="5000" max="600000"')}
${input("ffmpegPath", "ffmpeg 路径（可选）", view.ffmpegPath, "text", 'placeholder="留空：优先使用「工具管理」下载的 ffmpeg；也可填本机路径或 ffmpeg"')}
</div><p class="hint">地址可只填 IP:端口 或域名（未写协议默认 http://，HTTPS 请写 https://）。ZONOS 风格直连内网 ZONOS3-mini 的 /v1/audio/transcriptions（model=sensevoice、language、response_format=verbose_json），不需要 API Key，服务端用自带 ffmpeg 解码常见音频；OpenAI 兼容风格适合其它 /v1/audio/transcriptions 服务；DeepSeek 风格需要 API Key，只接受 16 位 WAV / Ogg Opus，其它格式需 ffmpeg 转码。SILK 语音（QQ / 微信）三种风格都先用内置解码器转成 WAV 再上传。FFmpeg 不预置在插件内：可在宿主顶部「工具管理」子插件手动下载安装，视频抽帧与音频转码会自动优先使用；此处自定义路径作为覆盖。</p>`;

  const speakBody = `<div class="grid">
<div><label class="field" for="ttsStyle">接口风格</label><select id="ttsStyle">${options(["zonos", "openai", "deepseek"], view.ttsStyle, { zonos: "ZONOS 原生 /v2/generate", openai: "OpenAI 兼容 /v1/audio/speech", deepseek: "DeepSeek /v1/tools/tts" })}</select></div>
${input("ttsBaseUrl", "TTS 服务地址", view.ttsBaseUrl, "text", 'placeholder="192.168.1.4:1919 / zonos3.lan / https://api.openai.com"')}
<div><label class="field" for="ttsApiKey">TTS API Key / 令牌</label><input id="ttsApiKey" type="password" autocomplete="off" value="" placeholder="${escapeHtml(keyHint(view.hasTtsKey))}"><label class="check"><input id="clearTtsApiKey" type="checkbox"> 清除已保存的 TTS API Key</label></div>
<div class="row probe-row"><button id="ttsProbeBtn" type="button">测试连接并获取模型 / 音色</button><span id="ttsProbeMsg" class="hint probe-msg" role="status" aria-live="polite">填好服务地址与令牌后点击测试；获取到的模型与音色会进入下方下拉框。</span></div>
${modelSelect("ttsModel", "TTS 模型（OpenAI / ZONOS）", view.ttsModel, ["tts-1", "gpt-4o-mini-tts"])}
${ttsVoiceField}
${input("ttsLanguage", "TTS 语言（ZONOS 风格）", view.ttsLanguage, "text", 'placeholder="cmn"')}
${input("ttsSeed", "TTS 种子（ZONOS 风格）", view.ttsSeed, "number", 'min="0" max="2147483647"')}
${input("ttsMaxChars", "单句最大字符数", view.ttsMaxChars, "number", 'min="20" max="10000"')}
${input("ttsTimeoutMs", "TTS 超时（毫秒）", view.ttsTimeoutMs, "number", 'min="5000" max="600000"')}
${input("defaultPeer", "默认 QQ 发送目标", view.defaultPeer, "text", 'placeholder="private:<QQ号> 或 group:<群号>"')}
</div>
${checkbox("keepAudio", "发送 QQ 语音时也保留一份音频到工作区 audio/", view.keepAudio)}
<p class="hint">地址可只填 IP:端口 或域名（未写协议默认 http://，HTTPS 请写 https://）。ZONOS 原生风格直连 ZONOS3-mini 的 /v2/generate（format=wav、stream=false），支持 speaker_embedding_id 音色与 seed 固定随机音色，响应会校验为合法 WAV；OpenAI 兼容风格适合任意远程 /v1/audio/speech 服务；DeepSeek 风格使用 /v1/tools/tts。没有 QQ 目标或未接入 SnowLuma 时会把音频保存到工作区并返回路径。子插件「唱歌」也在本分类下，禁用「说」时其工具同步隐藏。</p>`;

  const readBody = `<div class="grid">
<div><label class="field" for="readMode">理解模式（图片 / 视频）</label><select id="readMode">${options(["auto", "remote", "native"], view.readMode, { auto: "auto（宿主支持原生多模态时主模型直接看图，否则远程模型）", remote: "remote（始终调用远端多模态模型）", native: "native（主模型直接接收原生图片块）" })}</select></div>
${input("readBaseUrl", "读模型服务地址（remote 模式）", view.readBaseUrl, "text", 'placeholder="https://api.openai.com 或 https://你的网关"')}
<div><label class="field" for="readApiKey">读模型 API Key</label><input id="readApiKey" type="password" autocomplete="off" value="" placeholder="${escapeHtml(keyHint(view.hasReadKey))}"><label class="check"><input id="clearReadApiKey" type="checkbox"> 清除已保存的读模型 Key</label></div>
${input("readModel", "读模型名称", view.readModel, "text", 'placeholder="gpt-4o-mini / qwen-vl 等"')}
${input("readTimeoutMs", "读模型超时（毫秒）", view.readTimeoutMs, "number", 'min="5000" max="600000"')}
${input("readMaxBytes", "单个文件下载/读取上限（字节）", view.readMaxBytes, "number", 'min="1024"')}
${input("readMaxInlineBytes", "发给模型的图片总大小上限（字节）", view.readMaxInlineBytes, "number", 'min="1024"')}
<div><label class="field" for="readDetail">视频默认画质</label><select id="readDetail">${options(["auto", "overview", "detail"], view.readDetail, { auto: "auto（单帧细看 / 按时间段概览）", overview: "overview 概览（长边 640）", detail: "detail 细节（长边 1280）" })}</select></div>
<div><label class="field" for="readLayout">多帧布局</label><select id="readLayout">${options(["frames", "sheet"], view.readLayout, { frames: "frames 独立画面", sheet: "sheet 拼图（带时间/矩形元数据）" })}</select></div>
<div><label class="field" for="readFocus">观察重点</label><select id="readFocus">${options(["whole", "auto"], view.readFocus, { whole: "whole 全景", auto: "auto 全景 + 自动变化细节" })}</select></div>
<div><label class="field" for="readSampleFps">采样密度（帧/秒）</label><select id="readSampleFps">${options(["1", "2", "4", "6"], String(view.readSampleFps))}</select></div>
${input("readMaxFrames", "视频默认最多画面数（2–8）", view.readMaxFrames, "number", 'min="2" max="8"')}
${input("readMaxChars", "PDF/文本最多返回字符数", view.readMaxChars, "number", 'min="500"')}
${input("mediaTtlSeconds", "媒体引用有效期（秒，30–7200）", view.mediaTtlSeconds, "number", 'min="30" max="7200"')}
${input("mediaMaxMiB", "单个媒体引用上限（MiB）", view.mediaMaxMiB, "number", 'min="1" max="256"')}
${input("mediaTotalMiB", "媒体临时总容量（MiB）", view.mediaTotalMiB, "number", 'min="1" max="1024"')}
</div><p class="hint">auto/native 模式在主模型支持原生多模态时直接收到图片块（不调用远端读模型），remote 模式把图片/视频帧发给这里配置的 chat/completions 多模态模型；PDF、文本直接返回，remote 模式传 prompt 时交给读模型回答。视频由 ffmpeg 智能选帧（默认前 30 秒、单段最多 60 秒可续看），支持 atSeconds 单帧、detail 画质、layout 拼图、crop 裁剪、focus=auto 局部变化细节；「听」开启且配置 ASR 时转写该时间段音频。媒体引用用于来源插件通过 omni 服务 offerMedia 提供的会话绑定短期 mediaRef（TTL/配额见上），应用新设置后旧引用失效。</p>`;

  const writeBody = `<div class="grid">
${input("workspaceRoot", "工作区根目录", view.workspaceRoot, "text", 'placeholder="留空使用插件 data/workspace；相对路径相对插件目录"')}
${input("fileReadMaxBytes", "文件读取上限（字节）", view.fileReadMaxBytes, "number", 'min="1024"')}
${input("shellTimeoutMs", "Shell 默认超时（毫秒）", view.shellTimeoutMs, "number", 'min="1000" max="600000"')}
${input("shellMaxOutputChars", "Shell 输出最大字符数", view.shellMaxOutputChars, "number", 'min="1000" max="200000"')}
</div><p class="hint">所有文件读写/编辑/Shell cwd 都限制在工作区内，路径越界会拒绝。Shell 与文件写入工具需要完整执行权限。子插件 SVG 绘画、ComfyUI 与 Git 仓库也使用这个工作区，并在禁用「写」时同步隐藏工具（其详细设置在宿主顶部对应子插件标签页）。</p>`;

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>听说读写</title><style>${STYLE}</style></head><body><form id="form"><div class="layout">
<aside class="tabs" role="tablist" aria-label="听说读写功能分类" aria-orientation="vertical">
${tabButtons}
</aside>
<div class="content">
<header class="page-head">
<h1>听说读写</h1>
<div class="title-enable" role="group" aria-label="当前功能启用开关">
${enableLabels}
<span id="enableMsg" class="enable-msg" role="status" aria-live="polite"></span>
</div>
${enableHints}
<p class="muted">一个插件的四大功能：听（远程 ASR）、说（远程 TTS，唱歌见子插件「唱歌」）、读（图片 / 视频 / PDF / 文本）、写（工作区文件 / Shell，SVG 绘画、ComfyUI 与 Git 仓库见对应子插件）。</p>
<p id="summary" class="hint">工作区：<code>${escapeHtml(snapshot.workspaceRoot)}</code> · QQ 语音发送：${snapshot.canSendVoice ? "可用（SnowLuma）" : "未接入 SnowLuma，合成音频将保存为文件"}</p>
</header>
${panel("listen", "听 · 远程 ASR", listenBody)}
${panel("speak", "说 · 远程 TTS", speakBody)}
${panel("read", "读 · 图片 / 视频 / PDF / 文本", readBody)}
${panel("write", "写 · 工作区与 Shell", writeBody)}
<div class="row savebar"><button id="saveBtn" class="primary" type="button">保存并应用</button><button id="retryBtn" type="button" hidden>重试应用已保存设置</button><span id="applyState" class="hint"></span><span id="msg" class="msg" role="status" aria-live="polite"></span></div>
</div></div></form><script>
const BASE=${scriptJson(BASE)};
const $=(id)=>document.getElementById(id);
let revision=${scriptJson(snapshot.meta.revision)};
let applyMeta=${scriptJson(snapshot.meta)};
function renderApplyState(meta){
  if(meta)applyMeta=meta;
  const metaNow=applyMeta||{};
  const stateEl=$('applyState');const retry=$('retryBtn');
  let text='正在读取应用状态…',tone='';
  if(metaNow.applying){text='正在应用设置…';tone='busy';}
  else if(metaNow.applyError){text='应用失败：'+(metaNow.applyError.error||'未知错误')+'；已保存设置可重试应用';tone='bad';}
  else if(metaNow.pendingReload){text='已保存，待应用';tone='warn';}
  else if(metaNow.appliedRevision&&metaNow.appliedRevision===revision){text='当前设置已生效';tone='ok';}
  else{text='设置未应用';tone='warn';}
  if(stateEl){stateEl.textContent=text;stateEl.className='hint'+(tone?' '+tone:'');}
  if(retry)retry.hidden=!(metaNow.pendingReload||metaNow.applyError);
}
renderApplyState(applyMeta);
const api=async(p,b)=>{
  const r=await fetch(BASE+p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})});
  const d=await r.json().catch(()=>null);
  if(!r.ok||!d||d.ok===false){
    const err=new Error((d&&d.error)||('HTTP '+r.status));
    err.code=d&&d.code;err.saved=d&&d.saved;err.revision=d&&d.revision;err.meta=d&&d.meta;
    throw err;
  }
  return d;
};
function fillProbeSelect(id,items,opts){
  opts=opts||{};
  const sel=$(id);if(!sel)return;
  const current=sel.value;
  const list=[];
  if(opts.allowEmpty)list.push({value:'',label:opts.emptyLabel||'（默认）'});
  for(const item of (Array.isArray(items)?items:[])){
    if(!item||typeof item.id!=='string'||!item.id)continue;
    const value=item.id;
    const label=(typeof item.label==='string'&&item.label&&item.label!==value)?(item.label+'（'+value+'）'):value;
    if(!list.some((entry)=>entry.value===value))list.push({value,label});
  }
  if(current&&!list.some((entry)=>entry.value===current))list.push({value:current,label:current+'（当前）'});
  if(!list.length)list.push({value:opts.fallback||'',label:opts.fallbackLabel||'（暂无可用项）'});
  const frag=document.createDocumentFragment();
  for(const entry of list){const el=document.createElement('option');el.value=entry.value;el.textContent=entry.label;frag.appendChild(el);}
  sel.replaceChildren(frag);
  sel.value=list.some((entry)=>entry.value===current)?current:(list[0]?list[0].value:'');
}
const PROBE_KINDS={asr:{prefix:'asr',keyClear:'clearAsrApiKey'},tts:{prefix:'tts',keyClear:'clearTtsApiKey'}};
async function runProbe(kind){
  const cfg=PROBE_KINDS[kind];if(!cfg)return;
  const btn=$(cfg.prefix+'ProbeBtn');const msg=$(cfg.prefix+'ProbeMsg');
  if(!btn||!msg)return;
  const original=btn.textContent;
  btn.disabled=true;btn.textContent='正在测试连接…';
  msg.className='hint probe-msg';msg.textContent='正在请求模型'+(kind==='tts'?'与音色':'')+'列表…';
  try{
    const r=await api('api/probe',{
      kind,
      style:$(cfg.prefix+'Style').value,
      baseUrl:$(cfg.prefix+'BaseUrl').value,
      apiKey:$(cfg.prefix+'ApiKey').value,
      clearKey:$(cfg.keyClear).checked,
    });
    const models=Array.isArray(r.models)?r.models:[];
    const voices=Array.isArray(r.voices)?r.voices:[];
    if(kind==='asr'){
      fillProbeSelect('asrModel',models,{fallback:$('asrModel').value});
    }else{
      fillProbeSelect('ttsModel',models,{fallback:$('ttsModel').value});
      fillProbeSelect('ttsVoice',voices,{allowEmpty:true,emptyLabel:'留空（默认 / 种子音色）',fallback:$('ttsVoice').value});
    }
    const notes=[].concat(Array.isArray(r.notes)?r.notes:[],Array.isArray(r.warnings)?r.warnings:[]);
    const summary='连接成功：获取 '+models.length+' 个模型'+(kind==='tts'?('、'+voices.length+' 个音色'):'');
    msg.className='hint probe-msg '+((Array.isArray(r.warnings)&&r.warnings.length)?'warn':'ok');
    msg.textContent=summary+(notes.length?('。'+notes.join('；')):'。');
  }catch(e){
    msg.className='hint probe-msg bad';
    msg.textContent='测试失败：'+(e&&e.message?e.message:'未知错误');
  }finally{
    btn.disabled=false;btn.textContent=original;
  }
}
$('asrProbeBtn').addEventListener('click',()=>runProbe('asr'));
$('ttsProbeBtn').addEventListener('click',()=>runProbe('tts'));
const TABS=['listen','speak','read','write'];
const tabEls=Array.from(document.querySelectorAll('[role="tab"][data-tab]'));
const panelEls=Array.from(document.querySelectorAll('[role="tabpanel"][data-panel]'));
const enableEls=Array.from(document.querySelectorAll('[data-enable-for]'));
const enableHints=Array.from(document.querySelectorAll('[data-enable-hint]'));
function activateTab(name,focus){
  for(const t of tabEls){const on=t.dataset.tab===name;t.setAttribute('aria-selected',on?'true':'false');t.tabIndex=on?0:-1;if(on&&focus)t.focus();}
  for(const p of panelEls){if(p.dataset.panel===name)p.removeAttribute('hidden');else p.setAttribute('hidden','');}
  for(const el of enableEls){if(el.dataset.enableFor===name)el.removeAttribute('hidden');else el.setAttribute('hidden','');}
  for(const el of enableHints){if(el.dataset.enableHint===name)el.removeAttribute('hidden');else el.setAttribute('hidden','');}
  const em=$('enableMsg');if(em){em.textContent='';em.className='enable-msg';}
}
tabEls.forEach((t,i)=>{
  t.tabIndex=t.getAttribute('aria-selected')==='true'?0:-1;
  t.addEventListener('click',()=>activateTab(t.dataset.tab,false));
  t.addEventListener('keydown',(e)=>{
    let next=-1;
    if(e.key==='ArrowDown'||e.key==='ArrowRight')next=(i+1)%tabEls.length;
    else if(e.key==='ArrowUp'||e.key==='ArrowLeft')next=(i-1+tabEls.length)%tabEls.length;
    else if(e.key==='Home')next=0;
    else if(e.key==='End')next=tabEls.length-1;
    if(next>=0){e.preventDefault();activateTab(tabEls[next].dataset.tab,true);}
  });
});
function syncDots(){
  for(const name of TABS){
    const box=$(name+'Enabled');
    const dot=document.querySelector('[data-dot="'+name+'"]');
    if(box&&dot)dot.classList.toggle('off',!box.checked);
  }
}
const FEATURE_NAMES={listen:'听（ASR）',speak:'说（TTS）',read:'读（多模态）',write:'写（文件/Shell）'};
function setEnableMsg(text,kind){
  const em=$('enableMsg');if(!em)return;
  em.className='enable-msg'+(kind?' '+kind:'');em.textContent=text||'';
}
for(const name of TABS){
  const box=$(name+'Enabled');
  if(!box)continue;
  box.addEventListener('change',async()=>{
    const next=box.checked;
    box.disabled=true;
    setEnableMsg((next?'正在启用':'正在停用')+'「'+FEATURE_NAMES[name]+'」…');
    try{
      const r=await api('api/config',{[name+'Enabled']:next,revision,apply:true});
      if(r.revision)revision=r.revision;
      renderApplyState(r.meta);
      syncDots();
      setEnableMsg('已即时生效：'+FEATURE_NAMES[name]+(next?' 已启用':' 已禁用')+'，无需手动保存。','ok');
    }catch(e){
      if(e.saved===true){
        if(e.revision)revision=e.revision;
        renderApplyState(e.meta);
        setEnableMsg('已保存但应用失败：'+(e.message||'未知错误')+'；可点击“重试应用已保存设置”。','bad');
      }else{
        box.checked=!next;syncDots();
        setEnableMsg((e.code==='conflict'?'保存冲突：请刷新页面后重试。':'切换失败：'+(e.message||'未知错误')),'bad');
      }
    }finally{box.disabled=false;}
  });
}
syncDots();
$('form').addEventListener('submit',(e)=>e.preventDefault());
function collect(){
  const ids=['asrStyle','asrBaseUrl','asrApiKey','asrModel','asrLanguage','asrTimeoutMs','ffmpegPath','ttsStyle','ttsBaseUrl','ttsApiKey','ttsModel','ttsVoice','ttsLanguage','ttsSeed','ttsMaxChars','ttsTimeoutMs','defaultPeer','readMode','readBaseUrl','readApiKey','readModel','readTimeoutMs','readMaxBytes','readMaxInlineBytes','readDetail','readLayout','readFocus','readSampleFps','readMaxFrames','readMaxChars','mediaTtlSeconds','mediaMaxMiB','mediaTotalMiB','workspaceRoot','fileReadMaxBytes','shellTimeoutMs','shellMaxOutputChars'];
  const out={};
  for(const id of ids){const el=$(id);if(!el)continue;out[id]=el.type==='number'?Number(el.value):el.value;}
  if(out.readSampleFps!==undefined)out.readSampleFps=Number(out.readSampleFps);
  for(const id of ['listenEnabled','speakEnabled','readEnabled','writeEnabled','keepAudio','clearAsrApiKey','clearTtsApiKey','clearReadApiKey']){const el=$(id);if(el)out[id]=el.checked;}
  return out;
}
$('saveBtn').onclick=async()=>{
  const msg=$('msg');msg.className='msg';msg.textContent='正在保存并应用…';$('saveBtn').disabled=true;
  try{
    const r=await api('api/config',{...collect(),revision,apply:true});
    if(r.revision)revision=r.revision;
    renderApplyState(r.meta);
    msg.className='msg ok';msg.textContent='已保存并生效。';
    $('asrApiKey').value='';$('ttsApiKey').value='';$('readApiKey').value='';for(const id of ['clearAsrApiKey','clearTtsApiKey','clearReadApiKey'])$(id).checked=false;
  }catch(e){
    msg.className='msg bad';
    if(e.saved===true){
      if(e.revision)revision=e.revision;
      renderApplyState(e.meta);
      msg.textContent='已保存但应用失败：'+(e.message||'未知错误')+'；可点击“重试应用已保存设置”。';
    }else if(e.code==='conflict'){
      msg.textContent='保存冲突：设置已被其他页面修改，请刷新页面后重试。';
    }else{
      msg.textContent=e.message||'保存失败';
    }
  }finally{$('saveBtn').disabled=false;}
};
$('retryBtn').onclick=async()=>{
  const msg=$('msg');msg.className='msg';msg.textContent='正在应用已保存设置…';$('retryBtn').disabled=true;$('saveBtn').disabled=true;
  try{
    const r=await api('api/apply',{revision});
    if(r.revision)revision=r.revision;
    renderApplyState(r.meta);
    msg.className='msg ok';msg.textContent='已应用已保存设置。';
  }catch(e){
    msg.className='msg bad';msg.textContent='应用失败：'+(e.message||'未知错误');
    if(e.revision)revision=e.revision;
    renderApplyState(e.meta);
  }finally{$('retryBtn').disabled=false;$('saveBtn').disabled=false;}
};
</script></body></html>`;
}

export type SaveResult = {
  ok: boolean;
  saved?: boolean;
  applied?: boolean;
  reloadRequired?: boolean;
  revision?: string;
  code?: string;
  error?: string;
};

export type ParentPageOptions = {
  snapshot(): Promise<{ config: RedactedSettings; workspaceRoot: string; canSendVoice: boolean; meta: ApplyMeta }>;
  save(patch: unknown, options?: { revision?: string; apply?: boolean }): Promise<SaveResult>;
  retryApply(revision?: string): Promise<SaveResult>;
  probe(input: ProbeInput, options?: { signal?: AbortSignal }): Promise<ProbeResult>;
};

export function registerSettingsPage(ctx: PluginContext, options: ParentPageOptions): void {
  ctx.web.page(
    BASE,
    async (_req: any, res: any) => {
      const snap = await options.snapshot();
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": CSP,
      });
      res.end(renderPage(snap.config, snap));
    },
    { title: "听说读写", settings: true, navigation: true },
  );

  ctx.web.api(BASE + "api/config", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 256 * 1024);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("请求体必须是 JSON 对象");
      const apply = body.apply === undefined ? true : body.apply === true;
      const revision = typeof body.revision === "string" ? body.revision : undefined;
      const patch: Record<string, unknown> = { ...body };
      delete patch.apply;
      delete patch.revision;
      const result = await options.save(patch, { revision, apply });
      const snap = await options.snapshot();
      jsonReply(res, result.ok ? 200 : 400, { ...result, ...snap });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/apply", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 4096);
      const revision = body && typeof body === "object" && !Array.isArray(body) && typeof body.revision === "string" ? body.revision : undefined;
      const result = await options.retryApply(revision);
      const snap = await options.snapshot();
      jsonReply(res, result.ok ? 200 : 400, { ...result, ...snap });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/probe", async (req: any, res: any, context?: { signal?: AbortSignal }) => {
    try {
      const body = await readBody(req, 16 * 1024);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("请求体必须是 JSON 对象");
      const result = await options.probe(body as ProbeInput, { signal: context?.signal });
      jsonReply(res, 200, result);
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/status", async (_req: any, res: any) => {
    try {
      const snap = await options.snapshot();
      jsonReply(res, 200, { ok: true, ...snap });
    } catch (error) {
      jsonReply(res, 500, { ok: false, error: errorMessage(error) });
    }
  });
}

export { redacted };
