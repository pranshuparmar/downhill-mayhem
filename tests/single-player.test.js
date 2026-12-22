const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { ROOT, sleep, launch } = require('./helpers');

let browser;
test.before(async () => { browser = await launch(); });
test.after(() => browser.close());

// index.html alone in an empty folder, opened from disk
async function downloaded(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-'));
  fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(dir, 'index.html'));
  const page = await browser.newPage({ viewport: { width: 320, height: 180 } });
  const errors = [], online = [];
  page.on('pageerror', e => errors.push(e.stack));
  page.on('request', r => { if (/^(https?|wss?):/.test(r.url())) online.push(r.url()); });
  t.after(async () => { await page.close(); fs.rmSync(dir, { recursive: true }); });
  await page.goto(pathToFileURL(path.join(dir, 'index.html')).href);
  return { page, errors, online };
}

test('the downloaded file plays offline and makes no network request', { timeout: 60000 }, async t => {
  const { page, errors, online } = await downloaded(t);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => state === 'racing', null, { timeout: 30000 });
  await sleep(1000);
  assert.ok(await page.evaluate(() => TRACKED.includes('race-started-classic')), 'milestones are still listed locally');
  assert.deepEqual(online, []);
  assert.deepEqual(errors, []);
});

test('the downloaded file points to the hosted game for multiplayer', { timeout: 60000 }, async t => {
  const { page, errors } = await downloaded(t);
  await page.keyboard.press('KeyP');
  await page.waitForFunction(() => /play it on the hosted game/.test(document.getElementById('selMulti').textContent), null, { timeout: 15000 });
  assert.deepEqual(errors, []);
});

test('the title screen fits common window sizes, embeds and phones', { timeout: 60000 }, async t => {
  for (const touch of [false, true]) {
    const context = await browser.newContext(touch ? { hasTouch: true, isMobile: true } : {});
    t.after(() => context.close());
    const page = await context.newPage();
    await page.goto(pathToFileURL(path.join(ROOT, 'index.html')).href);
    const sizes = touch ? [[844, 390], [740, 360], [667, 375], [390, 844]]
      : [[1920, 1080], [1366, 650], [1280, 600], [1100, 560], [960, 540], [800, 600], [800, 450], [390, 844]];
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await sleep(100);
      const r = await page.evaluate(() => {
        // a returning player who followed a challenge link has the tallest title
        document.getElementById('bestLine').textContent = 'YOUR BEST 1:28.40';
        document.getElementById('chalLine').textContent = 'CHALLENGE: BEAT 1:30.00';
        const box = id => document.getElementById(id).getBoundingClientRect();
        return { top: box('logo').top, cards: Math.max(box('selDaily').bottom, box('selMulti').bottom), link: box('ghLink').top,
          left: Math.min(box('selDaily').left, box('selMulti').left), right: innerWidth - Math.max(box('selDaily').right, box('selMulti').right) };
      });
      const where = `${width}x${height}${touch ? ' touch' : ''} ${JSON.stringify(r)}`;
      assert.ok(r.top >= -1, 'logo cut off: ' + where);
      assert.ok(r.cards <= r.link + 1, 'cards cover the link: ' + where);
      assert.ok(r.left >= 0 && r.right >= 0, 'cards run off the side: ' + where);
    }
  }
});

for (const [difficulty, mountain] of [['chill', 'classic'], ['mayhem', 'timber'], ['brutal', 'rock']])
  test(`six riders finish a race: ${mountain}, ${difficulty}`, { timeout: 90000 }, async t => {
    const { page, errors } = await downloaded(t);
    const riders = await page.evaluate(([difficulty, mountain]) => {
      GAME.test.startMode(mountain, null, difficulty);
      GAME.test.autopilot(true);
      for (let s = 0; s < 400 && !riders.every(r => r.finished); s++) GAME.test.fastForward(1);
      return riders.map(r => ({ finished: r.finished, time: r.finishTime, place: r.place }));
    }, [difficulty, mountain]);
    assert.equal(riders.length, 6);
    for (const r of riders) assert.ok(r.finished && r.time > 30 && r.time < 400, JSON.stringify(r));
    assert.deepEqual(errors, []);
  });
