/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 工具管理子插件设置页：FFmpeg / Git 的安装状态、下载进度、显式安装/取消/删除。 */
import type { PluginContext } from "../../shared/context.ts";
import { errorMessage, isRecord, jsonReply, readBody } from "../../shared/http.ts";
import { TOOL_LABELS, TOOL_IDS } from "../../shared/toolbox.ts";
import type { ToolboxManager } from "./toolbox.ts";

export const BASE = "/plugins/omni/toolbox/";
const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'";

const STYLE = [
  ":root{color-scheme:light dark}",
  "*{box-sizing:border-box}",
  "body{margin:0;font:14px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;background:Canvas;color:CanvasText}",
  "main{max-width:900px;margin:0 auto;padding:22px 18px 64px}",
  "h1{font-size:20px;margin:0 0 4px}",
  "h2{font-size:15px;margin:0}",
  ".muted{color:GrayText}",
  ".card{border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;padding:14px 16px;margin:14px 0}",
  ".tool-head{display:flex;align-items:center;gap:10px;justify-content:space-between;flex-wrap:wrap}",
  ".pill{display:inline-block;font-size:12px;padding:2px 9px;border-radius:20px;background:color-mix(in srgb,CanvasText 8%,Canvas);color:GrayText;white-space:nowrap}",
  ".pill.ready{background:color-mix(in srgb,#1a7f37 14%,Canvas);color:#1a7f37}",
  ".pill.busy{background:color-mix(in srgb,#1f6feb 13%,Canvas);color:#1f6feb}",
  ".pill.warn{background:color-mix(in srgb,#9a6700 15%,Canvas);color:#9a6700}",
  ".pill.bad{background:color-mix(in srgb,#cf222e 12%,Canvas);color:#cf222e}",
  ".row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}",
  ".hint{font-size:12px;color:GrayText;margin:4px 0 0;overflow-wrap:anywhere}",
  ".status{margin:10px 0 6px;font-size:13.5px;min-height:22px;overflow-wrap:anywhere}",
  ".msg{margin:6px 0 0;font-size:13px;min-height:20px}",
  ".ok{color:#1a7f37}.bad{color:#cf222e}",
  "progress{width:100%;height:9px;margin:6px 0 8px;accent-color:#1f6feb}",
  "button{padding:8px 14px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:color-mix(in srgb,CanvasText 8%,Canvas);color:CanvasText;font:inherit;cursor:pointer}",
  "button.primary{background:#1f6feb;border-color:#1f6feb;color:#fff}",
  "button:disabled{opacity:.5;cursor:default}",
  "code{font-family:ui-monospace,Consolas,monospace;font-size:12px}",
].join("");

function renderToolCard(id: string, label: string): string {
  return `<section class="card" data-card="${id}">
<div class="tool-head"><h2>${label}</h2><span class="pill" id="badge-${id}">检查中</span></div>
<p class="hint" id="meta-${id}"></p>
<p class="hint" id="notes-${id}"></p>
<p class="status" id="status-${id}">正在读取工具状态…</p>
<progress id="progress-${id}" max="1" value="0" hidden aria-label="下载进度"></progress>
<div class="row actions">
<button type="button" class="primary" data-action="install" data-tool="${id}" disabled>下载并安装</button>
<button type="button" data-action="cancel" data-tool="${id}" hidden>取消</button>
<button type="button" data-action="remove" data-tool="${id}" hidden>删除</button>
</div>
<p class="msg" id="msg-${id}" role="status" aria-live="polite"></p>
</section>`;
}

