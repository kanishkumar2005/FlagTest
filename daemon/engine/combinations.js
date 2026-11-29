'use strict';

const DEFAULT_MAX_EXECUTIONS = 256;
const MAX_ARRAY_LENGTH = 2 ** 32 - 1;

function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateJson(value, label, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
      || Number.isFinite(value)) return;
  if ((!Array.isArray(value) && !isRecord(value)) || ancestors.has(value)) {
    throw new TypeError(`${label} must contain only JSON values without cycles`);
  }

  ancestors.add(value);
  for (const entry of Array.isArray(value) ? value : Object.values(value)) {
    validateJson(entry, label, ancestors);
  }
  ancestors.delete(value);
}

function plan(input) {
  if (!isRecord(input) || !isRecord(input.flags)) {
    throw new TypeError('flags must be an object of flag names and candidate arrays');
  }
  const {flags, datasets = [{}]} = input;
  if (!Array.isArray(datasets)) throw new TypeError('datasets must be an array of objects');

  const choices = Object.entries(flags);
  let total = BigInt(datasets.length);
  for (const [name, candidates] of choices) {
    if (!name.trim() || !Array.isArray(candidates) || candidates.length === 0) {
      throw new TypeError('Every flag must have a name and a non-empty candidate array');
    }
    validateJson(candidates, `Candidates for ${name}`);
    total *= BigInt(candidates.length);
  }
  for (const [index, dataset] of datasets.entries()) {
    if (!isRecord(dataset)) throw new TypeError(`Dataset ${index + 1} must be an object`);
    validateJson(dataset, `Dataset ${index + 1}`);
  }
  return {choices, datasets, total};
}

function countExecutions(input) {
  const {total} = plan(input);
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`Execution count ${total} exceeds the safe integer range`);
  }
  return Number(total);
}

function generateExecutions(input, {maxExecutions = DEFAULT_MAX_EXECUTIONS} = {}) {
  if (!Number.isSafeInteger(maxExecutions) || maxExecutions < 1) {
    throw new RangeError('maxExecutions must be a positive safe integer');
  }
  const {choices, datasets, total} = plan(input);
  if (total > BigInt(maxExecutions)) {
    throw new RangeError(`Requested ${total} executions exceeds the limit of ${maxExecutions}`);
  }
  if (total > BigInt(MAX_ARRAY_LENGTH)) {
    throw new RangeError(`Execution count ${total} exceeds the maximum array length`);
  }

  const count = Number(total);
  const executions = [];
  // The dataset changes fastest, followed by the last selected flag.
  for (let index = 0; index < count; index += 1) {
    let position = Math.floor(index / datasets.length);
    const entries = new Array(choices.length);
    for (let flag = choices.length - 1; flag >= 0; flag -= 1) {
      const [name, candidates] = choices[flag];
      entries[flag] = [name, structuredClone(candidates[position % candidates.length])];
      position = Math.floor(position / candidates.length);
    }
    executions.push({
      id: `execution-${index + 1}`,
      flags: Object.fromEntries(entries),
      dataset: structuredClone(datasets[index % datasets.length]),
    });
  }
  return executions;
}

module.exports = {DEFAULT_MAX_EXECUTIONS, countExecutions, generateExecutions};
