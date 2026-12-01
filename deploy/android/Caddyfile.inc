# Import inside the EXISTING TLS site, before generic join handlers and the catch-all.
# Android identifies its protocol, not its identity, with this subprotocol.
@joule_android {
 method GET
 path /relay/v1/connect
 header Upgrade websocket
 header Sec-WebSocket-Protocol joule-android-v1
}
handle @joule_android {
 @mixed header X-Cua-Machine-Id *
 respond @mixed 400
 reverse_proxy 127.0.0.1:18876 {
  header_down X-Joule-Android-Route worker-caps-v1
 }
}
