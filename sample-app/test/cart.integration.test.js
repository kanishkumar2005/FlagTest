'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const {createFlagsmithClient} = require('../../daemon/services/flagsmith');
const {generateExecutions} = require('../../daemon/engine/combinations');

const cartUrl = process.env.SAMPLE_APP_BASE_URL ?? 'http://127.0.0.1:3000';
const browserCartUrl = process.env.SAMPLE_APP_BROWSER_URL ?? 'http://sample-app:3000/';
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

async function webdriver(path, method = 'GET', payload) {
  const response = await fetch(new URL(path, seleniumUrl), {
    method,
    headers: payload === undefined ? undefined : {'Content-Type': 'application/json'},
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const {value} = await response.json();
  assert.equal(response.status, 200, value?.message ?? `WebDriver ${method} failed`);
  return value;
}

async function element(session, selector) {
  const result = await webdriver(`${session}/element`, 'POST', {
    using: 'css selector', value: selector,
  });
  return `${session}/element/${result['element-6066-11e4-a52e-4f735466cecf']}`;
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
    let session;
    let previousFlags;
    const mismatches = [];
    try {
      const {sessionId} = await webdriver('/session', 'POST', {
        capabilities: {alwaysMatch: {browserName: 'chrome',
          'goog:chromeOptions': {args: ['--headless=new']}}},
      });
      assert.ok(sessionId);
      session = `/session/${sessionId}`;
      for (const {flags, dataset: {quantity}} of executions) {
        if (!previousFlags || flagNames.some(name => previousFlags[name] !== flags[name])) {
          await flagsmith.applyCombination(environment.id, flagNames.map(name => ({
            featureId: featureIds[name], enabled: flags[name],
          })));
          await checkProbe(flags);
          previousFlags = flags;
        }
        await webdriver(`${session}/url`, 'POST', {url: browserCartUrl});
        const input = await element(session, '#quantity');
        await webdriver(`${input}/clear`, 'POST', {});
        await webdriver(`${input}/value`, 'POST', {text: String(quantity)});
        await webdriver(`${await element(session, '#checkout')}/click`, 'POST', {});
        assert.equal(await webdriver(`${await element(session, '#status')}/text`),
          'Checkout calculated.');

        const amounts = ['subtotal', 'discount', 'tax', 'total'];
        const actual = Object.fromEntries(await Promise.all(amounts.map(async name => {
          const text = await webdriver(`${await element(session, `#${name}`)}/text`);
          assert.match(text, /^\d+\.\d{2}$/);
          return [name, Number(text)];
        })));
        const expected = correctTotals(quantity, flags);
        assert.equal(actual.subtotal, expected.subtotal);
        assert.equal(actual.discount, expected.discount);
        try {
          assert.equal(actual.total, expected.total);
        } catch (error) {
          assert.ok(flagNames.every(name => flags[name]), error.message);
          mismatches.push({quantity, expected: expected.total, actual: actual.total});
        }
        const overcharge = flagNames.every(name => flags[name]) ? quantity * 18 : 0;
        assert.equal(actual.tax, expected.tax + overcharge);
        assert.equal(actual.total - expected.total, overcharge);
      }
      assert.deepEqual(mismatches, [
        {quantity: 1, expected: 1062, actual: 1080},
        {quantity: 5, expected: 5310, actual: 5400},
      ]);
      t.diagnostic(`Correct totals in ${executions.length - mismatches.length}/${executions.length} browser cases`);
      for (const item of mismatches) {
        t.diagnostic(`All flags enabled, quantity ${item.quantity}, expected ${item.expected}, observed ${item.actual}`);
      }
    } finally {
      try {
        if (session) await webdriver(session, 'DELETE');
      } finally {
        await flagsmith.restoreSnapshot(original);
        assert.deepEqual(await flagsmith.captureSnapshot(environment.id), original);
        await checkProbe(originalStates);
      }
    }
  });
