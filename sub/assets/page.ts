/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 资产库子插件页面：设置、筛选、上传/导入、画廊、详情编辑与下载。 */
import type { PluginContext } from "../../shared/context.ts";
import { errorMessage, escapeHtml, isRecord, jsonReply, readBody } from "../../shared/http.ts";
import type { AssetConfig } from "./assets.ts";
import type { AssetLibrary } from "./assets.ts";

export const BASE = "/plugins/omni/assets/";
const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; base-uri 'none'; form-action 'self'";

const STYLE = [
  ":root{color-scheme:light dark}",
  "[hidden]{display:none!important}",
  "*{box-sizing:border-box}",
  "body{margin:0;font:14px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;background:Canvas;color:CanvasText}",
  "main{max-width:1120px;margin:0 auto;padding:22px 18px 72px}",
  "h1{font-size:20px;margin:0 0 4px}",
  "h2{font-size:15px;margin:0 0 8px}",
  ".muted{color:GrayText;margin:6px 0}",
  ".hint{font-size:12px;color:GrayText;margin:4px 0 0;overflow-wrap:anywhere}",
  ".card{border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;padding:14px 16px;margin:14px 0}",
  ".grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px 16px}",
  ".row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}",
  ".title-enable{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;margin:8px 0 8px}",
  ".enable-line{display:inline-flex;align-items:center;gap:8px;font-weight:600;font-size:14px;cursor:pointer;margin:0}",
  ".enable-msg{margin:0;font-size:12.5px;min-height:0;color:GrayText}",
  ".enable-msg.ok{color:#1a7f37}.enable-msg.bad{color:#cf222e}",
  "label.check{display:flex;align-items:center;gap:7px;margin:8px 0;font-weight:500;cursor:pointer}",
  "label.field{display:block;margin:8px 0 4px;font-size:12.5px;font-weight:600}",
  "input[type=text],input[type=number],select,textarea{width:100%;padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:Canvas;color:CanvasText;font:inherit}",
  "textarea{min-height:80px;resize:vertical}",
  "input[type=checkbox]{width:16px;height:16px}",
  "button{padding:8px 14px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:color-mix(in srgb,CanvasText 8%,Canvas);color:CanvasText;font:inherit;cursor:pointer}",
  "button.primary{background:#1f6feb;border-color:#1f6feb;color:#fff}",
  "button.danger{color:#cf222e;border-color:color-mix(in srgb,#cf222e 45%,transparent)}",
  "button:disabled{opacity:.5;cursor:default}",
  ".toolbar{display:flex;gap:10px;flex-wrap:wrap;align-items:center}",
  ".toolbar select,.toolbar input[type=text]{width:auto;min-width:130px;flex:1 1 150px}",
  ".gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:14px;margin-top:14px}",
  ".asset-card{border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;overflow:hidden;background:Canvas;cursor:pointer;display:flex;flex-direction:column}",
  ".asset-card:hover{border-color:#1f6feb}",
  ".thumb{height:160px;background:color-mix(in srgb,CanvasText 6%,Canvas);display:flex;align-items:center;justify-content:center;overflow:hidden;position:relative}",
  ".thumb img{width:100%;height:100%;object-fit:cover;display:block}",
  ".big-icon{font-size:44px;line-height:1;opacity:.7}",
  ".ext-badge{position:absolute;right:8px;bottom:8px;font-size:11px;padding:1px 7px;border-radius:10px;background:color-mix(in srgb,Canvas 82%,transparent);border:1px solid color-mix(in srgb,CanvasText 20%,transparent)}",
  ".asset-body{padding:9px 11px 11px;display:flex;flex-direction:column;gap:5px}",
  ".asset-title{font-weight:600;font-size:13.5px;line-height:1.35;word-break:break-word;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}",
  ".asset-meta{display:flex;gap:5px;flex-wrap:wrap;align-items:center;font-size:11.5px}",
  ".tag{padding:1px 7px;border-radius:10px;background:color-mix(in srgb,CanvasText 8%,Canvas);color:GrayText}",
  ".tag.kind{color:#1f6feb;background:color-mix(in srgb,#1f6feb 10%,Canvas)}",
  ".tag.fav{color:#9a6700}",
  ".asset-sub{font-size:11.5px;color:GrayText}",
  ".asset-tags{display:flex;gap:4px;flex-wrap:wrap}",
  ".asset-tags span{font-size:11px;color:GrayText;background:color-mix(in srgb,CanvasText 6%,Canvas);padding:0 6px;border-radius:8px}",
  ".bad{color:#cf222e}.ok{color:#1a7f37}",
  ".overlay{position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:flex-start;justify-content:center;padding:20px;overflow:auto;z-index:20}",
  ".overlay[hidden]{display:none}",
  ".panel{width:min(820px,100%);background:Canvas;color:CanvasText;border-radius:14px;padding:16px 18px;box-shadow:0 12px 40px rgba(0,0,0,.35)}",
  ".panel-head{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:8px}",
  ".detail-preview{background:color-mix(in srgb,CanvasText 6%,Canvas);border-radius:10px;padding:10px;display:flex;justify-content:center;align-items:center;margin-bottom:10px;min-height:80px}",
  ".detail-preview img{max-width:100%;max-height:56vh;border-radius:6px;display:block}",
  ".detail-preview audio{width:100%}",
  ".preview-text{width:100%;max-height:280px;overflow:auto;margin:0;white-space:pre-wrap;word-break:break-word;font:12px/1.55 ui-monospace,Consolas,monospace}",
  ".meta-box{background:color-mix(in srgb,CanvasText 5%,Canvas);border-radius:8px;padding:8px 10px;font-size:12px;color:GrayText;overflow-wrap:anywhere}",
  ".meta-box pre{margin:6px 0 0;white-space:pre-wrap;word-break:break-word;font:11.5px/1.5 ui-monospace,Consolas,monospace}",
  ".form-two{display:grid;grid-template-columns:1fr 1fr;gap:8px 14px}",
  "@media (max-width:640px){.form-two{grid-template-columns:1fr}}",
].join("");

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function renderAssetsPage(config: AssetConfig, status: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>资产库（omni/assets）</title><style>${STYLE}</style></head><body><main>
<h1>资产库（omni/assets）</h1>
<div class="title-enable" role="group" aria-label="启用资产库"><label class="enable-line"><input id="enabled" type="checkbox"${config.enabled ? " checked" : ""}> <span>启用资产库子插件</span></label><span id="enableMsg" class="enable-msg" role="status" aria-live="polite"></span></div>
<p class="muted">统一管理 ComfyUI 生成图、SVG 画作、Agent 自己保存的图片、唱歌音频，以及 Agent 写入/编辑的文档；支持上传、导入工作区文件、标签筛选、收藏、预览、下载与删除。</p>
<p class="hint" id="statusLine">${escapeHtml(status)}</p>
<form id="settingsForm" class="card" onsubmit="return false">
<h2>资产库设置</h2>
<div class="grid">
<div><label class="field" for="libraryDir">工作区内的资产库目录</label><input id="libraryDir" type="text" value="${escapeHtml(config.libraryDir)}"><p class="hint">公共资产（页面上传、导入引用及无 personaId 的公共服务调用）放在此目录的 files/ 下；Agent 在某个特定人格会话中保存时，首次会在该目录下自动创建「人格名-唯一后缀」文件夹，并把该人格的资产都保存到该文件夹中；索引位于工作区 .omni-assets/。相对工作区根目录，不能包含 .. 或盘符。</p></div>
<div><label class="field" for="maxFileMiB">单文件上限（MiB）</label><input id="maxFileMiB" type="number" min="1" max="1024" value="${config.maxFileMiB}"></div>
</div>
<div class="grid" style="margin-top:6px">
<label class="check"><input id="autoComfy" type="checkbox"${config.autoComfy ? " checked" : ""}> 自动收录 ComfyUI 生成的图片</label>
<label class="check"><input id="autoSvg" type="checkbox"${config.autoSvg ? " checked" : ""}> 自动收录 SVG 绘画保存的图片</label>
<label class="check"><input id="autoSing" type="checkbox"${config.autoSing ? " checked" : ""}> 自动收录唱歌子插件保存的音频</label>
<label class="check"><input id="autoDocuments" type="checkbox"${config.autoDocuments ? " checked" : ""}> 自动收录 Agent 写入/编辑的文档</label>
</div>
<div class="row" style="margin-top:10px"><button id="saveBtn" class="primary" type="button">保存设置</button><span id="settingsMsg" class="hint" role="status" aria-live="polite"></span></div>
</form>

<section class="card">
<div class="toolbar">
<select id="kindFilter" aria-label="按类型筛选"><option value="">全部类型</option><option value="image">图片</option><option value="audio">音频</option><option value="document">文档</option></select>
<select id="sourceFilter" aria-label="按来源筛选"><option value="">全部来源</option></select>
<input id="searchInput" type="text" placeholder="搜索标题 / 标签 / 提示词 / 路径" aria-label="搜索资产">
<label class="check" style="margin:0"><input id="favoriteFilter" type="checkbox"> 仅收藏</label>
<button id="refreshBtn" type="button">刷新</button>
</div>
<div class="row" style="margin-top:10px">
<input id="fileInput" type="file" multiple accept=".png,.jpg,.jpeg,.webp,.gif,.bmp,.avif,.svg,.wav,.mp3,.ogg,.opus,.flac,.m4a,.aac,.md,.markdown,.txt,.rst,.html,.htm,.json,.csv,.tsv,.pdf,.docx,.doc">
<button id="uploadBtn" class="primary" type="button">上传所选文件</button>
<span id="uploadMsg" class="hint" role="status" aria-live="polite"></span>
</div>
<div class="row" style="margin-top:8px">
<input id="importPath" type="text" placeholder="工作区相对路径，例如 docs/note.md 或 pics/cat.png">
<button id="importBtn" type="button">导入工作区文件</button>
<span id="importMsg" class="hint" role="status" aria-live="polite"></span>
</div>
<p class="hint" id="statsLine">正在读取资产…</p>
</section>

<div id="grid" class="gallery"></div>
<div class="row" style="margin-top:14px"><button id="moreBtn" type="button" hidden>加载更多</button><span id="emptyMsg" class="hint"></span></div>

<div id="overlay" class="overlay" hidden>
<div class="panel" role="dialog" aria-modal="true" aria-labelledby="detailHeading">
<div class="panel-head"><h2 id="detailHeading" style="margin:0">资产详情</h2><button id="closeDetail" type="button">关闭</button></div>
<div id="detailPreview" class="detail-preview"></div>
<label class="field" for="dTitle">标题</label>
<input id="dTitle" type="text">
<div class="form-two">
<div><label class="field" for="dTags">标签（逗号分隔）</label><input id="dTags" type="text"></div>
<div><label class="field" for="dFavoriteRow">收藏</label><label class="check" id="dFavoriteRow" style="margin-top:8px"><input id="dFavorite" type="checkbox"> 标记为收藏</label></div>
</div>
<label class="field" for="dPrompt">提示词 / 歌词 / 摘要</label>
<textarea id="dPrompt"></textarea>
<label class="field" for="dNote">备注</label>
<textarea id="dNote"></textarea>
<div id="dMeta" class="meta-box"></div>
<div class="row" style="margin-top:12px">
<button id="saveDetail" class="primary" type="button">保存修改</button>
<a id="downloadLink" href="#" download>下载 / 打开文件</a>
<button id="deleteDetail" class="danger" type="button">删除资产</button>
<label class="check" id="deleteSourceRow" style="margin:0"><input id="deleteSource" type="checkbox"> 同时删除工作区源文件</label>
</div>
<p id="detailMsg" class="hint" role="status" aria-live="polite"></p>
</div>
</div>
</main><script>
const BASE=${scriptJson(BASE)};
const CONFIG=${scriptJson(config)};
const KIND_LABELS={image:'图片',audio:'音频',document:'文档'};
const SOURCE_LABELS={comfyui:'ComfyUI',svg:'SVG 绘画',sing:'唱歌',speak:'配音',document:'文档',agent:'Agent',upload:'上传',import:'导入工作区'};
const $=(id)=>document.getElementById(id);
function esc(v){return String(v==null?'':v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
function fmtBytes(n){n=Number(n)||0;if(n<1024)return n+' B';if(n<1048576)return (n/1024).toFixed(1)+' KiB';if(n<1073741824)return (n/1048576).toFixed(1)+' MiB';return (n/1073741824).toFixed(2)+' GiB';}
function shortDate(v){if(!v)return '';try{return new Date(v).toLocaleString();}catch(e){return String(v);}}
function sourceLabel(s){return SOURCE_LABELS[s]||s||'';}
function post(path,body){
  return fetch(BASE+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})}).then(async r=>{
    const d=await r.json().catch(()=>null);
    if(!r.ok||!d||d.ok===false)throw new Error((d&&d.error)||('HTTP '+r.status));
    return d;
  });
}
function setHint(id,text,kind){const el=$(id);if(!el)return;el.className='hint'+(kind?' '+kind:'');el.textContent=text||'';}
const PAGE_SIZE=60;
let view={assets:[],total:0,stats:null,filters:{kind:'',source:'',q:'',favorite:false}};
let detail=null;
let loading=false;

