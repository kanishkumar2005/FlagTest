'use strict';

const assert = require('node:assert/strict');
const {mkdtemp, readFile, rm, stat} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {test} = require('node:test');
const {createOrchestrationEngine} = require('../engine/orchestrator');
const {runTest} = require('../engine/interpreter');

const target = 'http://app.test';
const original = {origin: 'http://flagsmith.test', environmentId: 1, environmentUuid: 'env-1',
  flags: [{featureId: 5, enabled: false, value: {type: 'string', value: 'original'}}]};

function config(changes = {}) {
  return {
    targetUrl: target, environmentId: 1, flags: {demo: [true, false]}, datasets: [{quantity: 1}],
    steps: [{action: 'navigate', url: '/'}], ...changes,
  };
}

async function fixture(t, dependencies = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'flagtest-engine-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const path = join(directory, 'recovery', 'environment-1.json');
  const calls = {apply: [], restore: 0, tests: 0, writable: 0};
  const state = {snapshot: structuredClone(original)};
  const flagsmith = {
    async checkConnection() { return {connected: true}; },
    async checkWritableEnvironment() { calls.writable += 1; },
    async captureSnapshot() { return structuredClone(state.snapshot); },
    async getFlags() { return [{name: 'demo', featureId: 5}]; },
    async applyCombination(environmentId, patches) {
      calls.apply.push(patches);
      const persisted = JSON.parse(await readFile(path, 'utf8'));
      assert.deepEqual(persisted.snapshot, original);
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal(environmentId, 1);
      for (const patch of patches) Object.assign(state.snapshot.flags[0], patch);
    },
    async restoreSnapshot(snapshot) {
      calls.restore += 1;
      state.snapshot = structuredClone(snapshot);
    },
  };
  const options = {
    trustedOrigins: [target], testingEnvironmentIds: [1], artifactDirectory: directory, flagsmith,
    createBrowser: () => ({async checkConnection() { return {connected: true}; }}),
    executeTest: async () => { calls.tests += 1; return {status: 'passed', steps: []}; },
    ...dependencies,
  };
  return {engine: createOrchestrationEngine(options), options, flagsmith, state, calls, path, directory};
}

const run = (engine, input = config()) => engine.runJob(engine.createJob(input).jobId);

test('rejects invalid jobs, unsafe origins, and unresolved placeholders before execution', async t => {
  const {engine, calls} = await fixture(t);
  assert.throws(() => engine.createJob(config({targetUrl: 'https://outside.test'})), {
    code: 'NAVIGATION_BLOCKED',
  });
  assert.throws(() => engine.createJob(config({probe: {url: 'http://other.test/flags'}})), {
    code: 'NAVIGATION_BLOCKED',
  });
  assert.throws(() => engine.createJob(config({environmentId: 2})), {code: 'ENVIRONMENT_NOT_ALLOWED'});
  assert.throws(() => engine.createJob(config({flags: {demo: [3]}})));
  assert.throws(() => engine.createJob(config({browser: {waitTimeoutMs: 0}})));
  assert.throws(() => engine.createJob(config({
    datasets: [{quantity: 1}, {}], steps: [{action: 'navigate', url: '/${quantity}'}],
  })), {code: 'INVALID_TEST'});
  assert.deepEqual(calls, {apply: [], restore: 0, tests: 0, writable: 0});
});

test('enforces the job and operator execution caps', async t => {
  const {engine} = await fixture(t, {maxExecutions: 3});
  const datasets = [{quantity: 1}, {quantity: 2}];
  assert.throws(() => engine.createJob(config({datasets, maxExecutions: 100})), /4 executions.*limit of 3/);
  assert.throws(() => engine.createJob(config({maxExecutions: 1})), /2 executions.*limit of 1/);
});

test('reports lifecycle, reuses identical flags across datasets, and restores the typed baseline', async t => {
  const {engine, calls, state, path} = await fixture(t);
  const job = engine.createJob(config({datasets: [{quantity: 1}, {quantity: 2}]}));
  assert.equal(job.status, 'queued');
  assert.deepEqual(job.progress, {completed: 0, total: 4});
  const report = await engine.runJob(job.jobId);
  assert.equal(report.status, 'completed');
  assert.ok(Date.parse(report.startedAt) <= Date.parse(report.completedAt));
  assert.equal(report.executionCount, 4);
  assert.deepEqual(report.counts, {passed: 4, failed: 0, error: 0});
  assert.deepEqual(report.progress, {completed: 4, total: 4});
  assert.equal(report.propagation.status, 'unverified');
  assert.equal(report.results[0].propagation.status, 'unverified');
  assert.deepEqual(report.results[1].dataset, {quantity: 2});
  assert.deepEqual(calls.apply, [[{featureId: 5, enabled: true}], [{featureId: 5, enabled: false}]]);
  assert.equal(report.restoration.status, 'restored');
  assert.deepEqual(state.snapshot, original);
  await assert.rejects(readFile(path), {code: 'ENOENT'});
  report.results.pop();
  assert.equal(engine.getJobResults(job.jobId).results.length, 4);
});

test('resets unspecified fields to the original values when switching to a Boolean candidate', async t => {
  const {engine, calls, state} = await fixture(t);
  const report = await run(engine, config({flags: {demo: [{value: null}, true]}}));
  assert.equal(report.status, 'completed');
  assert.deepEqual(calls.apply, [
    [{featureId: 5, value: null}],
    [{featureId: 5, enabled: true, value: {type: 'string', value: 'original'}}],
  ]);
  assert.deepEqual(state.snapshot, original);
});

