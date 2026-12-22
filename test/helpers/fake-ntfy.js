// Just enough ntfy to test against: publish, stream with ?since=, attachments.
import http from 'node:http';

export async function fakeNtfy() {
  const topics = new Map();
  const files = new Map();
  const listeners = new Set();
  const stats = { published: 0, inline: 0, attached: 0, bodies: [], failNext: 0, dropNext: 0 };
  let seq = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const [, topic, tail] = url.pathname.split('/');
    if (topic === 'file') {
      if (!files.has(tail)) return res.writeHead(404).end();
      return res.end(files.get(tail));
    }
    if (req.method === 'PUT') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      if (stats.failNext > 0) {
        stats.failNext--;
        return res.writeHead(429, { 'retry-after': '1' }).end('{}');
      }
      const body = Buffer.concat(chunks).toString();
      const id = `m${String(++seq).padStart(6, '0')}`;
      const event = { id, event: 'message', topic, message: body };
      stats.published++;
      stats.bodies.push(body);
      if (req.headers.filename) {
        stats.attached++;
        files.set(id, body);
        event.message = 'You received a file';
        event.attachment = { url: `${base}/file/${id}` };
      } else if (body.length > 4096) return res.writeHead(413).end();
      else stats.inline++;
      if (stats.dropNext > 0) stats.dropNext--;
      else {
        if (!topics.has(topic)) topics.set(topic, []);
        topics.get(topic).push(event);
        for (const l of listeners) if (l.topic === topic) l.res.write(JSON.stringify(event) + '\n');
      }
      return res.end(JSON.stringify(event));
    }
    if (tail === 'json') {
      res.write(JSON.stringify({ event: 'open' }) + '\n');
      const since = url.searchParams.get('since');
      const all = topics.get(topic) || [];
      const at = all.findIndex((e) => e.id === since);
      for (const e of all.slice(at + 1)) res.write(JSON.stringify(e) + '\n');
      const l = { topic, res };
      listeners.add(l);
      req.on('close', () => listeners.delete(l));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    topics,
    files,
    stats,
    kick: () => listeners.forEach((l) => l.res.destroy()),
    forget: () => (topics.clear(), files.clear()),
    close: () => (server.closeAllConnections(), new Promise((r) => server.close(r))),
  };
}
