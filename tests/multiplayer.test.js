// Real browsers, real WebRTC, one machine: a local relay introduces the players.
const test = require('node:test');
const assert = require('node:assert/strict');
const { sleep, launch, world } = require('./helpers');

let browser;
test.before(async () => { browser = await launch(); });
test.after(() => browser.close());

const LONG = { timeout: 120000 };
const click = (page, id) => page.evaluate(id => document.getElementById(id).click(), id);
const until = (page, fn, arg, timeout = 30000) => page.waitForFunction(fn, arg, { timeout, polling: 100 });
const info = page => page.evaluate(() => MP.info);
const tracked = page => page.evaluate(() => TRACKED);
const openPanel = async page => { await page.evaluate(() => openMultiplayer()); await until(page, () => MP && MP.open); };

async function start(t) {
  const w = await world(browser);
  t.after(async () => { await w.close(); assert.deepEqual(w.errors, [], 'no page errors'); });
  return w;
}
// a private room: the first name hosts, the others follow the invite link
async function room(w, ...names) {
  const host = await w.player(names[0]);
  await openPanel(host);
  await click(host, 'mpNew');
  await until(host, () => MP.info.host);
  const { code } = await info(host);
  const pages = [host];
  for (const n of names.slice(1)) pages.push(await w.player(n, '#room=' + code));
  for (const p of pages) await until(p, n => MP && MP.info.lob && MP.info.lob.players.length === n
    && MP.info.peers.length === n - 1 && MP.info.peers.every(q => q.fast), names.length);
  await sleep(1000);
  return pages;
}
// the game's own AI rides for the local player, unless a test holds the bars
const autopilot = page => page.evaluate(() => {
  const own = playerInput;
  playerInput = () => { if (NET && !player.finished && !window.holdStill) aiThink(player, 1 / 60); else own(); };
});
async function race(pages) {
  for (const p of pages) await autopilot(p);
  await click(pages[0], 'mpGo');
  for (const p of pages) await until(p, () => NET && state === 'racing');
}
const field = page => page.evaluate(() => riders.map(r => ({ slot: r.slot, name: r.def.name, human: r.human, s: r.s, crashed: r.crashed, time: r.finishTime }))
  .sort((a, b) => a.slot - b.slot));
async function rideHome(pages) {
  await Promise.all(pages.map(p => p.evaluate(() => {
    for (const r of riders) if (!r.remote && !r.finished) {
      r.s = 2200 + r.slot; r.y = groundHeight(r.s, r.lat); r.vy = 0; r.grounded = true; r.crashed = false;
    }
  })));
  for (const p of pages) await until(p, () => riders.every(r => r.finished), null, 45000);
}

test('friends join by link, AI fills up to six, and everybody sees the same result', LONG, async t => {
  const w = await start(t);
  const pages = await room(w, 'ASHA', 'BEN');
  const passerBy = await w.player('CHI');
  await openPanel(passerBy);
  await sleep(2500);
  assert.equal(await passerBy.evaluate(() => MP.rooms.length), 0, 'a private room is never listed');

  await race(pages);
  for (const p of pages) {
    const f = await field(p);
    assert.equal(f.length, 6);
    assert.deepEqual(f.filter(r => r.human).map(r => r.name).sort(), ['ASHA', 'BEN']);
  }
  await rideHome(pages);
  const [a, b] = await Promise.all(pages.map(async p => (await field(p)).map(r => [r.name, r.time.toFixed(2)])));
  assert.deepEqual(a, b);
  for (const m of ['mp-opened', 'mp-room-created', 'mp-race-started', 'mp-race-with-people', 'mp-race-finished'])
    assert.ok((await tracked(pages[0])).includes(m), 'host: ' + m);
  assert.ok((await tracked(pages[1])).includes('mp-room-joined'));
});

