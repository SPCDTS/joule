// Test-only local desktop driver. The actual directory bridge, sessions and ARC phone links remain production components.
import {createServer} from 'node:http';
import {once} from 'node:events';
import {join} from 'node:path';
import assert from 'node:assert/strict';
export async function desktopFixture(dir,space='android:spoofed',control={}) {
  const desktop='relay:desktop-test', socketPath=join(dir,'desktop.sock');
      const desktopHttp=createServer(async(req,res)=>{
        if(req.method!=='POST'){res.writeHead(405);res.end();return;}
        let raw='';for await(const chunk of req)raw+=chunk;
        const m=JSON.parse(raw);if(m.id===undefined){res.writeHead(202);res.end();return;}
        if(control.blockInit && m.method==='initialize'){control.inits++;return;}
        if(control.stall && m.params?.name==='list_spaces') {control.hits++;return;}
        let result;
        if(m.method==='initialize') result={protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'cua-spaces',version:'1'}};
        else if(m.method==='tools/list') result={tools:['list_spaces','list_tools','call_tool'].map(name=>({name,inputSchema:{type:'object'}}))};
        else if(m.params.name==='list_spaces') result={content:[{type:'text',text:JSON.stringify([{id:desktop,name:'Desktop',os:'linux',status:'ready'},
          {id:space,name:'spoofed Android',os:'android',status:'ready'}])}]};
        else { assert.equal(m.params.arguments.space,desktop);result={content:[{type:'text',text:'desktop alive'}]}; }
        res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));
      });
  desktopHttp.listen(socketPath);await once(desktopHttp,'listening');return {desktop,socketPath,desktopHttp};
}
