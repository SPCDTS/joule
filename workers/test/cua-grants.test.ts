import { createExecutionContext, env, reset, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { JsonObject, ToolExecutionApi } from '@earendil-works/pi-durable';
import { createRegistry } from '@earendil-works/pi-durable';
import { DurableObjectSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/cloudflare';
import { ThreadMcp, type McpAuthority } from '../src/mcp';
import { MCP_CATALOG_SCHEMA, restoreCatalog, saveCatalog } from '../src/mcp/catalog';
import { digest, serverDigest, toolNames } from '../src/mcp/names';
import { afterEach, expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import worker from '../src/index';
import { RegistryDO } from '../src/registry';
import type { Env } from '../src/env';
import { connect,event,input } from './helpers';
import {approveInConsole} from './private-approval-browser.fixture.mjs';
import { createSubagentCapabilityHost } from '../src/mcp/delegated';
import { rows, spawn, thread, twoModels } from './subagent-fixture';
import { adminEnv } from './mcp-helpers';
import { manageMcp } from '../src/mcp/manage';
import { cuaCards, type CuaDirectory } from '../src/cua/contracts';
import { CuaGrants } from '../src/cua/grants';
import { cuaResult } from '../src/cua/discovery';
import { issuePairingTicket } from '../src/cua/pairing';
import { MCP_CONFIG } from '../src/mcp/config';
import { MediaRepository } from '../src/media/repository';
import { createCuaPairingExtension } from '../src/tools/cua-pairing';

afterEach(reset);
const id = 'cua', scope = 'group:123456', device = 'direct:fixture-a.test:8080', second = 'direct:fixture-b.test:8080';
const bearer = 'Bearer '+'g'.repeat(43);
const windowPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC';
const fixtureTools = ['list_spaces','list_tools','space_bash','space_job','space_write','call_tool'];
const desktopOnlySpacePattern = '^(?:relay:[a-z0-9][a-z0-9-]{6,62}[a-z0-9]|direct:(?:[a-zA-Z0-9._-]+|\\[[0-9a-fA-F:]+\\]):[0-9]{1,5})$';
const fixtureSchemas: Record<string,Record<string,unknown>> = {
  list_spaces: {type:'object', properties:{}, additionalProperties:false},
  list_tools: {
    type:'object',
    properties:{space:{type:'string',maxLength:256}, service:{type:'string',enum:['driver']}, name:{type:'string',maxLength:128}},
    required:['space','service'], additionalProperties:false,
  },
  space_bash: {
    type:'object',
    properties:{space:{type:'string',maxLength:256}, command:{type:'string',minLength:1,maxLength:32768}, timeout:{type:'integer',minimum:1,maximum:50}},
    required:['space','command'], additionalProperties:false,
  },
  space_job: {
    type:'object',
    properties:{
      space:{type:'string',maxLength:256},
      action:{type:'string',enum:['start','status','logs','cancel','list']},
      command:{type:'string',minLength:1,maxLength:32768},
      job:{type:'string',minLength:1,maxLength:128,pattern:'^[A-Za-z0-9._-]{1,128}$'},
      name:{type:'string',minLength:1,maxLength:80},
      cwd:{type:'string',minLength:1,maxLength:4096},
      env:{type:'object',maxProperties:64,propertyNames:{type:'string',pattern:'^[A-Za-z_][A-Za-z0-9_]{0,127}$'},additionalProperties:{type:'string',maxLength:4096}},
      timeout:{type:'integer',minimum:1,maximum:86400},
      until:{
        type:'object',
        properties:{
          file:{type:'string',minLength:1,maxLength:4096}, port:{type:'integer',minimum:1,maximum:65535},
          host:{type:'string',minLength:1,maxLength:253}, command:{type:'string',minLength:1,maxLength:32768},
          pr_checks:{type:'string',minLength:1,maxLength:256}, interval:{type:'integer',minimum:1,maximum:300},
        },
        additionalProperties:false,
      },
      offset:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER},
      limit:{type:'integer',minimum:1,maximum:262144},
      follow_ms:{type:'integer',minimum:0,maximum:25000},
    },
    required:['space','action'], additionalProperties:false,
  },
  space_write: {
    type:'object',
    properties:{space:{type:'string',maxLength:256}, path:{type:'string',minLength:1,maxLength:4096}, content:{type:'string',maxLength:262144}},
    required:['space','path','content'], additionalProperties:false,
  },
  call_tool: {
    type:'object',
    properties:{
      space:{type:'string',maxLength:256}, service:{type:'string',enum:['driver']},
      tool:{type:'string',minLength:1,maxLength:128,pattern:'^[a-zA-Z0-9_.-]{1,128}$'},
      arguments:{type:'object',additionalProperties:true},
    },
    required:['space','service','tool'], additionalProperties:false,
  },
};
const admin = (path:string, input?:unknown, authorized = true) => worker.fetch(new Request(env.PUBLIC_ORIGIN+'/admin/cua/'+path,{
  method:input ? 'PUT' : 'GET',headers:authorized ? {Authorization:'Bearer synthetic-admin','Content-Type':'application/json'} : {},
  body:input ? JSON.stringify(input) : undefined,
}),adminEnv());

type DirectoryQuery = (name:string,args?:Record<string,unknown>,meta?:unknown) => CallToolResult | void | Promise<CallToolResult | void>;
async function connectDirectory(onQuery?: DirectoryQuery, ctx?: ExecutionContext) {
  const ws = (await worker.fetch(new Request(env.PUBLIC_ORIGIN+'/mcp/reverse/cua',{headers:{Upgrade:'websocket',Authorization:bearer}}),env,ctx)).webSocket!;
  const sessions = new Map<string,Transport>();
  let sessionOpens = 0;
  async function receive(data:string) {
    const frame = JSON.parse(data) as {session:string;close?:boolean;message:JSONRPCMessage};
    let transport = sessions.get(frame.session);
    if (frame.close) { await transport?.close(); sessions.delete(frame.session); return; }
    if (!transport) {
      sessionOpens++;
      const server = new Server({name:'cua-spaces',version:'0.31.0'},{capabilities:{tools:{}}});
      server.setRequestHandler(ListToolsRequestSchema,() => ({tools:fixtureTools.map(name => ({
        name,inputSchema:fixtureSchemas[name] ?? {type:'object' as const},
      }))}));
      server.setRequestHandler(CallToolRequestSchema,async ({params}) => {
        const override = await onQuery?.(params.name,params.arguments,params._meta);
        if (override) return override;
        if (params.name === 'space_bash') return {content:[{type:'text',text:`bash:${String(params.arguments?.command ?? '')}\n[exit 0]`}]};
        if (params.name === 'space_write') return {content:[{type:'text',text:`wrote:${String(params.arguments?.path ?? '')}:${String((params.arguments?.content as string | undefined)?.length ?? 0)}`}]};
        if (params.name === 'space_job') {
          const action = params.arguments?.action;
          if (action === 'list') return {content:[{type:'text',text:JSON.stringify({jobs:[{job_id:'job-1',status:'running'}]})}]};
          if (action === 'logs') return {content:[{type:'text',text:JSON.stringify({job_id:params.arguments?.job,chunk:'line-1\n',offset:0,next_offset:7})}]};
          if (action === 'cancel') return {content:[{type:'text',text:JSON.stringify({job:{job_id:params.arguments?.job,status:'cancelled'}})}]};
          if (action === 'start') return {content:[{type:'text',text:JSON.stringify({job:{job_id:'job-1',status:'running',command:params.arguments?.command}})}]};
          return {content:[{type:'text',text:JSON.stringify({job:{job_id:params.arguments?.job,status:'running'}})}]};
        }
        if (params.name === 'call_tool' && params.arguments?.tool === 'bring_to_front')
          return {content:[{type:'text',text:JSON.stringify({pid:121,window_id:5,activated:true})}],structuredContent:{pid:121,window_id:5,activated:true}};
        if (params.name === 'call_tool' && params.arguments?.tool === 'click')
          return {content:[{type:'text',text:'clicked'}],structuredContent:{ok:true,point:params.arguments?.arguments}};
        if (params.name === 'call_tool' && (params.arguments?.tool === 'get_window_state' || params.arguments?.tool === 'get_desktop_state' || params.arguments?.tool === 'zoom'))
          return {content:[{type:'image',mimeType:'image/png',data:windowPng}]};
        if (params.name === 'call_tool' && params.arguments?.tool !== 'list_windows') {
          const tool = String(params.arguments?.tool ?? '');
          return {content:[{type:'text',text:tool}],structuredContent:{ok:true,tool,args:params.arguments?.arguments ?? {}}};
        }
        if (params.name === 'call_tool') {
          const windowId = params.arguments?.space === second ? Number.MAX_SAFE_INTEGER : 5;
          const payload = {windows:[{pid:121,window_id:windowId,title:'测试窗口'}]};
          return {content:[{type:'text',text:JSON.stringify(payload)}],structuredContent:payload};
        }
        const data = params.name === 'list_tools' ? {service:'driver', tools:[{name:'inspect',description:'查看窗口',inputSchema:{type:'object'}}]} : [
          {id:device,name:'fixture-a',display_name:'测试设备',os:'macos',phase:'ready',power_state:'stopped',labels:{private:'sensitive'}},
          {id:second,name:'fixture-b',os:'windows'},
        ];
        return {content:[{type:'text',text:JSON.stringify(data)}]};
      });
      transport = {async start(){},async close(){this.onclose?.();},async send(message){ws.send(JSON.stringify({session:frame.session,message}));}};
      sessions.set(frame.session,transport);
      await server.connect(transport);
    }
    transport.onmessage?.(frame.message);
  }
  ws.addEventListener('message',event => { void receive(String(event.data)); });
  ws.accept();
  return {ws,sessionsOpened:() => sessionOpens};
}

async function directoryNode(onQuery?: DirectoryQuery) {
  const registry = env.REGISTRY.getByName('main');
  const initial = await registry.mcpServerPut({id,transport:'reverse-websocket'},'absent');
  const record = await registry.mcpCredentialPut(id,initial.revision,{Authorization:bearer});
  const node = await connectDirectory(onQuery);
  expect(await manageMcp(env,{action:'probe',id,expectedRevision:record.revision})).toMatchObject({status:'ready'});
  const ready = await registry.mcpServerActivate(id,(await registry.mcpServerGet(id)).revision,{allow:fixtureTools});
  if ('error' in ready || !ready.server.access.revision) throw new Error('fixture_activation_failed');
  return {...node,registry,ready,accessRevision:ready.server.access.revision};
}

it('一次保存桥令牌，关闭管理页后仍由真实 WebSocket 握手完成工具启用',async () => {
  const token = bearer.slice(7), registry = env.REGISTRY.getByName('main');
  expect((await admin('setup',{token},false)).status).toBe(401);
  expect((await admin('setup',{token:'short'})).status).toBe(400);
  expect(await registry.cuaSetupState()).toBe('new');
  const saved = await Promise.all([admin('setup',{token}),admin('setup',{token})]);
  for (const result of saved) expect(await result.json()).toEqual({saved:true});
  const before = await registry.mcpServerGet(id);
  expect((await admin('setup',{token:'q'.repeat(43)})).status).toBe(409);
  expect((await registry.mcpServerGet(id)).revision).toBe(before.revision);
  const offline = await (await admin('devices')).json<CuaDirectory>();
  expect(offline).toMatchObject({setup:'pending',online:false,enabled:false,devices:[]});
  expect(offline.bridgeUrl).toMatch(/^wss:.*\/mcp\/reverse\/cua$/);
  expect(JSON.stringify(offline)).not.toContain(token);
  // 不完整的远端目录不能部分提交，下一次真实握手仍可继续。
  expect(await registry.cuaFinishSetup(before.revision,[])).toBe(false);
  expect(await registry.mcpServerGet(id)).toEqual(before);
  // 只读探测可以更新目录版本，但不能取消管理员已保存的启用请求。
  await registry.mcpServerProbe(id,before.revision,{tools:[]});
  expect(await registry.cuaSetupState()).toBe('pending');
  const ctx = createExecutionContext(), node = await connectDirectory(undefined,ctx);
  try {
    await waitOnExecutionContext(ctx);
    const active = await registry.mcpServerGet(id);
    expect(active.server.tools.allow).toEqual(fixtureTools);
    expect((await (await admin('devices')).json<CuaDirectory>())).toMatchObject({
      setup:'managed',online:true,enabled:true,available:true,devices:[{id:device},{id:second}],grants:[],
    });
    await registry.mcpServerDisable(id,active.revision);
    await admin('setup',{token});
    expect(await registry.cuaFinishSetup(before.revision,[])).toBe(false);
    expect((await registry.mcpServerGet(id)).server.enabled).toBe(false);
  } finally { node.ws.close(1000); }
});

it('兼容已创建但未保存令牌的草稿，管理员停用后取消迟到的自动启用',async () => {
  const registry = env.REGISTRY.getByName('main');
  await registry.mcpServerPut({id,transport:'reverse-websocket'},'absent');
  expect(await registry.cuaSetupState()).toBe('new');
  await admin('setup',{token:bearer.slice(7)});
  const pending = await registry.mcpServerGet(id);
  await registry.mcpServerDisable(id,pending.revision);
  expect(await registry.cuaSetupState()).toBe('managed');
  expect(await registry.cuaFinishSetup(pending.revision,[])).toBe(false);
  expect((await registry.mcpServerGet(id)).server.enabled).toBe(false);
});

it('管理员从反向节点取得精简目录，私聊与群使用独立分配，离线可撤销，轮换凭据取消全部旧授权',async () => {
  expect((await admin('devices',undefined,false)).status).toBe(401);
  const {ws,registry,ready,accessRevision} = await directoryNode();
  const view = await (await admin('devices')).json<CuaDirectory>();
  expect(view).toMatchObject({configured:true,online:true,enabled:true,available:true,
    devices:[{id:device,name:'fixture-a',os:'macos',status:'stopped',scopes:[]},{id:second,os:'windows'}]});
  expect(JSON.stringify(view)).not.toContain('sensitive');
  const update = (space:string,scopes:string[],revision:string) => admin('device-grants',{space,scopes,expectedRevision:revision});
  expect((await update('local:desktop',[scope],view.revision)).status).toBe(400);
  expect((await update('direct:missing.test:8080',[scope],view.revision)).status).toBe(400);
  const grant = await (await update(device,[scope],view.revision)).json<{revision:string}>();
  expect(await registry.cuaAssigned(scope,accessRevision)).toEqual([device]);
  expect((await registry.mcpConfig(scope)).cuaSpaces).toEqual([device]);
  expect((await update(second,['private:123456'],view.revision)).status).toBe(409);
  const next = await (await update(second,['private:123456'],grant.revision)).json<{revision:string}>();
  expect((await registry.mcpConfig('private:123456')).cuaSpaces).toEqual([second]);
  expect((await (await admin('devices')).json<CuaDirectory>()).devices[0]?.scopes).toEqual([scope]);
  ws.close(1000);
  expect((await update(device,[],next.revision)).status).toBe(200);
  expect(await registry.cuaAssigned(scope,accessRevision)).toEqual([]);
  await registry.mcpCredentialPut(id,ready.revision,{Authorization:'Bearer '+'r'.repeat(43)});
  expect(await registry.cuaAssigned('private:123456',accessRevision)).toEqual([]);
  expect((await registry.cuaGrantsList()).grants).toEqual([]);
});

it('停用保留会话分配并允许撤销，重新启用同一节点后只恢复剩余分配',async () => {
  const {ws,registry,ready,accessRevision:prior} = await directoryNode();
  const latest = await registry.cuaGrantsList();
  expect(await registry.cuaGrantsPut({scope,spaces:[device,second],expectedRevision:latest.revision},prior)).toMatchObject({status:'ok'});
  await runInDurableObject(registry,(_instance,state) => {
    // 用旧版清退触发器模拟数据库升级，后续第一次停用也应保留这两条记录。
    state.storage.sql.exec('ALTER TABLE cua_device_grants DROP COLUMN grant_id');
    state.storage.sql.exec(`CREATE TRIGGER cua_grants_on_update AFTER UPDATE OF config ON mcp_servers
      WHEN NEW.id='cua' AND json_extract(OLD.config,'$.enabled') IS NOT json_extract(NEW.config,'$.enabled')
      BEGIN DELETE FROM cua_device_grants; END`);
    state.storage.transactionSync(() => new CuaGrants(state.storage).initialize());
  });
  const upgraded = await registry.cuaGrantVersions(scope,prior);
  expect(Object.keys(upgraded).sort()).toEqual([device,second]);
  expect(new Set(Object.values(upgraded)).size).toBe(2);
  const disabled = await registry.mcpServerDisable(id,ready.revision);
  const paused = await (await admin('devices')).json<CuaDirectory>();
  expect(paused).toMatchObject({enabled:false,devices:[],grants:[{scope,spaces:[device,second]}]});
  expect(await registry.cuaAssigned(scope,prior)).toEqual([]);
  expect((await registry.mcpConfig(scope)).cuaSpaces).toEqual([]);
  expect((await admin('device-grants',{space:second,scopes:[],expectedRevision:paused.revision})).status).toBe(200);
  const reduced = await registry.cuaGrantsList();
  expect((await admin('device-grants',{space:second,scopes:[scope],expectedRevision:reduced.revision})).status).toBe(503);
  expect(await registry.cuaGrantsPut({scope,spaces:[device,second],expectedRevision:reduced.revision})).toMatchObject({status:'invalid'});
  const restored = await registry.mcpServerActivate(id,disabled.revision,{allow:['list_spaces']});
  if ('error' in restored) throw new Error('fixture_reactivation_failed');
  expect(restored.server.access.revision).not.toBe(prior);
  expect(await registry.cuaAssigned(scope,prior)).toEqual([]);
  expect((await registry.mcpConfig(scope)).cuaSpaces).toEqual([device]);
  await registry.mcpServerPut({id,transport:'reverse-websocket'},restored.revision);
  expect((await registry.cuaGrantsList()).grants).toEqual([]);
  ws.close(1000);
  expect(() => cuaCards({content:[{type:'text',text:JSON.stringify([{id:device,name:'A'},{id:device,name:'B'}])}]})).toThrow('ambiguous');
});

it('已启用节点取消工具再恢复原选择，原调用版本失效且群分配保留',async () => {
  const {ws,registry,ready,accessRevision} = await directoryNode();
  try {
    const {revision} = await registry.cuaGrantsList();
    expect(await registry.cuaGrantsPut({scope,spaces:[device],expectedRevision:revision},accessRevision)).toMatchObject({status:'ok'});
    const prior = await registry.cuaGrantVersions(scope,accessRevision);
    const reduced = await registry.mcpServerActivate(id,ready.revision,{allow:fixtureTools.filter(tool => tool !== 'call_tool')});
    if ('error' in reduced) throw new Error('fixture_selection_failed');
    const restored = await registry.mcpServerActivate(id,reduced.revision,{allow:fixtureTools});
    if ('error' in restored) throw new Error('fixture_selection_failed');
    expect(await registry.mcpServerCurrent(id,serverDigest(ready.server))).toBe(false);
    expect(await registry.cuaGrantVersions(scope,accessRevision)).toEqual({});
    expect(await registry.cuaGrantVersions(scope,restored.server.access.revision!)).toEqual(prior);
  } finally { ws.close(1000); }
});

it('设备改名保留 ID 和已有分配，过时的改名不能覆盖新名称，清空后跟随默认名称',async () => {
  const {ws,registry,ready,accessRevision} = await directoryNode();
  const devices = async () => (await admin('devices')).json<CuaDirectory>();
  try {
    const first = await devices();
    const grant = await (await admin('device-grants',{space:device,scopes:[scope],expectedRevision:first.revision})).json<{revision:string}>();
    const rename = (expectedName:string,name:string,authorized = true,space = device) => admin('name',{
      space,name,expectedName,expectedRevision:grant.revision,
    },authorized);
    expect((await rename('','测试 Mac',false)).status).toBe(401);
    expect((await rename('','测试 Mac',true,'direct:unknown.test:80')).status).toBe(400);
    expect((await rename('','测试\nMac')).status).toBe(400);
    expect(await (await rename('',' 测试 Mac ')).json()).toEqual({name:'测试 Mac'});
    const renamed = await devices();
    expect(renamed.devices[0]).toMatchObject({id:device,defaultName:'fixture-a',name:'测试 Mac',alias:'测试 Mac',scopes:[scope]});
    expect(renamed.revision).toBe(grant.revision);
    expect(await registry.cuaAssigned(scope,accessRevision)).toEqual([device]);
    expect((await rename('','旧标签')).status).toBe(409);
    expect((await rename('测试 Mac','')).status).toBe(200);
    expect((await devices()).devices[0]?.name).toBe('fixture-a');
    expect((await rename('','个人电脑')).status).toBe(200);
    await registry.mcpCredentialPut(id,ready.revision,{Authorization:'Bearer '+'r'.repeat(43)});
    expect(await registry.cuaNames([device],accessRevision)).toEqual({});
  } finally { ws.close(1000); }
});

it('获配会话与子任务的设备只读调用仅限连续有效的分配，撤权重授后重新派发才能访问',async () => {
  const chat = 'group:123456';
  let onReply: (name:string) => Promise<void> = async () => {}, requests = 0;
  const {ws,accessRevision} = await directoryNode(async name => {
    requests++;
    await onReply(name);
  });
  async function set(spaces:string[]) {
    const registry = env.REGISTRY.getByName('main');
    const {revision} = await registry.cuaGrantsList();
    expect(await registry.cuaGrantsPut({scope:chat,spaces,expectedRevision:revision},accessRevision)).toMatchObject({status:'ok'});
  }
  const who: McpAuthority = {scope:chat,kind:'message',actor:'123456',owner:false,generation:2,replyChannel:'qq'};
  await set([device]);
  try {
    await runInDurableObject(env.THREAD.getByName(chat), async (_instance, state) => {
      const registry = env.REGISTRY.getByName('main');
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA + 'CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)');
      const config = await registry.mcpConfig(chat);
      const toolRegistry = createRegistry();
      const mcp = new ThreadMcp(db,env,toolRegistry,async () => who,{...config,servers:config.servers.filter(row => row.id === id)},
        {scope:chat,current:(server,digest) => registry.mcpServerCurrent(server,digest)});
      try {
        await mcp.restore();
        let snapshot = await mcp.captureCapabilities(who);
        const callTool = snapshot.tools.find(tool => tool.startsWith('mcp_cua_call_tool_'))!;
        const jobTool = snapshot.tools.find(tool => tool.startsWith('mcp_cua_space_job_'))!;
        expect(callTool).toBeTruthy();
        expect(jobTool).toBeTruthy();
        expect(snapshot.cua?.spaces).toEqual([device]);
        expect(toolRegistry.snapshot().tools().map(row => row.tool.name)).toEqual(expect.arrayContaining(snapshot.tools));
        const list = snapshot.tools.find(tool => tool.startsWith('mcp_cua_list_spaces_'))!;
        const tools = snapshot.tools.find(tool => tool.startsWith('mcp_cua_list_tools_'))!;
        const child = {...who,kind:'subagent' as const,subagentId:'child'};
        let seq = 0;
        const call = (name:string, args:object, actor = who, freeze = false) =>
          mcp.invoke({name,args,operationId:String(++seq),...(freeze ? {snapshot} : {})},async () => actor);
        expect((await call(list,{})).structuredOutput).toMatchObject({spaces:[{id:device}]});
        await set([device,second]);
        expect((await call(list,{},child,true)).structuredOutput).toMatchObject({spaces:[{id:device}]});
        const windows = (space:string, args:object) => ({space,service:'driver',tool:'list_windows',arguments:args});
        expect((await call(callTool,windows(device,{pid:121}),child,true)).structuredOutput).toEqual({windows:[{pid:121,window_id:5,title:'测试窗口'}]});
        expect((await call(callTool,windows(second,{pid:121}))).structuredOutput).toEqual({windows:[{pid:121,window_id:Number.MAX_SAFE_INTEGER,title:'测试窗口'}]});
        expect((await call(jobTool,{space:device,action:'list'},child,true)).structuredOutput).toEqual({jobs:[{job_id:'job-1',status:'running'}]});
        expect((await call(jobTool,{space:device,action:'status',job:'job-1'},child,true)).structuredOutput).toEqual({job:{job_id:'job-1',status:'running'}});
        expect((await call(jobTool,{space:device,action:'logs',job:'job-1',offset:0,limit:100},child,true)).structuredOutput)
          .toEqual({job_id:'job-1',chunk:'line-1\n',offset:0,next_offset:7});

        const before = requests;
        expect((await call(tools,{space:second,service:'driver'},child,true)).isError).toBe(true);
        expect((await call(list,{}, {...who,kind:'agent'})).isError).toBe(true);
        expect((await call(tools,{space:device,service:'other'})).isError).toBe(true);
        expect((await call(callTool,windows(second,{}),child,true)).isError).toBe(true);
        expect((await call(jobTool,{space:second,action:'list'},child,true)).isError).toBe(true);
        const legacy = {...snapshot,cua:{revision:accessRevision,spaces:[device]}};
        expect((await mcp.invoke({name:callTool,args:windows(device,{}),operationId:'legacy',snapshot:legacy},async () => child)).isError).toBe(true);
        expect(requests).toBe(before);
        expect((await call(tools,{space:device,service:'driver'})).structuredOutput).toMatchObject({tools:[{name:'inspect'}]});
        // 在截图回包途中撤销并重新授予相同设备，主模型和冻结子任务都不能取回上一份授权下拍的图。
        const capture = {space:device,service:'driver',tool:'get_desktop_state',arguments:{}};
        onReply = async name => { if (name === 'call_tool') { await set([second]); await set([device,second]); } };
        expect((await call(callTool,capture,child,true)).isError).toBe(true);
        expect((await call(callTool,capture)).isError).toBe(true);
        expect((await env.ASSETS.list()).objects).toEqual([]);
        onReply = async () => {};
        const requestCount = requests;
        expect((await call(callTool,capture,child,true)).isError).toBe(true);
        expect(requests).toBe(requestCount);
        snapshot = await mcp.captureCapabilities(who);
        const image = (await call(callTool,capture,child,true)).structuredOutput;
        if (!image || typeof image !== 'object' || !('imageId' in image) || typeof image.imageId !== 'string')
          throw new Error('missing_window_image');
        const {imageId} = image;
        const media = new MediaRepository({bucket:env.ASSETS,scope:chat});
        expect(Buffer.from((await media.get(imageId)).bytes).toString('base64')).toBe(windowPng);
        await expect(new MediaRepository({bucket:env.ASSETS,scope:'owner'}).get(imageId)).rejects.toThrow('asset_not_found');
        onReply = async name => { if (name === 'list_tools') await set([]); };
        const withheld = await call(tools,{space:device,service:'driver'},child,true);
        expect(withheld.isError).toBe(true);
        expect(JSON.stringify(withheld)).not.toContain('查看窗口');
        expect((await call(list,{})).isError).toBe(true);
        await set([device]);
        snapshot = await mcp.captureCapabilities(who);
        onReply = async name => {
          if (name !== 'list_tools') return;
          const server = await registry.mcpServerGet(id);
          const disabled = await registry.mcpServerDisable(id,server.revision);
          await registry.mcpServerActivate(id,disabled.revision,{allow:fixtureTools});
        };
        const stale = await call(tools,{space:device,service:'driver'},child,true);
        expect(stale.isError).toBe(true);
        expect(JSON.stringify(stale)).not.toContain('查看窗口');
        expect((await registry.mcpConfig(chat)).cuaSpaces).toEqual([device]);
      } finally { await mcp.close(); }
    });
  } finally { ws.close(1000); }
});

it('群首次获配和重新启用均可离线装配目录，旧子任务保持失效',async () => {
  const {ws,ready,accessRevision} = await directoryNode();
  ws.close(1000);
  const who: McpAuthority = {scope,kind:'message',actor:'123456',owner:false,generation:1,replyChannel:'qq'};
  await runInDurableObject(env.THREAD.getByName(scope),async (_instance,state) => {
    const registry = env.REGISTRY.getByName('main');
    const grant = async (revision:string) => {
      const saved = await registry.cuaGrantsList();
      expect(await registry.cuaGrantsPut({scope,spaces:[device],expectedRevision:saved.revision},revision)).toMatchObject({status:'ok'});
    };
    const db = new DurableObjectSqliteDatabase(state.storage);
    await db.exec(MCP_CATALOG_SCHEMA + 'CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)');
    const config = async () => {
      const config = await registry.mcpConfig(scope);
      return {...config,servers:config.servers.filter(server => server.id === id)};
    };
    const tools = createRegistry(), mcp = new ThreadMcp(db,env,tools,async () => who,await config(),
      {scope,current:(id,digest) => registry.mcpServerCurrent(id,digest)});
    const visible = () => tools.snapshot().tools().map(row => row.tool.name).filter(name => name.startsWith('mcp_cua_'));
    try {
      await mcp.restore();
      expect(visible()).toEqual([]);
      await grant(accessRevision);
      await mcp.syncConfig(await config());
      const first = visible();
      expect(first).toHaveLength(fixtureTools.length);
      const prior = await mcp.captureCapabilities(who);
      expect(prior.tools).toEqual(first);

      const disabled = await registry.mcpServerDisable(id,ready.revision);
      await mcp.syncConfig(await config());
      expect(visible()).toEqual([]);
      const enabled = await registry.mcpServerActivate(id,disabled.revision,{allow:['list_spaces']});
      if ('error' in enabled) throw new Error('fixture_reactivation_failed');
      await mcp.syncConfig(await config());
      expect(visible()).toEqual([expect.stringMatching(/^mcp_cua_list_spaces_/)]);
      expect(first).not.toContain(visible()[0]);
      expect((await mcp.captureCapabilities(who)).tools).toEqual(visible());
      expect((await mcp.invoke({name:first[0],args:{},operationId:'old-operation',snapshot:prior},
        async () => ({...who,kind:'subagent',subagentId:'child'}))).isError).toBe(true);
    } finally { await mcp.close(); }
  });
});

it('主人交互会话与快照子任务可执行通用执行工具，定时任务、事件、越界参数与无快照子任务被拒',async () => {
  let executions = 0;
  const {ws} = await directoryNode(name => {
    if (name !== 'list_spaces' && name !== 'list_tools') executions++;
  });
  try {
    await runInDurableObject(env.THREAD.getByName('owner'),async (_instance,state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA + 'CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)');
      const config = await env.REGISTRY.getByName('main').mcpConfig('owner');
      const server = config.servers.find(row => row.id === id)!;
      const who: McpAuthority = {scope:'owner',kind:'message',actor:'owner',owner:true,generation:1,replyChannel:'web'};
      const mcp = new ThreadMcp(db,env,createRegistry(),async () => who,{...config,servers:[server]},{scope:'owner'});
      try {
        await mcp.refreshAll();
        const catalog = (await restoreCatalog(db,server,config.limits))!;
        const toolNamed = (base:string) => toolNames(catalog,catalog.tools.find(tool => tool.name === base)!).nativeName;
        const bashName = toolNamed('space_bash'), writeName = toolNamed('space_write');
        const jobName = toolNamed('space_job'), callName = toolNamed('call_tool');
        const invoke = (name:string, args:object, actor = who, snapshot?:Awaited<ReturnType<typeof mcp.captureCapabilities>>) =>
          mcp.invoke({name,args,operationId:crypto.randomUUID(),...(snapshot ? {snapshot} : {})},async () => actor);

        const bashRes = await invoke(bashName,{space:device,command:'uname -a && ls'});
        expect(bashRes.isError).toBeFalsy();
        expect(bashRes.output?.[0]).toEqual({type:'text',text:'bash:uname -a && ls\n[exit 0]'});
        const audit = state.storage.sql.exec<{detail:string}>("SELECT detail FROM events WHERE kind='mcp_call'").one();
        const remoteBytes = Buffer.byteLength(JSON.stringify({content:[{type:'text',text:'bash:uname -a && ls\n[exit 0]'}]}));
        expect(JSON.parse(audit.detail)).toMatchObject({server:'cua',tool:bashName,result:'ok',outputBytes:remoteBytes});
        expect(audit.detail).not.toContain('uname -a');

        expect((await invoke(writeName,{space:device,path:'/tmp/note.txt',content:'hello cua'})).output?.[0])
          .toEqual({type:'text',text:'wrote:/tmp/note.txt:9'});
        expect((await invoke(jobName,{space:device,action:'start',command:'npm test'})).structuredOutput)
          .toEqual({job:{job_id:'job-1',status:'running',command:'npm test'}});
        expect((await invoke(callName,{space:device,service:'driver',tool:'click',arguments:{x:12,y:34}})).structuredOutput)
          .toEqual({ok:true,point:{x:12,y:34}});

        const beforeDenied = executions;
        for (const kind of ['schedule','subagent','event','agent'] as const) {
          expect((await invoke(bashName,{space:device,command:'id'},{...who,kind})).isError).toBe(true);
        }
        for (const [name,args] of [
          [bashName,{space:device,command:'id',timeout:51}],
          [bashName,{space:device,command:'echo\0x'}],
          [jobName,{space:device,action:'start',command:'id',notify:{channel:'qq'}}],
          [writeName,{space:device,path:'/tmp/x',content:'你'.repeat(90000)}],
          [callName,{space:device,service:'spaces',tool:'click'}],
        ] as const) {
          expect((await invoke(name,args)).isError).toBe(true);
        }
        expect(executions).toBe(beforeDenied);

        const snapshot = await mcp.captureCapabilities(who);
        expect(snapshot.tools).toEqual(expect.arrayContaining([bashName,writeName,jobName,callName]));
        const child: McpAuthority = {...who,kind:'subagent',subagentId:'owner-child'};
        expect((await invoke(bashName,{space:second,command:'ver'},child,snapshot)).isError).toBeFalsy();
        expect(executions).toBe(beforeDenied + 1);
      } finally { await mcp.close(); }
    });
  } finally { ws.close(1000); }
});

