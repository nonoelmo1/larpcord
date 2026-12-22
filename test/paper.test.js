import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { printPaper, favouriteWord } from '../src/paper.js';
import { width, wrap } from '../src/draw.js';

function decode(png) {
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const [w, h] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  const size = png.readUInt32BE(33);
  const rows = zlib.inflateSync(png.subarray(41, 41 + size));
  assert.equal(rows.length, (w * 3 + 1) * h);
  return { w, h, at: (x, y) => [...rows.subarray(y * (w * 3 + 1) + 1 + x * 3, y * (w * 3 + 1) + 4 + x * 3)] };
}

test('prints a real picture, and the sheet grows with the text', () => {
  const small = decode(printPaper({ headline: 'Nothing Happened', lead: 'Both sides confirm it.' }));
  assert.deepEqual(small.at(4, 4), [0x7f, 0xa0, 0xa4]);
  assert.deepEqual(small.at(800, 90), [0xef, 0xe9, 0xdb]);
  const story = { title: 'A Story', text: 'word '.repeat(50) };
  const big = decode(printPaper({ headline: 'Everything Happened', lead: 'x', stories: [story, story, story] }));
  assert.equal(big.w, small.w);
  assert.ok(big.h > small.h + 200);
});

test('odd input does not stop the press', () => {
  printPaper({ headline: '🦆🦆 שלום', lead: '', stories: [{ title: '', text: '🦆' }] });
  printPaper({ headline: 'x'.repeat(140), lead: 'y'.repeat(300), stories: [{ title: 'z'.repeat(80), text: 'w'.repeat(300) }] });
});

test('lines fit, emoji leave no gap, German works', () => {
  const font = { size: 30 };
  for (const l of wrap('Donaudampfschifffahrtsgesellschaft über Straßen und 🦆 Übermut', 300, font)) assert.ok(width(l, font) <= 300);
  assert.deepEqual(wrap('a 🦆 b', 300, font), ['a b']);
  assert.equal(wrap('größer', 900, font)[0], 'größer');
});

test('finds the word they could not let go of', () => {
  assert.deepEqual(favouriteWord(['Ich will die Kartoffel.', 'Nur die Kartoffel, Ada. Und eine Kartoffel.'], 'de', ['Ada']), { word: 'Kartoffel', times: 3 });
  assert.equal(favouriteWord(['about about about about'], 'en'), null);
});
