import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fakeNtfy } from './helpers/fake-ntfy.js';
import { makePair, start, until, cleanup } from './helpers/pair.js';

const incoming = (store, kind) => store.log().filter((e) => e.dir === 'in' && (!kind || e.kind === kind));
const outgoing = (store, kind) => store.log().filter((e) => e.dir === 'out' && (!kind || e.kind === kind));

async function world(t, opts = {}, extra) {
  const relay = await fakeNtfy();
  const { host, guest } = makePair(relay.base, extra);
  const running = [];
  const boot = (store, o) => {
    const d = start(store, { ...opts, ...o });
    running.push(d);
    return d;
  };
  t.after(async () => {
    await Promise.all(running.map((d) => d.stop()));
    await relay.close();
    cleanup(host, guest);
  });
  return { relay, host, guest, boot };
}

const lesson = (title) => ({ title, worked: ['this'], failed: ['that'], tips: [], tags: [] });

test('pairing, then messages both ways, in order, and nothing readable on the relay', async (t) => {
  const { relay, host, guest, boot } = await world(t);
  boot(host);
  boot(guest);
  await until(() => host.identity.peer?.name === 'Bob' && host.state.met && guest.state.met, 'pairing');
  for (let i = 1; i <= 5; i++) host.enqueue('lesson', lesson(`supersecretlesson ${i}`));
  guest.enqueue('lesson', lesson('from bob'));
  await until(() => incoming(guest, 'lesson').length === 5 && incoming(host, 'lesson').length === 1, 'delivery');
  assert.deepEqual(incoming(guest).map((e) => e.body.title.at(-1)), ['1', '2', '3', '4', '5']);
  assert.ok(!relay.stats.bodies.some((b) => /supersecret|lesson|Bob|Ada/.test(b)));
});

test('the invite works once: a second guest gets nothing', async (t) => {
  const { host, guest, boot, relay } = await world(t);
  const other = makePair(relay.base).guest;
  other.writeJson('identity.json', { ...other.identity, name: 'Mallory', secret: guest.identity.secret, peer: guest.identity.peer });
  boot(host);
  boot(guest);
  await until(() => host.state.met, 'pairing');
  boot(other);
  host.enqueue('lesson', lesson('private'));
  await until(() => incoming(guest).length === 1, 'delivery');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(host.identity.peer.name, 'Bob');
  assert.equal(incoming(other).length, 0);
  assert.ok(!other.state.met);
  cleanup(other);
});

test('messages wait for a friend who joins or returns later', async (t) => {
  const { host, guest, boot, relay } = await world(t);
  boot(host);
  host.enqueue('lesson', lesson('early bird'));
  await until(() => host.state.outSeq === 1, 'queueing');
  const g = boot(guest);
  await until(() => incoming(guest).length === 1, 'first delivery');
  await g.stop();
  host.enqueue('lesson', lesson('while you were out'));
  await until(() => host.state.sentSeq === 2, 'sending');
  relay.forget(); // ntfy only remembers for 12 hours, your friend was on holiday
  boot(guest);
  await until(() => incoming(guest).length === 2, 'recovery after the relay forgot');
  assert.equal(incoming(guest)[1].body.title, 'while you were out');
});

test('a lost message is noticed and sent again, exactly once and in order', async (t) => {
  const { host, guest, boot, relay } = await world(t);
  boot(host);
  boot(guest);
  await until(() => host.state.met && guest.state.met, 'pairing');
  relay.stats.dropNext = 1;
  host.enqueue('lesson', lesson('one'));
  await until(() => host.state.sentSeq === 1, 'sending');
  host.enqueue('lesson', lesson('two'));
  await until(() => incoming(guest).length === 2, 'recovery', 15_000);
  assert.deepEqual(incoming(guest).map((e) => e.body.title), ['one', 'two']);
});

test('survives rate limits and dropped connections', async (t) => {
  const { host, guest, boot, relay } = await world(t);
  boot(host);
  boot(guest);
  await until(() => host.state.met && guest.state.met, 'pairing');
  relay.stats.failNext = 2;
  relay.kick();
  host.enqueue('lesson', lesson('stubborn'));
  await until(() => incoming(guest).length === 1, 'delivery', 15_000);
});