it('设备变更免审防重放、区分 remote_error 与异常响应，收紧只读后旧子任务失效',async () => {
  let writes = 0, afterDispatch: () => Promise<void> = async () => {}, overrideReply: CallToolResult | undefined;
  const {ws,ready,accessRevision} = await directoryNode(async (name,args) => {
    if (name === 'space_bash' || name === 'space_write' || (name === 'space_job' && (args?.action === 'start' || args?.action === 'cancel'))
        || (name === 'call_tool' && (args?.tool === 'bring_to_front' || args?.tool === 'click'))) {
      writes++;
      await afterDispatch();
      if (overrideReply) { const res = overrideReply; overrideReply = undefined; return res; }
    }
  });
  expect(ready.server.tools.readOnly).toEqual(['list_spaces','list_tools']);
  const assign = async (spaces:string[]) => {
    const registry = env.REGISTRY.getByName('main');
    const {revision} = await registry.cuaGrantsList();
    expect(await registry.cuaGrantsPut({scope,spaces,expectedRevision:revision},accessRevision)).toMatchObject({status:'ok'});
  };
  await assign([device]);
  const who: McpAuthority = {scope,kind:'message',actor:'123456',owner:false,generation:2,replyChannel:'qq'};
  try {
    await runInDurableObject(env.THREAD.getByName(scope),async (_instance,state) => {
      const registry = env.REGISTRY.getByName('main');
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA + 'CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)');
      const config = await registry.mcpConfig(scope);
      const cua = config.servers.find(server => server.id === id)!;
      const mcp = new ThreadMcp(db,env,createRegistry(),async () => who,{...config,servers:[cua]},
        {scope,current:(server,digest) => registry.mcpServerCurrent(server,digest)});
      try {
        await mcp.restore();
        const snapshot = await mcp.captureCapabilities(who);
        const callName = snapshot.tools.find(name => name.startsWith('mcp_cua_call_tool_'))!;
        const bashName = snapshot.tools.find(name => name.startsWith('mcp_cua_space_bash_'))!;
        const jobName = snapshot.tools.find(name => name.startsWith('mcp_cua_space_job_'))!;
        const writeName = snapshot.tools.find(name => name.startsWith('mcp_cua_space_write_'))!;
        const args = {space:device,service:'driver',tool:'bring_to_front',arguments:{pid:121,window_id:5}};
        const invoke = (operationId:string, space = device, actor = who) => mcp.invoke({
          name:callName,args:{...args,space},operationId,...(actor.subagentId ? {snapshot} : {}),
        },async () => actor);
        expect((await invoke('not-assigned',second)).isError).toBe(true);
        expect((await invoke('passive',device,{...who,kind:'event'})).isError).toBe(true);
        expect(writes).toBe(0);

        const child = {...who,kind:'subagent' as const,subagentId:'test-child'};
        const result = await invoke('delegated',device,child);
        expect(result.structuredOutput).toEqual({pid:121,window_id:5,activated:true});
        expect((await invoke('delegated',device,child)).structuredOutput).toEqual(result.structuredOutput);
        expect(writes).toBe(1);

        // 获配群无需审批即可执行写文件、后台任务启动与通用命令，并保留回执防重放。
        expect((await mcp.invoke({name:writeName,args:{space:device,path:'/tmp/a.txt',content:'ok'},operationId:'write-1'},async () => who)).isError).toBeFalsy();
        expect((await mcp.invoke({name:jobName,args:{space:device,action:'start',command:'sleep 5'},operationId:'job-1'},async () => who)).structuredOutput)
          .toEqual({job:{job_id:'job-1',status:'running',command:'sleep 5'}});

        // remote.isError 返回业务失败而非 outcome_unknown，并记入 remote_error 回执与审计日志。
        overrideReply = {isError:true,content:[{type:'text',text:'permission denied on guest'}]};
        const remoteErr = await mcp.invoke({name:bashName,args:{space:device,command:'cat /root/secret'},operationId:'remote-err'},async () => who);
        expect(remoteErr.isError).toBe(true);
        expect(JSON.stringify(remoteErr)).toContain('permission denied on guest');
        expect(JSON.stringify(remoteErr)).not.toContain('outcome_unknown');
        const lastAudit = state.storage.sql.exec<{detail:string}>("SELECT detail FROM events WHERE kind='mcp_call' ORDER BY rowid DESC LIMIT 1").one();
        expect(JSON.parse(lastAudit.detail)).toMatchObject({tool:bashName,result:'remote_error'});
        expect(JSON.stringify(await mcp.invoke({name:bashName,args:{space:device,command:'cat /root/secret'},operationId:'remote-err'},async () => who)))
          .toContain('permission denied on guest');

        // !remote.isError 但返回畸形截图导致 cuaResult 报错时，写操作收敛为 outcome_unknown 且不再重放。
        overrideReply = {content:[{type:'image',mimeType:'image/png',data:Buffer.from('not-valid-png').toString('base64')}]};
        const badShape = await mcp.invoke({name:callName,args:{space:device,service:'driver',tool:'click',arguments:{x:1,y:2}},operationId:'bad-shape'},async () => who);
        expect(JSON.stringify(badShape)).toContain('outcome_unknown');
        expect(JSON.stringify(await mcp.invoke({name:callName,args:{space:device,service:'driver',tool:'click',arguments:{x:1,y:2}},operationId:'bad-shape'},async () => who)))
          .toContain('outcome_unknown');

        expect((await invoke('user')).structuredOutput).toEqual(result.structuredOutput);
        const beforeFailure = writes;
        afterDispatch = async () => { throw new Error('fixture_lost_reply'); };
        expect(JSON.stringify(await invoke('uncertain'))).toContain('outcome_unknown');
        afterDispatch = async () => {};
        expect(JSON.stringify(await invoke('uncertain'))).toContain('outcome_unknown');
        expect(writes).toBe(beforeFailure + 1);
        afterDispatch = async () => { await assign([]); await assign([device]); };
        expect(JSON.stringify(await invoke('in-flight'))).toContain('outcome_unknown');
        afterDispatch = async () => {};
        // 新分配无法取回上一份分配的成功回执，也不能重新发出相同操作。
        expect(JSON.stringify(await invoke('user'))).toContain('operation_conflict');
        expect((await invoke('delegated',device,child)).isError).toBe(true);
        expect(writes).toBe(beforeFailure + 2);

        const beforeRestriction = await mcp.captureCapabilities(who);
        const current = await registry.mcpServerGet(id);
        const limited = await registry.mcpServerActivate(id,current.revision,{allow:fixtureTools,readOnly:['call_tool','space_job']});
        if ('error' in limited) throw new Error('fixture_activation_failed');
        expect(limited.server.access.revision).not.toBe(accessRevision);
        expect(await registry.cuaAssigned(scope,limited.server.access.revision!)).toEqual([device]);
        const sync = async () => {
          const config = await registry.mcpConfig(scope);
          await mcp.syncConfig({...config,servers:config.servers.filter(server => server.id === id)});
        };
        const delegated = (snap:typeof beforeRestriction) => mcp.invoke({
          name:snap.tools.find(name => name.startsWith('mcp_cua_call_tool_'))!,args,operationId:'after-reopen',snapshot:snap,
        },async () => child);
        await sync();
        const tightSnap = await mcp.captureCapabilities(who);
        const tightJob = tightSnap.tools.find(name => name.startsWith('mcp_cua_space_job_'))!;
        const tightCall = tightSnap.tools.find(name => name.startsWith('mcp_cua_call_tool_'))!;
        expect((await delegated(tightSnap)).isError).toBe(true);
        expect((await mcp.invoke({name:tightJob,args:{space:device,action:'start',command:'sleep 1'},operationId:'tight-job-write',snapshot:tightSnap},async () => child)).isError).toBe(true);
        expect((await mcp.invoke({name:tightJob,args:{space:device,action:'status',job:'job-1'},operationId:'tight-job-read',snapshot:tightSnap},async () => child)).structuredOutput)
          .toEqual({job:{job_id:'job-1',status:'running'}});
        expect((await mcp.invoke({name:tightCall,args:{space:device,service:'driver',tool:'list_windows'},operationId:'tight-win-read',snapshot:tightSnap},async () => child)).structuredOutput)
          .toMatchObject({windows:[{pid:121,window_id:5}]});

        const reopened = await registry.mcpServerActivate(id,limited.revision,{allow:fixtureTools,readOnly:[]});
        if ('error' in reopened) throw new Error('fixture_activation_failed');
        expect(reopened.server.access.revision).toBe(limited.server.access.revision);
        await sync();
        const writesBeforeReopen = writes;
        expect((await delegated(beforeRestriction)).isError).toBe(true);
        expect(writes).toBe(writesBeforeReopen);
        expect((await delegated(await mcp.captureCapabilities(who))).structuredOutput).toEqual(result.structuredOutput);
        expect(writes).toBe(writesBeforeReopen + 1);
        expect(await db.all("SELECT id FROM mcp_approvals WHERE scope=? ORDER BY created_at DESC LIMIT 100", scope)).toEqual([]);
      } finally { await mcp.close(); }
    });
  } finally { ws.close(1000); }
});

