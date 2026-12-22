import test from 'node:test';
import assert from 'node:assert/strict';
import { newKeys, newSecret, lobby, room, seal, open, encodeInvite, decodeInvite } from '../src/crypto.js';

const a = newKeys();
const b = newKeys();
const secret = newSecret();

test('both sides end up in the same room with matching keys', () => {
  const host = room(a, b.pub, secret, 'host');
  const guest = room(b, a.pub, secret, 'guest');
  assert.equal(host.topic, guest.topic);
  assert.equal(host.handshake, guest.handshake);
  assert.deepEqual(open(guest.recvKey, guest.topic, seal(host.sendKey, host.topic, { hi: 1 })), { hi: 1 });
  assert.deepEqual(open(host.recvKey, host.topic, seal(guest.sendKey, guest.topic, { yo: 2 })), { yo: 2 });
});

test('you cannot read or fake a message with the wrong key, topic or a flipped bit', () => {
  const host = room(a, b.pub, secret, 'host');
  const guest = room(b, a.pub, secret, 'guest');
  const sealed = seal(host.sendKey, host.topic, { hi: 1 });
  assert.equal(open(host.recvKey, host.topic, sealed), null, 'own echo does not look like a peer message');
  assert.equal(open(guest.recvKey, 'other-topic', sealed), null);
  const raw = Buffer.from(sealed, 'base64url');
  raw[15] ^= 1;
  assert.equal(open(guest.recvKey, guest.topic, raw.toString('base64url')), null);
  assert.equal(open(guest.recvKey, guest.topic, 'garbage'), null);
});

test('knowing the invite is not enough to get into the room', () => {
  const real = room(a, b.pub, secret, 'host');
  const thief = room(newKeys(), a.pub, secret, 'guest');
  assert.notEqual(real.topic, thief.topic);
  assert.equal(open(thief.recvKey, real.topic, seal(real.sendKey, real.topic, { x: 1 })), null);
  assert.notEqual(lobby(secret).topic, real.topic);
});

test('invites survive the trip and broken ones are refused', () => {
  const inv = { pub: a.pub, secret, name: 'Ada', relay: 'https://ntfy.sh', lang: 'de' };
  assert.deepEqual(decodeInvite(encodeInvite(inv)), inv);
  assert.match(encodeInvite(inv), /^larp1_[\w-]+$/);
  for (const bad of ['', 'larp1_', 'larp1_abc', encodeInvite(inv).slice(0, -9), encodeInvite({ ...inv, relay: 'http://evil.example' }), encodeInvite({ ...inv, relay: 'file:///etc/passwd' })]) {
    assert.throws(() => decodeInvite(bad), /invite code is broken/);
  }
});