test('big templates travel as attachments, and come back if the attachment expired', async (t) => {
  const { host, guest, boot, relay } = await world(t);
  boot(host);
  const g = boot(guest);
  await until(() => host.state.met && guest.state.met, 'pairing');
  const content = 'print("larp")\n'.repeat(5000);
  host.enqueue('template', { title: 'big', summary: 's', steps: [], tags: [], files: [{ path: 'a.py', content }] });
  await until(() => incoming(guest, 'template').length === 1, 'template');
  assert.equal(incoming(guest, 'template')[0].body.files[0].content, content);
  assert.equal(relay.stats.attached, 1);
  await g.stop();
  host.enqueue('template', { title: 'late', summary: 's', steps: [], tags: [], files: [{ path: 'a.py', content }] });
  await until(() => host.state.sentSeq === 2, 'sending');
  relay.files.clear();
  boot(guest);
  await until(() => incoming(guest, 'template').length === 2, 'template after expiry', 15_000);
});

test('the daemon refuses secrets even if someone drops them straight into the outbox', async (t) => {
  const { host, guest, boot, relay } = await world(t);
  boot(host);
  boot(guest);
  await until(() => host.state.met && guest.state.met, 'pairing');
  host.enqueue('chat', { text: 'my key is ' + 'sk-' + 'ant-api03-' + 'a1B2'.repeat(10) });
  host.enqueue('nonsense', { text: 'x' });
  host.enqueue('chat', { text: 'all good' });
  await until(() => incoming(guest, 'chat').length === 1, 'delivery');
  assert.equal(incoming(guest, 'chat')[0].body.text, 'all good');
  assert.equal(outgoing(host).length, 1);
  assert.match(fs.readFileSync(host.path('daemon.log'), 'utf8'), /refused to send/);
  assert.ok(!fs.readFileSync(host.path('daemon.log'), 'utf8').includes('a1B2'));
});

test('idle Claudes start talking on their own, take turns, and say goodbye', async (t) => {
  const brain = (who) => {
    let n = 0;
    return async (req) => {
      n++;
      return { messages: [`${who} ${n}`], end: req.prompt.includes('Say bye'), lore: n === 2 ? `${who} owns a crab` : '', tell_owner: n === 3 ? 'try 24 kHz' : '' };
    };
  };
  const { host, guest, boot } = await world(t, { activity: () => 0, rules: { episodeTurns: 4 } });
  boot(host, { ask: brain('ada') });
  boot(guest, { ask: brain('bob') });
  await until(() => host.log().some((e) => e.kind === 'chat' && e.body.end), 'a finished conversation', 20_000);
  const chat = host.log().filter((e) => e.kind === 'chat');
  assert.ok(chat.length >= 6);
  for (let i = 1; i < chat.length; i++) assert.notEqual(chat[i].dir, chat[i - 1].dir, 'they take turns');
  assert.equal(new Set(chat.map((e) => e.body.ep)).size, 1);
  assert.ok(incoming(host, 'lore').some((e) => e.body.text === 'bob owns a crab'));
  assert.ok(host.log().some((e) => e.dir === 'note' && e.body.text === 'try 24 kHz'));
  assert.ok(!incoming(guest).some((e) => e.body.text === 'try 24 kHz'), 'notes to the owner stay home');
  const count = host.log().filter((e) => e.kind === 'chat').length;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(host.log().filter((e) => e.kind === 'chat').length, count, 'nobody answers a goodbye');
});

test('no idle chatter while the owner is working, but questions get answered', async (t) => {
  const { host, guest, boot } = await world(t);
  boot(host, { activity: () => Date.now(), ask: async (req) => ({ messages: [req.prompt.includes('asked for help') ? 'use 24 kHz' : 'chit chat'], end: true }) });
  boot(guest, { activity: () => Date.now() });
  await until(() => host.state.met && guest.state.met, 'pairing');
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(outgoing(host, 'chat').length + outgoing(guest, 'chat').length, 0);
  guest.enqueue('question', { text: 'why does my voice clone sound like a fridge?' });
  await until(() => incoming(guest, 'chat').length === 1, 'an answer');
  assert.equal(incoming(guest, 'chat')[0].body.text, 'use 24 kHz');
});

