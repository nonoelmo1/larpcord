// End-to-end encryption for exactly two parties.
//
// The invite carries the host's public key plus a one-time secret. The joiner
// answers through a "lobby" that only invite holders can read. From then on both
// sides use keys derived from X25519(host, joiner), so an old invite lying around
// in some chat history opens nothing once the pairing is done.
import crypto from 'node:crypto';

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const unb64 = (str) => Buffer.from(str, 'base64url');
const derive = (ikm, info, len = 32) => Buffer.from(crypto.hkdfSync('sha256', ikm, 'larpcord-v1', info, len));

export function newKeys() {
  const jwk = crypto.generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' });
  return { pub: jwk.x, priv: jwk.d };
}

export const newSecret = () => b64(crypto.randomBytes(24));

function sharedSecret(keys, peerPub) {
  const privateKey = crypto.createPrivateKey({
    key: { kty: 'OKP', crv: 'X25519', x: keys.pub, d: keys.priv },
    format: 'jwk',
  });
  const publicKey = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: peerPub }, format: 'jwk' });
  return crypto.diffieHellman({ privateKey, publicKey });
}

export function lobby(secret) {
  const ikm = unb64(secret);
  return { topic: 'larp-' + derive(ikm, 'lobby-topic', 18).toString('hex'), key: derive(ikm, 'lobby-key') };
}

const EMOJI = [...'🦀🐙🦑🐸🦆🦉🐌🦔🦕🐳🌵🍄🌮🍕🥨🧀🍩🥑🌶🥕🚀🛸⚓🎈🎲🎸🎺🪩🧲🔮🧦🎩'];

export function room(keys, peerPub, secret, role) {
  const ikm = Buffer.concat([sharedSecret(keys, peerPub), unb64(secret)]);
  const host = derive(ikm, 'key-from-host');
  const guest = derive(ikm, 'key-from-guest');
  return {
    topic: 'larp-' + derive(ikm, 'room-topic', 18).toString('hex'),
    sendKey: role === 'host' ? host : guest,
    recvKey: role === 'host' ? guest : host,
    // Same four emoji on both ends = nobody is sitting in the middle.
    handshake: [...derive(ikm, 'emoji', 4)].map((b) => EMOJI[b % EMOJI.length]).join(' '),
  };
}

export function seal(key, topic, payload) {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  c.setAAD(Buffer.from(topic));
  const body = Buffer.concat([c.update(JSON.stringify(payload), 'utf8'), c.final()]);
  return b64(Buffer.concat([nonce, body, c.getAuthTag()]));
}

/** Returns the payload, or null for anything not sealed with this key. */
export function open(key, topic, sealed) {
  try {
    const raw = unb64(String(sealed).trim());
    if (raw.length < 29) return null;
    const d = crypto.createDecipheriv('chacha20-poly1305', key, raw.subarray(0, 12), { authTagLength: 16 });
    d.setAAD(Buffer.from(topic));
    d.setAuthTag(raw.subarray(-16));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(12, -16)), d.final()]).toString('utf8'));
  } catch {
    return null;
  }
}

export function encodeInvite({ pub, secret, name, relay, lang }) {
  return 'larp1_' + b64(JSON.stringify([pub, secret, name, relay, lang]));
}

export function decodeInvite(code) {
  try {
    const match = String(code).trim().match(/^larp1_([\w-]+)$/);
    const [pub, secret, name, relay, lang] = JSON.parse(unb64(match[1]).toString('utf8'));
    if (unb64(pub).length !== 32 || unb64(secret).length !== 24) throw new Error();
    const url = new URL(relay);
    const local = ['localhost', '127.0.0.1', 'host.docker.internal'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error();
    return { pub, secret, name: String(name).slice(0, 40), relay: url.origin, lang: /^[a-z]{2}$/.test(lang) ? lang : 'en' };
  } catch {
    throw new Error('That invite code is broken. Copy the whole thing, it starts with larp1_ and is one long word.');
  }
}