test('rejects concurrent jobs on the same environment while the lock is held', async t => {
  const {engine, flagsmith, calls} = await fixture(t);
  const apply = flagsmith.applyCombination;
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  flagsmith.applyCombination = async (...args) => {
    entered.resolve();
    await gate.promise;
    return apply(...args);
  };
  const first = run(engine);
  await entered.promise;
  try {
    const second = await run(engine);
    assert.equal(second.status, 'failed');
    assert.equal(second.error.code, 'ENVIRONMENT_BUSY');
    assert.equal(second.progress.completed, 0);
  } finally {
    gate.resolve();
    assert.equal((await first).restoration.status, 'restored');
  }
  assert.equal(calls.restore, 1);
});

test('cancels queued jobs and lets an active browser execution finish before restoring', async t => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let closed = 0;
  const {engine, calls, state} = await fixture(t, {
    executeTest: runTest,
    createBrowser: () => ({
      async checkConnection() { return {connected: true}; },
      async withSession(_, callback) {
        try {
          await callback({async navigate() { entered.resolve(); await gate.promise; }});
        } finally {
          closed += 1;
        }
      },
    }),
  });
  const queued = engine.createJob(config());
  assert.equal(engine.cancelJob(queued.jobId).status, 'cancelled');
  await assert.rejects(engine.runJob(queued.jobId), {code: 'JOB_NOT_QUEUED'});
  const job = engine.createJob(config());
  const running = engine.runJob(job.jobId);
  await entered.promise;
  assert.equal(engine.cancelJob(job.jobId).status, 'running');
  assert.equal(engine.getJobStatus(job.jobId).cancellationRequested, true);
  gate.resolve();
  const report = await running;
  assert.equal(report.status, 'cancelled');
  assert.equal(report.progress.completed, 1);
  assert.equal(report.restoration.status, 'restored');
  assert.equal(closed, 1);
  assert.equal(calls.apply.length, 1);
  assert.deepEqual(state.snapshot, original);
});

test('fails closed on Selenium unavailability before flag writes', async t => {
  const {engine, calls} = await fixture(t, {createBrowser: () => ({
    async checkConnection() { throw new Error('a secret must stay out of the report'); },
  })});
  const report = await run(engine);
  assert.equal(report.status, 'failed');
  assert.equal(report.error.code, 'SELENIUM_UNAVAILABLE');
  assert.equal(report.restoration.status, 'not_needed');
  assert.doesNotMatch(JSON.stringify(report), /a secret/);
  assert.deepEqual(calls, {apply: [], restore: 0, tests: 0, writable: 0});
});

test('bounds propagation polling and restores after stale probe responses', async t => {
  let observed = 0;
  const {engine, calls, state} = await fixture(t, {
    async fetchProbe(url, options) {
      assert.equal(url, 'http://app.test/state');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      observed += 1;
      return Response.json({flags: {demo: false}});
    },
  });
  const report = await run(engine, config({probe: {
    url: '/state', flagsPath: ['flags'], timeoutMs: 30, intervalMs: 5,
  }}));
  assert.equal(report.status, 'failed');
  assert.equal(report.error.code, 'PROPAGATION_TIMEOUT');
  assert.equal(report.propagation.status, 'failed');
  assert.deepEqual(report.counts, {passed: 0, failed: 0, error: 1});
  assert.equal(observed > 0, true);
  assert.equal(calls.tests, 0);
  assert.equal(report.restoration.status, 'restored');
  assert.deepEqual(state.snapshot, original);
});

test('restores even when applying a combination throws after a partial write', async t => {
  const {engine, flagsmith, calls, state, path} = await fixture(t);
  const apply = flagsmith.applyCombination;
  flagsmith.applyCombination = async (...args) => {
    await apply(...args);
    throw new Error('a partial write may have occurred');
  };
  const report = await run(engine);
  assert.equal(report.status, 'failed');
  assert.equal(report.error.code, 'FLAG_APPLY_FAILED');
  assert.equal(report.restoration.status, 'restored');
  assert.equal(calls.restore, 1);
  assert.deepEqual(state.snapshot, original);
  await assert.rejects(readFile(path), {code: 'ENOENT'});
});

test('retains the snapshot after mismatched restoration, blocks a new engine, and supports recovery', async t => {
  const {engine, options, flagsmith, calls, state, path} = await fixture(t);
  const restore = flagsmith.restoreSnapshot;
  flagsmith.restoreSnapshot = async () => {};
  const first = await run(engine, config({flags: {demo: [true]}}));
  assert.equal(first.status, 'completed');
  assert.equal(first.restoration.status, 'failed');
  assert.equal(first.restoration.errorCode, 'RESTORE_FAILED');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).snapshot, original);
  const afterRestart = createOrchestrationEngine(options);
  const second = await run(afterRestart);
  assert.equal(second.error.code, 'RECOVERY_REQUIRED');
  assert.equal(calls.apply.length, 1);
  await assert.rejects(afterRestart.recoverEnvironment(1), {code: 'RESTORE_FAILED'});
  flagsmith.restoreSnapshot = restore;
  assert.deepEqual(await afterRestart.recoverEnvironment(1), {environmentId: 1, status: 'restored'});
  assert.deepEqual(state.snapshot, original);
  await assert.rejects(readFile(path), {code: 'ENOENT'});
  assert.equal((await run(afterRestart)).status, 'completed');
});
