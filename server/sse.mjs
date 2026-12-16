/**
 * Streaming HTTP responses (SSE).
 *
 * The QuickJS/qnode HTTP shim used by `bin/msr` buffers `res.write()` until
 * `res.end()`, so a normal ServerResponse cannot stream. In that runtime we
 * write a standards-compliant chunked HTTP/1.1 response directly to the
 * request socket. Under Node the regular response object streams normally.
 */
export function openEventStream(req, res, headers = {}) {
  const socket = res.socket ?? req.socket;
  const bufferedRuntime = Array.isArray(res._body);

  if (!bufferedRuntime) {
    res.writeHead(200, headers);
    res.flushHeaders?.();
    let closed = false;
    return {
      get closed() { return closed; },
      write(chunk) {
        if (!closed) res.write(chunk);
      },
      close() {
        if (closed) return;
        closed = true;
        try { res.end(); } catch {}
      },
      onClose(fn) {
        if (closed) fn();
        else {
          res.on('close', fn);
          res.on('error', fn);
        }
      },
    };
  }

  res.headersSent = true;
  const lines = ['HTTP/1.1 200 OK'];
  for (const [name, value] of Object.entries({
    ...headers,
    'transfer-encoding': 'chunked',
    connection: 'keep-alive',
  })) {
    lines.push(`${name}: ${value}`);
  }
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);

  let closed = false;
  const closeListeners = [];
  const fireClose = () => {
    if (closed) return;
    closed = true;
    for (const fn of closeListeners.splice(0)) {
      try { fn(); } catch {}
    }
  };
  socket.on?.('close', fireClose);
  socket.on?.('error', fireClose);

  const encoder = new TextEncoder();
  const crlf = encoder.encode('\r\n');

  return {
    get closed() { return closed; },
    write(chunk) {
      if (closed) return;
      const body = encoder.encode(String(chunk));
      const size = encoder.encode(`${body.length.toString(16)}\r\n`);
      const frame = new Uint8Array(size.length + body.length + crlf.length);
      frame.set(size, 0);
      frame.set(body, size.length);
      frame.set(crlf, size.length + body.length);
      try { socket.write(frame); } catch { fireClose(); }
    },
    close() {
      if (closed) return;
      try { socket.write('0\r\n\r\n'); } catch {}
      try { socket.end?.(); } catch {}
      fireClose();
    },
    onClose(fn) {
      if (closed) fn();
      else closeListeners.push(fn);
    },
  };
}