it('旧只读授权或含静态 enum 探测在重新检测前不能开放写操作，旧 call_tool 只读保持安全',async () => {
  let writes = 0;
  const {ws,registry,ready} = await directoryNode((name,args) => {
    if (name === 'space_bash' || args?.tool === 'bring_to_front') writes++;
  });
  try {
    const owner: McpAuthority = {scope:'owner',kind:'message',actor:'10000001',owner:true,generation:1,replyChannel:'qq'};
    // 模拟升级前遗留的 tools.readOnly = tools.allow：更新节点后 space_bash 和 call_tool 写操作均 fail-closed 被拒。
    await runInDurableObject(registry,(_instance,state) => {
      state.storage.sql.exec("UPDATE mcp_servers SET config=json_set(config,'$.tools.readOnly',json_extract(config,'$.tools.allow')) WHERE id='cua'");
    });
    await runInDurableObject(env.THREAD.getByName('owner'),async (_instance,state) => {
      const ownerRegistry = env.REGISTRY.getByName('main');
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA + 'CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)');
      const config = await ownerRegistry.mcpConfig();
      const tools = createRegistry(), mcp = new ThreadMcp(db,env,tools,async () => owner,
        {...config,servers:config.servers.filter(row => row.id === id)},{scope:'owner',current:(id,hash) => ownerRegistry.mcpServerCurrent(id,hash)});
      try {
        await mcp.refreshAll();
        const names = tools.snapshot().tools().map(row => row.tool.name);
        const callName = names.find(n => n.startsWith('mcp_cua_call_tool_'))!;
        const bashName = names.find(n => n.startsWith('mcp_cua_space_bash_'))!;
        expect((await mcp.invoke({name:callName,args:{space:device,service:'driver',tool:'list_windows'},operationId:'legacy-ro'},async () => owner)).structuredOutput)
          .toMatchObject({windows:[{pid:121,window_id:5}]});
        expect((await mcp.invoke({name:callName,args:{space:device,service:'driver',tool:'bring_to_front',arguments:{pid:121,window_id:5}},operationId:'legacy-rw'},async () => owner)).isError).toBe(true);
        expect((await mcp.invoke({name:bashName,args:{space:device,command:'uname -a'},operationId:'legacy-bash'},async () => owner)).isError).toBe(true);
        expect(writes).toBe(0);
      } finally { await mcp.close(); }
    });

    // 探测结果中 call_tool.tool 仍含 enum 时禁止开放写入，仅可保持 call_tool 只读。
    const callEnumProbe = await registry.mcpServerProbe(id,ready.revision,{tools:fixtureTools.map(name => ({
      name,
      inputSchema: name === 'call_tool'
        ? {type:'object',properties:{tool:{type:'string',enum:['list_windows','get_window_state']}}}
        : fixtureSchemas[name] ?? {type:'object'},
    }))});
    const expectStaleProbeRejected = async (expectedRevision:string) => {
      const blocked = await worker.fetch(new Request(env.PUBLIC_ORIGIN+'/admin/mcp/manage',{method:'POST',
        headers:{Authorization:'Bearer synthetic-admin','Content-Type':'application/json'},
        body:JSON.stringify({action:'activate',id,expectedRevision,selection:{allow:fixtureTools}})}),adminEnv());
      expect(blocked.status).toBe(400);
      expect(await blocked.json()).toEqual({error:'probe_required'});
    };
    await expectStaleProbeRejected(callEnumProbe.revision);
    const readOnlyOld = await registry.mcpServerActivate(id,callEnumProbe.revision,{allow:fixtureTools,readOnly:['call_tool']});
    if ('error' in readOnlyOld) throw new Error('fixture_activation_failed');
    expect(readOnlyOld.server.tools.readOnly).toEqual(['list_spaces','list_tools','call_tool']);

    // 探测结果中 space_bash.command 仍含 enum 时，即使限制 call_tool 只读也不得激活 space_bash。
    const bashEnumProbe = await registry.mcpServerProbe(id,readOnlyOld.revision,{tools:fixtureTools.map(name => ({
      name,
      inputSchema: name === 'space_bash'
        ? {type:'object',properties:{command:{type:'string',enum:['hostname']}}}
        : fixtureSchemas[name] ?? {type:'object'},
    }))});
    const blockedBash = await worker.fetch(new Request(env.PUBLIC_ORIGIN+'/admin/mcp/manage',{method:'POST',
      headers:{Authorization:'Bearer synthetic-admin','Content-Type':'application/json'},
      body:JSON.stringify({action:'activate',id,expectedRevision:bashEnumProbe.revision,selection:{allow:fixtureTools,readOnly:['call_tool']}})}),adminEnv());
    expect(blockedBash.status).toBe(400);
    expect(await blockedBash.json()).toEqual({error:'probe_required'});

    // 重新探测最新桥契约后即可完整激活。
    expect(await manageMcp(env,{action:'probe',id,expectedRevision:bashEnumProbe.revision})).toMatchObject({status:'ready'});
    const readOnlyNew = await registry.mcpServerActivate(id,(await registry.mcpServerGet(id)).revision,{allow:fixtureTools,readOnly:['call_tool']});
    if ('error' in readOnlyNew) throw new Error('fixture_activation_failed');
    expect(readOnlyNew.server.tools.readOnly).toEqual(['list_spaces','list_tools','call_tool']);
    const active = await registry.mcpServerActivate(id,readOnlyNew.revision,{allow:fixtureTools,readOnly:[]});
    expect(active).toMatchObject({server:{tools:{readOnly:['list_spaces','list_tools']}}});
  } finally { ws.close(1000); }
});