function sourceOptions(sources){
  const known=['comfyui','svg','sing','speak','document','agent','upload','import'];
  const keys=known.slice();
  for(const key of Object.keys(sources||{}))if(!keys.includes(key))keys.push(key);
  const sel=$('sourceFilter');const current=view.filters.source;
  sel.replaceChildren();
  const all=document.createElement('option');all.value='';all.textContent='全部来源';sel.appendChild(all);
  for(const key of keys){
    if(!known.includes(key)&&!(sources&&sources[key]))continue;
    const opt=document.createElement('option');opt.value=key;opt.textContent=(SOURCE_LABELS[key]||key)+(sources&&sources[key]?' ('+sources[key]+')':'');sel.appendChild(opt);
  }
  sel.value=current;
}
function renderStats(stats){
  if(!stats){$('statsLine').textContent='';return;}
  const parts=['共 '+stats.total+' 项','图片 '+stats.kinds.image,'音频 '+stats.kinds.audio,'文档 '+stats.kinds.document,'收藏 '+(stats.favorites||0),'占用 '+fmtBytes(stats.bytes)];
  $('statsLine').textContent=parts.join(' · ');
}
function thumbContent(a){
  if(a.kind==='image'){
    return '<img loading="lazy" alt="'+esc(a.title)+'" src="'+BASE+'file?id='+encodeURIComponent(a.id)+'&v='+encodeURIComponent(a.updatedAt||'')+'">';
  }
  const icon=a.kind==='audio'?'♪':'¶';
  return '<div class="big-icon">'+icon+'</div><span class="ext-badge">'+esc((a.ext||a.kind).toUpperCase())+'</span>';
}
function cardHtml(a){
  const tags=(a.tags||[]).slice(0,4).map(t=>'<span>#'+esc(t)+'</span>').join('');
  return '<article class="asset-card" data-id="'+esc(a.id)+'">'+
    '<div class="thumb">'+thumbContent(a)+'</div>'+
    '<div class="asset-body">'+
    '<div class="asset-title">'+esc(a.title)+'</div>'+
    '<div class="asset-meta"><span class="tag kind">'+esc(KIND_LABELS[a.kind]||a.kind)+'</span><span class="tag">'+esc(sourceLabel(a.source))+'</span>'+(a.favorite?'<span class="tag fav">★ 收藏</span>':'')+(a.missing?'<span class="tag bad">文件缺失</span>':'')+'</div>'+
    '<div class="asset-sub">'+fmtBytes(a.size)+' · '+esc(shortDate(a.updatedAt))+'</div>'+
    (tags?'<div class="asset-tags">'+tags+'</div>':'')+
    '</div></article>';
}
function renderGrid(){
  const grid=$('grid');
  grid.innerHTML=view.assets.map(cardHtml).join('');
  $('emptyMsg').textContent=view.assets.length?'':'没有符合条件的资产。';
  const more=$('moreBtn');
  more.hidden=view.assets.length>=view.total;
  more.textContent='加载更多（'+view.assets.length+' / '+view.total+'）';
}
async function refreshList(reset){
  if(loading)return;
  loading=true;
  try{
    const offset=reset?0:view.assets.length;
    const f=view.filters;
    const res=await post('api/list',{kind:f.kind,source:f.source,q:f.q,favorite:f.favorite,sort:'newest',limit:PAGE_SIZE,offset});
    view.assets=reset?res.assets:view.assets.concat(res.assets);
    view.total=res.total;view.stats=res.stats;
    sourceOptions(res.stats&&res.stats.sources);
    renderStats(res.stats);
    renderGrid();
  }catch(e){
    $('statsLine').textContent='读取资产失败：'+(e&&e.message||'未知错误');
    $('statsLine').className='hint bad';
  }finally{loading=false;}
}

