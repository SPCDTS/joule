import {WebSocket} from 'ws';
// Only registration()'s validated endpoint. Do not follow redirects or forward the credential elsewhere.
export function directorySocket(endpoint,token){
  const socket=new WebSocket(endpoint,{headers:{Authorization:'Bearer '+token},followRedirects:false,
    perMessageDeflate:false,rejectUnauthorized:true,handshakeTimeout:10000,maxPayload:12*1024*1024+4096});
  socket.on('error',()=>{}); // shutdown/terminate during CONNECTING can emit a final asynchronous error
  return socket;
}