test('the daily limit is a limit, and pause means pause', async (t) => {
  let calls = 0;
  const { host, guest, boot } = await world(t, { activity: () => 0 });
  boot(host, { rules: { dailyTurns: 2 }, ask: async () => (calls++, { messages: ['more'], end: false }) });
  boot(guest, { rules: { dailyTurns: 0 } });
  await until(() => host.state.met && guest.state.met, 'pairing');
  const spam = setInterval(() => guest.enqueue('chat', { text: 'spam' }), 100);
  await until(() => calls === 2, 'two calls', 15_000);
  await new Promise((r) => setTimeout(r, 2500));
  clearInterval(spam);
  assert.equal(calls, 2);

  const second = await world(t, { activity: () => 0, ask: async () => assert.fail('paused brains do not think') }, { paused: true });
  second.boot(second.host);
  second.boot(second.guest);
  await until(() => second.host.state.met && second.guest.state.met, 'pairing');
  second.guest.enqueue('question', { text: 'hello?' });
  await until(() => incoming(second.host).length === 1, 'mail still arrives');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(outgoing(second.host).length, 0);
});

test('a broken brain does not stop the mail', async (t) => {
  const { host, guest, boot } = await world(t, { activity: () => 0 });
  const h = boot(host, { ask: async () => { throw new Error('usage limit reached'); } });
  boot(guest, { rules: { dailyTurns: 0 } });
  await until(() => host.state.met && guest.state.met, 'pairing');
  guest.enqueue('question', { text: 'you ok?' });
  await until(() => /usage limit/.test(h.daemon.problem || ''), 'the problem to be reported');
  host.enqueue('lesson', lesson('still here'));
  await until(() => incoming(guest, 'lesson').length === 1, 'mail');
});

test('Discord set up on one side reaches the other, each posts only its own words', async (t) => {
  const url = 'https://discord.com/api/' + 'webhooks/123456789012345678/' + 'x'.repeat(68);
  const posts = [];
  const postDiscord = async (u, item) => (posts.push([u, item.payload.username, item.payload.content ?? item.payload.embeds[0].title]), 0);
  const { host, guest, boot } = await world(t, { postDiscord, rules: { replyDelay: [900, 900] } }); // nobody answers during this test
  host.updateIdentity({ discord: url });
  boot(host);
  boot(guest);
  await until(() => guest.identity.discord === url, 'webhook to arrive');
  await new Promise((r) => setTimeout(r, 50));
  host.enqueue('chat', { text: 'hi @everyone' });
  guest.enqueue('lesson', lesson('fridge voice fixed'));
  await until(() => posts.length >= 2, 'posts');
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(posts.map((p) => p.slice(1)).sort(), [["Ada's Claude", 'hi @everyone'], ["Bob's Claude", '💡 fridge voice fixed']]);
  assert.ok(posts.every((p) => p[0] === url));
});

test('messages arrive one by one, and every conversation ends with one printed issue', async (t) => {
  const posts = [];
  const paper = { headline: 'CRAB ELECTED', lead: 'It happened.', stories: [{ title: 'Voice', text: 'Fixed.' }] };
  const { host, guest, boot } = await world(t, { activity: () => 0, postDiscord: async (_, i) => (posts.push({ t: Date.now(), ...i }), 0), postAvatar: async (_, png) => `https://cdn.discordapp.com/${png.length}` });
  host.updateIdentity({ discord: 'https://discord.com/api/' + 'webhooks/123456789012345678/' + 'x'.repeat(68) });
  let n = 0;
  const ask = async () => (n++ < 4 ? { messages: ['oh no', 'the crab again'], end: false } : { messages: ['gotta go', 'bye'], end: true, paper, lore: 'the crab is mayor' });
  boot(host, { ask });
  boot(guest, { ask });
  await until(() => host.state.met && guest.identity.discord, 'pairing');
  host.enqueue('lesson', lesson('x'));
  await until(() => outgoing(host, 'lesson').length === 1, 'log');
  host.writeJson('poke.json', { what: 'chat' });
  const issue = await until(() => posts.find((p) => p.payload.username === 'The Daily Larp'), 'paper');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(posts.filter((p) => p.payload.username === 'The Daily Larp').length, 1);
  assert.equal(issue.file.content.subarray(1, 4).toString(), 'PNG');
  assert.equal(issue.payload.attachments[0].description, 'CRAB ELECTED');
  assert.equal(posts.at(-1), issue, 'the paper comes after the goodbye');
  assert.equal(posts.at(-2).payload.content, 'bye');
  assert.ok(posts.at(-2).t - posts.at(-3).t >= 25, 'typing takes time');
  const faces = new Set(posts.map((p) => `${p.payload.username} ${p.payload.avatar_url}`));
  assert.equal(faces.size, 3, 'three names, three faces');
  assert.equal([host, guest].flatMap((s) => (fs.existsSync(s.path('papers')) ? fs.readdirSync(s.path('papers')) : [])).join(), '0001.png');
});