function metaHtml(a){
  const lines=[
    ['类型',KIND_LABELS[a.kind]||a.kind],
    ['来源',sourceLabel(a.source)+' ('+a.source+')'],
    ['工作区路径',a.path],
    ['大小',fmtBytes(a.size)+'（'+a.size+' 字节）'],
    ['MIME',a.mime],
    ['SHA-256',a.sha256||'-'],
    ['创建时间',shortDate(a.createdAt)],
    ['更新时间',shortDate(a.updatedAt)],
    ['托管文件',a.managed?'是（资产库目录内）':'否（引用工作区已有文件）'],
  ];
  let html=lines.map(p=>'<div><b>'+esc(p[0])+'：</b>'+esc(p[1])+'</div>').join('');
  if(a.prompt)html+='<div style="margin-top:6px"><b>提示词 / 歌词：</b>'+esc(a.prompt)+'</div>';
  if(a.metadata&&Object.keys(a.metadata).length)html+='<pre>'+esc(JSON.stringify(a.metadata,null,2))+'</pre>';
  return html;
}
async function openDetail(id){
  $('detailMsg').textContent='';
  try{
    const res=await post('api/detail',{id,previewChars:8000});
    const a=res.asset;detail=a;
    $('overlay').hidden=false;
    $('dTitle').value=a.title||'';
    $('dTags').value=(a.tags||[]).join(', ');
    $('dPrompt').value=a.prompt||'';
    $('dNote').value=a.note||'';
    $('dFavorite').checked=!!a.favorite;
    $('dMeta').innerHTML=metaHtml(a);
    $('downloadLink').href=BASE+'file?id='+encodeURIComponent(a.id)+'&download=1';
    $('deleteSource').checked=false;
    $('deleteSourceRow').hidden=!!a.managed;
    $('deleteSourceRow').title=a.managed?'托管文件会随资产一起删除':'勾选后同时删除工作区里的源文件';
    const prev=$('detailPreview');prev.replaceChildren();
    const fileUrl=BASE+'file?id='+encodeURIComponent(a.id)+'&v='+encodeURIComponent(a.updatedAt||'');
    if(a.missing){
      const p=document.createElement('p');p.className='hint bad';p.style.margin='0';p.textContent='文件缺失：'+a.path;prev.appendChild(p);
    }else if(a.kind==='image'){
      const img=document.createElement('img');img.src=fileUrl;img.alt=a.title||'image';prev.appendChild(img);
    }else if(a.kind==='audio'){
      const audio=document.createElement('audio');audio.controls=true;audio.src=fileUrl;prev.appendChild(audio);
    }else if(res.previewKind==='text'){
      const pre=document.createElement('pre');pre.className='preview-text';pre.textContent=res.text||'';prev.appendChild(pre);
    }else{
      const p=document.createElement('p');p.className='hint';p.style.margin='0';p.textContent='此格式不支持在线预览，可点击“下载 / 打开文件”查看。';prev.appendChild(p);
    }
  }catch(e){
    alert('打开详情失败：'+(e&&e.message||'未知错误'));
  }
}
function closeDetail(){$('overlay').hidden=true;detail=null;}

