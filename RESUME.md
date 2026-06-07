# Résumé material for `forge-http`

Copy/adapt the bullets below. They're written to be truthful about what the code actually does, and to surface the systems-level depth that distinguishes this from a typical CRUD project.

---

## One-line project title

> **forge-http** — a zero-dependency HTTP/1.1 server framework implementing the protocol from scratch on raw TCP sockets (TypeScript)

---

## Résumé bullets (concise — pick 2–4)

- Built a **zero-runtime-dependency HTTP/1.1 server framework in TypeScript**, implementing the protocol from scratch on raw TCP sockets (Node `net`) — a byte-level streaming parser, keep-alive, request pipelining, and chunked transfer-encoding, with **no use of Node's `http` module**.
- Implemented **WebSockets (RFC 6455) and JSON Web Tokens (HS256/384/512) from first principles**, including the WebSocket frame codec (fragmentation, masking, control frames) and constant-time, algorithm-pinned JWT verification.
- Designed an **O(path-depth) radix-trie router** and an **async onion-model middleware engine**, plus 15+ production middleware: body parsing (incl. multipart uploads), gzip/brotli compression, static files with HTTP **Range requests** and conditional `304`s, CORS, rate limiting, sessions, and auth.
- Hardened the parser against real attacks — **HTTP request smuggling**, conflicting `Content-Length`, slowloris, and header/body floods — and added **Prometheus metrics, health checks, structured logging, and graceful shutdown**. 41 unit + end-to-end tests.

## Résumé bullets (single-line variants)

- Wrote an HTTP/1.1 server framework from scratch on TCP sockets in TypeScript (parser, router, middleware, WebSockets, JWT) with zero runtime dependencies and a 41-test suite.
- Implemented an incremental HTTP parser, RFC 6455 WebSockets, a radix-trie router, and from-scratch JWT auth, plus compression, multipart uploads, range requests, rate limiting, and Prometheus metrics.

---

## Talking points (for interviews)

**"How does the request parser work?"**
It's an incremental state machine fed arbitrary TCP chunks. It buffers bytes, locates the header terminator (`CRLF CRLF`), parses the request line and headers, then resolves body framing — `Content-Length`, `chunked`, or none. Because TCP doesn't preserve message boundaries, it handles a single request split across many packets *and* multiple pipelined requests arriving in one packet. It's deliberately strict: it rejects `Transfer-Encoding` + `Content-Length` together (a classic request-smuggling vector), conflicting `Content-Length` headers, and obsolete line folding.

**"How do persistent connections work?"**
Each socket is wrapped in a `Connection` that owns keep-alive. Responses on a connection are serialized in order (HTTP pipelining requires in-order responses), idle connections close on a keep-alive timer, partial headers trip a slowloris timeout, and there's a per-connection request ceiling. The `Connection` header is negotiated honestly based on the client's request and these limits.

**"How does streaming / chunked encoding work?"**
The `Response` has two paths. Buffered responses (`res.json`/`res.send`) compute `Content-Length` and write once. Streamed responses (`res.write`, SSE, large files) switch to `Transfer-Encoding: chunked` on HTTP/1.1, emitting size-prefixed chunks and a terminating zero-chunk — or fall back to connection-close framing on HTTP/1.0.

**"What was the trickiest part?"**
The WebSocket frame codec and getting body framing exactly right. WebSocket frames carry a variable-length header, client→server payloads are XOR-masked, messages can be fragmented across frames, and control frames (ping/pong/close) can be interleaved. For HTTP, the subtle correctness work was around keep-alive edge cases and making streaming responses (SSE) not trip the "handler never responded" safety net.

---

## Suggested tech-stack line

> TypeScript · Node.js (`net`/`tls`/`crypto`/`zlib` only) · HTTP/1.1 · WebSockets (RFC 6455) · JWT · Prometheus · radix trees · zero dependencies

---

## Stats to cite

- **~5,300 lines** of hand-written TypeScript across **35 source modules**
- **0 runtime dependencies**
- **41** passing unit + integration tests
- Throughput **~10k req/s** locally (keep-alive, 50 concurrent)
