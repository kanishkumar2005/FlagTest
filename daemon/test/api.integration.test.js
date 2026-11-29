'use strict';

const assert = require('node:assert/strict');
const {writeFile} = require('node:fs/promises');
const {test} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');

const apiUrl = process.env.FLAGTEST_API_URL;
const restartJobId = process.env.FLAGTEST_RESTART_JOB_ID;
const terminal = new Set(['completed', 'failed', 'cancelled']);

function request(path, init = {}) {
  return fetch(new URL(path, apiUrl), {signal: AbortSignal.timeout(5000), ...init});
}

async function get(path) {
  const response = await request(path);
  assert.equal(response.status, 200, `GET ${path}`);
  return response.json();
}

async function verifyReport(jobId) {
  const report = await get(`/api/jobs/${jobId}/results`);
  assert.equal(report.status, 'completed');
  assert.equal(report.jobId, jobId);
  assert.ok(Date.parse(report.startedAt) <= Date.parse(report.completedAt));
  assert.deepEqual(report.counts, {passed: 14, failed: 2, error: 0});
  assert.deepEqual(report.progress, {completed: 16, total: 16});
  assert.equal(report.restoration.status, 'restored');
  assert.equal(report.results.length, 16);
  assert.ok(report.results.every(result => result.propagation.status === 'verified'));
  assert.ok(report.results.every(result => !Object.hasOwn(result, 'screenshotPath')));
  const failures = report.results.filter(result => result.status === 'failed');
  assert.deepEqual(failures.map(result => ({
    quantity: result.dataset.quantity, expected: result.expected, actual: result.actual,
  })), [{quantity: 1, expected: 1062, actual: 1080}, {quantity: 5, expected: 5310, actual: 5400}]);
  for (const failure of failures) {
    assert.equal(failure.errorCode, 'ASSERTION_FAILED');
    assert.ok(Object.values(failure.flags).every(flag => flag === true));
    assert.equal(failure.steps[failure.failedStepIndex].status, 'failed');
    assert.match(failure.screenshot.url, new RegExp(`^/api/jobs/${jobId}/artifacts/[0-9a-f-]+$`));
    const png = await request(failure.screenshot.url);
    assert.equal(png.status, 200);
    assert.match(png.headers.get('content-type'), /image\/png/);
    assert.equal(Buffer.from(await png.arrayBuffer()).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  }
  return report;
}

if (restartJobId) {
  test('the restarted Compose daemon still serves job history and both screenshots', async () => {
    assert.deepEqual(await get('/health'), {status: 'ok'});
    assert.ok((await get('/api/jobs?limit=100')).jobs.some(job => job.jobId === restartJobId));
    assert.equal((await get(`/api/jobs/${restartJobId}`)).restoration.status, 'restored');
    await verifyReport(restartJobId);
  });
} else {
  test('submits the runnable sample over HTTP and retrieves the completed report and PNGs', {
    timeout: 150_000, skip: !apiUrl && 'Set FLAGTEST_API_URL to the running Compose daemon',
  }, async t => {
    assert.deepEqual(await get('/health'), {status: 'ok'});
    const connections = await get('/api/connections');
    assert.equal(connections.flagsmith.connected, true);
    assert.equal(connections.selenium.connected, true);
    assert.deepEqual(connections.recoveryEnvironmentIds, []);
    const {projects} = await get('/api/projects');
    const project = projects.find(item => item.name === 'FlagTest Demo');
    assert.ok(project);
    const {environments} = await get(`/api/projects/${project.id}/environments`);
    const environment = environments.find(item => item.name === 'FlagTest Testing');
    assert.ok(environment);
    const flagsPath = `/api/environments/${environment.id}/flags`;
    const original = await get(flagsPath);
    assert.deepEqual(original.flags.map(flag => flag.name).sort(), ['discount_enabled', 'new_checkout', 'tax_enabled']);
    const example = await get('/api/examples/cart');
    assert.equal(example.environmentId, environment.id);
    const response = await request('/api/jobs', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(example),
    });
    assert.equal(response.status, 202, await response.clone().text());
    const accepted = await response.json();
    const path = `/api/jobs/${accepted.jobId}`;
    assert.equal(accepted.status, 'queued');
    assert.equal(response.headers.get('location'), path);

    const deadline = Date.now() + 120_000;
    let status;
    let observedPartialProgress = false;
    do {
      status = await get(path);
      if (status.status === 'running' && status.progress.completed > 0 && status.progress.completed < 16
          && !observedPartialProgress) {
        const partial = await get(`${path}/results`);
        assert.equal(partial.progress.completed, partial.results.length);
        observedPartialProgress = true;
      }
      if (terminal.has(status.status)) break;
      await delay(250);
    } while (Date.now() < deadline);
    assert.equal(status.status, 'completed', JSON.stringify(status.error));
    assert.equal(observedPartialProgress, true);
    const report = await verifyReport(accepted.jobId);
    assert.deepEqual(await get(flagsPath), original);
    assert.equal((await get('/api/connections')).selenium.connected, true);
    assert.ok((await get('/api/jobs?limit=1')).jobs.some(job => job.jobId === accepted.jobId));
    if (process.env.FLAGTEST_API_JOB_RECORD) {
      await writeFile(process.env.FLAGTEST_API_JOB_RECORD, accepted.jobId + '\n', {mode: 0o600});
    }
    t.diagnostic(`HTTP job ${report.jobId}, 16 results, 14 passes, 2 assertions, 0 errors, 2 PNGs, verified restoration`);
  });
}