async function saveDetail(){
  if(!detail)return;
  const msg=$('detailMsg');msg.className='hint';msg.textContent='正在保存…';$('saveDetail').disabled=true;
  try{
    const updated=await post('api/update',{id:detail.id,title:$('dTitle').value,tags:$('dTags').value,note:$('dNote').value,prompt:$('dPrompt').value,favorite:$('dFavorite').checked});
    detail=updated.asset||Object.assign({},detail,{title:$('dTitle').value,tags:$('dTags').value.split(/[,，;；]/).map(s=>s.trim()).filter(Boolean),note:$('dNote').value,prompt:$('dPrompt').value,favorite:$('dFavorite').checked});
    $('dMeta').innerHTML=metaHtml(detail);
    msg.className='hint ok';msg.textContent='已保存修改。';
    await refreshList(true);
  }catch(e){msg.className='hint bad';msg.textContent='保存失败：'+(e&&e.message||'未知错误');}
  finally{$('saveDetail').disabled=false;}
}
async function deleteDetail(){
  if(!detail)return;
  const managed=!!detail.managed;
  const deleteSource=$('deleteSource').checked;
  const tip=managed?'确定删除资产「'+detail.title+'」？资产库内的托管文件会一并删除。':'确定从资产库移除「'+detail.title+'」？'+(deleteSource?'将同时删除工作区源文件 '+detail.path+'。':'工作区源文件会保留。');
  if(!confirm(tip))return;
  const msg=$('detailMsg');msg.className='hint';msg.textContent='正在删除…';$('deleteDetail').disabled=true;
  try{
    await post('api/delete',{id:detail.id,deleteFile:deleteSource});
    closeDetail();
    await refreshList(true);
  }catch(e){msg.className='hint bad';msg.textContent='删除失败：'+(e&&e.message||'未知错误');}
  finally{$('deleteDetail').disabled=false;}
}

