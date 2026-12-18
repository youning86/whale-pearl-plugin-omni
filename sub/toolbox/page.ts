/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 工具管理子插件设置页：FFmpeg / Git 的安装状态、下载进度、显式安装/取消/删除。 */
import type { PluginContext } from "../../shared/context.ts";
import { errorMessage, isRecord, jsonReply, readBody } from "../../shared/http.ts";
import { CUSTOM_TOOL_MAX_BYTES, TOOL_LABELS, TOOL_IDS } from "../../shared/toolbox.ts";
import { ToolboxError, type ToolboxManager } from "./toolbox.ts";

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
  ".field{display:block;margin:8px 0 4px;font-size:12.5px;font-weight:600}",
  ".form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:2px 12px;margin-top:6px}",
  "input[type=text],select{width:100%;padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:Canvas;color:CanvasText;font:inherit}",
  "input[type=file]{font:inherit;color:CanvasText;max-width:100%}",
  ".custom-list{margin-top:4px}",
  ".source-box{margin-top:10px;padding-top:8px;border-top:1px dashed color-mix(in srgb,CanvasText 15%,transparent)}",
  "code{font-family:ui-monospace,Consolas,monospace;font-size:12px}",
].join("");

function renderToolCard(id: string, label: string): string {
  return `<section class="card" data-card="${id}">
<div class="tool-head"><h2>${label}</h2><span class="pill" id="badge-${id}">检查中</span></div>
<p class="hint" id="meta-${id}"></p>
<p class="hint" id="notes-${id}"></p>
<p class="status" id="status-${id}">正在读取工具状态…</p>
<progress id="progress-${id}" max="1" value="0" hidden aria-label="下载进度"></progress>
<div class="source-box">
<label class="field" for="url-${id}">下载地址（已预置可用地址，可改为自定义下载 URL；自定义 URL 自动识别单文件 / zip / gzip）</label>
<input id="url-${id}" type="text" placeholder="当前平台无预置清单时可填写自定义下载 URL">
<label class="field" for="sha-${id}">SHA-256（可选；自定义 URL 时建议填写，官方预置地址使用固定校验）</label>
<input id="sha-${id}" type="text" placeholder="64 位十六进制（可选）">
<div class="row actions">
<button type="button" class="primary" data-action="install" data-tool="${id}" disabled>下载并安装</button>
<button type="button" data-action="cancel" data-tool="${id}" hidden>取消</button>
<button type="button" data-action="remove" data-tool="${id}" hidden>删除</button>
</div>
<p class="msg" id="msg-${id}" role="status" aria-live="polite"></p>
</div>
<div class="source-box">
<label class="field" for="local-${id}">或使用本地路径（不下载，直接调用本机 / 容器内已有可执行文件）</label>
<input id="local-${id}" type="text" placeholder="例如 /usr/bin/${id} 或 C:\\path\\to\\${id}.exe">
<div class="row actions"><button type="button" data-action="use-local" data-tool="${id}">使用本地路径</button><span id="localHint-${id}" class="hint"></span></div>
</div>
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
<section class="card" id="customFormCard">
<h2>自定义工具（手动上传 / URL 获取）</h2>
<p class="hint">除固定清单外，可手动上传文件或填写 URL 获取自定义工具。工具 ID 填 <code>ffmpeg</code> 或 <code>git</code> 会作为对应内置工具的自定义版本（解析优先级：设置页自定义路径 &gt; 自定义工具 &gt; 固定清单版本 &gt; 系统 PATH）；其它 ID 作为通用自定义工具管理。仅安装可信来源；建议填写 SHA-256，留空时只校验大小与（压缩包的）结构。</p>
<div class="form-grid">
<div><label class="field" for="customId">工具 ID</label><input id="customId" type="text" placeholder="ffmpeg / git / 自定义 ID" pattern="[a-z0-9][a-z0-9_-]{0,31}"></div>
<div><label class="field" for="customName">显示名称（可选）</label><input id="customName" type="text" placeholder="留空使用工具 ID"></div>
<div><label class="field" for="customVersion">版本（可选）</label><input id="customVersion" type="text" placeholder="custom"></div>
<div><label class="field" for="customSource">获取方式</label><select id="customSource"><option value="url">URL 下载</option><option value="upload">本地上传</option></select></div>
<div id="customUrlField"><label class="field" for="customUrl">文件 URL</label><input id="customUrl" type="text" placeholder="https://… 或 http://…"></div>
<div id="customFileField" hidden><label class="field" for="customFile">选择本地文件</label><input id="customFile" type="file"></div>
<div><label class="field" for="customExecutable">可执行文件（可选）</label><input id="customExecutable" type="text" placeholder="自动识别；ZIP 内路径如 bin/ffmpeg"></div>
<div><label class="field" for="customArchive">包类型</label><select id="customArchive"><option value="auto">auto（按文件头识别）</option><option value="raw">raw 单文件</option><option value="zip">zip 压缩包</option><option value="gzip">gzip 单文件</option></select></div>
<div><label class="field" for="customSha256">SHA-256（可选，建议填写）</label><input id="customSha256" type="text" placeholder="64 位十六进制"></div>
</div>
<div class="row actions"><button type="button" class="primary" id="customInstallBtn">开始安装自定义工具</button><span id="customFormMsg" class="msg" role="status" aria-live="polite"></span></div>
<p class="hint">文件或下载上限 512 MiB；ZIP 解压上限 1 GiB / 4000 个文件，只解压普通文件并拒绝路径穿越/符号链接。自定义工具安装后保存在插件自己的 data/tools/custom 目录，可随时删除。</p>
</section>
<div class="custom-list" id="customList"></div>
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
    const urlInput=$('url-'+id),shaInput=$('sha-'+id),localInput=$('local-'+id),localHint=$('localHint-'+id);
    if(urlInput&&document.activeElement!==urlInput)urlInput.value=tool.downloadUrl||'';
    if(localInput&&document.activeElement!==localInput)localInput.value=tool.localPath||'';
    if(shaInput&&document.activeElement!==shaInput&&!shaInput.dataset.touched)shaInput.value='';
    if(localHint)localHint.textContent=tool.sourceMode==='local'?(tool.localPathExists===false?'当前使用本地路径（未检测到该文件）':'当前使用本地路径'):(tool.localPath?'已保存本地路径（当前未启用；点上方下载会切回下载）':'');
    let badgeText='未安装',badgeClass='';
    if(tool.busy){badgeText='进行中';badgeClass='busy';}
    else if(tool.phase==='error'){badgeText='出错';badgeClass='bad';}
    else if(tool.installedSource==='local'){badgeText='使用本地路径';badgeClass='busy';}
    else if(tool.installedSource==='custom'){badgeText='已安装（自定义下载）';badgeClass='ready';}
    else if(tool.installed){badgeText='已安装';badgeClass='ready';}
    else if(tool.phase==='cancelled'){badgeText='已取消';badgeClass='warn';}
    else if(!tool.supported){badgeText='无预置清单';badgeClass='warn';}
    badge.textContent=badgeText;badge.className='pill'+(badgeClass?' '+badgeClass:'');
    if(tool.supported){
      meta.textContent='预置版本 '+tool.version+' · 许可 '+tool.license+' · 下载大小约 '+fmtBytes(tool.downloadBytes||0)+' · 来源 '+tool.source;
    }else{
      meta.textContent='当前平台 '+tool.platform+' 暂无预置固定清单'+(tool.supportedPlatforms?'（有预置清单的平台：'+tool.supportedPlatforms.join('、')+'）':'')+'；可在上方填写自定义下载 URL（自动识别 raw / zip / gzip），或在下方填写本地路径直接调用。';
    }
    notes.textContent=(tool.notes||[]).join(' ');
    notes.hidden=!(tool.notes&&tool.notes.length);
    if(tool.busy){
      const pct=tool.totalBytes>0?Math.min(1,Math.max(0,tool.downloadedBytes/tool.totalBytes)):0;
      progress.hidden=false;
      if(tool.totalBytes>0){progress.value=pct;}else{progress.removeAttribute('value');}
      const bytesText=tool.totalBytes>0?fmtBytes(tool.downloadedBytes)+' / '+fmtBytes(tool.totalBytes):fmtBytes(tool.downloadedBytes);
      status.textContent=(PHASES[tool.phase]||'处理中')+'：'+bytesText+(tool.message?' · '+tool.message:'');
    }else{
      progress.hidden=true;progress.value=0;progress.removeAttribute('value');
      if(tool.phase==='error'&&tool.error){
        status.textContent='安装失败：'+tool.error.error;
      }else if(tool.installedSource==='local'){
        status.textContent='正在使用本地路径：'+(tool.localPath||'')+(tool.localPathExists===false?'（当前未检测到该文件）':'');
      }else if(tool.installedSource==='custom'){
        const when=tool.installedAt?new Date(tool.installedAt).toLocaleString():'';
        status.textContent='已安装自定义下载版本 '+tool.installedVersion+(when?' · 安装时间 '+when:'')+' · 可执行：'+(tool.executables||[]).join('、');
      }else if(tool.installed){
        const when=tool.installedAt?new Date(tool.installedAt).toLocaleString():'';
        status.textContent='已安装预置版本 '+tool.installedVersion+(when?' · 安装时间 '+when:'')+' · 可执行：'+(tool.executables||[]).join('、');
      }else if(tool.phase==='cancelled'){
        status.textContent='上次下载已取消，未安装任何文件。';
      }else if(!tool.supported){
        status.textContent='未安装任何文件；请填写自定义下载 URL 或使用本地路径。';
      }else{
        status.textContent='尚未安装。可点击“下载并安装”使用上方地址，或使用本地路径。';
      }
    }
    installBtn.disabled=requesting||tool.busy;
    installBtn.textContent=tool.installed?'重新安装/切换为下载':'下载并安装';
    cancelBtn.hidden=!tool.busy;
    cancelBtn.disabled=requesting;
    removeBtn.hidden=tool.busy||!(tool.installed||tool.phase==='error'||tool.phase==='cancelled');
    removeBtn.textContent=tool.installedSource==='local'?'清除本地/删除':'删除';
    removeBtn.disabled=requesting;
  }
  renderCustom(Array.isArray(state.custom)?state.custom:[]);
}
function renderCustom(items){
  const root=$('customList');if(!root)return;
  root.replaceChildren();
  if(!items.length){
    const p=document.createElement('p');p.className='hint';p.textContent='尚未添加自定义工具。';root.appendChild(p);return;
  }
  for(const tool of items){
    const card=document.createElement('section');card.className='card';card.dataset.customCard=tool.id;
    const head=document.createElement('div');head.className='tool-head';
    const h2=document.createElement('h2');h2.textContent='自定义：'+(tool.name||tool.id);
    const badge=document.createElement('span');badge.className='pill';
    if(tool.busy){badge.textContent='进行中';badge.classList.add('busy');}
    else if(tool.phase==='error'){badge.textContent='出错';badge.classList.add('bad');}
    else if(tool.installed){badge.textContent='已安装';badge.classList.add('ready');}
    else if(tool.phase==='cancelled'){badge.textContent='已取消';badge.classList.add('warn');}
    else{badge.textContent='未安装';}
    head.append(h2,badge);card.appendChild(head);
    const meta=document.createElement('p');meta.className='hint';
    const bits=['ID '+tool.id,'版本 '+(tool.installedVersion||tool.version||'custom'),'来源 '+(tool.sourceType==='url'?(tool.sourceUrl||'URL'):('上传'+(tool.filename?'（'+tool.filename+'）':'')))];
    if(tool.executable)bits.push('可执行 '+tool.executable);
    if(tool.archive)bits.push('包类型 '+tool.archive);
    if(tool.sizeBytes!==undefined)bits.push('解压后 '+fmtBytes(tool.sizeBytes));
    meta.textContent=bits.join(' · ');card.appendChild(meta);
    if(tool.sha256){const sha=document.createElement('p');sha.className='hint';sha.textContent='SHA-256 '+tool.sha256;card.appendChild(sha);}
    if(Array.isArray(tool.notes)&&tool.notes.length){const notes=document.createElement('p');notes.className='hint';notes.textContent=tool.notes.join(' ');card.appendChild(notes);}
    const status=document.createElement('p');status.className='status';
    if(tool.busy){
      const bytesText=tool.totalBytes>0?fmtBytes(tool.downloadedBytes)+' / '+fmtBytes(tool.totalBytes):fmtBytes(tool.downloadedBytes||0);
      status.textContent=(PHASES[tool.phase]||'处理中')+'：'+bytesText+(tool.message?' · '+tool.message:'');
    }else if(tool.phase==='error'&&tool.error){
      status.textContent='安装失败：'+tool.error.error;
    }else if(tool.installed){
      const when=tool.installedAt?new Date(tool.installedAt).toLocaleString():'';
      status.textContent='已安装版本 '+(tool.installedVersion||tool.version)+(when?' · 安装时间 '+when:'')+' · 可执行：'+(tool.executables||[]).join('、');
    }else if(tool.phase==='cancelled'){
      status.textContent='上次安装已取消，未安装任何文件。';
    }else{
      status.textContent='尚未安装。';
    }
    card.appendChild(status);
    const progress=document.createElement('progress');progress.max=1;progress.value=0;progress.hidden=true;progress.setAttribute('aria-label','安装进度');
    if(tool.busy){
      progress.hidden=false;
      if(tool.totalBytes>0){progress.value=Math.min(1,Math.max(0,(tool.downloadedBytes||0)/tool.totalBytes));}else{progress.removeAttribute('value');}
    }
    card.appendChild(progress);
    const row=document.createElement('div');row.className='row actions';
    const cancelBtn=document.createElement('button');cancelBtn.type='button';cancelBtn.textContent='取消';cancelBtn.dataset.customAction='cancel';cancelBtn.dataset.customId=tool.id;cancelBtn.hidden=!tool.busy;cancelBtn.disabled=requesting;
    const removeBtn=document.createElement('button');removeBtn.type='button';removeBtn.textContent='删除';removeBtn.dataset.customAction='remove';removeBtn.dataset.customId=tool.id;removeBtn.hidden=tool.busy||!(tool.installed||tool.phase==='error'||tool.phase==='cancelled');removeBtn.disabled=requesting;
    row.append(cancelBtn,removeBtn);card.appendChild(row);
    root.appendChild(card);
  }
}
async function refresh(){
  try{
    // 宿主 ctx.web.api 只注册 POST 路由（GET 会 404「接口不存在」）。
    state=await post('api/state');render();
    const custom=Array.isArray(state.custom)?state.custom:[];
    const busy=state.tools.some(t=>t.busy)||custom.some(t=>t.busy);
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
  if(action==='remove'&&!confirm('确定删除/清除 '+id+' 的下载安装文件或本地路径选择？相关功能会回退到下一个可用版本或系统命令。'))return;
  const urlValue=($('url-'+id)?.value||'').trim();
  const shaValue=($('sha-'+id)?.value||'').trim();
  const localValue=($('local-'+id)?.value||'').trim();
  if(action==='use-local'&&!localValue){setMsg(id,'请先填写本地可执行文件路径。','bad');return;}
  requesting=true;render();
  try{
    if(action==='install'){
      setMsg(id,'正在提交下载安装请求…');
      const d=await post('api/install',{tool:id,url:urlValue,sha256:shaValue});
      if(d.state)state.tools=state.tools.map(t=>t.id===id?d.state:t);
      setMsg(id,'已开始下载并安装，页面会自动刷新进度。');
    }else if(action==='use-local'){
      setMsg(id,'正在保存本地路径…');
      const d=await post('api/source',{tool:id,mode:'local',localPath:localValue});
      if(d.state)state.tools=state.tools.map(t=>t.id===id?d.state:t);
      setMsg(id,'已切换为使用本地路径。','ok');
    }else if(action==='cancel'){
      setMsg(id,'正在取消…');
      const d=await post('api/cancel',{tool:id});
      if(d.state)state.tools=state.tools.map(t=>t.id===id?d.state:t);
      setMsg(id,'已请求取消。');
    }else if(action==='remove'){
      setMsg(id,'正在删除…');
      await post('api/remove',{tool:id});
      setMsg(id,'已删除安装文件/清除本地选择。','ok');
    }
  }catch(e){
    setMsg(id,e.message||'操作失败','bad');
  }finally{
    requesting=false;
    await refresh();
  }
});
document.addEventListener('click',async(ev)=>{
  const btn=ev.target.closest('button[data-custom-action]');
  if(!btn||requesting)return;
  const action=btn.dataset.customAction,id=btn.dataset.customId;
  const msg=$('customFormMsg');
  if(action==='remove'&&!confirm('确定删除自定义工具 '+id+'？安装文件会被移除，相关功能将回退到下一个可用版本或系统命令。'))return;
  requesting=true;btn.disabled=true;
  try{
    if(action==='cancel'){
      msg.className='msg';msg.textContent='正在取消…';
      await post('api/custom/cancel',{id});
      msg.textContent='已请求取消。';
    }else if(action==='remove'){
      msg.className='msg';msg.textContent='正在删除…';
      await post('api/custom/remove',{id});
      msg.className='msg ok';msg.textContent='已删除自定义工具 '+id+'。';
    }
  }catch(e){
    msg.className='msg bad';msg.textContent=(e&&e.message)||'操作失败';
  }finally{
    requesting=false;
    await refresh();
  }
});
const customSourceEl=$('customSource');
function syncCustomSource(){
  const upload=customSourceEl.value==='upload';
  $('customUrlField').hidden=upload;
  $('customFileField').hidden=!upload;
}
customSourceEl.addEventListener('change',syncCustomSource);
syncCustomSource();
function encodeHeaderMeta(value){
  const bytes=new TextEncoder().encode(JSON.stringify(value));
  let binary='';for(const byte of bytes)binary+=String.fromCharCode(byte);
  return btoa(binary).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
}
$('customInstallBtn').addEventListener('click',async()=>{
  if(requesting)return;
  const btn=$('customInstallBtn'),msg=$('customFormMsg');
  const source=customSourceEl.value;
  const meta={
    id:$('customId').value.trim(),
    name:$('customName').value.trim(),
    version:$('customVersion').value.trim(),
    executable:$('customExecutable').value.trim(),
    archive:$('customArchive').value,
    sha256:$('customSha256').value.trim(),
  };
  msg.className='msg';msg.textContent='';
  if(!meta.id){msg.className='msg bad';msg.textContent='请填写工具 ID。';return;}
  requesting=true;btn.disabled=true;
  try{
    if(source==='url'){
      const url=$('customUrl').value.trim();
      if(!url)throw new Error('请填写要下载的 URL。');
      msg.textContent='正在提交下载任务…';
      await post('api/custom/url',{...meta,url});
      msg.className='msg ok';msg.textContent='已开始下载并安装，页面会自动刷新进度。';
    }else{
      const file=$('customFile').files&&$('customFile').files[0];
      if(!file)throw new Error('请选择要上传的文件。');
      if(file.size===0)throw new Error('上传文件为空。');
      if(file.size>512*1024*1024)throw new Error('上传文件超过 512 MiB 上限。');
      msg.textContent='正在上传 '+file.name+'（'+fmtBytes(file.size)+'）…';
      const r=await fetch(BASE+'api/custom/upload',{
        method:'POST',
        headers:{'Content-Type':'application/octet-stream','X-Toolbox-Meta':encodeHeaderMeta({...meta,filename:file.name})},
        body:file,
      });
      const d=await r.json().catch(()=>null);
      if(!r.ok||!d||d.ok===false)throw new Error((d&&d.error)||('HTTP '+r.status));
      msg.className='msg ok';msg.textContent='已上传并开始安装，页面会自动刷新进度。';
      $('customFile').value='';
    }
    await refresh();
  }catch(e){
    msg.className='msg bad';msg.textContent=(e&&e.message)||'操作失败';
  }finally{
    requesting=false;btn.disabled=false;
  }
});
refresh();
</script></body></html>`;
}

