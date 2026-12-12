import test from 'node:test';
import assert from 'node:assert/strict';
import { WorldWorkerPool } from '../js/world-pool.js';

function startPool(t) {
  const original = globalThis.Worker;
  const jobs = [];
  globalThis.Worker = class {
    postMessage(job) {
      if (job.type !== 'init') jobs.push(job);
    }
    terminate() {}
  };
  const pool = new WorldWorkerPool({}, 1);
  const worker = pool.workers[0];
  t.after(() => {
    pool.dispose();
    if (original === undefined) delete globalThis.Worker;
    else globalThis.Worker = original;
  });
  const deliver = data => worker.onmessage({ data });
  deliver({ type: 'ready' });
  return { pool, worker, jobs, deliver };
}

test('mesh work starts before a generation backlog drains', t => {
  const { pool, jobs, deliver } = startPool(t);
  for (let x = 0; x < 8; x++) pool.requestGen(x, 0, x);
  pool.requestMesh({ cx: -1, cz: 0, seq: 1 }, []);
  pool.requestMesh({ cx: -2, cz: 0, seq: 2 }, []);
  deliver(jobs[0]);
  deliver(jobs[1]);
  assert.deepEqual(jobs.map(j => j.type), ['gen', 'gen', 'mesh', 'gen']);
});

test('completed terrain stays reserved until the main thread consumes it', t => {
  const { pool, jobs, deliver } = startPool(t);
  pool.requestGen(3, 0, 3);
  deliver(jobs[0]);
  pool.requestGen(3, 0, 3);
  assert.equal(jobs.length, 1);
  assert.equal(pool.genResults.length, 1);
  pool.genPending.delete(pool.genResults.shift().ckey);
  pool.requestGen(3, 0, 3);
  assert.equal(jobs.length, 2);
});

test('movement cancels only queued terrain outside the new radius', t => {
  const { pool } = startPool(t);
  for (let x = 0; x < 6; x++) pool.requestGen(x, 0, x);
  pool.cancelGenOutside(x => x >= 4);
  assert.deepEqual([...pool.genPending], [0, 1, 4, 5]);
});

test('a worker crash releases jobs and signals fallback', t => {
  const { pool, worker } = startPool(t);
  let lost;
  pool.onFail = keys => { lost = keys; };
  pool.requestGen(1, 0, 1);
  worker.onerror({ message: 'simulated failure' });
  assert.deepEqual(lost, [1]);
  assert.equal(pool.genPending.size, 0);
  assert.equal(pool.requestGen(1, 0, 1), false);
});