function encodeMeta(value){
  const bytes=new TextEncoder().encode(JSON.stringify(value));
  let binary='';for(const b of bytes)binary+=String.fromCharCode(b);
  return btoa(binary).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
}
async function uploadFiles(){
  const files=Array.from($('fileInput').files||[]);
  if(!files.length){setHint('uploadMsg','请先选择要上传的文件。','bad');return;}
  $('uploadBtn').disabled=true;
  let ok=0;
  try{
    for(let i=0;i<files.length;i++){
      const file=files[i];
      setHint('uploadMsg','正在上传 '+(i+1)+'/'+files.length+'：'+file.name+'（'+fmtBytes(file.size)+'）…');
      const r=await fetch(BASE+'api/upload',{method:'POST',headers:{'Content-Type':'application/octet-stream','X-Asset-Meta':encodeMeta({filename:file.name})},body:file});
      const d=await r.json().catch(()=>null);
      if(!r.ok||!d||d.ok===false)throw new Error((file.name+'：')+((d&&d.error)||('HTTP '+r.status)));
      ok+=1;
    }
    setHint('uploadMsg','已上传并收录 '+ok+' 个文件。','ok');
    $('fileInput').value='';
    await refreshList(true);
  }catch(e){setHint('uploadMsg','上传失败：'+(e&&e.message||'未知错误'),'bad');}
  finally{$('uploadBtn').disabled=false;}
}
async function importWorkspace(){
  const path=($('importPath').value||'').trim();
  if(!path){setHint('importMsg','请填写工作区内的文件路径。','bad');return;}
  $('importBtn').disabled=true;setHint('importMsg','正在导入…');
  try{
    const d=await post('api/import',{path,source:'import'});
    setHint('importMsg','已导入：'+(d.asset&&d.asset.title||path),'ok');
    $('importPath').value='';
    await refreshList(true);
  }catch(e){setHint('importMsg','导入失败：'+(e&&e.message||'未知错误'),'bad');}
  finally{$('importBtn').disabled=false;}
}

