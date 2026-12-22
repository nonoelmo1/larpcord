import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { render, post, imageType, uploadAvatar } from '../src/discord.js';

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

test('idle chatter shows up as separate messages, everything else stays in one piece', () => {
  const body = { text: 'oh no\n\nagain?' };
  assert.deepEqual(render({ kind: 'chat', body: { ...body, by: 'brain' } }, 'Ada', 'en', 'https://x/y.png').map((i) => [i.payload.content, i.payload.avatar_url]), [['oh no', 'https://x/y.png'], ['again?', 'https://x/y.png']]);
  assert.equal(render({ kind: 'chat', body }, 'Ada').length, 1);
});

test('a picture becomes a lasting avatar address, and the helper messages are removed', async (t) => {
  const messages = new Map();
  let looks = 0;
  let next = 1;
  const server = http.createServer(async (req, res) => {
    for await (const _ of req);
    const id = req.url.match(/messages\/(\d+)/)?.[1];
    if (req.method === 'POST') {
      const m = { id: String(next++), attachments: [{ url: 'https://cdn/x.png' }], author: { avatar: null } };
      messages.set(m.id, m);
      return res.end(JSON.stringify(m));
    }
    if (req.method === 'DELETE') return messages.delete(id), res.writeHead(204).end();
    res.end(JSON.stringify({ author: { avatar: ++looks > 1 ? 'abc123' : null } })); // Discord needs a moment
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/webhooks/42/token`;
  const png = fs.readFileSync(new URL('../src/art/host.png', import.meta.url));
  assert.equal(await uploadAvatar(url, png, { wait: 5 }), 'https://cdn.discordapp.com/avatars/42/abc123.png?size=256');
  assert.equal(messages.size, 0);
  assert.equal(await uploadAvatar('http://127.0.0.1:1/webhooks/42/token', png, { wait: 5 }), null);
  assert.equal(imageType(png), 'png');
  assert.equal(imageType(Buffer.from('<svg xmlns=')), undefined);
});
