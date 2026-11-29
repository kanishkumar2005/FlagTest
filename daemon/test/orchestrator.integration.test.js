'use strict';

const assert = require('node:assert/strict');
const {readFile} = require('node:fs/promises');
const {join, resolve} = require('node:path');
const {test} = require('node:test');
const checkout = require('../../examples/checkout.test.json');
const {correctTotals} = require('../../sample-app/test/cart-expectations');
const {createFlagsmithClient} = require('../services/flagsmith');
const {createOrchestrationEngine} = require('../engine/orchestrator');

const target = new URL(process.env.SAMPLE_APP_BROWSER_URL ?? 'http://sample-app:3000/');
const flagNames = ['discount_enabled', 'tax_enabled', 'new_checkout'];

test('the orchestrator runs the live cart matrix and verifies restoration', {timeout: 180_000}, async t => {
  const flagsmith = createFlagsmithClient();
  const project = (await flagsmith.getProjects()).find(item => item.name === 'FlagTest Demo');
  assert.ok(project);
  const environment = (await flagsmith.getEnvironments(project.id))
    .find(item => item.name === 'FlagTest Testing');
  assert.ok(environment);
  const features = await flagsmith.getFlags(environment.id);
  const original = await flagsmith.captureSnapshot(environment.id);
  const artifactDirectory = resolve(process.env.FLAGTEST_ARTIFACT_DIR ?? './artifacts/module6-verification');
  let applyCount = 0;
  const applyCombination = flagsmith.applyCombination;
  const engine = createOrchestrationEngine({
    trustedOrigins: [target.origin],
    testingEnvironmentIds: [environment.id],
    artifactDirectory,
    flagsmith: {...flagsmith, applyCombination(environmentId, flags) {
      applyCount += 1;
      return applyCombination(environmentId, flags);
    }},
    resolveDataset({dataset, flags}) {
      const expected = correctTotals(dataset.quantity, flags);
      return {...dataset, expectedSubtotal: expected.subtotal, expectedDiscount: expected.discount,
        expectedTax: expected.tax, expectedTotal: expected.total};
    },
  });

  const job = engine.createJob({
    targetUrl: target.href, environmentId: environment.id,
    flags: Object.fromEntries(flagNames.map(name => [name, [true, false]])),
    datasets: [{quantity: 1}, {quantity: 5}], steps: checkout.steps,
    probe: {url: '/__test/flags', flagsPath: ['flags'], timeoutMs: 5000, intervalMs: 100},
    maxExecutions: 16,
  });
  assert.equal(job.status, 'queued');
  const report = await engine.runJob(job.jobId);
  assert.equal(report.status, 'completed', JSON.stringify(report.error));
  assert.equal(report.executionCount, 16);
  assert.deepEqual(report.counts, {passed: 14, failed: 2, error: 0});
  assert.deepEqual(report.progress, {completed: 16, total: 16});
  assert.equal(report.propagation.status, 'verified');
  assert.equal(report.restoration.status, 'restored');
  assert.equal(report.results.length, 16);
  assert.ok(report.results.every(result => result.propagation.status === 'verified'));
  assert.ok(applyCount === 7 || applyCount === 8);
  assert.deepEqual(engine.getJobResults(job.jobId), report);

  const failures = report.results.filter(result => result.status === 'failed');
  assert.deepEqual(failures.map(result => ({
    quantity: result.dataset.quantity, expected: result.expected, actual: result.actual,
  })), [{quantity: 1, expected: 1062, actual: 1080}, {quantity: 5, expected: 5310, actual: 5400}]);
  for (const failure of failures) {
    assert.ok(flagNames.every(name => failure.flags[name] === true));
    assert.equal(failure.steps[failure.failedStepIndex].status, 'failed');
    assert.equal(failure.errorCode, 'ASSERTION_FAILED');
    assert.ok(failure.screenshotPath.startsWith(join(artifactDirectory, 'jobs', job.jobId)));
    assert.equal((await readFile(failure.screenshotPath)).subarray(0, 8).toString('hex'),
      '89504e470d0a1a0a');
    t.diagnostic(`Quantity ${failure.dataset.quantity}, expected ${failure.expected}, observed ${failure.actual}, PNG ${failure.screenshotPath}`);
  }

  assert.deepEqual(await flagsmith.captureSnapshot(environment.id), original);
  await assert.rejects(readFile(join(artifactDirectory, 'recovery', `environment-${environment.id}.json`)),
    {code: 'ENOENT'});
  const probe = await fetch(new URL('/__test/flags', target), {signal: AbortSignal.timeout(5000)});
  assert.equal(probe.status, 200);
  const states = (await probe.json()).flags;
  for (const feature of features) {
    assert.equal(states[feature.name], original.flags.find(flag => flag.featureId === feature.featureId).enabled);
  }
  const grid = await fetch(new URL('status', `${(process.env.SELENIUM_URL ?? 'http://127.0.0.1:4444').replace(/\/$/, '')}/`),
    {signal: AbortSignal.timeout(5000)});
  assert.equal(grid.status, 200);
  assert.ok((await grid.json()).value.nodes.every(node => node.slots.every(slot => !slot.session)));
  t.diagnostic(`Job ${job.jobId}, 16 cases, 14 passed, 2 assertion failures, 0 errors, ${applyCount} flag writes, verified restoration`);
});