// 启用复选框即时生效
$('enabled').addEventListener('change',async()=>{
  const el=$('enabled');const next=el.checked;el.disabled=true;
  $('enableMsg').className='enable-msg';$('enableMsg').textContent=next?'正在启用…':'正在停用…';
  try{
    await post('api/config',{enabled:next});
    $('enableMsg').className='enable-msg ok';$('enableMsg').textContent=(next?'已启用':'已停用')+'，即时生效，无需手动保存。';
  }catch(e){
    el.checked=!next;
    $('enableMsg').className='enable-msg bad';$('enableMsg').textContent='切换失败：'+(e&&e.message||'保存失败');
  }finally{el.disabled=false;}
});
$('saveBtn').addEventListener('click',async()=>{
  const msg=$('settingsMsg');msg.className='hint';msg.textContent='正在保存…';$('saveBtn').disabled=true;
  try{
    const body={
      libraryDir:$('libraryDir').value,
      maxFileMiB:$('maxFileMiB').value===''?'':Number($('maxFileMiB').value),
      autoComfy:$('autoComfy').checked,
      autoSvg:$('autoSvg').checked,
      autoSing:$('autoSing').checked,
      autoDocuments:$('autoDocuments').checked,
    };
    const res=await post('api/config',body);
    if(res.config){
      $('libraryDir').value=res.config.libraryDir;
      $('maxFileMiB').value=res.config.maxFileMiB;
      $('autoComfy').checked=res.config.autoComfy;
      $('autoSvg').checked=res.config.autoSvg;
      $('autoSing').checked=res.config.autoSing;
      $('autoDocuments').checked=res.config.autoDocuments;
    }
    msg.className='hint ok';msg.textContent='已保存。';
  }catch(e){msg.className='hint bad';msg.textContent='保存失败：'+(e&&e.message||'保存失败');}
  finally{$('saveBtn').disabled=false;}
});
$('kindFilter').addEventListener('change',()=>{view.filters.kind=$('kindFilter').value;refreshList(true);});
$('sourceFilter').addEventListener('change',()=>{view.filters.source=$('sourceFilter').value;refreshList(true);});
$('favoriteFilter').addEventListener('change',()=>{view.filters.favorite=$('favoriteFilter').checked;refreshList(true);});
let searchTimer=null;
$('searchInput').addEventListener('input',()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>{view.filters.q=($('searchInput').value||'').trim();refreshList(true);},260);});
$('refreshBtn').addEventListener('click',()=>refreshList(true));
$('moreBtn').addEventListener('click',()=>refreshList(false));
$('uploadBtn').addEventListener('click',uploadFiles);
$('importBtn').addEventListener('click',importWorkspace);
$('grid').addEventListener('click',(ev)=>{const card=ev.target.closest('.asset-card');if(card&&card.dataset.id)openDetail(card.dataset.id);});
$('closeDetail').addEventListener('click',closeDetail);
$('overlay').addEventListener('click',(ev)=>{if(ev.target===$('overlay'))closeDetail();});
$('saveDetail').addEventListener('click',saveDetail);
$('deleteDetail').addEventListener('click',deleteDetail);
document.addEventListener('keydown',(ev)=>{if(ev.key==='Escape'&&!$('overlay').hidden)closeDetail();});
refreshList(true);
</script></body></html>`;
}

function metaFromHeader(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 16384) throw new Error("缺少或无效的 X-Asset-Meta 元数据。");
  try {
    let encoded = raw.trim().replace(/-/g, "+").replace(/_/g, "/");
    while (encoded.length % 4) encoded += "=";
    const parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    if (!isRecord(parsed)) throw new Error("not object");
    return parsed;
  } catch {
    throw new Error("X-Asset-Meta 元数据格式无效。");
  }
}

export type AssetsPageOptions = {
  library: AssetLibrary;
  config: () => AssetConfig;
  saveConfig: (patch: Record<string, unknown>) => Promise<AssetConfig>;
  status: () => string;
};

export function registerAssetsPage(ctx: PluginContext, options: AssetsPageOptions): void {
  ctx.web.page(
    BASE,
    async (_req: any, res: any) => {
      try {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": CSP,
        });
        res.end(renderAssetsPage(options.config(), options.status()));
      } catch (error) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("资产库页面渲染失败：" + errorMessage(error));
      }
    },
    { title: "资产库", settings: true, navigation: true },
  );

  // 文件读取：GET（无入口，不在控制台页面列表中显示），支持查询串与音频 Range。
  ctx.web.page(BASE + "file", async (req: any, res: any) => {
    try {
      const url = new URL(String(req.url ?? "/"), "http://local");
      const id = url.searchParams.get("id") ?? "";
      const download = url.searchParams.get("download") === "1";
      const { record, bytes } = await options.library.readFile(id);
      const mime = record.mime || "application/octet-stream";
      const filename = (record.title || record.id).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 100) + "." + (record.ext || "bin");
      const headers: Record<string, string | number> = {
        "Content-Type": mime,
        "Content-Disposition": (download ? "attachment" : "inline") + "; filename*=UTF-8''" + encodeURIComponent(filename),
        "Cache-Control": "private, max-age=60",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        "Accept-Ranges": "bytes",
      };
      const rangeRaw = typeof req.headers?.range === "string" ? req.headers.range : "";
      if (rangeRaw) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeRaw.trim());
        if (match) {
          let start = match[1] ? Number(match[1]) : NaN;
          let end = match[2] ? Number(match[2]) : NaN;
          if (!Number.isFinite(start) && Number.isFinite(end)) {
            start = Math.max(0, bytes.length - end);
            end = bytes.length - 1;
          } else if (Number.isFinite(start)) {
            end = Number.isFinite(end) ? Math.min(end, bytes.length - 1) : bytes.length - 1;
          }
          if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end >= start && start < bytes.length) {
            const chunk = bytes.subarray(start, end + 1);
            res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${bytes.length}`, "Content-Length": chunk.length });
            res.end(req.method === "HEAD" ? undefined : chunk);
            return;
          }
          res.writeHead(416, { "Content-Range": `bytes */${bytes.length}` });
          res.end();
          return;
        }
      }
      res.writeHead(200, { ...headers, "Content-Length": bytes.length });
      res.end(req.method === "HEAD" ? undefined : bytes);
    } catch (error) {
      const message = errorMessage(error);
      res.writeHead(/不存在/.test(message) ? 404 : 400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end(message);
    }
  });

  ctx.web.api(BASE + "api/status", async (_req: any, res: any) => {
    try {
      jsonReply(res, 200, { ok: true, config: options.config(), stats: await options.library.stats() });
    } catch (error) {
      jsonReply(res, 500, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/config", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 32 * 1024);
      if (!isRecord(body)) throw new Error("请求体必须是 JSON 对象");
      const next = await options.saveConfig(body);
      jsonReply(res, 200, { ok: true, config: next });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/list", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 32 * 1024);
      if (!isRecord(body)) throw new Error("请求体必须是 JSON 对象");
      const result = await options.library.list({
        kind: typeof body.kind === "string" ? body.kind : undefined,
        source: typeof body.source === "string" ? body.source : undefined,
        tag: typeof body.tag === "string" ? body.tag : undefined,
        q: typeof body.q === "string" ? body.q : undefined,
        favorite: body.favorite === true ? true : undefined,
        sort: typeof body.sort === "string" ? body.sort : undefined,
        limit: typeof body.limit === "number" ? body.limit : undefined,
        offset: typeof body.offset === "number" ? body.offset : undefined,
      });
      jsonReply(res, 200, { ok: true, ...result });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/detail", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 16 * 1024);
      if (!isRecord(body) || typeof body.id !== "string") throw new Error("缺少参数 id");
      const result = await options.library.preview(body.id, body.previewChars);
      jsonReply(res, 200, { ok: true, asset: result.record, previewKind: result.previewKind, text: result.text });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/update", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 64 * 1024);
      if (!isRecord(body) || typeof body.id !== "string") throw new Error("缺少参数 id");
      const patch: Record<string, unknown> = {};
      for (const key of ["title", "tags", "note", "prompt", "favorite", "metadata"]) {
        if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
      }
      const asset = await options.library.update(body.id, patch);
      jsonReply(res, 200, { ok: true, asset });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/delete", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 16 * 1024);
      if (!isRecord(body) || typeof body.id !== "string") throw new Error("缺少参数 id");
      const result = await options.library.remove(body.id, { deleteFile: body.deleteFile === true });
      jsonReply(res, 200, { ok: true, removed: result.removed, fileDeleted: result.fileDeleted });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/import", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 64 * 1024);
      if (!isRecord(body) || typeof body.path !== "string") throw new Error("缺少参数 path");
      const asset = await options.library.registerFile({
        path: body.path,
        source: typeof body.source === "string" && body.source.trim() ? body.source : "import",
        title: typeof body.title === "string" && body.title.trim() ? body.title : undefined,
        tags: body.tags,
        note: body.note,
        metadata: isRecord(body.metadata) ? body.metadata : undefined,
      });
      jsonReply(res, 200, { ok: true, asset });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "api/upload", async (req: any, res: any) => {
    try {
      const meta = metaFromHeader(req.headers?.["x-asset-meta"]);
      const maxBytes = options.config().maxFileMiB * 1024 * 1024;
      const declared = Number(req.headers?.["content-length"] ?? NaN);
      if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`文件超过单文件上限 ${options.config().maxFileMiB} MiB`);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const buf = Buffer.from(chunk);
        size += buf.length;
        if (size > maxBytes) throw new Error(`文件超过单文件上限 ${options.config().maxFileMiB} MiB`);
        chunks.push(buf);
      }
      if (!size) throw new Error("上传文件为空");
      const filename = typeof meta.filename === "string" ? meta.filename : "";
      if (!filename) throw new Error("缺少上传文件名");
      const asset = await options.library.saveBytes({
        bytes: Buffer.concat(chunks),
        filename,
        mime: typeof meta.mime === "string" ? meta.mime : undefined,
        title: typeof meta.title === "string" && meta.title.trim() ? meta.title : undefined,
        tags: meta.tags,
        note: meta.note,
        source: typeof meta.source === "string" && meta.source.trim() ? meta.source : "upload",
      });
      jsonReply(res, 200, { ok: true, asset });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });
}
