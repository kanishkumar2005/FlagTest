'use strict';

function createJobQueue(engine, onError) {
  const pending = [];
  let active = null;
  let drainPromise;
  let stopping = false;

  function schedule() {
    if (drainPromise || stopping || !pending.length) return;
    drainPromise = new Promise(resolve => setImmediate(resolve)).then(drain).finally(() => {
      drainPromise = undefined;
      schedule();
    });
  }

  async function drain() {
    while (!stopping && pending.length) {
      const id = pending.shift();
      try {
        const job = engine.getJobStatus(id);
        if (job.status !== 'queued') continue;
        active = job;
        await engine.runJob(id);
      } catch (error) {
        onError(id, error);
      } finally {
        active = null;
      }
    }
  }

  return {
    enqueue(id) {
      pending.push(id);
      schedule();
    },
    isActiveIn: environmentId => active?.environmentId === environmentId,
    async stop() {
      stopping = true;
      if (active) engine.cancelJob(active.jobId);
      await drainPromise;
    },
  };
}

module.exports = {createJobQueue};
