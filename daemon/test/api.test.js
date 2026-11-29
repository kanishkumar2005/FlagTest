'use strict';

const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {once} = require('node:events');
const {mkdir, mkdtemp, rm, symlink, writeFile} = require('node:fs/promises');
const {get: httpGet} = require('node:http');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {test} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const {createRecoveryStore} = require('../engine/recovery-store');
const {createSqliteJobRegistry} = require('../src/job-registry');
const {createFlagTestService} = require('../src/server');

const target = 'http://cart.test';
const secret = 'server-admin-credential-fixture';
const snapshot = {origin: 'http://flagsmith.test', environmentId: 1, environmentUuid: 'env-1', flags: []};
const queuedJob = {targetUrl: target, environmentId: 1, flags: {}, datasets: [{quantity: 1}, {quantity: 5}],
  steps: [{action: 'navigate', url: '/'}]};

function configRow(jobId, status) {
  return {config: queuedJob, executions: [], report: {
    jobId, environmentId: 1, status, startedAt: null, completedAt: null,
    executionCount: 2, progress: {completed: 0, total: 2}, counts: {passed: 0, failed: 0, error: 0},
    results: [], restoration: {status: status === 'running' ? 'pending' : 'not_needed'},
  }};
}

async function fixture(t, options = {}, seed) {
  const root = await mkdtemp(join(tmpdir(), 'flagtest-api-'));
  const paths = {databasePath: join(root, 'flagtest.sqlite'), artifactDirectory: join(root, 'artifacts')};
  let service;
  let server;
  t.after(async () => {
    if (server) await new Promise(done => server.close(done));
    await service?.close();
    await rm(root, {recursive: true, force: true});
  });
  await seed?.(paths);
  service = await createFlagTestService({
    ...paths, trustedOrigins: [target], testingEnvironmentIds: [1], cartUrl: target, secrets: [secret],
    flagsmith: {
      async checkConnection() { return {connected: true}; },
      async checkWritableEnvironment() {},
      async getProjects() { return [{id: 1, name: 'FlagTest Demo', unwanted: secret}]; },
      async getEnvironments() { return [{id: 1, name: 'FlagTest Testing'}, {id: 2, name: 'Production'}]; },
      async getFlags() { return []; },
      async captureSnapshot() { return snapshot; },
      async restoreSnapshot(restored) { assert.deepEqual(restored, snapshot); },
    },
    createBrowser: () => ({async checkConnection() { return {connected: true}; }}),
    executeTest: async () => ({status: 'passed', steps: [], screenshotPath: null}),
    reportQueueError: () => assert.fail('Unexpected queue error'),
    ...options,
  });
  server = service.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  function request(path, init = {}) {
    return fetch(url + path, {
      signal: AbortSignal.timeout(5000), ...init,
    });
  }
  function post(path, body, headers = {}) {
    return request(path, {
      method: 'POST', headers: {'Content-Type': 'application/json', ...headers},
      body: JSON.stringify(body),
    });
  }
  return {request, post, url, interrupted: service.interrupted};
}

async function poll(request, id, predicate) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const response = await request(`/api/jobs/${id}`);
    assert.equal(response.status, 200);
    const report = await response.json();
    if (predicate(report)) return report;
    await delay(30);
  }
  assert.fail('Job status did not settle');
}

