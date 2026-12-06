'use strict';

// A tiny notes app with workspaces, used by the tests and runnable by hand
// (`npm run demo`). State lives in memory; each call to startServer() gets
// its own copy, so tests do not share data.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const USERS = { 'sam@example.com': 'password' };
const WORKSPACES = ['personal', 'work'];
const PUBLIC = path.join(__dirname, 'public');

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function createApp() {
  const state = {
    sessions: new Map(),
    role: 'editor',
    notes: Object.fromEntries(WORKSPACES.map((w) => [w, []])),
  };

  async function graphql(req, res, session, cookies) {
    const { operationName, variables = {} } = await readBody(req);
    if (!session) return send(res, 401, { message: 'Not logged in' });
    const fail = (message) => send(res, 200, { data: null, errors: [{ message }] });

    switch (operationName) {
      case 'Notes':
        if (!WORKSPACES.includes(variables.workspace)) return fail(`Unknown workspace ${variables.workspace}`);
        return send(res, 200, { data: { notes: state.notes[variables.workspace] } });
      case 'AddNote': {
        if (state.role !== 'editor') return fail('Forbidden: viewers cannot add notes');
        if (!String(variables.text || '').trim()) return fail('Note text is required');
        // The server only accepts writes for the workspace the user is
        // currently in, which the client keeps in the `ws` cookie.
        if (variables.workspace !== cookies.ws) {
          return fail(`Stale workspace: request was for "${variables.workspace}", current is "${cookies.ws}"`);
        }
        state.notes[variables.workspace].push(String(variables.text));
        return send(res, 200, { data: { addNote: true } });
      }
      case 'Explode':
        // For the watcher tests: a failing status that also carries errors.
        return send(res, 500, { data: null, errors: [{ message: 'Internal server error' }] });
      case 'SetRole':
        if (!['editor', 'viewer'].includes(variables.role)) return fail('Unknown role');
        state.role = variables.role;
        return send(res, 200, { data: { setRole: state.role } });
      default:
        return fail(`Unknown operation ${operationName}`);
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const cookies = parseCookies(req.headers.cookie);
    const session = state.sessions.get(cookies.sid);

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/app.js')) {
      const file = url.pathname === '/' ? 'index.html' : 'app.js';
      res.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html' : 'text/javascript' });
      return res.end(fs.readFileSync(path.join(PUBLIC, file)));
    }
    if (req.method === 'POST' && url.pathname === '/api/login') {
      const { email, password } = await readBody(req);
      if (USERS[email] !== password) return send(res, 401, { message: 'Wrong email or password' });
      const sid = crypto.randomUUID();
      state.sessions.set(sid, { email });
      return send(res, 200, { ok: true }, { 'set-cookie': `sid=${sid}; Path=/; HttpOnly; SameSite=Lax` });
    }
    if (req.method === 'POST' && url.pathname === '/api/logout') {
      state.sessions.delete(cookies.sid);
      return send(res, 200, { ok: true }, { 'set-cookie': 'sid=; Path=/; Max-Age=0' });
    }
    if (req.method === 'GET' && url.pathname === '/api/me') {
      if (!session) return send(res, 401, { message: 'Not logged in' });
      return send(res, 200, { email: session.email, role: state.role, workspaces: WORKSPACES });
    }
    if (req.method === 'POST' && url.pathname === '/graphql') {
      return graphql(req, res, session, cookies);
    }
    // For the watcher tests: /status/503 answers with that status,
    // /status/503?delay=800 does so after 800 ms.
    const status = url.pathname.match(/^\/status\/(\d{3})$/);
    if (status) {
      const code = Number(status[1]);
      const delay = Number(url.searchParams.get('delay')) || 0;
      return void setTimeout(() => send(res, code, { status: code }), delay);
    }
    // A long-poll request that stays open for 10 s.
    if (url.pathname === '/poll') {
      return void setTimeout(() => send(res, 200, { events: [] }), 10000);
    }
    // A server-sent event stream that never ends: one event, then a comment
    // every second to keep it open.
    if (url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('data: hello\n\n');
      const timer = setInterval(() => res.write(': keep-alive\n\n'), 1000);
      return void req.on('close', () => clearInterval(timer));
    }
    send(res, 404, { message: 'Not found' });
  });

  // A bare-bones WebSocket endpoint for the watcher tests. /ws accepts the
  // connection, sends each `send` parameter as a text frame, then closes with
  // `close` (and `reason`) if given, or drops the connection with `drop=1`.
  // Any other path refuses the handshake with a 400.
  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    const url = new URL(req.url, 'http://localhost');
    const key = req.headers['sec-websocket-key'];
    if (url.pathname !== '/ws' || !key) {
      return void socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    for (const message of url.searchParams.getAll('send')) socket.write(wsFrame(0x1, Buffer.from(message)));
    if (url.searchParams.get('drop')) return void setTimeout(() => socket.destroy(), 50);
    const close = Number(url.searchParams.get('close'));
    if (close) {
      const reason = Buffer.from(url.searchParams.get('reason') || '');
      socket.write(wsFrame(0x8, Buffer.concat([Buffer.from([close >> 8, close & 0xff]), reason])));
    }
    // The browser answers a close frame with its own; then the server hangs up.
    socket.on('data', (data) => {
      if ((data[0] & 0x0f) === 0x8) socket.end();
    });
  });

  return { server, state, sockets };
}

/** An unmasked server frame; payloads here are always under 126 bytes. */
function wsFrame(opcode, payload) {
  if (payload.length >= 126) throw new Error('wsFrame: payload too long for this demo');
  return Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
}

async function startServer(port = 0) {
  const { server, state, sockets } = createApp();
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    state,
    close: () =>
      new Promise((resolve) => {
        // Upgraded sockets are not HTTP connections any more, so
        // closeAllConnections() does not reach them.
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

module.exports = { startServer };

if (require.main === module) {
  startServer(Number(process.env.PORT) || 3000).then(({ url }) => {
    console.log(`Demo notes app on ${url}  (log in as sam@example.com / password)`);
    console.log(`Modes: ${url}/?mode=fixed  ?mode=focus-only  ?mode=buggy  ?mode=stale-write  ?mode=stale-logout  ?mode=broadcast  ?mode=broadcast-partial`);
  });
}
