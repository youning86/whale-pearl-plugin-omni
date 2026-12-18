/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 子插件共用的小型设置页：字段驱动渲染 + 保存/状态接口。 */
import type { PluginContext } from "./context.ts";
import { escapeHtml, errorMessage, jsonReply, readBody } from "./http.ts";

export type SubField = {
  key: string;
  label: string;
  type: "text" | "number" | "password" | "checkbox" | "select" | "textarea";
  options?: Array<{ value: string; label: string }>;
  hint?: string;
  placeholder?: string;
  min?: number;
  max?: number;
  step?: number;
  secret?: boolean;
};

export type SubpageConfig = {
  basePath: string;
  title: string;
  intro: string;
  fields: SubField[];
  note?: string;
  snapshot: () => Promise<{ config: Record<string, any>; status?: string }> | { config: Record<string, any>; status?: string };
  save: (input: Record<string, any>) => Promise<void>;
};

function cap(key: string): string {
  return key.charAt(0).toUpperCase() + key.slice(1);
}

export function redactSecrets(config: Record<string, any>, fields: SubField[]): Record<string, any> {
  const out = { ...config };
  for (const field of fields) {
    if (!field.secret) continue;
    out[`has${cap(field.key)}`] = Boolean(config[field.key]);
    out[field.key] = "";
  }
  return out;
}

export function mergeSecretInput(current: Record<string, any>, input: Record<string, any>, fields: SubField[]): Record<string, any> {
  // 从当前配置出发合并，未提交的字段保持原值；密钥留空保持原值，只有 clear_<key>=true 才清除。
  const out: Record<string, any> = { ...current, ...input };
  for (const field of fields) {
    if (!field.secret) continue;
    const clear = input[`clear_${field.key}`] === true;
    const value = typeof input[field.key] === "string" ? input[field.key].trim() : "";
    out[field.key] = clear ? "" : value || String(current[field.key] ?? "");
    delete out[`clear_${field.key}`];
  }
  return out;
}

const STYLE = [
  ":root{color-scheme:light dark}",
  "*{box-sizing:border-box}",
  "body{margin:0;font:14px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;background:Canvas;color:CanvasText}",
  "main{max-width:900px;margin:0 auto;padding:22px 18px 64px}",
  "h1{font-size:20px;margin:0 0 4px}",
  ".muted{color:GrayText}",
  ".card{border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;padding:14px 16px;margin:14px 0}",
  ".grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:10px 16px}",
  ".row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}",
  "label.field{display:block;margin:8px 0 4px;font-size:12.5px;font-weight:600}",
  "label.check{display:flex;align-items:center;gap:7px;margin:8px 0;font-weight:500;cursor:pointer}",
  ".title-enable{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;margin:8px 0 8px}",
  ".enable-line{display:inline-flex;align-items:center;gap:8px;font-weight:600;font-size:14px;cursor:pointer;margin:0}",
  ".enable-msg{margin:0;font-size:12.5px;min-height:0;color:GrayText}",
  ".enable-msg.ok{color:#1a7f37}.enable-msg.bad{color:#cf222e}",
  "input[type=text],input[type=number],input[type=password],select,textarea{width:100%;padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:Canvas;color:CanvasText;font:inherit}",
  "textarea{min-height:90px;font-family:ui-monospace,Consolas,monospace;font-size:12px}",
  "input[type=checkbox]{width:16px;height:16px}",
  "button{padding:8px 14px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:color-mix(in srgb,CanvasText 8%,Canvas);color:CanvasText;font:inherit;cursor:pointer}",
  "button.primary{background:#1f6feb;border-color:#1f6feb;color:#fff}",
  "button:disabled{opacity:.5;cursor:default}",
  ".hint{font-size:12px;color:GrayText;margin:4px 0 0}",
  ".msg{margin:8px 0;font-size:13px;min-height:20px}",
  ".ok{color:#1a7f37}.bad{color:#cf222e}",
].join("");

function renderField(field: SubField, value: any, config: Record<string, any>): string {
  const id = "f_" + field.key;
  if (field.type === "checkbox") {
    return `<label class="check"><input id="${id}" type="checkbox"${value === true ? " checked" : ""}> ${escapeHtml(field.label)}</label>${field.hint ? `<p class="hint">${escapeHtml(field.hint)}</p>` : ""}`;
  }
  const label = `<label class="field" for="${id}">${escapeHtml(field.label)}</label>`;
  const hint = field.hint ? `<p class="hint">${escapeHtml(field.hint)}</p>` : "";
  const attrs = [
    field.placeholder && field.type !== "select" ? `placeholder="${escapeHtml(field.placeholder)}"` : "",
    field.min !== undefined ? `min="${field.min}"` : "",
    field.max !== undefined ? `max="${field.max}"` : "",
    field.step !== undefined ? `step="${field.step}"` : "",
  ].filter(Boolean).join(" ");
  if (field.type === "select") {
    const options = (field.options ?? []).map((option) => `<option value="${escapeHtml(option.value)}"${String(value ?? "") === option.value ? " selected" : ""}>${escapeHtml(option.label)}</option>`).join("");
    return `<div>${label}<select id="${id}" ${attrs}>${options}</select>${hint}</div>`;
  }
  if (field.type === "textarea") {
    return `<div>${label}<textarea id="${id}" ${attrs}>${escapeHtml(value ?? "")}</textarea>${hint}</div>`;
  }
  if (field.secret) {
    const has = Boolean(config[`has${cap(field.key)}`]);
    return `<div>${label}<input id="${id}" type="password" autocomplete="off" value="" placeholder="${has ? "已保存，留空保持不变" : "尚未填写"}" ${attrs}>${hint}<label class="check"><input id="clear_${field.key}" type="checkbox"> 清除已保存的 ${escapeHtml(field.label)}</label></div>`;
  }
  return `<div>${label}<input id="${id}" type="${field.type === "number" ? "number" : "text"}" value="${escapeHtml(value ?? "")}" ${attrs}>${hint}</div>`;
}