function toolFromBody(body: unknown): string {
  if (!isRecord(body) || typeof body.tool !== "string" || !body.tool.trim()) throw new Error("缺少参数 tool（ffmpeg / git）");
  return body.tool.trim();
}

function customIdFromBody(body: unknown): string {
  if (!isRecord(body) || typeof body.id !== "string" || !body.id.trim()) throw new Error("缺少参数 id");
  return body.id.trim();
}

function probeErrorStatus(error: unknown): number {
  const code = (error as any)?.code;
  if (code === "size_limit") return 413;
  if (code === "busy") return 409;
  if (code === "stopped") return 503;
  return 400;
}

function errorBody(error: unknown): Record<string, unknown> {
  return { ok: false, error: errorMessage(error), ...(typeof (error as any)?.code === "string" ? { code: (error as any).code } : {}) };
}

function decodeToolboxMeta(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 16384) throw new ToolboxError("invalid_input", "缺少或无效的 X-Toolbox-Meta 元数据。");
  try {
    let encoded = raw.trim().replace(/-/g, "+").replace(/_/g, "/");
    while (encoded.length % 4) encoded += "=";
    const parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    if (!isRecord(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    throw new ToolboxError("invalid_input", "X-Toolbox-Meta 元数据格式无效。");
  }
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
      jsonReply(res, 200, { ok: true, platform: status.platform, tools: status.tools, custom: status.custom });
    } catch (error) {
      jsonReply(res, 500, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/install", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 8192);
      const tool = toolFromBody(body);
      const result = await manager.installTool(tool, {
        url: isRecord(body) ? body.url : undefined,
        sha256: isRecord(body) ? body.sha256 : undefined,
      });
      jsonReply(res, 202, { ok: true, started: result.started, state: result.state });
    } catch (error) {
      jsonReply(res, probeErrorStatus(error), errorBody(error));
    }
  });

  ctx.web.api(BASE + "api/source", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 8192);
      if (!isRecord(body)) throw new Error("请求体必须是 JSON 对象");
      const tool = toolFromBody(body);
      const state = await manager.setToolSource(tool, {
        ...(Object.prototype.hasOwnProperty.call(body, "mode") ? { mode: body.mode } : {}),
        ...(Object.prototype.hasOwnProperty.call(body, "localPath") ? { localPath: body.localPath } : {}),
        ...(Object.prototype.hasOwnProperty.call(body, "downloadUrl") ? { downloadUrl: body.downloadUrl } : {}),
      });
      jsonReply(res, 200, { ok: true, state });
    } catch (error) {
      jsonReply(res, probeErrorStatus(error), errorBody(error));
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

  ctx.web.api(BASE + "api/custom/url", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 8192);
      if (!isRecord(body)) throw new ToolboxError("invalid_input", "请求体必须是 JSON 对象。");
      const result = manager.installCustomUrl(body);
      jsonReply(res, 202, { ok: true, started: result.started, state: result.state });
    } catch (error) {
      jsonReply(res, probeErrorStatus(error), errorBody(error));
    }
  });

  ctx.web.api(BASE + "api/custom/upload", async (req: any, res: any, context?: { signal?: AbortSignal }) => {
    try {
      const meta = decodeToolboxMeta(req.headers?.["x-toolbox-meta"]);
      const declared = Number(req.headers?.["content-length"] ?? NaN);
      if (Number.isFinite(declared) && declared > CUSTOM_TOOL_MAX_BYTES) {
        throw new ToolboxError("size_limit", "上传文件超过 512 MiB 上限。");
      }
      const result = await manager.uploadCustom(meta, req, { signal: context?.signal });
      jsonReply(res, 202, { ok: true, started: result.started, state: result.state });
    } catch (error) {
      jsonReply(res, probeErrorStatus(error), errorBody(error));
    }
  });

  ctx.web.api(BASE + "api/custom/cancel", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 4096);
      const state = manager.cancelCustom(customIdFromBody(body));
      jsonReply(res, 200, { ok: true, state });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/custom/remove", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 4096);
      const result = await manager.removeCustom(customIdFromBody(body));
      jsonReply(res, 200, { ok: true, removed: result.removed, state: result.state });
    } catch (error) {
      jsonReply(res, probeErrorStatus(error), errorBody(error));
    }
  });
}