export function renderToolboxPage(): string {
  const cards = TOOL_IDS.map((id) => renderToolCard(id, TOOL_LABELS[id])).join("\n");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>工具管理</title><style>${STYLE}</style></head><body><main>
<h1>工具管理（omni/toolbox）</h1>
<p class="muted">管理本插件使用的外部工具：FFmpeg（视频抽帧 / 音频转码）与 Git（Git 子插件的本机后端）。<strong>工具不会提前预置进插件包</strong>，只在本页点击按钮后从固定版本、固定 HTTPS 来源下载到插件自己的 data/tools 目录，经过大小与 SHA-256 校验后安装；工具调用、插件启动和打开本页都不会静默下载。</p>
<p class="hint">安装完成后，「读 / 听」的视频/音频处理与 Git 子插件的 auto/system 后端会自动优先使用这里安装的工具；也可在各自设置页填写自定义路径覆盖。删除只移除工具管理下载的文件，不影响聊天数据。</p>
${cards}
<p class="hint">平台：<code id="platform">检查中</code>。下载与解压需要可写的插件 data 目录；取消会中止当前下载并清理临时文件，已完成的安装不受影响。</p>
</main><script>
const BASE=${JSON.stringify(BASE)};
const IDS=${JSON.stringify(TOOL_IDS)};
const $=(id)=>document.getElementById(id);
const PHASES={idle:'等待操作',downloading:'正在下载',extracting:'正在解压并校验',verifying:'正在校验可执行文件',installing:'正在安装',done:'已安装',error:'安装失败',cancelled:'已取消'};
const fmtBytes=(n)=>n>0?(n/1048576).toFixed(1)+' MiB':'0 MiB';
let state=null,poll=null,requesting=false;
function post(path,body){
  return fetch(BASE+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})}).then(async r=>{
    const d=await r.json().catch(()=>null);
    if(!r.ok||!d||d.ok===false)throw new Error((d&&d.error)||('HTTP '+r.status));
    return d;
  });
}
function setMsg(id,text,kind){
  const el=$('msg-'+id);if(!el)return;
  el.className='msg'+(kind?' '+kind:'');el.textContent=text||'';
}
function render(){
  if(!state)return;
  $('platform').textContent=state.platform||'-';
  for(const tool of state.tools){
    const id=tool.id;
    const card=document.querySelector('[data-card="'+id+'"]');
    if(!card)continue;
    const badge=$('badge-'+id),meta=$('meta-'+id),notes=$('notes-'+id),status=$('status-'+id),progress=$('progress-'+id);
    const installBtn=card.querySelector('[data-action="install"]');
    const cancelBtn=card.querySelector('[data-action="cancel"]');
    const removeBtn=card.querySelector('[data-action="remove"]');
    let badgeText='未安装',badgeClass='';
    if(!tool.supported){badgeText='当前平台不支持';badgeClass='warn';}
    else if(tool.busy){badgeText='进行中';badgeClass='busy';}
    else if(tool.phase==='error'){badgeText='出错';badgeClass='bad';}
    else if(tool.installed){badgeText='已安装';badgeClass='ready';}
    else if(tool.phase==='cancelled'){badgeText='已取消';badgeClass='warn';}
    badge.textContent=badgeText;badge.className='pill'+(badgeClass?' '+badgeClass:'');
    if(tool.supported){
      meta.textContent='固定版本 '+tool.version+' · 许可 '+tool.license+' · 下载大小约 '+fmtBytes(tool.downloadBytes||0)+' · 来源 '+tool.source;
      notes.textContent=(tool.notes||[]).join(' ');
      notes.hidden=!(tool.notes&&tool.notes.length);
    }else{
      meta.textContent='当前平台 '+tool.platform+' 暂无固定下载清单'+(tool.supportedPlatforms?'（支持：'+tool.supportedPlatforms.join('、')+'）':'')+'。可在对应功能设置中填写本机路径'+(id==='git'?'，或使用内置 Git 后端':'')+'。';
      notes.textContent='';notes.hidden=true;
    }
    if(tool.busy){
      const pct=tool.totalBytes>0?Math.min(1,Math.max(0,tool.downloadedBytes/tool.totalBytes)):0;
      progress.hidden=false;
      if(tool.totalBytes>0){progress.value=pct;}else{progress.removeAttribute('value');}
      const bytesText=tool.totalBytes>0?fmtBytes(tool.downloadedBytes)+' / '+fmtBytes(tool.totalBytes):fmtBytes(tool.downloadedBytes);
      status.textContent=(PHASES[tool.phase]||'处理中')+'：'+bytesText+(tool.message?' · '+tool.message:'');
    }else{
      progress.hidden=true;progress.value=0;progress.removeAttribute('value');
      if(!tool.supported){
        status.textContent='未安装任何文件。';
      }else if(tool.phase==='error'&&tool.error){
        status.textContent='安装失败：'+tool.error.error;
      }else if(tool.installed){
        const when=tool.installedAt?new Date(tool.installedAt).toLocaleString():'';
        status.textContent='已安装版本 '+tool.installedVersion+(when?' · 安装时间 '+when:'')+' · 可执行：'+(tool.executables||[]).join('、');
      }else if(tool.phase==='cancelled'){
        status.textContent='上次下载已取消，未安装任何文件。';
      }else{
        status.textContent='尚未安装。点击下方“下载并安装”开始下载并校验。';
      }
    }
    installBtn.disabled=requesting||!tool.supported||tool.busy;
    installBtn.textContent=tool.installed?'重新安装':'下载并安装';
    cancelBtn.hidden=!tool.busy;
    cancelBtn.disabled=requesting;
    removeBtn.hidden=!(tool.installed&&!tool.busy);
    removeBtn.disabled=requesting;
  }
}
async function refresh(){
  try{
    const r=await fetch(BASE+'api/state');
    const d=await r.json().catch(()=>null);
    if(!r.ok||!d||d.ok===false)throw new Error((d&&d.error)||('HTTP '+r.status));
    state=d;render();
    const busy=state.tools.some(t=>t.busy);
    if(busy&&!poll)poll=setInterval(refresh,1000);
    if(!busy&&poll){clearInterval(poll);poll=null;}
  }catch(e){
    $('platform').textContent='状态读取失败';
    for(const id of IDS)setMsg(id,e.message||'状态读取失败','bad');
  }
}
document.addEventListener('click',async(ev)=>{
  const btn=ev.target.closest('button[data-action]');
  if(!btn||requesting)return;
  const action=btn.dataset.action,id=btn.dataset.tool;
  if(!IDS.includes(id))return;
  if(action==='remove'&&!confirm('确定删除工具管理下载的 '+id+'？安装文件会被移除，相关功能将回退到自定义路径/系统命令或内置实现。'))return;
  requesting=true;render();
  try{
    if(action==='install'){
      setMsg(id,'正在提交安装请求…');
      const d=await post('api/install',{tool:id});
      if(d.state)state.tools=state.tools.map(t=>t.id===id?d.state:t);
      setMsg(id,'已开始下载，页面会自动刷新进度。');
    }else if(action==='cancel'){
      setMsg(id,'正在取消…');
      const d=await post('api/cancel',{tool:id});
      if(d.state)state.tools=state.tools.map(t=>t.id===id?d.state:t);
      setMsg(id,'已请求取消。');
    }else if(action==='remove'){
      setMsg(id,'正在删除…');
      await post('api/remove',{tool:id});
      setMsg(id,'已删除安装文件。','ok');
    }
  }catch(e){
    setMsg(id,e.message||'操作失败','bad');
  }finally{
    requesting=false;
    await refresh();
  }
});
refresh();
</script></body></html>`;
}

function toolFromBody(body: unknown): string {
  if (!isRecord(body) || typeof body.tool !== "string" || !body.tool.trim()) throw new Error("缺少参数 tool（ffmpeg / git）");
  return body.tool.trim();
}

export type ToolboxPageOptions = { manager: ToolboxManager };

export function registerToolboxPage(ctx: PluginContext, options: ToolboxPageOptions): void {
  const manager = options.manager;
  ctx.web.page(
    BASE,
    async (_req: any, res: any) => {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": CSP,
      });
      res.end(renderToolboxPage());
    },
    { title: "工具管理", settings: true, navigation: true },
  );

  ctx.web.api(BASE + "api/state", async (_req: any, res: any) => {
    try {
      const status = manager.status();
      jsonReply(res, 200, { ok: true, platform: status.platform, tools: status.tools });
    } catch (error) {
      jsonReply(res, 500, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/install", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 4096);
      const tool = toolFromBody(body);
      const result = manager.install(tool);
      jsonReply(res, 202, { ok: true, started: result.started, state: result.state });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error), ...(typeof (error as any)?.code === "string" ? { code: (error as any).code } : {}) });
    }
  });

  ctx.web.api(BASE + "api/cancel", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 4096);
      const tool = toolFromBody(body);
      const state = manager.cancel(tool);
      jsonReply(res, 200, { ok: true, state });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/remove", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 4096);
      const tool = toolFromBody(body);
      const result = await manager.remove(tool);
      jsonReply(res, 200, { ok: true, removed: result.removed, state: result.state });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });
}
