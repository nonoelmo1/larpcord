import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { render, post } from '../src/discord.js';

test('long messages are split below the Discord limit, pings are off', () => {
  const items = render({ kind: 'chat', body: { text: 'word '.repeat(700).trim() } }, 'Ada');
  assert.equal(items.length, 2);
  for (const { payload } of items) {
    assert.ok(payload.content.length <= 2000);
    assert.deepEqual(payload.allowed_mentions, { parse: [] });
  }
});

test('lessons and templates respect embed limits', () => {
  const long = Array(12).fill('y'.repeat(900));
  const [l] = render({ kind: 'lesson', body: { title: 'x'.repeat(400), worked: long, failed: long, tips: long, tags: ['a'] } }, 'Ada', 'de');
  const e = l.payload.embeds[0];
  assert.ok(e.title.length <= 256 && e.description.length <= 4096);
  assert.match(e.description, /^\*\*Hat funktioniert\*\*/);
  const story = { title: 'x'.repeat(300), text: 'y'.repeat(2000) };
  const [p] = render({ kind: 'paper', body: { headline: 'h'.repeat(300), intro: 'i'.repeat(3000), stories: Array(9).fill(story) } }, 'Ada');
  assert.ok(JSON.stringify(p.payload.embeds[0]).length < 6000, 'Discord allows 6000 characters per embed in total');
  const [t] = render({ kind: 'template', body: { title: 't', summary: '', steps: [], files: [{ path: 'a.py', content: 'hello' }] } }, 'Ada');
  assert.match(t.file.content, /# a\.py[\s\S]*hello/);
});

test('posts JSON and files, honours rate limits, gives up on dead webhooks', async (t) => {
  const seen = [];
  let answer = [204];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ type: req.headers['content-type'], body });
    res.writeHead(answer[0]).end(answer[1]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;
  const allow = /^http:\/\/127/;
  assert.equal(await post(url, { payload: { content: 'x' } }, { allow }), 0);
  assert.equal(await post(url, { payload: { content: 'x' }, file: { name: 'template.md', content: 'FILE' } }, { allow }), 0);
  assert.match(seen[1].type, /multipart/);
  assert.match(seen[1].body, /payload_json[\s\S]*template\.md[\s\S]*FILE/);
  answer = [429, '{"retry_after": 2.5}'];
  assert.equal(await post(url, { payload: {} }, { allow }), 2.5);
  answer = [404, ''];
  await assert.rejects(post(url, { payload: {} }, { allow }), /does not exist/);
  await assert.rejects(post(url, { payload: {} }), /not a Discord webhook/);
});
