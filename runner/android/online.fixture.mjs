import {issueAndroidClaim} from './online.mjs';
// Synthetic trusted Worker peer for signed phone/bridge tests. Actual authority resolution is
// exercised in workerd's cua-grants suite, not in this fixture.
import {randomBytes} from 'node:crypto';
import {digest} from './native.mjs';
export function envelope(scope,spaces,caps,name,args,extra={}) {
 const meta={version:1,op:name,scope};
 if(name==='list_spaces')return {...meta,spaces};
 const target=spaces==='bound'||spaces.includes(args.space);
 return {...meta,space:args.space,caps:target?caps:[],...(name==='call_tool'?{
   tool:args.tool,argsDigest:digest(args.arguments??{}),...issueAndroidClaim(randomBytes(32).toString('hex')),reviewed:false,...extra}:{} )};
}