test('inside a game portal’s frame the invite link still copies', LONG, async t => {
  const w = await start(t);
  const portal = await w.player('ASHA');
  // another origin, and no clipboard permission for the frame
  await portal.route('http://localhost/portal', r => r.fulfill({ contentType: 'text/html',
    body: `<textarea id="paste"></textarea><iframe src="${w.address}" allow="fullscreen; autoplay; gamepad" style="width:1100px;height:500px"></iframe>` }));
  await portal.setViewportSize({ width: 1200, height: 650 });
  await portal.goto('http://localhost/portal');
  const game = portal.frames().find(f => f.url().startsWith(w.address));
  await game.waitForFunction(() => typeof player !== 'undefined' && player);
  await game.click('#selMulti');                 // a real click: nothing may cover the button
  await game.click('#mpNew');
  await until(game, () => MP.info.host);
  await game.click('#mpInvite');
  await until(game, () => /COPIED/.test(document.getElementById('mpInvite').textContent), null, 5000);
  await portal.click('#paste');
  await portal.keyboard.press('ControlOrMeta+V');
  assert.equal(await portal.inputValue('#paste'), 'https://pranshuparmar.github.io/downhill-mayhem/#room=' + (await info(game)).code);
});

test('RACE ANYONE opens a room, a stranger finds it, and it starts by itself', LONG, async t => {
  const w = await start(t);
  const a = await w.player('ASHA'), b = await w.player('BEN');
  await openPanel(a);
  await click(a, 'mpAny');
  await until(a, () => MP.info.lob && MP.info.lob.open);
  await openPanel(b);
  await click(b, 'mpAny');
  await until(b, () => MP.info.lob && MP.info.lob.players.length === 2);
  assert.equal((await info(a)).code, (await info(b)).code);
  for (const p of [a, b]) await until(p, () => NET && state === 'racing', null, 45000);   // nobody pressed START
  assert.ok((await tracked(a)).includes('mp-room-opened'));
  assert.ok((await tracked(b)).includes('mp-room-joined'));
});

test('the race goes on when the host disappears', LONG, async t => {
  const w = await start(t);
  const [host, ...rest] = await room(w, 'ASHA', 'BEN', 'CHI');
  await race([host, ...rest]);
  await sleep(1500);
  await host.context().close();
  for (const p of rest) await until(p, () => MP.info.term === 2);
  await sleep(1500);
  const [b, c] = await Promise.all(rest.map(info));
  assert.equal(b.host, c.host, 'both agree on the new host');
  assert.ok([b.me, c.me].includes(b.host));
  const f = await field(rest[0]);
  assert.equal(f.length, 6);
  assert.equal(f.filter(r => r.human).length, 2, 'the AI took over the missing rider');
  await rideHome(rest);
});

test('decking another player works across the network, and counts', LONG, async t => {
  const w = await start(t);
  const [a, b] = await room(w, 'ASHA', 'BEN');
  await race([a, b]);
  // clear the AI out of the way, then put BEN beside ASHA
  await a.evaluate(() => { for (const r of riders) if (!r.human) { r.s += 150 + r.slot * 12; r.y = groundHeight(r.s, r.lat); } });
  await a.evaluate(() => { window.falls = 0; const own = crashRider; crashRider = function (r) { const hit = own.apply(this, arguments); if (hit && r === player) falls++; return hit; }; });
  await sleep(700);
  const hit = await b.evaluate(async () => {
    window.holdStill = true;
    const them = riders.find(r => r.remote && r.human);
    const beside = () => { player.s = them.s - 0.5; player.lat = clamp(them.lat + 0.7, -7, 7); player.y = them.y; player.vs = them.vs;
      player.crashed = false; player.grounded = true; player.punchCd = 0; them.invuln = 0; };
    beside(); await new Promise(r => setTimeout(r, 250)); beside();
    return tryStrike(player, 'kick');
  });
  assert.ok(hit, 'the kick lands on the attacker’s screen');
  await until(a, () => falls > 0, null, 5000);
  assert.ok((await tracked(b)).includes('rival-decked'));
});

