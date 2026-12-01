// Isolated acceptance only. Production ThreadMcp, CuaGrants, MCP client/claims and SQL;
// Node SQLite + a loopback multiplex adapter stand in for DO storage/relay/env.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {join} from 'node:path';
const require=createRequire(new URL('../../../workers/package.json',import.meta.url));
export async function releaseAuthority(dir,session,count){
 const file=join(dir,'authority.mjs');
 await require('esbuild').build({stdin:{contents:`
 export {ThreadMcp} from './mcp/index'; export {CuaGrants} from './cua/grants';
 export {MCP_CATALOG_SCHEMA} from './mcp/catalog';export {MCP_CONFIG} from './mcp/config';
 export {createRegistry} from '@earendil-works/pi-durable';export {NodeSqliteDatabase} from '@earendil-works/chord/sqlite/node';
 `,resolveDir:fileURLToPath(new URL('../../../workers/src/',import.meta.url))},
 banner:{js:"import {createRequire as makeRequire} from 'node:module';const require=makeRequire(import.meta.url);"},
 platform:'node',format:'esm',bundle:true,outfile:file,logLevel:'silent'});
 const {ThreadMcp,CuaGrants,MCP_CONFIG,MCP_CATALOG_SCHEMA,createRegistry,NodeSqliteDatabase}=await import(pathToFileURL(file));
 const scope='private:123456',space='android:fixture',who={kind:'message',scope,actor:'123456',owner:false,generation:1,replyChannel:'qq'};
 const child={...who,kind:'subagent',subagentId:'fixture-child'},revision='fixture-cua-revision';
 const server={id:'cua',enabled:true,transport:{kind:'reverse-websocket',url:'https://worker.invalid/mcp/reverse/cua',headers:{},secretHeaders:{}},
 credential:{kind:'managed',revision:'fixture-key'},access:{kind:'owner-private',revision},tools:{allow:['list_spaces','list_tools','call_tool'],eventAllow:[],readOnly:[]},resourceAllow:[],replay:'unsafe'};
 const raw=new DatabaseSync(join(dir,'registry.sqlite')),sql={exec:(s,...params)=>{
  if(s.trimStart().startsWith('CREATE TABLE')){raw.exec(s);return;}
  const rows=raw.prepare(s).all(...params);return {toArray:()=>rows,one:()=>{assert.equal(rows.length,1);return rows[0];},[Symbol.iterator]:()=>rows[Symbol.iterator]()};
 }};
 raw.exec('CREATE TABLE mcp_servers (id TEXT PRIMARY KEY,config TEXT,secret TEXT);CREATE TABLE mcp_server_meta(key TEXT PRIMARY KEY,value TEXT);');
 raw.prepare('INSERT INTO mcp_servers VALUES(?,?,?)').run('cua',JSON.stringify(server),'fixture');
 const grants=new CuaGrants({sql,transactionSync:fn=>{raw.exec('BEGIN IMMEDIATE');try{const v=fn();raw.exec('COMMIT');return v;}catch(e){raw.exec('ROLLBACK');throw e;}}});grants.initialize();
 const reg={cuaCapEpochs:(...a)=>grants.capEpochs(...a),cuaGrantVersions:(...a)=>grants.grantVersions(...a),cuaAccessState:(s,rev,_d,sp,g)=>{const gr=grants.grantVersions(s,rev);const id=sp!==undefined?(g??gr[sp]):undefined;return {current:true,grants:gr,...(sp!==undefined&&id?{caps:grants.capEpochs(s,rev,sp,id)}:{})};},cuaDirectoryToolsJson:async()=>undefined,cuaNames:async()=>({})};
 const env={PUBLIC_ORIGIN:'https://worker.invalid',REGISTRY:{getByName:()=>reg},BRIDGE:{getByName:()=>({fetch:session})}};
 const db=new NodeSqliteDatabase(new DatabaseSync(join(dir,'thread.sqlite')));
 await db.exec(MCP_CATALOG_SCHEMA+'CREATE TABLE events(at INTEGER,kind TEXT,detail TEXT);');
 const setScope=scopes=>assert.equal(grants.replaceForDevice({space,scopes,expectedRevision:grants.list().revision},revision).status,'ok');
 const setCaps=caps=>assert.equal(grants.setCapabilities({space,scope,caps,expectedRevision:grants.list().revision},revision).status,'ok');
 let snapshot,retired,active;
 return async phase=>{
   if(phase==='authorize')setScope([scope]);
   const config={...MCP_CONFIG,enabled:true,servers:[server],cuaSpaces:grants.assigned(scope,revision)};
   const mcp=new ThreadMcp(db,env,createRegistry(),async()=>who,config,{scope,callerNamespace:'release-fixture-private',current:async()=>true});
   try{
    await mcp.restore();const checked=await mcp.refreshAll();assert.equal(checked[0]?.status,'ok',JSON.stringify(checked));
    const fresh=await mcp.captureCapabilities(who),name=fresh.tools.find(t=>t.startsWith('mcp_cua_call_tool_'));assert.ok(name);
    const invoke=(op,frozen)=>mcp.invoke({name,args:{space,service:'driver',tool:'android_press_back',arguments:{}},operationId:op,...(frozen?{snapshot:frozen}:{})},async()=>frozen?child:who);
    if(phase==='authorize'){
      assert.ok((await invoke('no-cap')).isError);assert.deepEqual(count(),[0,0]);
      setCaps(['interaction']);snapshot=await mcp.captureCapabilities(who);retired=snapshot.cua.grants[space];
      const ok=await invoke('authorized-once',snapshot);assert.equal(ok.isError,undefined,JSON.stringify(ok));assert.deepEqual(count(),[1,1]);
      assert.match(JSON.stringify(await invoke('authorized-once',snapshot)),/already_dispatched/);assert.deepEqual(count(),[1,1]);
      setScope([]);setScope([scope]);active=grants.grantVersions(scope,revision)[space];assert.notEqual(active,retired);
    }
    assert.equal(grants.grantVersions(scope,revision)[space],active);
    assert.deepEqual(grants.capEpochs(scope,revision,space,retired),{});
    assert.deepEqual(grants.capEpochs(scope,revision,space,active)[space],{});
    assert.ok((await invoke(phase+'-no-cap')).isError);
    assert.ok((await invoke(phase+'-old',snapshot)).isError);
    assert.deepEqual(count(),[1,1]);
   }finally{await mcp.close();}
 };
}
