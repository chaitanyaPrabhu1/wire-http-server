/**
 * Example: a real-time chat server over WebSockets (RFC 6455, implemented from
 * scratch in this framework — no `ws` dependency). Serves a small browser
 * client and broadcasts messages to every connected peer.
 *
 *   npm run example:chat   →   open http://localhost:3001
 */
import { createServer, requestLogger, WebSocketHub } from "../src/index.js";

const app = createServer();
app.use(requestLogger({ level: "info" }));

const hub = new WebSocketHub();
let online = 0;

app.ws("/ws", (ws, req) => {
  const name = (req.query["name"] as string) || `guest-${Math.floor(Math.random() * 1000)}`;
  hub.add(ws);
  online++;
  hub.broadcast(JSON.stringify({ type: "system", text: `${name} joined`, online }));

  ws.on("message", (data) => {
    const text = data.toString("utf8").slice(0, 2000);
    hub.broadcast(JSON.stringify({ type: "chat", from: name, text }));
  });

  ws.on("close", () => {
    online--;
    hub.broadcast(JSON.stringify({ type: "system", text: `${name} left`, online }));
  });
});

app.get("/", (_req, res) => res.html(CLIENT_HTML));

const port = Number(process.env.PORT ?? 3001);
app.enableGracefulShutdown();
await app.listen(port);
console.log(`Chat server ready → http://localhost:${port}`);

const CLIENT_HTML = /* html */ `<!doctype html>
<html><head><meta charset="utf-8"><title>forge-http chat</title>
<style>
 body{font-family:system-ui;max-width:40rem;margin:2rem auto;padding:0 1rem}
 #log{border:1px solid #ddd;border-radius:8px;height:60vh;overflow:auto;padding:1rem;margin-bottom:.5rem}
 .sys{color:#888;font-style:italic}.me{color:#0a7}
 form{display:flex;gap:.5rem}input{flex:1;padding:.6rem;border:1px solid #ccc;border-radius:8px}
 button{padding:.6rem 1rem;border:0;border-radius:8px;background:#0a7;color:#fff}
</style></head>
<body>
<h2>forge-http chat <small id="count"></small></h2>
<div id="log"></div>
<form id="f"><input id="m" placeholder="Type a message…" autocomplete="off"><button>Send</button></form>
<script>
 const name = prompt("Your name?") || "guest";
 const ws = new WebSocket(\`ws://\${location.host}/ws?name=\${encodeURIComponent(name)}\`);
 const log = document.getElementById('log'), count = document.getElementById('count');
 function add(html, cls){ const d=document.createElement('div'); d.className=cls||''; d.innerHTML=html; log.appendChild(d); log.scrollTop=log.scrollHeight; }
 ws.onmessage = e => { const m = JSON.parse(e.data);
   if(m.type==='system'){ add(m.text,'sys'); if(m.online!=null) count.textContent='('+m.online+' online)'; }
   else add('<b>'+m.from+':</b> '+m.text, m.from===name?'me':''); };
 ws.onclose = () => add('disconnected','sys');
 document.getElementById('f').onsubmit = e => { e.preventDefault();
   const i=document.getElementById('m'); if(i.value){ ws.send(i.value); i.value=''; } };
</script></body></html>`;