test('a hostile client cannot act for other riders or inject markup', LONG, async t => {
  const w = await start(t);
  const pages = await room(w, 'ASHA', 'BEN');
  const { code } = await info(pages[0]);
  const evil = await w.player('EVIL');
  await evil.addScriptTag({ url: '/trystero.min.js' });
  const appId = 'pranshuparmar/downhill-mayhem/p1';
  await evil.evaluate(([code, appId]) => {
    const r = Trystero.joinRoom({ appId, identity: 'none', relayConfig: { urls: MP_CONFIG.relays }, rtcConfig: MP_CONFIG.rtc }, code);
    const say = r.makeAction('m'), state = r.makeAction('s');
    window.say = x => say.send(x); window.sendState = x => state.send(x); window.met = 0;
    r.onPeerJoin(() => { met++; });
  }, [code, appId]);
  await until(evil, () => met === 2);
  await evil.evaluate(() => {
    for (const junk of [null, 5, 'x', [], { k: 'hi', n: { a: 1 } }, { k: 'hi', n: '<b>EVIL</b>' },
      { k: 'lob', term: 99, mode: '__proto__', seed: 1, diff: 'constructor', players: [] }, { k: 'lob', term: '9', players: null },
      { k: 'go', r: 1, at: 0, slots: [{}] }, { k: 'ping', t: 'z' }, { k: 'ev', r: 1, i: 'a', e: { t: 'hit', s: 0, v: 1 } }]) say(junk);
    sendState(new Uint8Array([1, 1, 9]));
  });
  await sleep(800);
  await race(pages);
  // note any forged event that knocks a local rider down
  for (const p of pages) await p.evaluate(() => {
    window.forged = []; let id = null;
    const hear = NET.hearEvent, crash = crashRider;
    NET.hearEvent = function (d, from) { id = d.i; try { return hear.call(this, d, from); } finally { id = null; } };
    crashRider = function (r) { const hit = crash.apply(this, arguments); if (hit && /forged/.test(id)) forged.push(id); return hit; };
  });
  // well-formed ids, so what stops these is that the riders are not the sender's
  const ben = (await info(pages[1])).me;
  const evilId = (await info(pages[0])).peers.map(p => p.id).find(id => id !== ben);
  const seat = (await field(pages[0])).find(r => /EVIL/.test(r.name));
  await evil.evaluate(([id, own]) => {
    const bytes = new Uint8Array(4 + 28 * 6), v = new DataView(bytes.buffer);
    bytes[0] = 1; bytes[1] = 1; bytes[2] = 6;
    for (let i = 0; i < 6; i++) { const o = 4 + 28 * i; bytes[o] = i; bytes[o + 1] = 1; v.setUint32(o + 4, 1500, true); v.setFloat32(o + 8, 2299, true); }
    sendState(bytes);                       // everybody is at the finish line
    let n = 0;
    for (let s = 0; s < 6; s++) if (s !== own) {
      say({ k: 'ev', r: 1, i: id + ':forged' + n++, e: { t: 'fin', s, at: 1 } });
      say({ k: 'ev', r: 1, i: id + ':forged' + n++, e: { t: 'drop', s, bot: 0 } });
      for (let v = 0; v < 6; v++) say({ k: 'ev', r: 1, i: id + ':forged' + n++, e: { t: 'hit', s, v, kick: 1 } });
    }
  }, [evilId, seat ? seat.slot : -1]);
  assert.ok(evilId && evilId !== ben);
  await sleep(800);
  for (const p of pages) {
    const f = await field(p);
    assert.equal(f.length, 6, 'nobody was dropped');
    // the hostile client may hold a seat of its own; it just cannot touch the others
    assert.deepEqual(f.filter(r => r.human && !/EVIL/.test(r.name)).map(r => r.name).sort(), ['ASHA', 'BEN']);
    assert.ok(f.every(r => r.s < 1000 && !r.time), 'nobody was moved or finished');
    assert.ok(f.every(r => !/[<>]/.test(r.name)), 'names are plain text');
    assert.deepEqual(await p.evaluate(() => forged), []);
  }
  assert.equal((await info(pages[1])).host, (await info(pages[0])).me, 'the host is still the host');
});
