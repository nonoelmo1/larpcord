// The mailman. Speaks the ntfy protocol (https://ntfy.sh or any self-hosted ntfy).
// It only ever carries sealed blobs and has no idea what is in them.
//
// ntfy forgets messages after 12 hours and attachments after 3. That is fine:
// the daemon numbers its messages and re-sends whatever the other side missed.
const INLINE_LIMIT = 3900; // ntfy caps message bodies at 4096 bytes
const MAX_BLOB = 2_000_000;

export class RelayError extends Error {
  constructor(message, retryAfter = 30) {
    super(message);
    this.retryAfter = retryAfter;
  }
}

export class Relay {
  constructor(base) {
    this.base = base.replace(/\/+$/, '');
  }

  async publish(topic, blob) {
    if (blob.length > MAX_BLOB) throw new RelayError('message too large for the relay');
    const big = blob.length > INLINE_LIMIT;
    let res;
    try {
      res = await fetch(`${this.base}/${topic}`, {
        method: 'PUT',
        body: big ? Buffer.from(blob) : blob,
        headers: big ? { Filename: 'larp.txt' } : {},
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      throw new RelayError(`relay unreachable (${err.cause?.code || err.name})`);
    }
    if (!res.ok) {
      const wait = Number(res.headers.get('retry-after')) || (res.status === 429 ? 300 : 30);
      throw new RelayError(`relay said ${res.status}`, wait);
    }
    await res.arrayBuffer();
  }

  /** Streams messages until the signal aborts, reconnecting forever. */
  async subscribe(topic, { since, onMessage, onStatus = () => {}, signal }) {
    let backoff = 1000;
    while (!signal.aborted) {
      const conn = new AbortController();
      const stop = () => conn.abort();
      signal.addEventListener('abort', stop, { once: true });
      let watchdog;
      const pet = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(stop, 150_000); // ntfy sends keepalives every 45s
      };
      try {
        pet();
        const res = await fetch(`${this.base}/${topic}/json?since=${since() || 'all'}`, { signal: conn.signal });
        if (!res.ok) throw new Error(`relay said ${res.status}`);
        onStatus(true);
        let buffer = '';
        const decoder = new TextDecoder();
        for await (const chunk of res.body) {
          pet();
          backoff = 1000;
          buffer += decoder.decode(chunk, { stream: true });
          let nl;
          while ((nl = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            const event = parse(line);
            if (event?.event === 'message') await onMessage(event.id, await this.#blob(event));
          }
          if (buffer.length > 100_000) throw new Error('relay is babbling');
        }
      } catch {
        // fall through to reconnect
      } finally {
        clearTimeout(watchdog);
        signal.removeEventListener('abort', stop);
      }
      if (signal.aborted) return;
      onStatus(false);
      await new Promise((r) => {
        const t = setTimeout(r, backoff);
        signal.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
      });
      backoff = Math.min(backoff * 2, 60_000);
    }
  }

  /** Returns the sealed text, or null if it was an attachment that is gone. */
  async #blob(event) {
    const url = event.attachment?.url;
    if (!url) return event.message ?? '';
    // Never let a message point us at some other server.
    if (new URL(url).origin !== new URL(this.base).origin) return null;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: 'error' });
      if (!res.ok || Number(res.headers.get('content-length')) > MAX_BLOB) return null;
      const text = await res.text();
      return text.length > MAX_BLOB ? null : text;
    } catch {
      return null;
    }
  }
}

function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}