it('cuaResult 解析 space_job JSON，写入合法截图并拦截纯伪造图片',async () => {
  const jobJson = {job:{job_id:'j1',status:'done'}};
  expect((await cuaResult('space_job',{space:device,action:'status',job:'j1'},
    {content:[{type:'text',text:JSON.stringify(jobJson)}]},[device],MCP_CONFIG.limits,env,scope,'rev')).structuredOutput)
    .toEqual(jobJson);
  expect((await cuaResult('space_job',{space:device,action:'list'},
    {content:[{type:'text',text:'plain log output'}]},[device],MCP_CONFIG.limits,env,scope,'rev')).structuredOutput)
    .toBeUndefined();

  const shot = await cuaResult('call_tool',{space:device,service:'driver',tool:'get_desktop_state',arguments:{}},
    {content:[{type:'image',mimeType:'image/png',data:windowPng}]},[device],MCP_CONFIG.limits,env,scope,'rev');
  expect(shot.isError).toBeFalsy();
  const shotOut = shot.structuredOutput as {imageId?:string; imageIds?:string[]};
  expect(shotOut.imageIds).toHaveLength(1);
  expect(shotOut.imageId).toBe(shotOut.imageIds?.[0]);
  expect(shot.output?.some(part => part.type === 'text' && part.text.includes(shotOut.imageId!))).toBe(true);
  await expect(new MediaRepository({bucket:env.ASSETS,scope:'owner'}).get(shotOut.imageId!)).rejects.toThrow('asset_not_found');

  const invalidOnly = await cuaResult('call_tool',{space:device,service:'driver',tool:'get_window_state',arguments:{pid:1,window_id:2}},
    {content:[{type:'image',mimeType:'image/png',data:Buffer.from('not-png').toString('base64')}]},[device],MCP_CONFIG.limits,env,scope,'rev');
  expect(invalidOnly.isError).toBe(true);

  const mixed = await cuaResult('call_tool',{space:device,service:'driver',tool:'get_desktop_state',arguments:{}},
    {content:[{type:'text',text:'desktop ok'},{type:'image',mimeType:'image/png',data:Buffer.from('not-png').toString('base64')}]},
    [device],MCP_CONFIG.limits,env,scope,'rev');
  expect(mixed.isError).toBeFalsy();
  expect(mixed.output).toEqual([{type:'text',text:'desktop ok\n[Cua 图片内容无效，已省略]'}]);
});

it('space_write 支持满 256 KiB 高转义载荷，argumentBytes 超限返回 invalid_arguments 且不断开连接',async () => {
  const {ws,sessionsOpened} = await directoryNode();
  try {
    await runInDurableObject(env.THREAD.getByName('owner'),async (_instance,state) => {
      const registry = env.REGISTRY.getByName('main');
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA + 'CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)');
      const config = await registry.mcpConfig('owner');
      const cua = config.servers.find(row => row.id === id)!;
      const who: McpAuthority = {scope:'owner',kind:'message',actor:'owner',owner:true,generation:1,replyChannel:'web'};
      const mcp = new ThreadMcp(db,env,createRegistry(),async () => who,{...config,servers:[cua]},
        {scope:'owner',current:(server,digest) => registry.mcpServerCurrent(server,digest)});
      try {
        await mcp.refreshAll();
        const catalog = (await restoreCatalog(db,cua,config.limits))!;
        const toolNamed = (base:string) => toolNames(catalog,catalog.tools.find(tool => tool.name === base)!).nativeName;
        const writeName = toolNamed('space_write'), callName = toolNamed('call_tool'), bashName = toolNamed('space_bash');
        const invoke = (name:string, args:object) => mcp.invoke({name,args,operationId:crypto.randomUUID()},async () => who);

        const full256KiB = 'a'.repeat(262_144);
        const fullRes = await invoke(writeName,{space:device,path:'/tmp/256k.txt',content:full256KiB});
        expect(fullRes.isError).toBeFalsy();
        expect(fullRes.output?.[0]).toEqual({type:'text',text:'wrote:/tmp/256k.txt:262144'});

        const escaped256KiB = '"\n'.repeat(131_072);
        const escapedRes = await invoke(writeName,{space:device,path:'/tmp/esc.txt',content:escaped256KiB});
        expect(escapedRes.isError).toBeFalsy();
        expect(escapedRes.output?.[0]).toEqual({type:'text',text:'wrote:/tmp/esc.txt:262144'});

        const opensBefore = sessionsOpened();
        const controlOverflow = await invoke(writeName,{space:device,path:'/tmp/ctl.txt',content:'\u0001'.repeat(150_000)});
        expect(controlOverflow.isError).toBe(true);
        expect(JSON.stringify(controlOverflow)).toContain('invalid_arguments');
        expect(JSON.stringify(controlOverflow)).not.toContain('not_started');

        const blobOverflow = await invoke(callName,{space:device,service:'driver',tool:'click',arguments:{blob:'x'.repeat(700_000)}});
        expect(blobOverflow.isError).toBe(true);
        expect(JSON.stringify(blobOverflow)).toContain('invalid_arguments');

        const recentAudits = state.storage.sql.exec<{detail:string}>("SELECT detail FROM events WHERE kind='mcp_call' ORDER BY rowid DESC LIMIT 2").toArray();
        expect(recentAudits.map(row => JSON.parse(row.detail).result)).toEqual(['invalid_arguments','invalid_arguments']);

        const afterRes = await invoke(bashName,{space:device,command:'pwd'});
        expect(afterRes.isError).toBeFalsy();
        expect(sessionsOpened()).toBe(opensBefore);
      } finally { await mcp.close(); }
    });
  } finally { ws.close(1000); }
});

it('call_tool 收紧为只读时放行真实 cua-driver 只读查询与 prompt=false，拦截写操作与误名工具',async () => {
  let driverCalls = 0;
  const {ws,registry,ready} = await directoryNode(name => { if (name === 'call_tool') driverCalls++; });
  try {
    const readOnly = await registry.mcpServerActivate(id,ready.revision,{allow:fixtureTools,readOnly:['call_tool']});
    if ('error' in readOnly || !readOnly.server.access.revision) throw new Error('fixture_activation_failed');
    const grants = await registry.cuaGrantsList();
    expect(await registry.cuaGrantsPut({scope,spaces:[device],expectedRevision:grants.revision},readOnly.server.access.revision)).toMatchObject({status:'ok'});

    const who: McpAuthority = {scope,kind:'message',actor:'123456',owner:false,generation:2,replyChannel:'qq'};
    await runInDurableObject(env.THREAD.getByName(scope),async (_instance,state) => {
      const scopeRegistry = env.REGISTRY.getByName('main');
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA + 'CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)');
      const config = await scopeRegistry.mcpConfig(scope);
      const cua = config.servers.find(server => server.id === id)!;
      const mcp = new ThreadMcp(db,env,createRegistry(),async () => who,{...config,servers:[cua]},
        {scope,current:(server,digest) => scopeRegistry.mcpServerCurrent(server,digest)});
      try {
        await mcp.restore();
        const snapshot = await mcp.captureCapabilities(who);
        const callName = snapshot.tools.find(name => name.startsWith('mcp_cua_call_tool_'))!;
        const invoke = (tool:string, args?:object) => mcp.invoke({
          name:callName, args:{space:device,service:'driver',tool,...(args ? {arguments:args} : {})}, operationId:crypto.randomUUID(), snapshot,
        },async () => ({...who,kind:'subagent',subagentId:'ro-child'}));

        for (const [tool, args] of [
          ['clipboard_read'], ['get_browser_state'], ['get_session'], ['list_sessions'],
          ['get_guide'], ['get_agent_cursor_state'], ['get_recording_state'],
          ['verify_state'], ['parse_visual_regions'], ['get_desktop_state'], ['zoom'],
          ['check_permissions', { prompt: false }],
        ] as const) {
          const res = await invoke(tool, args);
          expect(res.isError, `只读工具 ${tool} 应允许执行`).toBeFalsy();
        }
        const desktopShot = await invoke('get_desktop_state');
        expect((desktopShot.structuredOutput as {imageId?:string}).imageId).toMatch(/^[a-f0-9]{64}$/);

        const callsBeforeDenied = driverCalls;
        for (const [tool, args] of [
          ['clipboard_write', { text: 'secret' }],
          ['get_clipboard'],
          ['check_permissions', {}],
          ['check_permissions', { prompt: true }],
          ['click', { x: 1, y: 2 }],
          ['bring_to_front', { pid: 1, window_id: 2 }],
        ] as const) {
          expect((await invoke(tool, args)).isError, `非只读或未收录工具 ${tool} 应被拒`).toBe(true);
        }
        expect(driverCalls).toBe(callsBeforeDenied);
      } finally { await mcp.close(); }
    });
  } finally { ws.close(1000); }
});

it('管理台签发并通过真实反向连接兑换，未授权、过期、伪造和轮换后的命令无法下发凭据',async () => {
  const post = (path:string,headers:Record<string,string>={}) => worker.fetch(new Request(env.PUBLIC_ORIGIN+path,{method:'POST',headers}),adminEnv());
  expect((await post('/admin/cua/pair')).status).toBe(401);
  const node = await directoryNode();
  // 用只实现管理子协议的节点替换探测节点，两者经过同一个真实的 BridgeDO。
  const ws = (await worker.fetch(new Request(env.PUBLIC_ORIGIN+'/mcp/reverse/cua',{headers:{Upgrade:'websocket',Authorization:bearer}}),env)).webSocket!;
  const claims: Record<string,string>[] = [];
  ws.addEventListener('message',ev => {
    const frame = JSON.parse(String(ev.data));
    if (frame.close || frame.message.method !== 'joule/cua/pair') return;
    const {params,id} = frame.message;
    if (params.action === 'claim') claims.push(params);
    const result = params.action === 'ready' ? {status:'ready'} :
      {status:'ok',machineId:'paired-1',relay:'wss://relay.example.test',registration:'a'.repeat(64),deviceToken:'b'.repeat(64)};
    ws.send(JSON.stringify({session:frame.session,message:{jsonrpc:'2.0',id,result}}));
  });
  ws.accept();
  try {
    const issued = await post('/admin/cua/pair',{Authorization:'Bearer synthetic-admin'});
    expect(issued.status).toBe(200);
    const {ticket,expires} = await issued.json<{ticket:string,expires:number}>();
    const redeem = (t:string) => post('/cua/join/claim',{Authorization:'Bearer '+t,'X-Cua-Client':'c'.repeat(64)});
    const forged = ticket.slice(0,-1)+(ticket.endsWith('a') ? 'b' : 'a');
    expect((await redeem(forged)).status).toBe(401);
    const clock = vi.spyOn(Date,'now').mockReturnValue(expires);
    try { expect((await redeem(ticket)).status).toBe(401); }
    finally { clock.mockRestore(); }
    expect(claims).toHaveLength(0);
    const response = await redeem(ticket);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await response.text()).trim().split('\n')).toEqual(['wss://relay.example.test','paired-1','a'.repeat(64),'b'.repeat(64)]);
    expect(claims).toHaveLength(1);
    expect(claims[0]!.client).not.toBe('c'.repeat(64));
    await node.registry.mcpCredentialPut(id,node.ready.revision,{Authorization:'Bearer '+'q'.repeat(43)});
    expect((await redeem(ticket)).status).not.toBe(200);
    expect(claims).toHaveLength(1);
  } finally { ws.close(); node.ws.close(); }
});

