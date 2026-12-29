// Shared plumbing: a static server for the game, a tiny Nostr relay, a browser.
// Everything runs on this machine; no test touches a public relay or the live
// analytics.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { WebSocketServer } = require('ws');

const ROOT = path.join(__dirname, '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const listening = s => new Promise(r => s.once('listening', r));

function launch() {
  return chromium.launch({ args: [
    // let pages on one machine find each other, and keep background tabs running
    '--disable-features=WebRtcHideLocalIpsWithMdns,LocalNetworkAccessChecks,LocalNetworkAccessChecksWebRTC,LocalNetworkAccessChecksWebSockets',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--no-proxy-server', '--host-resolver-rules=MAP game.test 127.0.0.1',
  ] });
}

// handler(url, res) may answer a request itself by returning true
async function serve(handler = () => false) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (handler(url, res)) return;
    const file = path.join(ROOT, url.pathname === '/' ? 'index.html' : path.basename(url.pathname));
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.statusCode = 404; return res.end(); }
    res.setHeader('content-type', TYPES[path.extname(file)] || 'application/octet-stream');
    res.end(fs.readFileSync(file));
  }).listen(0, '127.0.0.1');
  await listening(server);
  return { port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } };
}

// just enough of NIP-01: subscriptions by kind and tag, nothing stored
async function relay() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const subs = new Map();
  const matches = (f, e) => (!f.kinds || f.kinds.includes(e.kind)) &&
    Object.keys(f).filter(k => k[0] === '#').every(k => e.tags.some(t => t[0] === k[1] && f[k].includes(t[1])));
  wss.on('connection', socket => {
    const mine = new Map();
    subs.set(socket, mine);
    socket.on('close', () => subs.delete(socket));
    socket.on('message', raw => {
      const [type, a, ...filters] = JSON.parse(raw);
      if (type === 'REQ') { mine.set(a, filters); socket.send(JSON.stringify(['EOSE', a])); }
      else if (type === 'CLOSE') mine.delete(a);
      else if (type === 'EVENT') {
        socket.send(JSON.stringify(['OK', a.id, true, '']));
        for (const [client, theirs] of subs) for (const [id, fs] of theirs)
          if (fs.some(f => matches(f, a))) client.send(JSON.stringify(['EVENT', id, a]));
      }
    });
  });
  await listening(wss);
  return { port: wss.address().port, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } };
}

// a fresh relay and server, and a way to open players on them
async function world(browser) {
  const [web, rel] = await Promise.all([serve(), relay()]);
  const errors = [], contexts = [];
  return {
    errors,
    address: 'http://127.0.0.1:' + web.port + '/',
    async player(name, hash = '') {
      const context = await browser.newContext({ viewport: { width: 320, height: 180 } });
      contexts.push(context);
      await context.addInitScript(([port, name]) => {
        window.MP_CONFIG = { relays: ['ws://127.0.0.1:' + port], rtc: { iceServers: [] } };
        localStorage.setItem('downhill-mayhem-name', name);
      }, [rel.port, name]);
      const page = await context.newPage();
      page.on('pageerror', e => errors.push(name + ': ' + e.stack));
      await page.goto('http://127.0.0.1:' + web.port + '/' + hash);
      return page;
    },
    async close() {
      await Promise.all(contexts.map(c => c.close().catch(() => {})));
      web.close(); rel.close();
    },
  };
}

module.exports = { ROOT, sleep, launch, serve, world };