function renderTitleEnable(field: SubField, view: Record<string, any>): string {
  const id = "f_" + field.key;
  const checked = view[field.key] === true;
  return `<div class="title-enable"><label class="enable-line"><input id="${id}" type="checkbox"${checked ? " checked" : ""}> <span>${escapeHtml(field.label)}</span></label><span id="enableMsg" class="enable-msg" role="status" aria-live="polite"></span></div>${field.hint ? `<p class="hint">${escapeHtml(field.hint)}</p>` : ""}`;
}

function renderPage(options: SubpageConfig, view: Record<string, any>, status?: string): string {
  const enabledField = options.fields.find((field) => field.key === "enabled" && field.type === "checkbox");
  const gridFields = options.fields.filter((field) => field !== enabledField);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(options.title)}</title><style>${STYLE}</style></head><body><main>
<h1>${escapeHtml(options.title)}</h1>
${enabledField ? renderTitleEnable(enabledField, view) : ""}
<p class="muted">${escapeHtml(options.intro)}</p>
${status ? `<p class="hint">${escapeHtml(status)}</p>` : ""}
<form id="form" class="card">
<div class="grid">
${gridFields.map((field) => renderField(field, view[field.key], view)).join("\n")}
</div>
<div class="row" style="margin-top:12px"><button id="saveBtn" class="primary" type="button">保存设置</button><span id="msg" class="msg"></span></div>
${options.note ? `<p class="hint">${escapeHtml(options.note)}</p>` : ""}
</form>
</main><script>
const BASE=${JSON.stringify(options.basePath)};
const FIELDS=${JSON.stringify(options.fields.map((field) => ({ key: field.key, type: field.type, secret: Boolean(field.secret) })))};
const $=(id)=>document.getElementById(id);
const postConfig=(body)=>fetch(BASE+'api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).then(async r=>{const d=await r.json().catch(()=>null);if(!r.ok||!d||d.ok===false)throw new Error((d&&d.error)||('HTTP '+r.status));return d;});
const enabledField=FIELDS.find(f=>f.key==='enabled'&&f.type==='checkbox');
const enabledEl=enabledField?$('f_'+enabledField.key):null;
const enableMsg=$('enableMsg');
if(enabledEl){
  enabledEl.addEventListener('change',async()=>{
    const next=enabledEl.checked;enabledEl.disabled=true;
    if(enableMsg){enableMsg.className='enable-msg';enableMsg.textContent=next?'正在启用…':'正在停用…';}
    try{
      await postConfig({enabled:next});
      if(enableMsg){enableMsg.className='enable-msg ok';enableMsg.textContent=(next?'已启用':'已停用')+'，即时生效，无需手动保存。';}
    }catch(e){
      enabledEl.checked=!next;
      if(enableMsg){enableMsg.className='enable-msg bad';enableMsg.textContent='切换失败：'+(e.message||'保存失败');}
    }finally{enabledEl.disabled=false;}
  });
}
$('saveBtn').onclick=async()=>{
  const msg=$('msg');msg.className='msg';msg.textContent='正在保存…';$('saveBtn').disabled=true;
  const body={};
  for(const f of FIELDS){const el=$('f_'+f.key);if(!el)continue;if(f.type==='checkbox')body[f.key]=el.checked;else if(f.type==='number')body[f.key]=el.value===''?'':Number(el.value);else body[f.key]=el.value;if(f.secret){const clear=$('clear_'+f.key);if(clear)body['clear_'+f.key]=clear.checked;}}
  try{
    await postConfig(body);
    msg.className='msg ok';msg.textContent='已保存。';setTimeout(()=>location.reload(),350);
  }catch(e){msg.className='msg bad';msg.textContent=e.message||'保存失败';$('saveBtn').disabled=false;}
};
</script></body></html>`;
}

export function registerSubpage(ctx: PluginContext, options: SubpageConfig): void {
  const base = options.basePath;
  ctx.web.page(
    base,
    async (_req: any, res: any) => {
      try {
        const snap = await options.snapshot();
        const view = redactSecrets(snap.config, options.fields);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'",
        });
        res.end(renderPage(options, view, snap.status));
      } catch (error) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("设置页渲染失败：" + errorMessage(error));
      }
    },
    { title: options.title, settings: true, navigation: true },
  );

  ctx.web.api(base + "api/config", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 128 * 1024);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("请求体必须是 JSON 对象");
      await options.save(body);
      jsonReply(res, 200, { ok: true });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(base + "api/status", async (_req: any, res: any) => {
    try {
      const snap = await options.snapshot();
      jsonReply(res, 200, { ok: true, ...snap, config: redactSecrets(snap.config, options.fields) });
    } catch (error) {
      jsonReply(res, 500, { ok: false, error: errorMessage(error) });
    }
  });
}
