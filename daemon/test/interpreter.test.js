'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {prepareTest, runTest} = require('../engine/interpreter');
const demo = require('../../examples/checkout.test.json');

const target = {targetUrl: 'http://sample-app:3000/', trustedOrigins: ['http://sample-app:3000']};

test('validates all seven actions in the demo and preserves numeric fields', () => {
  const plan = prepareTest(demo, {...target, dataset: {
    quantity: 5, expectedSubtotal: 5000, expectedDiscount: 500, expectedTotal: 5310, expectedTax: 810,
  }});
  assert.deepEqual(new Set(plan.steps.map(step => step.action)), new Set([
    'navigate', 'click', 'type', 'waitFor', 'assertText', 'assertExists', 'assertNumber',
  ]));
  assert.equal(plan.steps[0].url, target.targetUrl);
  assert.equal(plan.steps.find(step => step.action === 'type').value, 5);
  assert.equal(plan.steps.find(step => step.selector === '#total').expected, 5310);
  assert.equal(plan.steps.find(step => step.action === 'waitFor').text, 'Checkout calculated.');
});

test('resolves flag and nested dataset values while treating interpolated values as data', () => {
  const {steps} = prepareTest({steps: [
    {action: 'type', selector: '#input', value: '${flags.discount_enabled}'},
    {action: 'assertNumber', selector: '#amount', expected: '${cart.amount}'},
    {action: 'assertText', selector: '#status', expected: 'Discount: ${flags.discount_enabled}'},
    {action: 'type', selector: '#input', value: '${message}'},
  ]}, {...target, dataset: {cart: {amount: 0}, message: '${literal}'},
    flags: {discount_enabled: false}});
  assert.equal(steps[0].value, false);
  assert.equal(steps[1].expected, 0);
  assert.equal(steps[1].tolerance, 0);
  assert.equal(steps[2].expected, 'Discount: false');
  assert.equal(steps[3].value, '${literal}');
});

test('rejects unknown actions, extra fields, malformed JSON shapes and invalid arguments', () => {
  const inputs = [
    {steps: []}, {steps: 'click'}, {steps: [[]]},
    {steps: [{action: 'executeScript', code: 'alert(1)'}]},
    {steps: [{action: 'click', selector: '#submit', code: 'alert(1)'}]},
    {steps: [{action: 'assertText', selector: '', expected: 'ok'}]},
    {steps: [{action: 'type', selector: '#input'}]},
    {steps: [{action: 'assertNumber', selector: '#total', expected: '1000'}]},
    {steps: [{action: 'assertNumber', selector: '#total', expected: 3, tolerance: -1}]},
    {steps: [{action: 'waitFor', selector: '#status', timeoutMs: 0}]},
  ];
  for (const input of inputs) {
    assert.throws(() => prepareTest(input, target), {code: 'INVALID_TEST'});
  }
});

test('rejects unresolved, inherited and malformed variables before opening a browser', async () => {
  const connector = {withSession() { assert.fail('Invalid input reached the browser'); }};
  for (const value of ['${missing}', '${flags.missing}', '${constructor}', '${quantity', '${}']) {
    const result = await runTest({steps: [
      {action: 'navigate', url: '/'},
      {action: 'type', selector: '#input', value},
    ]}, {...target, connector});
    assert.equal(result.status, 'error');
    assert.equal(result.errorCode, 'INVALID_TEST');
    assert.equal(result.failedStepIndex, 1);
    assert.deepEqual(result.steps, []);
    assert.equal(result.screenshotPath, null);
  }
});

test('requires an explicit trusted origin and rejects substituted external destinations', async () => {
  assert.throws(() => prepareTest({steps: [{action: 'navigate', url: '/'}]}, {
    targetUrl: target.targetUrl,
  }), {code: 'INVALID_TEST'});
  for (const destination of ['http://flagsmith:8000/', '//flagsmith:8000/', 'javascript:alert(1)']) {
    const connector = {withSession() { assert.fail('Blocked input reached the browser'); }};
    const result = await runTest({steps: [{action: 'navigate', url: '${destination}'}]},
      {...target, dataset: {destination}, connector});
    assert.equal(result.status, 'error');
    assert.equal(result.errorCode, 'NAVIGATION_BLOCKED');
    assert.equal(result.failedStepIndex, 0);
  }
});
