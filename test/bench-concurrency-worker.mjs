// Isolated crash and race targets. Only the parent creates and removes
// the workspace. An interrupted transaction dies inside the real lock.
import { once } from 'node:events';
import { Store } from '../src/store.mjs';
import { Runtime } from '../src/runtime.mjs';
import { Controller } from '../integrations/common.mjs';
import { controllerConfig, testClock } from './product-harness.mjs';

const [{ directory, key, action, index }] = await once(process, 'message');
const store = new Store(directory),
  { now } = testClock();
process.env.HURRY_UP_CONFIG_HOME = directory;
if (action === 'hold') {
  store.transaction(key, value => {
    process.send({ held: true, value });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
    throw new Error('owner was not interrupted');
  });
}
const start = once(process, 'message');
process.send('ready');
await start;
function race() {
  const runtime = new Runtime({ store, now });
  switch (action) {
    case 'increment':
      for (let i = 0; i < 20; i++) store.transaction(key, value => ({ value: [...(value ?? []), index * 20 + i] }));
      return 'written';
    case 'prepare':
      try {
        return runtime.prepare(key, 'HURRY UP ' + (index + 1) + 'm', { capabilities: { steer: true } }).runId;
      } catch (error) {
        if (error.code !== 'root-conflict') throw error;
        return 'conflict';
      }
    case 'replay': {
      const result = runtime.event(key, { agent: key.agent, id: 'once', type: 'boundary', work: 'task' });
      if (result.error) throw new Error(result.error);
      return result.duplicate;
    }
    case 'attach': {
      const c = new Controller(controllerConfig(directory, 'opencode', { installationId: 'race' }), { now });
      c.t3Found = null;
      try {
        return c.attach(c.require('parent-' + index), 'kid').runId;
      } catch (error) {
        if (error.code !== 'binding') throw error;
        return 'conflict';
      }
    }
    default:
      throw new Error('Unknown race');
  }
}
process.send(race());
process.disconnect();
