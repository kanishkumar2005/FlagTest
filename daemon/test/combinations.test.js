'use strict';

const assert = require('node:assert/strict');
const {test} = require('node:test');
const {countExecutions, generateExecutions} = require('../engine/combinations');

test('expands a single Boolean flag with a default empty dataset', () => {
  const input = {flags: {discount_enabled: [true, false]}};
  assert.equal(countExecutions(input), 2);
  assert.deepEqual(generateExecutions(input), [
    {id: 'execution-1', flags: {discount_enabled: true}, dataset: {}},
    {id: 'execution-2', flags: {discount_enabled: false}, dataset: {}},
  ]);
});

test('crosses eight Boolean combinations with two datasets', () => {
  const input = {
    flags: {discount_enabled: [true, false], tax_enabled: [true, false], new_checkout: [true, false]},
    datasets: [{quantity: 1}, {quantity: 5}],
  };
  assert.equal(countExecutions(input), 16);
  const executions = generateExecutions(input);
  assert.equal(executions.length, 16);
  assert.equal(new Set(executions.map(execution => execution.id)).size, 16);
  assert.equal(new Set(executions.map(execution => JSON.stringify(execution.flags))).size, 8);
  for (let index = 0; index < 16; index += 2) {
    assert.deepEqual(executions[index].flags, executions[index + 1].flags);
    assert.deepEqual([executions[index].dataset, executions[index + 1].dataset], input.datasets);
  }
});

test('supports JSON candidate values and copies nested values and datasets', () => {
  const values = ['control', 0, null, ['one', 2], {rate: 0.18}];
  const datasets = [{cart: {quantity: 5}}, {cart: {quantity: 1}}];
  const executions = generateExecutions({flags: {checkout_config: values}, datasets});
  assert.deepEqual(executions.filter((_, index) => index % 2 === 0)
    .map(execution => execution.flags.checkout_config), values);
  executions[8].flags.checkout_config.rate = 0;
  executions[0].dataset.cart.quantity = 9;
  assert.equal(executions[9].flags.checkout_config.rate, 0.18);
  assert.equal(executions[2].dataset.cart.quantity, 5);
  assert.equal(values[4].rate, 0.18);
  assert.equal(datasets[0].cart.quantity, 5);
});

test('runs each dataset once for an empty flag selection', () => {
  const input = {flags: {}, datasets: [{quantity: 1}, {quantity: 5}]};
  assert.equal(countExecutions(input), 2);
  assert.deepEqual(generateExecutions(input), [
    {id: 'execution-1', flags: {}, dataset: {quantity: 1}},
    {id: 'execution-2', flags: {}, dataset: {quantity: 5}},
  ]);
  assert.deepEqual(generateExecutions({flags: {checkout: [true, false]}, datasets: []}), []);
});

test('rejects malformed selections, candidates, and datasets', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  for (const input of [
    null, {}, {flags: []}, {flags: {sale: []}}, {flags: {sale: true}},
    {flags: {' ': [true]}}, {flags: {sale: [undefined]}}, {flags: {sale: Array(1)}},
    {flags: {sale: [Infinity]}}, {flags: {sale: [new Date()]}}, {flags: {sale: [cyclic]}},
    {flags: {}, datasets: {}}, {flags: {}, datasets: [null]},
    {flags: {}, datasets: [{quantity: NaN}]},
  ]) {
    assert.throws(() => countExecutions(input), TypeError);
    assert.throws(() => generateExecutions(input), TypeError);
  }
});

test('checks default and configurable execution limits before generating', () => {
  const input = {flags: {sale: [true, false]}, datasets: Array.from({length: 128}, () => ({}))};
  assert.equal(generateExecutions(input).length, 256);
  input.datasets.push({});
  assert.equal(countExecutions(input), 258);
  assert.throws(() => generateExecutions(input), /258 executions exceeds the limit of 256/);
  assert.equal(generateExecutions(input, {maxExecutions: 258}).length, 258);
  assert.throws(() => generateExecutions(input, {maxExecutions: 0}), RangeError);
});

test('counts oversized matrices without allocating execution objects', () => {
  const flags = Object.fromEntries(Array.from({length: 54}, (_, index) =>
    [`flag_${index}`, [true, false]]));
  assert.throws(() => countExecutions({flags}), /18014398509481984 exceeds the safe integer range/);
  assert.throws(() => generateExecutions({flags}), /18014398509481984 executions/);
});

test('preserves selection and dataset order with repeatable IDs', () => {
  const input = {flags: {z: [false, true], a: [2, 1]}, datasets: [{q: 5}, {q: 1}]};
  const executions = generateExecutions(input);
  assert.deepEqual(executions.map(({flags, dataset}) => [flags.z, flags.a, dataset.q]), [
    [false, 2, 5], [false, 2, 1], [false, 1, 5], [false, 1, 1],
    [true, 2, 5], [true, 2, 1], [true, 1, 5], [true, 1, 1],
  ]);
  assert.deepEqual(executions, generateExecutions(input));
});