test('serves the dashboard and its local assets through the daemon', async t => {
  const {request} = await fixture(t);
  const page = await request('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  const html = await page.text();
  assert.match(html, /id="load-demo"/);
  assert.match(html, /id="matrix-body"/);
  for (const path of ['/dashboard.css', '/dashboard.js', '/vendor/bootstrap.min.css', '/vendor/chart.umd.js']) {
    const asset = await request(path);
    assert.equal(asset.status, 200, path);
    assert.ok((await asset.text()).length > 0, path);
  }
  assert.equal((await request('/package.json')).status, 404);
});

test('HTTP validates inputs, rejects foreign hosts and origins, and exposes allowlisted metadata', async t => {
  const {request, post, url} = await fixture(t);
  assert.deepEqual(await (await request('/health')).json(), {status: 'ok'});
  assert.deepEqual(await (await request('/api/projects')).json(), {projects: [{id: 1, name: 'FlagTest Demo'}]});
  assert.deepEqual((await (await request('/api/projects/1/environments')).json()).environments.map(item => item.id), [1]);
  assert.equal((await request('/api/environments/2/flags')).status, 403);
  assert.equal((await request('/api/projects/NaN/environments')).status, 400);
  assert.equal((await request('/api/jobs?limit=1000')).status, 400);
  assert.equal((await request('/api/jobs/malformed')).status, 400);
  assert.equal((await request(`/api/jobs/${randomUUID()}`)).status, 404);
  const invalidHostStatus = await new Promise((done, reject) => {
    httpGet(url + '/health', {headers: {Host: 'outside.test'}}, response => {
      response.resume();
      done(response.statusCode);
    }).once('error', reject);
  });
  assert.equal(invalidHostStatus, 403);
  assert.equal((await post('/api/jobs', queuedJob, {Origin: 'https://outside.test'})).status, 403);
  assert.equal((await post('/api/jobs', {...queuedJob, environmentId: 2})).status, 403);
  assert.equal((await post('/api/jobs', {...queuedJob, targetUrl: 'http://outside.test'})).status, 403);
  assert.equal((await post('/api/jobs', {...queuedJob, steps: [{action: 'script'}]})).status, 400);
  assert.equal((await post('/api/jobs', {...queuedJob, datasets: [{credential: secret}]})).status, 400);
  assert.equal((await post('/api/jobs', {...queuedJob, datasets: [{text: 'x'.repeat(270_000)}]})).status, 413);
  assert.equal((await request('/api/jobs', {method: 'POST', body: 'plain text'})).status, 415);
  const invalidJson = await request('/api/jobs', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{"broken":',
  });
  assert.equal(invalidJson.status, 400);
  assert.deepEqual((await (await request('/api/jobs')).json()).jobs, []);
});

test('accepts jobs asynchronously and cancels running and queued jobs through the API', {timeout: 15_000}, async t => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let executions = 0;
  const {request, post} = await fixture(t, {async executeTest() {
    executions += 1;
    entered.resolve();
    await gate.promise;
    return {status: 'passed', steps: [], screenshotPath: null};
  }});
  try {
    const initial = await post('/api/jobs', queuedJob);
    assert.equal(initial.status, 202);
    const first = await initial.json();
    assert.equal(first.status, 'queued');
    assert.equal(initial.headers.get('location'), `/api/jobs/${first.jobId}`);
    await entered.promise;
    const second = await (await post('/api/jobs', queuedJob)).json();
    const invalidCancel = await post(`/api/jobs/${second.jobId}/cancel`, {unexpected: true});
    assert.equal(invalidCancel.status, 400);
    const queued = await (await request(`/api/jobs/${second.jobId}`)).json();
    assert.equal(queued.status, 'queued');
    const cancelQueued = await (await request(`/api/jobs/${second.jobId}/cancel`, {method: 'POST'})).json();
    assert.equal(cancelQueued.status, 'cancelled');
    const cancelActive = await (await post(`/api/jobs/${first.jobId}/cancel`, {})).json();
    assert.equal(cancelActive.status, 'running');
    assert.equal(cancelActive.cancellationRequested, true);
    gate.resolve();
    const final = await poll(request, first.jobId, job => job.status === 'cancelled');
    assert.deepEqual(final.progress, {completed: 1, total: 2});
    assert.equal(executions, 1);
  } finally {
    gate.resolve();
  }
});

