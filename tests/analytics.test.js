// Milestones, as a counting server sees them. The page is served from a
// non-local name with the counter pointed at this server, which refuses more
// than 4 hits in a second from one visitor, as GoatCounter does.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, sleep, launch, serve } = require('./helpers');

// stands in for https://gc.zgo.at/count.js: same settings, path callback and beacon
const COUNT_JS = `(function(){
  var g=window.goatcounter=window.goatcounter||{}, at=document.querySelector('script[data-goatcounter]').dataset.goatcounter;
  g.count=function(v){ v=v||{}; var p=v.path===undefined?location.pathname+location.search:v.path;
    if(v.path===undefined&&typeof g.path==='function') p=g.path(p);
    navigator.sendBeacon(at+'?p='+encodeURIComponent(p)+(v.event?'&e=true':'')); };
  g.count();
})();`;

let browser;
test.before(async () => { browser = await launch(); });
test.after(() => browser.close());

async function hosted(t, query = '') {
  const counted = [], refused = [];
  let windowStart = 0, inWindow = 0, port;
  const html = () => {
    const page = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const swapped = page.replace('https://downhill-mayhem.goatcounter.com/count', `http://game.test:${port}/count`)
      .replace('https://gc.zgo.at/count.js', `http://game.test:${port}/count.js`);
    assert.ok(!/https:\/\/(gc\.zgo\.at|downhill-mayhem\.goatcounter)/.test(swapped), 'the live counter is not reachable from tests');
    return swapped;
  };
  const web = await serve((url, res) => {
    if (url.pathname === '/count') {
      const now = Date.now();
      if (now - windowStart >= 1000) { windowStart = now; inWindow = 0; }
      const ok = inWindow++ < 4;
      (ok ? counted : refused).push(url.searchParams.get('p'));
      res.statusCode = ok ? 200 : 429; res.end(); return true;
    }
    if (url.pathname === '/count.js') { res.setHeader('content-type', 'text/javascript'); res.end(COUNT_JS); return true; }
    if (url.pathname === '/game/') { res.setHeader('content-type', 'text/html'); res.end(html()); return true; }
    return false;
  });
  port = web.port;
  const context = await browser.newContext({ viewport: { width: 320, height: 180 } });
  t.after(async () => { await context.close(); web.close(); });
  const page = await context.newPage();
  await page.goto(`http://game.test:${port}/game/${query}`);
  await page.waitForFunction(() => window.goatcounter && goatcounter.count);
  await sleep(1200);
  return { page, context, counted, refused };
}

test('a full race: every milestone arrives, once, despite the rate limit', { timeout: 90000 }, async t => {
  const { page, counted, refused } = await hosted(t, '?c=x-20030723-3000.00-mayhem');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => state === 'racing', null, { timeout: 30000 });
  await page.evaluate(() => {
    for (const r of riders) if (!r.isPlayer) r.s = Math.min(r.s, 1500);
    player.crashed = false; player.grounded = true; player.s = 2296; player.vs = 25;
    player.y = groundHeight(player.s, player.lat);
  });
  await page.waitForFunction(() => player.finished, null, { timeout: 30000 });
  const tracked = await page.evaluate(() => TRACKED);
  for (let i = 0; i < 40 && counted.length + refused.length < tracked.length + 1; i++) await sleep(300);
  assert.deepEqual(refused, []);
  assert.deepEqual(counted, ['/game/', ...tracked], 'the visit has no challenge code in its path, then each milestone once');
  for (const m of ['arrived-with-challenge', 'started-desktop', 'race-started-classic', 'race-started-mayhem', 'race-reached-25',
    'race-reached-50', 'race-reached-75', 'race-finished', 'race-finished-mayhem', 'race-finished-desktop', 'race-won', 'personal-best', 'challenge-beaten'])
    assert.ok(tracked.includes(m), m);
});

test('only the challenge code is dropped from the counted path', { timeout: 60000 }, async t => {
  const { counted } = await hosted(t, '?ref=a&c=c-88.10&utm_source=x');
  assert.equal(counted[0], '/game/?ref=a&utm_source=x');
});

test('closing the page sends what was still waiting', { timeout: 60000 }, async t => {
  const { page, context, counted, refused } = await hosted(t);
  await context.newPage();                 // keeps the browser alive after the close
  await page.evaluate(() => { for (let i = 0; i < 4; i++) TRACK('waiting-' + i); });
  await page.close({ runBeforeUnload: true });
  await sleep(1500);
  assert.deepEqual([...counted, ...refused].sort(), ['/game/', 'waiting-0', 'waiting-1', 'waiting-2', 'waiting-3']);
});