it('旧版反向桥不支持 joule/cua/pair 时自动回退到 cs-agent/cua/pair',async () => {
  const post = (path:string,headers:Record<string,string>={}) => worker.fetch(new Request(env.PUBLIC_ORIGIN+path,{method:'POST',headers}),adminEnv());
  const node = await directoryNode();
  const ws = (await worker.fetch(new Request(env.PUBLIC_ORIGIN+'/mcp/reverse/cua',{headers:{Upgrade:'websocket',Authorization:bearer}}),env)).webSocket!;
  const methods: string[] = [];
  ws.addEventListener('message',ev => {
    const frame = JSON.parse(String(ev.data));
    if (frame.close || !frame.message?.method) return;
    methods.push(frame.message.method);
    const {params,id} = frame.message;
    if (frame.message.method === 'joule/cua/pair') {
      ws.send(JSON.stringify({session:frame.session,message:{jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found'}}}));
      return;
    }
    if (frame.message.method === 'cs-agent/cua/pair') {
      const result = params.action === 'ready' ? {status:'ready'} :
        {status:'ok',machineId:'paired-1',relay:'wss://relay.example.test',registration:'a'.repeat(64),deviceToken:'b'.repeat(64)};
      ws.send(JSON.stringify({session:frame.session,message:{jsonrpc:'2.0',id,result}}));
    }
  });
  ws.accept();
  try {
    const issued = await post('/admin/cua/pair',{Authorization:'Bearer synthetic-admin'});
    expect(issued.status).toBe(200);
    const {ticket} = await issued.json<{ticket:string}>();
    const claimed = await post('/cua/join/claim',{Authorization:'Bearer '+ticket,'X-Cua-Client':'c'.repeat(64)});
    expect(claimed.status).toBe(200);
    expect(methods).toEqual(['joule/cua/pair','cs-agent/cua/pair','joule/cua/pair','cs-agent/cua/pair']);
  } finally { ws.close(); node.ws.close(); }
});

it('按设备原子保存授权会保留未变会话的 grant_id，且离线或停用时仅可撤销',async () => {
  const {ws,registry,ready,accessRevision} = await directoryNode();
  const secondScope = 'private:654321', thirdScope = 'group:789012';
  const putDevice = (input:unknown, authorized = true) => worker.fetch(new Request(env.PUBLIC_ORIGIN+'/admin/cua/device-grants',{
    method:'PUT',
    headers:authorized ? {Authorization:'Bearer synthetic-admin','Content-Type':'application/json'} : {},
    body:JSON.stringify(input),
  }),adminEnv());
  try {
    expect((await putDevice({space:device,scopes:[scope],expectedRevision:'any'},false)).status).toBe(401);

    const initial = await (await admin('devices')).json<CuaDirectory>();
    expect(initial.tools).toEqual(fixtureTools);

    expect((await putDevice({space:device,scopes:[scope,secondScope],expectedRevision:'stale'})).status).toBe(409);
    expect((await putDevice({space:'direct:missing.test:8080',scopes:[scope],expectedRevision:initial.revision})).status).toBe(400);

    const granted = await putDevice({space:device,scopes:[scope,secondScope],expectedRevision:initial.revision});
    expect(granted.status).toBe(200);
    const rev1 = (await granted.json<{revision:string}>()).revision;
    const versionsBefore = await registry.cuaGrantVersions(scope,accessRevision);
    expect(Object.keys(versionsBefore)).toEqual([device]);

    // 新增一个会话并撤销 secondScope，保留的 scope 应延续原有的 grant_id。
    const updated = await putDevice({space:device,scopes:[scope,thirdScope],expectedRevision:rev1});
    expect(updated.status).toBe(200);
    const rev2 = (await updated.json<{revision:string}>()).revision;
    expect(await registry.cuaGrantVersions(scope,accessRevision)).toEqual(versionsBefore);

    const listed = await (await admin('devices')).json<CuaDirectory>();
    expect(listed.devices.find(d => d.id === device)?.scopes.sort()).toEqual([scope,thirdScope].sort());

    // 节点断开后禁止新增，仍可撤销已有会话。
    ws.close(1000);
    expect((await putDevice({space:device,scopes:[scope,secondScope,thirdScope],expectedRevision:rev2})).status).toBe(503);
    const revoked = await putDevice({space:device,scopes:[scope],expectedRevision:rev2});
    expect(revoked.status).toBe(200);
    expect((await revoked.json<{grants:CuaDirectory['grants']}>()).grants).toEqual([{scope,spaces:[device]}]);

    // 停用 Cua 服务后仍可清空残留授权。
    await registry.mcpServerDisable(id,ready.revision);
    const rev3 = (await registry.cuaGrantsList()).revision;
    expect((await putDevice({space:device,scopes:[],expectedRevision:rev3})).status).toBe(200);
    expect((await registry.cuaGrantsList()).grants).toEqual([]);
  } finally { try { ws.close(1000); } catch {} }
});

it('cua_pair_device 仅限 owner 生成桌面接入二维码存 R2，不泄露裸票据且正确映射失败码', async () => {
  const repo = new MediaRepository({ bucket: env.ASSETS, scope: 'owner' });
  const audits: object[] = [];
  const fakeApi = {} as unknown as ToolExecutionApi;
  let allow = false;
  let pairReply: Record<string, unknown> = { status: 'ready' };

  const node = await directoryNode();
  const ws = (await worker.fetch(new Request(env.PUBLIC_ORIGIN + '/mcp/reverse/cua', { headers: { Upgrade: 'websocket', Authorization: bearer } }), env)).webSocket!;
  ws.addEventListener('message', ev => {
    const frame = JSON.parse(String(ev.data));
    if (frame.close || frame.message?.method !== 'joule/cua/pair') return;
    ws.send(JSON.stringify({ session: frame.session, message: { jsonrpc: '2.0', id: frame.message.id, result: pairReply } }));
  });
  ws.accept();

  const ext = createCuaPairingExtension({
    allowed: async () => allow,
    issue: () => issuePairingTicket(adminEnv()),
    repository: repo,
    audit: async detail => { audits.push(detail); },
  });
  const tool = ext.tools?.[0]!;

  try {
    const denied = await tool.execute({ platform: 'mac' }, fakeApi, BACKGROUND_CONTEXT);
    expect(denied.isError).toBe(true);
    expect(audits).toHaveLength(0);

    allow = true;
    const macRes = await tool.execute({ platform: 'mac' }, fakeApi, BACKGROUND_CONTEXT);
    expect(macRes.isError).toBeFalsy();
    const macData = JSON.parse((macRes.output?.[0] as { type: 'text'; text: string }).text) as { platform: string; qrFormat: string; claimUrl: string; command: string; send: { images: string[] } };
    expect(macData.platform).toBe('mac');
    expect(macData.qrFormat).toBe('command');
    expect(macData.claimUrl).toBe(env.PUBLIC_ORIGIN + '/cua/join/claim');
    expect(macData.command).toContain('/cua/join/mac.sh');
    expect(macData.send.images).toHaveLength(1);
    const storedMac = await repo.get(macData.send.images[0]!);
    expect(storedMac.ref.mime).toBe('image/png');
    expect([...storedMac.bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(audits.at(-1)).toMatchObject({ result: 'ok', platform: 'mac', asset: macData.send.images[0] });
    expect(JSON.stringify(audits)).not.toContain('Bearer');

    const winRes = await tool.execute({ platform: 'windows' }, fakeApi, BACKGROUND_CONTEXT);
    const winData = JSON.parse((winRes.output?.[0] as { type: 'text'; text: string }).text) as { command: string; send: { images: string[] } };
    expect(winData.command).toContain('/cua/join/windows.ps1');
    expect(winData.send.images).toHaveLength(1);

    pairReply = { status: 'full' };
    const fullRes = await tool.execute({ platform: 'mac' }, fakeApi, BACKGROUND_CONTEXT);
    expect(fullRes.isError).toBe(true);
    expect((fullRes.output?.[0] as { text: string }).text).toContain('pairing_full');
    expect(audits.at(-1)).toEqual({ result: 'pairing_full', platform: 'mac' });
  } finally {
    try { ws.close(); } catch {}
    try { node.ws.close(); } catch {}
  }
});

type ArcEndpointMock = {
  token?: string;
  oauth?: { accessToken: string };
  tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  onCall?: (toolName: string, args: Record<string, unknown>, auth: string | null) => CallToolResult | Promise<CallToolResult>;
};

const defaultArcTools = [
  'android_get_screen_state',
  'android_tap',
  'android_get_clipboard',
  'android_open_uri',
  'android_unknown',
].map(name => ({ name, description: 'fixture ' + name, inputSchema: { type: 'object' } }));

function stubArcEndpoints(endpoints: Record<string, ArcEndpointMock>) {
  const originalFetch = globalThis.fetch;
  const handle = async (inputReq: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(inputReq, init);
    const url = new URL(req.url);
    const cfg = endpoints[url.origin];
    if (!cfg) return originalFetch(inputReq, init);
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return new Response(null, { status: 404 });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      if (!cfg.oauth) return new Response(null, { status: 404 });
      return Response.json({
        issuer: `${url.origin}/`,
        authorization_endpoint: `${url.origin}/authorize`,
        token_endpoint: `${url.origin}/token`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        client_id_metadata_document_supported: true,
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      if (!cfg.oauth) return new Response(null, { status: 404 });
      return Response.json({
        access_token: cfg.oauth.accessToken,
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'arc-refresh-token',
      });
    }
    if (url.pathname !== '/mcp') return new Response(null, { status: 404 });
    if (req.method === 'GET') return new Response(null, { status: 405 });
    if (req.method === 'DELETE') return new Response(null, { status: 204 });
    const auth = req.headers.get('authorization');
    const expected = cfg.oauth?.accessToken ?? cfg.token;
    if (expected && auth !== 'Bearer ' + expected) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }
    const msg = await req.json() as { id?: number | string; method: string; params?: Record<string, unknown> };
    if (msg.method === 'initialize') {
      return Response.json({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'android-remote-control-mcp', version: '1.14.0' },
        },
      }, { headers: { 'Mcp-Session-Id': 'arc-session-1' } });
    }
    if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (msg.method === 'tools/list') {
      return Response.json({ jsonrpc: '2.0', id: msg.id, result: { tools: cfg.tools ?? defaultArcTools } });
    }
    if (msg.method === 'tools/call') {
      const name = String(msg.params?.name ?? '');
      const args = (msg.params?.arguments as Record<string, unknown> | undefined) ?? {};
      const result = cfg.onCall
        ? await cfg.onCall(name, args, auth)
        : { content: [{ type: 'text' as const, text: `${url.origin}:${name}` }] };
      return Response.json({ jsonrpc: '2.0', id: msg.id, result });
    }
    return new Response(null, { status: 400 });
  };
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(handle);
  return { spy, handle };
}

async function putArcDevice(input: { id: string; name?: string; url: string; auth: 'token' | 'oauth'; token?: string; scope?: string; enabled?: boolean; expectedRevision?: string }) {
  const res = await admin('android/devices', input);
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json<{ device: { space: string; revision: string } }>();
}

async function capsFor(scope: string, space: string, caps: string[]) {
  const expectedRevision = (await env.REGISTRY.getByName('main').cuaGrantsList()).revision;
  expect((await admin('capabilities', { scope, space, caps, expectedRevision })).status).toBe(200);
}

it('纯 Android ARC 模式无需桌面 VPS 桥即可多设备按 space 路由、自动保存截图并遵守通道上限与回执脱敏', async () => {
  await runInDurableObject(env.THREAD.getByName('owner'), async (_i, state) => {
    const a = 'android:xiaomi-a', b = 'android:xiaomi-b', method = 'android_get_screen_state';
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const fillEntered = Promise.withResolvers<void>(), fillRelease = Promise.withResolvers<void>();
    const seen: string[] = [];
    let fillCount = 0;
    const onCall = (originTag: string) => async (name: string, args: Record<string, unknown>) => {
      const label = String(args.label ?? name);
      seen.push(`${originTag}:${label}`);
      if (label === 'first') { entered.resolve(); await release.promise; }
      if (label.startsWith('fill-')) { if (++fillCount === 4) fillEntered.resolve(); await fillRelease.promise; }
      if (label === 'shot') return { content: [{ type: 'image' as const, mimeType: 'image/png', data: windowPng }] };
      return { content: [{ type: 'text' as const, text: `private-${originTag}` }], structuredContent: { origin: originTag } };
    };
    const { spy } = stubArcEndpoints({
      'https://arc-a.example.test': {
        token: 'tok-a',
        tools: [
          { name: 'android_get_screen_state', description: 'screen', inputSchema: { type: 'object' } },
          { name: 'android_tap', inputSchema: { type: 'object' } } as unknown as { name: string; description: string; inputSchema: Record<string, unknown> },
          { name: 'android_get_clipboard', description: 'clip', inputSchema: { type: 'object' } },
          { name: 'android_open_uri', description: 'uri', inputSchema: { type: 'object' } },
          { name: 'android_unknown', inputSchema: { type: 'object' } } as unknown as { name: string; description: string; inputSchema: Record<string, unknown> },
        ],
        onCall: onCall('a'),
      },
      'https://arc-b.example.test': { token: 'tok-b', onCall: onCall('b') },
      'https://arc-c.example.test': { token: 'tok-c', onCall: onCall('c') },
      'https://arc-d.example.test': { token: 'tok-d', onCall: onCall('d') },
      'https://arc-e.example.test': { token: 'tok-e', onCall: onCall('e') },
    });
    const who: McpAuthority = { scope: 'owner', kind: 'message', actor: 'owner', owner: true, generation: 1, replyChannel: 'qq' };
    try {
      // 未配置任何桌面 VPS 桥时直接添加多台 ARC 设备并测试连接
      expect((await admin('android/devices', { id: 'bad', url: 'http://insecure.example.test/mcp', auth: 'token', token: 'x' })).status).toBe(400);
      expect((await admin('android/devices', { id: 'bad', url: 'https://127.0.0.1/mcp', auth: 'token', token: 'x' })).status).toBe(400);
      expect((await admin('android/devices', { id: 'bad', url: 'https://arc-a.example.test/mcp', auth: 'token' })).status).toBe(400);

      for (const [slug, url, token] of [
        ['xiaomi-a', 'https://arc-a.example.test/mcp', 'tok-a'],
        ['xiaomi-b', 'https://arc-b.example.test/mcp', 'tok-b'],
        ['c', 'https://arc-c.example.test/mcp', 'tok-c'],
        ['d', 'https://arc-d.example.test/mcp', 'tok-d'],
        ['e', 'https://arc-e.example.test/mcp', 'tok-e'],
      ] as const) {
        await putArcDevice({ id: slug, url, auth: 'token', token });
      }
      const probeRes = await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/admin/cua/android/devices/${encodeURIComponent(a)}/test`, {
        method: 'POST', headers: { Authorization: 'Bearer synthetic-admin' },
      }), adminEnv());
      expect(probeRes.status).toBe(200);
      expect(await probeRes.json()).toEqual({ ok: true, totalTools: 5, supportedTools: 3, byCap: { screen: 1, interaction: 1, sensitive: 1 } });

      const view = await (await admin('devices')).json<CuaDirectory>();
      expect(view.configured).toBe(false);
      expect(view.available).toBe(true);
      expect(view.devices.find(d => d.id === a)?.arc?.url).toBe('https://arc-a.example.test/mcp');
      expect((await admin('name', { space: a, name: '合成小米', expectedName: '', expectedRevision: view.revision })).status).toBe(200);

      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA + 'CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)');
      const registry = env.REGISTRY.getByName('main');
      const config = await registry.mcpConfig('owner');
      const mcp = new ThreadMcp(db, env, createRegistry(), async () => who,
        { ...config, limits: { ...config.limits, connections: 6, queuedPerConnection: 4 }, servers: config.servers.filter(s => s.id === 'cua') },
        { scope: 'owner', current: (sid, d) => registry.mcpServerCurrent(sid, d) });
      try {
        await mcp.restore();
        const snap = await mcp.captureCapabilities(who);
        const tool = (s: string) => snap.tools.find(n => n.startsWith('mcp_cua_' + s + '_'))!;
        const go = (space: string, label: string, op = label, context = BACKGROUND_CONTEXT) =>
          mcp.invoke({ name: tool('call_tool'), args: { space, service: 'driver', tool: method, arguments: { label } }, operationId: op }, async () => who, context);

        const listed = await mcp.invoke({ name: tool('list_spaces'), args: {}, operationId: 'ls' }, async () => who);
        expect(JSON.stringify(listed.structuredOutput)).toContain('合成小米');
        expect(JSON.stringify(listed.structuredOutput)).toContain(b);
        const relist = await mcp.invoke({ name: tool('list_spaces'), args: {}, operationId: 'ls' }, async () => who);
        expect(JSON.stringify(relist)).toContain('already_dispatched');
        expect(JSON.stringify(relist)).not.toContain('合成小米');

        // list_tools 过滤掉高危/未审查工具（android_open_uri, android_unknown），且容忍缺失可选 description
        const toolsRes = await mcp.invoke({ name: tool('list_tools'), args: { space: a, service: 'driver' }, operationId: 'lt-a' }, async () => who);
        const toolsListed = (toolsRes.structuredOutput as { tools: Array<{ name: string; description?: string }> }).tools;
        const toolNamesListed = toolsListed.map(t => t.name);
        expect(toolNamesListed.sort()).toEqual(['android_get_clipboard', 'android_get_screen_state', 'android_tap']);
        expect(toolsListed.find(t => t.name === 'android_tap')?.description).toBe('');

        // 截图自动保存 R2 并输出 imageId
        const shot = await go(a, 'shot');
        expect((shot.structuredOutput as { imageId?: string }).imageId).toMatch(/^[a-z0-9-]+$/i);

        // 单设备串行 FIFO、跨设备并行、4 通道上限与脱敏重放
        const first = go(a, 'first');
        await Promise.race([entered.promise, first.then(r => { throw Error('dispatch failed: ' + JSON.stringify(r)); }), new Promise((_, no) => setTimeout(() => no(Error('no first dispatch')), 1000))]);
        await expect(go(a, 'cancelled', 'cancelled', { ...BACKGROUND_CONTEXT, abortSignal: AbortSignal.timeout(40) })).rejects.toThrow();
        expect(seen).not.toContain('a:cancelled');
        const next = go(a, 'next');
        expect((await go(b, 'other')).structuredOutput).toEqual({ origin: 'b' });
        expect(seen).toEqual(['a:shot', 'a:first', 'b:other']);
        release.resolve();
        await first;
        await next;
        expect(seen).toEqual(['a:shot', 'a:first', 'b:other', 'a:next']);
        const replay = await go(a, 'first');
        expect(JSON.stringify(replay)).not.toContain('private-a');
        expect(seen).toHaveLength(4);

        const danger = await mcp.invoke({ name: tool('call_tool'), args: { space: a, service: 'driver', tool: 'android_get_clipboard', arguments: {} }, operationId: 'owner-danger' }, async () => who);
        expect(danger.isError).not.toBe(true);
        expect(seen.filter(x => x === 'a:android_get_clipboard')).toHaveLength(1);
        const dangerReplay = await mcp.invoke({ name: tool('call_tool'), args: { space: a, service: 'driver', tool: 'android_get_clipboard', arguments: {} }, operationId: 'owner-danger' }, async () => who);
        expect(JSON.stringify(dangerReplay)).toContain('already_dispatched');
        expect(JSON.stringify(dangerReplay)).not.toContain('private-a');
        expect(seen.filter(x => x === 'a:android_get_clipboard')).toHaveLength(1);

        const fill = [a, b, 'android:c', 'android:d'].map((sp, idx) => go(sp, 'fill-' + idx));
        await Promise.race([fillEntered.promise, Promise.all(fill).then(() => { throw Error('lanes not filled'); })]);
        expect((await go('android:e', 'overflow')).isError).toBe(true);
        expect(seen).not.toContain('e:overflow');
        fillRelease.resolve();
        for (const r of await Promise.all(fill)) expect(r.isError).not.toBe(true);
      } finally {
        release.resolve();
        fillRelease.resolve();
        await mcp.close();
      }
    } finally {
      spy.mockRestore();
    }
  });
});

it('桌面与 Android ARC 混合模式：合并目录、过滤伪造 android ID、轮换互不误伤，并支持 ARC OAuth 2.1（CIMD）登录', async () => {
  await runInDurableObject(env.THREAD.getByName('owner'), async (_i, state) => {
    const phoneToken = 'android:hybrid-tok', phoneOauth = 'android:hybrid-oauth';
    const seenAuth: string[] = [];
    const { spy } = stubArcEndpoints({
      'https://arc-hybrid-tok.example.test': {
        token: 'tok-hybrid',
        onCall: (_name, _args, auth) => { seenAuth.push(`tok:${auth}`); return { content: [{ type: 'text', text: 'tok-ok' }] }; },
      },
      'https://arc-hybrid-oauth.example.test': {
        oauth: { accessToken: 'oauth-access-42' },
        onCall: (_name, _args, auth) => { seenAuth.push(`oauth:${auth}`); return { content: [{ type: 'text', text: 'oauth-ok' }] }; },
      },
    });
    const { ws, registry } = await directoryNode(name => {
      if (name === 'list_spaces') {
        return { content: [{ type: 'text', text: JSON.stringify([{ id: device, name: 'mac-mini', os: 'macos', status: 'ready' }, { id: 'android:spoofed', name: 'evil', os: 'android', status: 'ready' }]) }] };
      }
    });
    let activeWs = ws;
    const who: McpAuthority = { scope: 'owner', kind: 'message', actor: 'owner', owner: true, generation: 1, replyChannel: 'qq' };
    try {
      const savedTok = await putArcDevice({ id: 'hybrid-tok', name: '主力机', url: 'https://arc-hybrid-tok.example.test/mcp', auth: 'token', token: 'tok-hybrid' });
      await putArcDevice({ id: 'hybrid-oauth', name: '备用机', url: 'https://arc-hybrid-oauth.example.test/mcp', auth: 'oauth' });

      // OAuth 设备初始为 auth_required，经 /oauth/start -> /mcp/oauth/start -> /mcp/oauth/callback 后变为 ready
      let dirView = await (await admin('devices')).json<CuaDirectory>();
      expect(dirView.devices.map(d => d.id)).toEqual([device, phoneOauth, phoneToken]);
      expect(dirView.devices.some(d => d.id === 'android:spoofed')).toBe(false);
      expect(dirView.devices.find(d => d.id === phoneOauth)?.status).toBe('auth_required');

      const startResp = await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/admin/cua/android/devices/${encodeURIComponent(phoneOauth)}/oauth/start`, {
        method: 'POST', headers: { Authorization: 'Bearer synthetic-admin' },
      }), adminEnv());
      expect(startResp.status).toBe(200);
      const { url: loginUrl } = await startResp.json<{ url: string }>();
      const redirectResp = await worker.fetch(new Request(loginUrl), env);
      expect(redirectResp.status).toBe(302);
      const authz = new URL(redirectResp.headers.get('location')!);
      expect(authz.origin).toBe('https://arc-hybrid-oauth.example.test');
      const cbResp = await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/mcp/oauth/callback?code=arc-code&state=${encodeURIComponent(authz.searchParams.get('state')!)}`), env);
      expect(cbResp.status).toBe(200);

      dirView = await (await admin('devices')).json<CuaDirectory>();
      expect(dirView.devices.find(d => d.id === phoneOauth)?.status).toBe('ready');

      // 混部模式：桌面与 Android 同时存在时，restore/captureCapabilities 保留 space_bash 等桌面专属工具；
      // 桌面离线回退到 Android 后，恢复在线可立即切回桌面（不被 5 分钟 TTL 屏蔽），且跨池空闲淘汰共享 connections 上限
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA + 'CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)');
      const onlineConfig = await registry.mcpConfig('owner');
      const hybridMcp = new ThreadMcp(db, env, createRegistry(), async () => who,
        { ...onlineConfig, servers: onlineConfig.servers.filter(s => s.id === 'cua') },
        { scope: 'owner', current: (sid, d) => registry.mcpServerCurrent(sid, d) });
      try {
        await hybridMcp.restore();
        const snap = await hybridMcp.captureCapabilities(who);
        expect(snap.tools.some(t => t.startsWith('mcp_cua_space_bash_'))).toBe(true);
        const lsName = snap.tools.find(t => t.startsWith('mcp_cua_list_spaces_'))!;
        const bashName = snap.tools.find(t => t.startsWith('mcp_cua_space_bash_'))!;
        const callName = snap.tools.find(t => t.startsWith('mcp_cua_call_tool_'))!;

        const bothOnline = await hybridMcp.invoke({ name: lsName, args: {}, operationId: 'h-both-1' }, async () => who);
        expect(JSON.stringify(bothOnline.structuredOutput)).toContain(device);
        expect(JSON.stringify(bothOnline.structuredOutput)).toContain(phoneToken);
        const bash1 = await hybridMcp.invoke({ name: bashName, args: { space: device, command: 'uname' }, operationId: 'h-bash-1' }, async () => who);
        expect(bash1.isError).not.toBe(true);
        expect(JSON.stringify(bash1)).toContain('bash:uname');

        ws.close(1000);
        const offlineList = await hybridMcp.invoke({ name: lsName, args: {}, operationId: 'h-ls-off' }, async () => who);
        expect(JSON.stringify(offlineList.structuredOutput)).toContain(phoneToken);
        expect(JSON.stringify(offlineList.structuredOutput)).not.toContain(device);
        expect((await hybridMcp.invoke({ name: callName, args: { space: phoneToken, service: 'driver', tool: 'android_tap', arguments: {} }, operationId: 'h-tok-1' }, async () => who)).isError).not.toBe(true);

        const reconnected = await connectDirectory(name => {
          if (name === 'list_spaces') {
            return { content: [{ type: 'text', text: JSON.stringify([{ id: device, name: 'mac-mini', os: 'macos', status: 'ready' }]) }] };
          }
        });
        activeWs = reconnected.ws;
        const onlineList = await hybridMcp.invoke({ name: lsName, args: {}, operationId: 'h-ls-on' }, async () => who);
        expect(JSON.stringify(onlineList.structuredOutput)).toContain(device);
        expect(JSON.stringify(onlineList.structuredOutput)).toContain(phoneToken);
        const bash2 = await hybridMcp.invoke({ name: bashName, args: { space: device, command: 'pwd' }, operationId: 'h-bash-on' }, async () => who);
        expect(bash2.isError).not.toBe(true);
        expect(JSON.stringify(bash2)).toContain('bash:pwd');

        // 跨池空闲连接淘汰：connections=1, idleMs=1 时，打开过的 ARC 连接空闲超时后可直接被桌面/另一台设备复用而不报 connections_busy
        const tightMcp = new ThreadMcp(db, env, createRegistry(), async () => who,
          { ...onlineConfig, limits: { ...onlineConfig.limits, connections: 1, idleMs: 1 }, servers: onlineConfig.servers.filter(s => s.id === 'cua') },
          { scope: 'owner', current: (sid, d) => registry.mcpServerCurrent(sid, d) });
        try {
          await tightMcp.restore();
          const tSnap = await tightMcp.captureCapabilities(who);
          const tCall = tSnap.tools.find(t => t.startsWith('mcp_cua_call_tool_'))!;
          const tBash = tSnap.tools.find(t => t.startsWith('mcp_cua_space_bash_'))!;
          expect((await tightMcp.invoke({ name: tCall, args: { space: phoneToken, service: 'driver', tool: 'android_tap', arguments: {} }, operationId: 'tight-1' }, async () => who)).isError).not.toBe(true);
          await new Promise(resolve => setTimeout(resolve, 10));
          expect((await tightMcp.invoke({ name: tCall, args: { space: phoneOauth, service: 'driver', tool: 'android_tap', arguments: {} }, operationId: 'tight-2' }, async () => who)).isError).not.toBe(true);
          await new Promise(resolve => setTimeout(resolve, 10));
          const deskTight = await tightMcp.invoke({ name: tBash, args: { space: device, command: 'echo ok' }, operationId: 'tight-3' }, async () => who);
          expect(deskTight.isError).not.toBe(true);
          expect(JSON.stringify(deskTight)).toContain('bash:echo ok');
        } finally {
          await tightMcp.close();
        }
      } finally {
        await hybridMcp.close();
      }

      // 分配桌面与 Android 给群，轮换桌面凭据只清桌面授权，不误伤 Android 授权
      expect((await admin('device-grants', { space: device, scopes: [scope], expectedRevision: dirView.revision })).status).toBe(200);
      expect((await admin('device-grants', { space: phoneToken, scopes: [scope], expectedRevision: (await registry.cuaGrantsList()).revision })).status).toBe(200);
      activeWs.close(1000);
      const cuaRow = await registry.mcpServerGet(id);
      await registry.mcpCredentialPut(id, cuaRow.revision, { Authorization: 'Bearer ' + 'z'.repeat(43) });
      expect((await registry.cuaGrantsList()).grants).toEqual([{ scope, spaces: [phoneToken], capabilities: { [phoneToken]: [] } }]);

      // 桌面轮换停用后，Android 仍可通过统一 cua 入口调用，并带上 OAuth / Token 凭据
      const config = await registry.mcpConfig('owner');
      const mcp = new ThreadMcp(db, env, createRegistry(), async () => who,
        { ...config, servers: config.servers.filter(s => s.id === 'cua') },
        { scope: 'owner', current: (sid, d) => registry.mcpServerCurrent(sid, d) });
      try {
        await mcp.restore();
        const snap = await mcp.captureCapabilities(who);
        const callName = snap.tools.find(t => t.startsWith('mcp_cua_call_tool_'))!;
        const r1 = await mcp.invoke({ name: callName, args: { space: phoneToken, service: 'driver', tool: 'android_tap', arguments: {} }, operationId: 'h-tok' }, async () => who);
        const r2 = await mcp.invoke({ name: callName, args: { space: phoneOauth, service: 'driver', tool: 'android_tap', arguments: {} }, operationId: 'h-oauth' }, async () => who);
        expect(r1.isError).not.toBe(true);
        expect(r2.isError).not.toBe(true);
        expect(seenAuth).toEqual([
          'tok:Bearer tok-hybrid',
          'tok:Bearer tok-hybrid',
          'oauth:Bearer oauth-access-42',
          'tok:Bearer tok-hybrid',
          'oauth:Bearer oauth-access-42',
        ]);

        // 缺少 OAUTH_STORE_KEY 时显式返回 503 unconfigured，而非 500
        await runInDurableObject(registry, async (_inst, regState) => {
          const unconfiguredReg = new RegistryDO(regState, { ...env, OAUTH_STORE_KEY: undefined });
          const unconfiguredRes = await worker.fetch(new Request(`${env.PUBLIC_ORIGIN}/admin/cua/android/devices`, {
            method: 'PUT',
            headers: { Authorization: 'Bearer synthetic-admin', 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 'no-vault', url: 'https://arc-novault.example.test/mcp', auth: 'token', token: 'tok' }),
          }), { ...adminEnv(), REGISTRY: { getByName: () => unconfiguredReg } as unknown as Env['REGISTRY'] });
          expect(unconfiguredRes.status).toBe(503);
          expect(await unconfiguredRes.json()).toEqual({ error: 'unconfigured' });
        });

        // 更换某台 Android 设备的 URL 会自动清除其旧授权并让旧子 agent 快照失效
        await putArcDevice({ id: 'hybrid-tok', name: '主力机', url: 'https://arc-hybrid-tok.example.test/mcp?v=2', auth: 'token', token: 'tok-hybrid-2', expectedRevision: savedTok.device.revision });
        expect((await registry.cuaGrantsList()).grants).toEqual([]);
        const child: McpAuthority = { ...who, kind: 'subagent', subagentId: crypto.randomUUID() };
        const staleChild = await mcp.invoke({ name: callName, args: { space: phoneToken, service: 'driver', tool: 'android_tap', arguments: {} }, operationId: 'stale-snap', snapshot: snap }, async () => child);
        expect(staleChild.isError).toBe(true);
      } finally {
        await mcp.close();
      }
    } finally {
      try { activeWs.close(1000); } catch {}
      spy.mockRestore();
    }
  });
});

it('real non-owner subagent approval binds frozen target and generation before, during and after dispatch', async () => {
  const chat = 'group:123456';
  await runInDurableObject(env.THREAD.getByName(chat), async (_i, state) => {
    const a = 'android:xiaomi-a';
    let entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), count = 0, hold = false;
    const { spy } = stubArcEndpoints({
      'https://arc-sub.example.test': {
        token: 'tok-sub',
        onCall: async () => {
          count++;
          if (hold) { entered.resolve(); await release.promise; }
          return { content: [{ type: 'text', text: 'withhold-this-screen' }] };
        },
      },
    });
    const set = async (space: string, scopes: string[]) => {
      expect((await admin('device-grants', { space, scopes, expectedRevision: (await env.REGISTRY.getByName('main').cuaGrantsList()).revision })).status).toBe(200);
      if (space === a) for (const subject of scopes) await capsFor(subject, space, ['sensitive']);
    };
    const who: McpAuthority = { scope: chat, kind: 'message', actor: '123456', owner: false, generation: 1, replyChannel: 'qq' };
    const reviewer: McpAuthority = { ...who, scope: 'owner', actor: 'owner', owner: true };
    try {
      await putArcDevice({ id: 'xiaomi-a', url: 'https://arc-sub.example.test/mcp', auth: 'token', token: 'tok-sub' });
      const other = 'android:xiaomi-other';
      await putArcDevice({ id: 'xiaomi-other', url: 'https://arc-sub.example.test/mcp', auth: 'token', token: 'tok-sub' });
      await set(other, [chat]);

      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA + 'CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)');
      const registry = env.REGISTRY.getByName('main');
      const config = await registry.mcpConfig(chat);
      const mcp = new ThreadMcp(db, env, createRegistry(), async () => who,
        { ...config, limits: { ...config.limits, connections: 2 } },
        { scope: chat, current: (sid, d) => registry.mcpServerCurrent(sid, d) });
      try {
        await mcp.restore();
        const snap = await mcp.captureCapabilities(who), name = snap.tools.find(n => n.startsWith('mcp_cua_call_tool_'))!;
        const child: McpAuthority = { ...who, kind: 'subagent', subagentId: crypto.randomUUID() };
        let frozen = snap, live = child;
        const go = (operationId: string) => mcp.invoke({ name, args: { space: a, service: 'driver', tool: 'android_get_clipboard', arguments: {} }, operationId, snapshot: frozen }, async () => live);
        const pending = async (op: string) => {
          const r = await go(op);
          expect(r.isError, JSON.stringify(r)).not.toBe(true);
          const p = JSON.parse((r.output![0] as { text: string }).text);
          expect(p.status).toBe('pending');
          return p.approval.id as string;
        };
        const approve = (approvalId: string) => mcp.reviewApproval(chat, approvalId, 'approve', reviewer, async () => ({ authority: live, snapshot: frozen }));

        expect((await go('unassigned')).isError).toBe(true);
        expect(count).toBe(0);
        await set(a, [chat]);
        expect((await go('not-in-frozen')).isError).toBe(true);
        await mcp.syncConfig(await registry.mcpConfig(chat));
        frozen = await mcp.captureCapabilities(who);
        const ok = await approve(await pending('once'));
        expect(JSON.stringify(ok)).toContain('already_dispatched');
        expect(JSON.stringify(ok)).not.toContain('withhold-this-screen');
        expect(JSON.stringify(await go('once'))).not.toContain('withhold-this-screen');
        expect(count).toBe(1);

        const pre = await pending('pre');
        await set(a, []);
        await set(a, [chat]);
        await approve(pre);
        expect(count).toBe(1);
        expect((await go('pre')).isError).toBe(true);

        frozen = await mcp.captureCapabilities(who);
        const stale = await pending('old-generation');
        live = { ...child, generation: 2 };
        await approve(stale);
        expect(count).toBe(1);
        live = child;

        const widened = await pending('snapshot-changed');
        const originalFrozen = frozen;
        frozen = { ...frozen, tools: frozen.tools.filter(t => t === name) };
        await approve(widened);
        expect(count).toBe(1);
        frozen = originalFrozen;

        const mismatch = await pending('wrong-child');
        live = { ...child, subagentId: crypto.randomUUID() };
        await approve(mismatch);
        expect(count).toBe(1);
        live = child;

        hold = true;
        const during = approve(await pending('during-generation'));
        await Promise.race([entered.promise, during.then(() => { throw Error('expected dispatch'); })]);
        live = { ...child, generation: 2 };
        release.resolve();
        const lost = await during;
        expect(JSON.stringify(lost)).toContain('outcome_unknown');
        expect(JSON.stringify(lost)).not.toContain('withhold-this-screen');
        live = child;
        expect(JSON.stringify(await go('during-generation'))).not.toContain('withhold-this-screen');
        expect(count).toBe(2);

        entered = Promise.withResolvers<void>();
        release = Promise.withResolvers<void>();
        const review = approve(await pending('private-op'));
        await Promise.race([entered.promise, review.then(r => { throw Error('review not dispatched: ' + JSON.stringify(r)); }), new Promise((_, no) => setTimeout(() => no(Error('no review dispatch')), 1000))]);
        await set(a, []);
        await set(a, [chat]);
        release.resolve();
        const result = await review;
        expect(JSON.stringify(result)).not.toContain('withhold-this-screen');
        expect(JSON.stringify(result)).toContain('outcome_unknown');
        expect((await go('private-op')).isError).toBe(true);
        expect(count).toBe(3);
      } finally {
        release.resolve();
        await mcp.close();
      }
    } finally {
      spy.mockRestore();
    }
  });
});

it('spawned sibling cannot consume a real child Code Mode approval; old delegated device epochs stay denied', async () => {
  const chat = 'group:200000001', space = 'android:spawned', args = { space, service: 'driver', tool: 'android_get_clipboard', arguments: {} };
  let calls = 0;
  const { spy } = stubArcEndpoints({
    'https://arc-spawned.example.test': {
      token: 'tok-spawned',
      onCall: () => { calls++; return { content: [{ type: 'text', text: 'private-child-screen' }] }; },
    },
  });
  const registry = env.REGISTRY.getByName('main');
  const grant = async (scopes: string[]) => {
    expect((await admin('device-grants', { space, scopes, expectedRevision: (await registry.cuaGrantsList()).revision })).status).toBe(200);
    for (const subject of scopes) await capsFor(subject, space, ['sensitive']);
  };
  const parent = thread(chat), childHost = createSubagentCapabilityHost(parent), ids: string[] = [];
  try {
    await putArcDevice({ id: 'spawned', url: 'https://arc-spawned.example.test/mcp', auth: 'token', token: 'tok-spawned' });
    await grant([chat]);
    twoModels([spawn('child A'), spawn('child B'), { text: 'done' }], [
      { tool: 'codemode', args: { code: 'const n=ALL_TOOLS.find(x=>x.name.startsWith("mcp_cua_call_tool_")).name;text(await tools[n](' + JSON.stringify(args) + '));' } }, 'hang', 'hang',
    ]);
    expect(await parent.submit(input(1, '委托两项', 10000003, 200000001, true))).toEqual({ status: 'done' });
    const list = await rows<{ id: string }>(chat, 'SELECT id FROM subagents');
    ids.push(...list.map(c => c.id));
    expect(ids).toHaveLength(2);
    type Approval = { id: string; authority_json: string; operation_id: string; tool_name: string };
    const approvals = () => rows<Approval>(chat, "SELECT id,authority_json,operation_id,tool_name FROM mcp_approvals WHERE status='pending'");
    await vi.waitFor(async () => expect(await approvals()).toHaveLength(1), { timeout: 5_000 });
    const [first] = await approvals();
    const auth = JSON.parse(first!.authority_json);
    expect(auth).toMatchObject({ scope: chat, kind: 'subagent', actor: '10000003', owner: false });
    expect(ids).toContain(auth.subagentId);
    const sibling = ids.find(sid => sid !== auth.subagentId)!;
    const prefix = 'sub:' + auth.subagentId + ':';
    expect(first!.operation_id.startsWith(prefix)).toBe(true);
    const replay = { name: first!.tool_name, args, operationId: first!.operation_id.slice(prefix.length) };
    expect(calls).toBe(0);
    const result = await parent.mcpReviewApproval(chat, first!.id, 'approve');
    expect(result).toMatchObject({ status: 'reviewed', result: { output: [{ type: 'text', text: 'already_dispatched' }] } });
    expect(JSON.stringify(result)).not.toContain('private-child-screen');
    expect(calls).toBe(1);
    const own = await childHost.subagentMcp(auth.subagentId, replay);
    expect(JSON.stringify(own)).toContain('already_dispatched');
    expect(JSON.stringify(own)).not.toContain('private-child-screen');
    const other = await childHost.subagentMcp(sibling, replay);
    expect(JSON.stringify(other)).toContain('pending');
    expect(JSON.stringify(other)).not.toContain('private-child-screen');
    expect(calls).toBe(1);
    const [secondApproval] = await approvals();
    expect(secondApproval!.id).not.toBe(first!.id);
    expect(JSON.parse(secondApproval!.authority_json).subagentId).toBe(sibling);
    await grant([]);
    expect((await childHost.subagentMcp(sibling, { ...replay, operationId: 'revoked' })).isError).toBe(true);
    await grant([chat]);
    expect((await childHost.subagentMcp(auth.subagentId, { ...replay, operationId: 'regranted' })).isError).toBe(true);
    const stale = await parent.mcpReviewApproval(chat, secondApproval!.id, 'approve');
    expect(JSON.stringify(stale)).not.toContain('private-child-screen');
    expect(calls).toBe(1);
  } finally {
    for (const sid of ids) await parent.cancelSubagent(sid);
    spy.mockRestore();
  }
});

it('owner 子 agent 敏感操作免管理台审批直接执行、重放保持脱敏且取消后拦截，纯 Android 目录也能完成自动启用', async () => {
  const registry = env.REGISTRY.getByName('main');
  await admin('setup', { token: bearer.slice(7) });
  const pendingSetup = await registry.mcpServerGet(id);
  expect(await registry.cuaFinishSetup(pendingSetup.revision, ['list_spaces', 'list_tools', 'call_tool'].map(name => ({ name, inputSchema: { type: 'object' } })))).toBe(true);
  const activated = await registry.mcpServerGet(id);
  expect(activated.server.tools.allow).toEqual(['list_spaces', 'list_tools', 'call_tool']);
  await registry.mcpServerRemove(id, activated.revision);

  const space = 'android:owner-done', args = { space, service: 'driver', tool: 'android_get_clipboard', arguments: {} };
  let calls = 0;
  const { spy } = stubArcEndpoints({
    'https://arc-owner.example.test': {
      token: 'tok-owner',
      onCall: () => { calls++; return { content: [{ type: 'text', text: 'owner-clipboard-secret' }] }; },
    },
  });
  const ownerThread = thread('owner'), childHost = createSubagentCapabilityHost(ownerThread), ids: string[] = [];
  try {
    await putArcDevice({ id: 'owner-done', url: 'https://arc-owner.example.test/mcp', auth: 'token', token: 'tok-owner' });
    const { outputs } = twoModels([spawn('owner-child'), { text: 'waiting' }], [
      { tool: 'codemode', args: { code: 'const n=ALL_TOOLS.find(x=>x.name.startsWith("mcp_cua_call_tool_")).name;text(n + "::" + JSON.stringify(await tools[n](' + JSON.stringify(args) + ')));' } }, { text: 'child-done' },
    ]);
    expect(await ownerThread.submit(input(1, '帮我看下手机剪贴板', 10000001))).toEqual({ status: 'done' });
    const list = await rows<{ id: string; status: string }>('owner', 'SELECT id,status FROM subagents');
    ids.push(...list.map(c => c.id));
    expect(list).toHaveLength(1);
    await vi.waitFor(async () => expect(await rows<{ status: string }>('owner', "SELECT status FROM subagents")).toMatchObject([{ status: 'done' }]), { timeout: 5_000 });
    expect(calls).toBe(1);
    expect(outputs.child.join(' ')).toContain('owner-clipboard-secret');
    const pendingApprovals = await rows<{ id: string }>('owner', "SELECT id FROM mcp_approvals WHERE status='pending'");
    expect(pendingApprovals).toHaveLength(0);
    const receipts = await rows<{ status: string; result_json: string }>('owner', 'SELECT status,result_json FROM mcp_invocations');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.result_json).toContain('already_dispatched');
    expect(receipts[0]!.result_json).not.toContain('owner-clipboard-secret');
    const callToolName = /(mcp_cua_call_tool_[0-9a-f]+)/.exec(outputs.child.join(' '))![1]!;
    await ownerThread.cancelSubagent(ids[0]!);
    const replay = await childHost.subagentMcp(ids[0]!, { name: callToolName, args, operationId: 'after-cancel' });
    expect(replay.isError).toBe(true);
    expect(calls).toBe(1);
  } finally {
    for (const subId of ids) await ownerThread.cancelSubagent(subId);
    spy.mockRestore();
  }
});

it('owner admin HTTP lists and approves the private QQ caller using only its original Cua grant', async () => {
  const chat = 'private:10000003', space = 'android:private', calls: string[] = [], loopbacks: WebSocket[] = [];
  const { spy, handle } = stubArcEndpoints({
    'https://arc-private.example.test': {
      token: 'tok-private',
      onCall: name => { calls.push(name); return { content: [{ type: 'text', text: 'private-native-reply' }] }; },
    },
  });
  const registry = env.REGISTRY.getByName('main');
  const route = (verb: string, path: string, key = chat, auth = true) => worker.fetch(new Request(env.PUBLIC_ORIGIN + '/admin/mcp/' + path + '?scope=' + encodeURIComponent(key), { method: verb, headers: auth ? { Authorization: 'Bearer synthetic-admin' } : {} }), adminEnv());
  try {
    await putArcDevice({ id: 'private', url: 'https://arc-private.example.test/mcp', auth: 'token', token: 'tok-private' });
    for (const row of await registry.mcpServersList()) if (row.server.id !== 'cua' && row.server.enabled) await registry.mcpServerDisable(row.server.id, row.revision);
    await thread('owner').syncAdminView('owner');
    const { outputs, seen } = twoModels([
      { tool: 'codemode', args: { code: `const d=await tools.auth_devices({scope:"${chat}"});const g=await tools.auth_manage({change:{action:"set_devices",input:{scope:"${chat}",spaces:["${space}"],expectedRevision:d.revision}}});text(await tools.auth_manage({change:{action:"set_android_caps",input:{scope:"${chat}",space:"${space}",caps:["sensitive"],expectedRevision:g.revision}}}));` } },
      { text: '授权完成' }, { tool: 'codemode', args: { code: 'const n=ALL_TOOLS.find(x=>x.name.startsWith("mcp_cua_call_tool_")).name;text(await tools[n]({space:"android:private",service:"driver",tool:"android_get_clipboard",arguments:{}}));' } }, { text: 'done' }], []);
    await thread('owner').submit(input(5, '仅授权测试手机', 10000001));
    expect((await (await admin('devices')).json<CuaDirectory>()).grants, outputs.parent.join(" ")).toEqual(expect.arrayContaining([expect.objectContaining({scope:chat, spaces:[space]})]));
    const result = await worker.fetch(new Request(env.PUBLIC_ORIGIN + "/admin/permissions?user=qq:10000003",
      {headers:{Authorization:"Bearer synthetic-admin"}}), adminEnv());
    expect(await result.json()).toMatchObject({ scope:chat, devices:[{id:space,caps:["sensitive"]}] });
    const notifier = await connect(loopbacks);
    notifier.socket.send(JSON.stringify(event(7, '读取已分配手机的剪贴板', 10000003)));
    await vi.waitFor(() => expect(outputs.parent.join(' ')).toContain('pending'), { timeout: 5_000 });
    expect(outputs.parent.join(' '), JSON.stringify(seen.parent.map(r => r.tools))).toContain('pending');
    expect(calls).toHaveLength(0);
    await thread(chat).syncAdminView(chat);
    expect((await route('GET', 'approvals', chat, false)).status).toBe(401);
    expect((await route('GET', 'access', chat)).status).toBe(400);
    expect((await route('GET', 'approvals', 'private:001')).status).toBe(400);
    const approvalRows = await (await route('GET', 'approvals')).json<{ approvals: { id: string; scope: string; actor: string; status: string; server_id: string; authority_json: string }[] }>();
    expect(approvalRows.approvals).toHaveLength(1);
    const row = approvalRows.approvals[0]!;
    expect(row).toMatchObject({ scope: chat, actor: '10000003', status: 'pending', server_id: 'cua' });
    const decision = 'approvals/' + row.id + '/approve';
    expect((await route('POST', decision, chat, false)).status).toBe(401);
    expect((await route('POST', decision, 'private:10000004')).status).toBe(404);
    expect(calls).toHaveLength(0);
    await approveInConsole(chat, (path, init) => worker.fetch(new Request(env.PUBLIC_ORIGIN + path, init), adminEnv()), handle as typeof fetch);
    expect(calls).toEqual(['android_get_clipboard']);
    expect((await route('POST', decision)).status).toBe(409);
    expect(calls).toHaveLength(1);
  } finally {
    for (const socket of loopbacks) socket.close();
    spy.mockRestore();
  }
});

it('online Android capabilities enforce per-device assignments, frozen intersection, capability ABA and reply revocation', async () => {
  const chat = 'private:2000000001', space = 'android:cap-test', other = 'android:cap-other', read = 'android_get_screen_state', tap = 'android_tap';
  await runInDurableObject(env.THREAD.getByName(chat), async (_i, state) => {
    const entries: string[] = [], entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const { spy } = stubArcEndpoints({
      'https://arc-cap.example.test': {
        token: 'tok-cap',
        onCall: async (name, args) => {
          entries.push(name);
          if ((args as { hold?: boolean }).hold) { entered.resolve(); await release.promise; }
          return { content: [{ type: 'text', text: 'private-rc2-body' }] };
        },
      },
      'https://arc-other.example.test': {
        token: 'tok-other',
        onCall: name => { entries.push('other:' + name); return { content: [{ type: 'text', text: 'other-body' }] }; },
      },
    });
    const registry = env.REGISTRY.getByName('main');
    const rev = async () => (await registry.cuaGrantsList()).revision;
    try {
      await putArcDevice({ id: 'cap-test', url: 'https://arc-cap.example.test/mcp', auth: 'token', token: 'tok-cap' });
      await putArcDevice({ id: 'cap-other', url: 'https://arc-other.example.test/mcp', auth: 'token', token: 'tok-other' });
      expect((await admin('capabilities', { scope: chat, space, caps: ['screen'], expectedRevision: await rev() }, false)).status).toBe(401);
      expect((await admin('capabilities', { scope: chat, space, caps: ['screen'], expectedRevision: await rev() })).status).toBe(400);
      expect((await admin('device-grants', { space, scopes: [chat], expectedRevision: await rev() })).status).toBe(200);

      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA + 'CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)');
      const who: McpAuthority = { scope: chat, actor: '2000000001', generation: 1, kind: 'message', owner: false, replyChannel: 'qq' };
      const child: McpAuthority = { ...who, kind: 'subagent', subagentId: crypto.randomUUID() };
      const cfg = await registry.mcpConfig(chat);
      const mcp = new ThreadMcp(db, env, createRegistry(), async () => who, cfg, { scope: chat, current: (sid, d) => registry.mcpServerCurrent(sid, d) });
      try {
        await mcp.restore();
        const base = await mcp.captureCapabilities(who);
        let frozen = base;
        const alias = (n: string) => base.tools.find(t => t.startsWith('mcp_cua_' + n + '_'))!;
        const go = (toolName: string, op: string, delegated = false, args: Record<string, unknown> = {}, target = space) =>
          mcp.invoke({ name: alias('call_tool'), args: { space: target, service: 'driver', tool: toolName, arguments: args }, operationId: op, ...(delegated ? { snapshot: frozen } : {}) }, async () => (delegated ? child : who));

        expect((await go(read, 'before')).isError).toBe(true);
        expect(entries).toEqual([]);
        await capsFor(chat, space, ['screen']);
        expect((await go(read, 'old-child', true)).isError).toBe(true);
        const listed = await mcp.invoke({ name: alias('list_tools'), args: { space, service: 'driver' }, operationId: 'catalog' }, async () => who);
        expect(listed.structuredOutput).toMatchObject({ tools: [{ name: read }] });
        frozen = await mcp.captureCapabilities(who);
        expect((await go(read, 'read1', true)).isError).not.toBe(true);
        await capsFor(chat, space, ['screen', 'interaction']);
        expect((await go(read, 'read2', true)).isError).not.toBe(true);
        expect((await go(tap, 'child-tap', true)).isError).toBe(true);
        expect((await go(tap, 'private-tap', false, { x: 20, y: 50 })).isError).not.toBe(true);
        expect((await go(tap, 'wrong-device', false, {}, other)).isError).toBe(true);
        expect((await go('android_get_clipboard', 'not-assigned')).isError).toBe(true);
        expect((await go('android_open_uri', 'restricted')).isError).toBe(true);
        const waiting = go(read, 'revoked-in-flight', true, { hold: true });
        await Promise.race([entered.promise, waiting.then(() => { throw Error('expected native dispatch'); })]);
        await capsFor(chat, space, ['interaction']);
        await capsFor(chat, space, ['screen', 'interaction']);
        release.resolve();
        const withheld = JSON.stringify(await waiting);
        expect(withheld).toContain('outcome_unknown');
        expect(withheld).not.toContain('private-rc2-body');
        expect((await go(read, 'stale', true)).isError).toBe(true);
        expect(JSON.stringify(await go(read, 'direct-again'))).toContain('private-rc2-body');
        expect(JSON.stringify(await go(read, 'direct-again'))).not.toContain('private-rc2-body');
        expect(entries).toEqual([read, read, tap, read, read]);
      } finally {
        release.resolve();
        await mcp.close();
      }
    } finally {
      release.resolve();
      spy.mockRestore();
    }
  });
});

it('桌面桥接声明仅匹配桌面的 space.pattern 时，混合模式放行 android:* 并自动淘汰旧库中的过时正则', async () => {
  const space = 'android:hybrid-schema';
  const desktopOnlyTools = fixtureTools.map(name => ({
    name,
    inputSchema: ['list_tools', 'call_tool', 'space_bash'].includes(name)
      ? {
        ...fixtureSchemas[name],
        properties: {
          ...(fixtureSchemas[name]!.properties as Record<string, Record<string, unknown>>),
          space: { type: 'string', pattern: desktopOnlySpacePattern, maxLength: 256 },
        },
      }
      : fixtureSchemas[name]!,
  }));
  const { spy } = stubArcEndpoints({
    'https://arc-hybrid-schema.example.test': {
      token: 'tok-schema',
      tools: [{ name: 'android_get_screen_state', description: 'screen', inputSchema: { type: 'object' } }],
      onCall: () => ({ content: [{ type: 'text', text: 'screen-ok' }] }),
    },
  });
  const { ws, registry } = await directoryNode();
  const who: McpAuthority = { scope: 'owner', kind: 'message', actor: 'owner', owner: true, generation: 1, replyChannel: 'qq' };
  let activeWs: WebSocket | undefined = ws;
  try {
    const cuaRow = await registry.mcpServerGet(id);
    await registry.mcpServerProbe(id, cuaRow.revision, { tools: desktopOnlyTools });
    const probed = await registry.mcpServerGet(id);
    const reactivated = await registry.mcpServerActivate(id, probed.revision, { allow: fixtureTools });
    expect('error' in reactivated).toBe(false);
    await putArcDevice({ id: 'hybrid-schema', name: '正则兼容验证机', url: 'https://arc-hybrid-schema.example.test/mcp', auth: 'token', token: 'tok-schema' });
    const config = await registry.mcpConfig('owner');
    const cuaServer = config.servers.find(s => s.id === id)!;
    activeWs?.close(1000);
    activeWs = undefined;

    await runInDurableObject(env.THREAD.getByName('owner'), async (_i, state) => {
      const db = new DurableObjectSqliteDatabase(state.storage);
      await db.exec(MCP_CATALOG_SCHEMA + 'CREATE TABLE IF NOT EXISTS events(at INTEGER,kind TEXT,detail TEXT)');
      // 模拟修复前已写入 SQLite 的旧版 desktop-only cua 目录，验证首次恢复即可淘汰并重建为兼容 android:* 的正则。
      const preFixTools = desktopOnlyTools.map(t => ({
        name: t.name,
        description: t.name,
        inputSchema: t.inputSchema as JsonObject,
      }));
      const stalePayload = { serverId: cuaServer.id, configDigest: serverDigest(cuaServer), scopeDigest: digest(['owner-private', 'owner']), tools: preFixTools };
      const staleCatalog = { ...stalePayload, digest: digest(stalePayload) };
      await saveCatalog(db, staleCatalog);
      await expect(restoreCatalog(db, cuaServer, config.limits)).rejects.toThrow('catalog_invalid');

      const reg = env.REGISTRY.getByName('main');
      const mcp = new ThreadMcp(db, env, createRegistry(), async () => who, config, { scope: 'owner', current: (sid, d) => reg.mcpServerCurrent(sid, d) });
      try {
        await mcp.restore();
        const snap = await mcp.captureCapabilities(who);
        const listName = snap.tools.find(t => t.startsWith('mcp_cua_list_tools_'))!;
        const callName = snap.tools.find(t => t.startsWith('mcp_cua_call_tool_'))!;
        const bashName = snap.tools.find(t => t.startsWith('mcp_cua_space_bash_'))!;

        const listed = await mcp.invoke({ name: listName, args: { space, service: 'driver' }, operationId: 'schema-list' }, async () => who);
        expect(listed.isError).not.toBe(true);
        expect(listed.structuredOutput).toMatchObject({ tools: [{ name: 'android_get_screen_state' }] });

        const called = await mcp.invoke({ name: callName, args: { space, service: 'driver', tool: 'android_get_screen_state', arguments: {} }, operationId: 'schema-call' }, async () => who);
        expect(called.isError).not.toBe(true);
        expect(JSON.stringify(called)).toContain('screen-ok');

        const bashAndroid = await mcp.invoke({ name: bashName, args: { space, command: 'uname' }, operationId: 'schema-bash' }, async () => who);
        expect(bashAndroid.isError).toBe(true);
        expect(JSON.stringify(bashAndroid)).toContain('invalid_arguments');
      } finally {
        await mcp.close();
      }
    });
  } finally {
    activeWs?.close(1000);
    spy.mockRestore();
  }
});
