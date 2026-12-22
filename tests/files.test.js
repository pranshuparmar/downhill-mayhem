// What ships: scripts that parse, and one page that still stands on its own.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { ROOT } = require('./helpers');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('every script parses', () => {
  const inline = [...read('index.html').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.ok(inline.length >= 3, 'found the inline scripts');
  inline.forEach((code, i) => new vm.Script(code, { filename: 'index.html script ' + (i + 1) }));
  for (const f of ['multiplayer.js', 'trystero.min.js']) new vm.Script(read(f), { filename: f });
});

test('index.html loads nothing to start: no external scripts, styles or images', () => {
  const html = read('index.html').replace(/<script>[\s\S]*?<\/script>/g, '');
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /<link[^>]+rel=["']?stylesheet/i);
  assert.doesNotMatch(html, /<img[^>]+src=["']?https?:/i);
});
