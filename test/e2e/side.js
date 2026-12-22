// One computer's worth of larpcord for the end-to-end test: a real daemon with a
// real Claude as its brain. Only the waiting is shortened.
import { Store } from '../../src/store.js';
import { Daemon } from '../../src/daemon.js';

const stop = new AbortController();
process.on('SIGTERM', () => stop.abort());
await new Daemon(new Store(process.argv[2]), {
  activity: () => (process.env.TALK ? 0 : Date.now()),
  pace: 0.1,
  rules: { episodeTurns: 5, paperHour: 99, startEveryMinutes: 9999 },
}).run(stop.signal);
process.exit(0);
