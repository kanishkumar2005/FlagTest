'use strict';

const assert = require('node:assert/strict');
const {mkdtemp, readFile} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {test} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const {createFlagsmithClient} = require('../../daemon/services/flagsmith');
const {createSeleniumConnector} = require('../../daemon/services/selenium');
const {generateExecutions} = require('../../daemon/engine/combinations');
const {runTest} = require('../../daemon/engine/interpreter');
const checkout = require('../../examples/checkout.test.json');

const cartUrl = process.env.SAMPLE_APP_BASE_URL ?? 'http://127.0.0.1:3000';
const browserCartUrl = new URL(process.env.SAMPLE_APP_BROWSER_URL ?? 'http://sample-app:3000/');
const seleniumUrl = process.env.SELENIUM_URL ?? 'http://127.0.0.1:4444';
const flagNames = ['discount_enabled', 'tax_enabled', 'new_checkout'];

async function checkProbe(expected) {
  const deadline = Date.now() + 5000;
  let actual;
  do {
    const response = await fetch(new URL('/__test/flags', cartUrl), {
      signal: AbortSignal.timeout(4000),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    ({flags: actual} = await response.json());
    if (Object.keys(actual).length === flagNames.length
        && flagNames.every(name => actual[name] === expected[name])) return;
    await delay(100);
  } while (Date.now() < deadline);
  assert.deepEqual(actual, expected);
}

function correctTotals(quantity, flags) {
  const subtotal = 1000 * quantity;
  const discountedSubtotal = (flags.discount_enabled ? 900 : 1000) * quantity;
  const tax = (flags.tax_enabled ? 18 : 0) * (discountedSubtotal / 100);
  return {subtotal, discount: subtotal - discountedSubtotal, tax, total: discountedSubtotal + tax};
}

test('live cart serves the full Boolean matrix and exposes only the deliberate checkout bug',
  {timeout: 180_000}, async t => {
    const app = await fetch(new URL('/', cartUrl), {signal: AbortSignal.timeout(6000)});
    assert.equal(app.status, 200);
    const page = await app.text();
    for (const id of ['quantity', 'checkout', 'subtotal', 'discount', 'tax', 'total', 'status']) {
      assert.match(page, new RegExp(`id="${id}"`));
    }
    const invalid = await fetch(new URL('/checkout', cartUrl), {
      method: 'POST', body: new URLSearchParams({quantity: '0'}),
      signal: AbortSignal.timeout(6000),
    });
    assert.equal(invalid.status, 400);
    assert.match(await invalid.text(), /Enter a valid positive whole quantity/);

    const flagsmith = createFlagsmithClient();
    const project = (await flagsmith.getProjects()).find(item => item.name === 'FlagTest Demo');
    assert.ok(project, 'The FlagTest Demo project must be configured');
    const environment = (await flagsmith.getEnvironments(project.id))
      .find(item => item.name === 'FlagTest Testing');
    assert.ok(environment, 'The isolated FlagTest Testing environment must be configured');
    const featureIds = Object.fromEntries((await flagsmith.getFlags(environment.id))
      .map(({featureId, name}) => [name, featureId]));
    assert.ok(flagNames.every(name => Number.isSafeInteger(featureIds[name])));
    const original = await flagsmith.captureSnapshot(environment.id);
    const originalStates = Object.fromEntries(flagNames.map(name => [
      name, original.flags.find(flag => flag.featureId === featureIds[name]).enabled,
    ]));
    await checkProbe(originalStates);

    const executions = generateExecutions({
      flags: Object.fromEntries(flagNames.map(name => [name, [true, false]])),
      datasets: [{quantity: 1}, {quantity: 5}],
    });
    const connector = createSeleniumConnector({serverUrl: seleniumUrl});
    const screenshotDirectory = await mkdtemp(join(tmpdir(), 'flagtest-cart-matrix-'));
    let previousFlags;
    let passes = 0;
    const mismatches = [];
    try {
      for (const {flags, dataset: {quantity}} of executions) {
        if (!previousFlags || flagNames.some(name => previousFlags[name] !== flags[name])) {
          await flagsmith.applyCombination(environment.id, flagNames.map(name => ({
            featureId: featureIds[name], enabled: flags[name],
          })));
          await checkProbe(flags);
          previousFlags = flags;
        }
        const expected = correctTotals(quantity, flags);
        const result = await runTest(checkout, {
          connector, targetUrl: browserCartUrl.href, trustedOrigins: [browserCartUrl.origin],
          dataset: {quantity, expectedSubtotal: expected.subtotal, expectedDiscount: expected.discount,
            expectedTotal: expected.total, expectedTax: expected.tax},
          flags, screenshotDirectory,
        });
        assert.notEqual(result.status, 'error', result.errorMessage);
        if (result.status === 'passed') {
          passes += 1;
          assert.equal(result.steps.length, checkout.steps.length);
          assert.equal(result.screenshotPath, null);
        } else {
          assert.equal(result.errorCode, 'ASSERTION_FAILED');
          assert.ok(flagNames.every(name => flags[name]), result.errorMessage);
          assert.equal(checkout.steps[result.failedStepIndex].selector, '#total');
          assert.equal(result.expected, expected.total);
          assert.ok(result.screenshotPath, result.screenshotError);
          const screenshot = await readFile(result.screenshotPath);
          assert.equal(screenshot.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
          mismatches.push({quantity, expected: result.expected, actual: result.actual});
          t.diagnostic(`Failure screenshot: ${result.screenshotPath}`);
        }
      }
      assert.equal(passes, 14);
      assert.deepEqual(mismatches, [
        {quantity: 1, expected: 1062, actual: 1080},
        {quantity: 5, expected: 5310, actual: 5400},
      ]);
      t.diagnostic(`Correct totals in ${passes}/${executions.length} browser cases`);
      for (const item of mismatches) {
        t.diagnostic(`All flags enabled, quantity ${item.quantity}, expected ${item.expected}, observed ${item.actual}`);
      }
    } finally {
      await flagsmith.restoreSnapshot(original);
      assert.deepEqual(await flagsmith.captureSnapshot(environment.id), original);
      await checkProbe(originalStates);
    }
    const status = await fetch(`${seleniumUrl.replace(/\/$/, '')}/status`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(status.status, 200);
    const {value} = await status.json();
    assert.equal(value.ready, true);
    assert.ok(value.nodes.every(node => node.slots.every(slot => slot.session === null)));
  });
