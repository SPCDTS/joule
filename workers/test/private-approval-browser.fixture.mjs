// Real management modules and HTML on a software DOM; only HTTP transport is redirected to the test Worker.
import {parseHTML} from 'linkedom/worker';
import {vi,expect} from 'vitest';
import {ADMIN_PAGE_HTML} from '../src/admin/app.generated.ts';
export async function approveInConsole(scope,send,remoteFetch) {
  const {window}=parseHTML(ADMIN_PAGE_HTML),doc=window.document;
  const seen=[];
  try {
    for(const name of ['document','HTMLElement','HTMLInputElement','HTMLButtonElement','HTMLSelectElement','HTMLTextAreaElement','SVGSVGElement'])vi.stubGlobal(name,window[name]);
    vi.stubGlobal('CSS',{escape:s=>s});vi.stubGlobal('MouseEvent',window.Event);
    vi.stubGlobal('sessionStorage',{getItem:key=>key==='joule-admin-token'?'synthetic-admin':null});
    Object.defineProperty(window.HTMLSelectElement.prototype,'value',{configurable:true,get(){return [...this.options].find(o=>o.hasAttribute('selected'))?.value??this.options[0]?.value??'';},set(value){for(const o of this.options){if(o.value===value)o.setAttribute('selected','');else o.removeAttribute('selected');}}});
    vi.stubGlobal('fetch',async(path,init)=>{
      if(typeof path==='string' && path.startsWith('/admin/')){
        const res=await send(path,init);seen.push([path,res.status]);return res;
      }
      if(remoteFetch)return remoteFetch(path,init);
      throw Error('unexpected browser destination');
    });
    const ui=await import('../browser/mcp.ts');ui.initMcp();await ui.mcpUiThreads();
    const select=doc.getElementById('mcp-access-thread');
    expect([...select.options].map(o=>o.value),JSON.stringify(seen)).toContain(scope);
    select.value=scope;await ui.mcpUiLoad();
    expect(doc.getElementById('mcp-access-editor').hidden).toBe(true);expect(doc.getElementById('mcp-access-server').options.length).toBe(0);
    const button=[...doc.querySelectorAll('button')].find(b=>b.textContent==='批准并执行一次');
    expect(button,JSON.stringify(seen)).toBeTruthy();
    button.dispatchEvent(new window.Event('click'));
    await vi.waitFor(()=>expect(doc.getElementById('mcp-approval-result').textContent).toContain('already_dispatched'));
    await vi.waitFor(()=>expect(doc.querySelector('#mcp-approvals-list')?.textContent).not.toContain('批准并执行一次'));
    await vi.waitFor(()=>expect(button.disabled).toBe(false));
    expect(seen.filter(([p])=>p.includes('/approve?'))).toHaveLength(1);
    expect(doc.getElementById('mcp-approval-result').textContent).not.toContain('private-native-reply');
  }finally{vi.unstubAllGlobals();}
}