test('startup reconciles interrupted jobs and blocks writes until API recovery succeeds', async t => {
  const running = randomUUID();
  const queued = randomUUID();
  const {request, post, interrupted} = await fixture(t, {}, async paths => {
    const registry = createSqliteJobRegistry(paths);
    try {
      registry.insert(configRow(running, 'running'));
      registry.insert(configRow(queued, 'queued'));
      registry.updateReport(running, {progress: {completed: 1, total: 2},
        results: [{id: 'execution-1', status: 'passed', steps: []}]});
    } finally {
      registry.close();
    }
    await createRecoveryStore(join(paths.artifactDirectory, 'recovery')).save(1, {jobId: running, snapshot});
  });
  assert.equal(interrupted, 2);
  const report = await (await request(`/api/jobs/${running}/results`)).json();
  assert.equal(report.status, 'failed');
  assert.equal(report.error.code, 'DAEMON_RESTARTED');
  assert.equal(report.restoration.status, 'recovery_required');
  assert.equal(report.results.length, 1);
  assert.ok(report.completedAt);
  assert.equal((await (await request(`/api/jobs/${queued}`)).json()).status, 'cancelled');
  assert.deepEqual((await (await request('/api/connections')).json()).recoveryEnvironmentIds, [1]);
  const blocked = await post('/api/jobs', queuedJob);
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error.code, 'RECOVERY_REQUIRED');
  assert.equal((await post('/api/environments/2/recover', {})).status, 403);
  assert.deepEqual(await (await post('/api/environments/1/recover', {})).json(),
    {environmentId: 1, status: 'restored'});
  const restored = await (await request(`/api/jobs/${running}`)).json();
  assert.equal(restored.status, 'failed');
  assert.equal(restored.restoration.status, 'restored');
  assert.deepEqual((await (await request('/api/connections')).json()).recoveryEnvironmentIds, []);
  assert.equal((await post('/api/environments/1/recover', {})).status, 404);
});

test('serves only job-owned screenshots and rejects traversal, unknown IDs, and symlinks', async t => {
  const job = randomUUID();
  const artifact = randomUUID();
  const symlinkId = randomUUID();
  const sample = Buffer.from('89504e470d0a1a0a', 'hex');
  const {request} = await fixture(t, {}, async paths => {
    const directory = join(paths.artifactDirectory, 'jobs', job);
    await mkdir(directory, {recursive: true});
    const valid = join(directory, `${artifact}.png`);
    const linked = join(directory, `${symlinkId}.png`);
    await writeFile(valid, sample);
    const outside = join(paths.artifactDirectory, 'outside.txt');
    await writeFile(outside, 'private data');
    await symlink(outside, linked);
    const registry = createSqliteJobRegistry(paths);
    try {
      registry.insert(configRow(job, 'completed'));
      registry.updateReport(job, {results: [valid, linked].map(screenshotPath =>
        ({status: 'failed', screenshotPath, steps: [{status: 'failed', expected: 0, actual: 1}]}))});
    } finally {
      registry.close();
    }
  });
  const base = `/api/jobs/${job}/artifacts/`;
  const response = await request(base + artifact);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /image\/png/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), sample);
  assert.equal((await request(base + symlinkId)).status, 404);
  assert.equal((await request(base + randomUUID())).status, 404);
  assert.equal((await request(`/api/jobs/${randomUUID()}/artifacts/${artifact}`)).status, 404);
  for (const attempt of ['..%2Foutside.txt', '%2Fetc%2Fpasswd', '%00']) {
    const invalid = await request(base + attempt);
    assert.equal(invalid.status, 400);
    assert.doesNotMatch(await invalid.text(), /private data/);
  }
  const results = await (await request(`/api/jobs/${job}/results`)).json();
  assert.deepEqual(results.results[0].screenshot, {id: artifact, url: base + artifact});
  assert.equal(Object.hasOwn(results.results[0], 'screenshotPath'), false);
});

test('SQLite rolls back both progress and result inserts when a checkpoint is invalid', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flagtest-sqlite-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const job = randomUUID();
  const registry = createSqliteJobRegistry({databasePath: join(root, 'db.sqlite'), artifactDirectory: root});
  try {
    registry.insert(configRow(job, 'running'));
    assert.throws(() => registry.updateReport(job, {
      progress: {completed: 2, total: 2},
      results: [{status: 'passed'}, {status: 'failed', screenshotPath: join(root, 'wrong.png')}],
    }), /outside the job artifact directory/);
    const report = registry.get(job).report;
    assert.deepEqual(report.progress, {completed: 0, total: 2});
    assert.deepEqual(report.results, []);
  } finally {
    registry.close();
  }
});
