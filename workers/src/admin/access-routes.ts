import { ADMIN_PAGE_SIZE, readAdminCursor, nextAdminCursor } from "../shared/pagination";
import { Type } from "typebox";
import type { AdminRoute } from "./route-context";
import { HttpError, adminJson as json, readAdminBody } from "../shared/http";
import { OpsSettingsSchema } from "../settings";

const strict={additionalProperties:false};
const read = <T extends Parameters<typeof readAdminBody>[1]>(request: Request, schema: T) => readAdminBody(request, schema, { maxBytes: 1048576 });
function cursorParam(url: URL) {
  try { return readAdminCursor(url); } catch { throw new HttpError(400, "invalid_cursor"); }
}
/** 在统一管理鉴权之后注册；此工厂不开放任何 public 路径。 */
export function accessRoutes():AdminRoute[]{return [
  {method:"GET",path:"/admin/persona",handle:async({env})=>json(await env.REGISTRY.getByName("main").persona())},
  {method:"PUT",path:"/admin/persona",handle:async({env,request})=>{
    const input=await read(request,Type.Object({text:Type.String({maxLength:65536}),expected:Type.String({minLength:1,maxLength:100})},strict));
    let result;
    try { result=await env.REGISTRY.getByName("main").setPersona(input.text,input.expected); }
    catch (error) {
      if (error instanceof Error && error.message.includes("invalid_persona")) throw new HttpError(400, "invalid_persona");
      throw error;
    }
    return json(result,result.ok?200:409);
  }},
  {method:"GET",path:"/admin/ops-settings",handle:async({env})=>json(await env.REGISTRY.getByName("main").opsSettings())},
  {method:"PUT",path:"/admin/ops-settings",handle:async({env,request})=>{
    const input=await read(request,Type.Object({value:OpsSettingsSchema,expected:Type.String({minLength:1,maxLength:100})},strict));
    const result=await env.REGISTRY.getByName("main").putOpsSettings(input.value,input.expected);return json(result,result.ok?200:409);
  }},
  {method:"GET",path:"/admin/alerts",handle:async({env,url})=>{
    const rows=await env.REGISTRY.getByName("main").alerts(ADMIN_PAGE_SIZE+1,cursorParam(url));
    return json({alerts:rows.slice(0,ADMIN_PAGE_SIZE),next:nextAdminCursor(rows,row=>({at:row.updatedAt,id:row.id}))});
  }},
  {method:"POST",path:/^\/admin\/alerts\/(?<id>.+)\/ack$/,handle:async({env,params})=>{
    const alert=await env.REGISTRY.getByName("main").ackAlert(params.id!);
    if(!alert)throw new HttpError(404,"not_found");
    return json({alert});
  }},
  {method:"POST",path:/^\/admin\/alerts\/(?<id>.+)\/resolve$/,handle:async({env,params})=>{
    const alert=await env.REGISTRY.getByName("main").resolveAlertById(params.id!);
    if(!alert)throw new HttpError(404,"not_found");
    return json({alert});
  }},
  {method:"GET",path:"/admin/deliveries",handle:async({env,url})=>{
    const rows=await env.BRIDGE.getByName("napcat").deliveryList({limit:ADMIN_PAGE_SIZE+1,before:cursorParam(url)});
    return json({deliveries:rows.slice(0,ADMIN_PAGE_SIZE),next:nextAdminCursor(rows,row=>({at:row.createdAt,id:row.id}))});
  }},
  {method:"POST",path:/^\/admin\/deliveries\/(?<id>.+)\/reconcile$/,handle:async({env,params})=>{
    try { return json(await env.BRIDGE.getByName("napcat").reconcile(params.id!)); }
    catch (error) {
      if (error instanceof Error && error.message.includes("delivery_not_found")) throw new HttpError(404, "not_found");
      throw error;
    }
  }},
];}
