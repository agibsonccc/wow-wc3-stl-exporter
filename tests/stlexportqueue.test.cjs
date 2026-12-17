const assert = require('node:assert/strict');
const test = require('node:test');
const StlExportQueue = require('../dist/cjs/utils/mdlx/stlexportqueue').default;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });

  return { promise, reject, resolve };
}

async function nextTurn() {
  await new Promise((resolve) => setImmediate(resolve));
}

test('STL jobs execute sequentially and release completed payloads', async () => {
  const gates = [deferred(), deferred(), deferred()];
  const started = [];
  const queue = new StlExportQueue(async (job) => {
    started.push(job.payload);
    await gates[job.payload - 1].promise;
    queue.setStatus(job, `Saved ${job.payload}`);
  });
  const jobs = [
    queue.enqueue(1, 'one', 'settings'),
    queue.enqueue(2, 'two', 'settings'),
    queue.enqueue(3, 'three', 'settings'),
  ];

  await nextTurn();
  assert.deepEqual(started, [1]);
  assert.deepEqual(jobs.map((job) => job.state), ['processing', 'queued', 'queued']);

  gates[0].resolve();
  await nextTurn();
  assert.deepEqual(started, [1, 2]);
  assert.equal(jobs[0].payload, null);

  gates[1].resolve();
  await nextTurn();
  assert.deepEqual(started, [1, 2, 3]);

  gates[2].resolve();
  await queue.whenIdle();
  assert.deepEqual(jobs.map((job) => job.state), ['completed', 'completed', 'completed']);
  assert.deepEqual(jobs.map((job) => job.payload), [null, null, null]);
});

test('a failed STL job does not block later queued models', async () => {
  const failures = [];
  const completed = [];
  const queue = new StlExportQueue(async (job) => {
    if (job.payload === 'bad') {
      throw new Error('broken model');
    }

    completed.push(job.payload);
  }, () => {}, (job, error) => failures.push([job.label, error.message]));
  const first = queue.enqueue('bad', 'first', 'settings');
  const second = queue.enqueue('good', 'second', 'settings');

  await queue.whenIdle();

  assert.equal(first.state, 'failed');
  assert.equal(second.state, 'completed');
  assert.deepEqual(completed, ['good']);
  assert.deepEqual(failures, [['first', 'broken model']]);
});

test('waiting jobs can be removed without disturbing the active export', async () => {
  const gate = deferred();
  const started = [];
  const queue = new StlExportQueue(async (job) => {
    started.push(job.label);
    await gate.promise;
  });
  const active = queue.enqueue(1, 'active', 'settings');
  const waiting = queue.enqueue(2, 'waiting', 'settings');

  await nextTurn();
  assert.equal(queue.remove(active.id), false);
  assert.equal(queue.remove(waiting.id), true);
  assert.deepEqual(queue.jobs.map((job) => job.label), ['active']);

  gate.resolve();
  await queue.whenIdle();
  assert.deepEqual(started, ['active']);
});

test('cancelling a stalled active job allows the next model to run', async () => {
  const gate = deferred();
  const started = [];
  const queue = new StlExportQueue(async (job) => {
    started.push(job.label);

    if (job.label === 'stalled') {
      await gate.promise;
    }
  });
  const stalled = queue.enqueue(1, 'stalled', 'settings');
  const next = queue.enqueue(2, 'next', 'settings');

  await nextTurn();
  assert.equal(queue.requestCancel(stalled.id), true);
  assert.equal(stalled.cancelRequested, true);
  assert.equal(stalled.status, 'Cancelling…');
  gate.reject(new Error('Cancelled by user'));
  await queue.whenIdle();

  assert.equal(stalled.state, 'failed');
  assert.equal(next.state, 'completed');
  assert.deepEqual(started, ['stalled', 'next']);
});

test('completed output metadata survives payload release for manual download', async () => {
  const queue = new StlExportQueue(async (job) => {
    job.outputName = 'model.stl';
    job.outputUrl = 'blob:test-output';
  });
  const job = queue.enqueue({ large: true }, 'model', 'settings');

  await queue.whenIdle();

  assert.equal(job.payload, null);
  assert.equal(job.outputName, 'model.stl');
  assert.equal(job.outputUrl, 'blob:test-output');
});
