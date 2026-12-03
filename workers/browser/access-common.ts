import { $, ApiError, el, fail, show } from "./app";

export const accessWords=(text: string)=>text.split(/[\s,，]+/).map(value=>value.trim()).filter(Boolean);
export const accessCell=(text: string)=>el("td",{text,className:"cell-text"});
export function accessEmpty(id: string,count: number,text="暂无记录"){$(id).replaceChildren(el("tr",{},[el("td",{colspan:count,text:text||"暂无记录",className:"muted"})]));}
export async function accessRun(button: HTMLButtonElement | null,action: ()=>Promise<unknown>){
  if(button)button.disabled=true;
  try{await action();}catch(error){
    if(error instanceof ApiError&&error.status===409)show("数据已有其他修改。请手动刷新，核对后再保存。","error");else fail(error);
  }finally{if(button)button.disabled=false;}
}
