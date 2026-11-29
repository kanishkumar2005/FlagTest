'use strict';

const assert = require('node:assert/strict');
const {mkdtemp, readFile, rm} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {test} = require('node:test');
const {runTest} = require('../engine/interpreter');

test('reports failed assertions and timeouts with screenshots and closes remote sessions', async () => {
  const target = new URL(process.env.SAMPLE_APP_BROWSER_URL ?? 'http://sample-app:3000/');
  const screenshotDirectory = await mkdtemp(join(tmpdir(), 'flagtest-interpreter-'));
  const options = {targetUrl: target.href, trustedOrigins: [target.origin], screenshotDirectory};
  try {
    for (const item of [
      {step: {action: 'assertExists', selector: '#missing'}, status: 'failed',
        code: 'ASSERTION_FAILED', expected: true, actual: false},
      {step: {action: 'assertText', selector: '#status', expected: 'different'}, status: 'failed',
        code: 'ASSERTION_FAILED', expected: 'different', actual: 'Ready to check out.'},
      {step: {action: 'assertNumber', selector: '#status', expected: 1}, status: 'failed',
        code: 'ASSERTION_FAILED', expected: 1, actual: 'Ready to check out.'},
      {step: {action: 'waitFor', selector: '#status', text: 'Checkout calculated.', timeoutMs: 150},
        status: 'error', code: 'SELENIUM_TIMEOUT', expected: null, actual: null},
    ]) {
      const result = await runTest({steps: [{action: 'navigate', url: '/'}, item.step,
        {action: 'assertExists', selector: '#total'}]}, options);
      assert.equal(result.status, item.status, result.errorMessage);
      assert.equal(result.errorCode, item.code);
      assert.equal(result.failedStepIndex, 1);
      assert.equal(result.steps.length, 2);
      assert.equal(result.steps[0].status, 'passed');
      assert.equal(result.steps[1].status, item.status);
      assert.equal(result.expected, item.expected);
      assert.equal(result.actual, item.actual);
      assert.ok(result.durationMs > 0);
      assert.ok(result.errorMessage);
      assert.equal(result.screenshotError, null);
      assert.ok(result.screenshotPath);
      assert.equal((await readFile(result.screenshotPath)).subarray(0, 8).toString('hex'),
        '89504e470d0a1a0a');
    }
    const seleniumUrl = process.env.SELENIUM_URL ?? 'http://127.0.0.1:4444';
    const response = await fetch(`${seleniumUrl.replace(/\/$/, '')}/status`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const {value} = await response.json();
    assert.equal(value.ready, true);
    assert.ok(value.nodes.every(node => node.slots.every(slot => slot.session === null)));
  } finally {
    await rm(screenshotDirectory, {recursive: true, force: true});
  }
});
