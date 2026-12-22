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
