import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {once} from 'node:events';
import reviewed from './review.json' with {type:'json'};
import {android} from './native.mjs';
// Administrator-provided local config only. No Android MCP registration, Worker credential or USB host.
export async function startAndroidDriver(path,signal) {
  if(!isAbsolute(path))throw Error('absolute configuration path required');
  const config=JSON.parse(readFileSync(path,'utf8'));
  if(config.releaseProfile!=='worker-caps-v1'||Object.hasOwn(config,'policyFile'))throw Error('incompatible Android authority profile');
  const {state,space,maxDevices=1,relay,port=18876}=config;
  const u=new URL(relay);
  if(!isAbsolute(state)||u.protocol!=='wss:'||u.pathname!=='/relay/v1/connect'||
      u.username||u.password||u.search||u.hash||!Number.isInteger(port)||port<1024||port>65535)throw Error('invalid driver configuration');
  signal.throwIfAborted();
  const http=createServer((_,r)=>{r.writeHead(404);r.end();});
  const driver=android({http,state,review:reviewed,space,maxDevices,relay:u.href});
  const close = () => { driver.close(); http.closeAllConnections?.(); http.close(); };
  try {
    http.listen(port,'127.0.0.1');await once(http,'listening',{signal});
    signal.throwIfAborted();signal.addEventListener('abort',close,{once:true});return driver;
  }catch(e){close();throw e;}
}
