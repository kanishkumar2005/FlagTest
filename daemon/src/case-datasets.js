'use strict';

const {isDeepStrictEqual} = require('node:util');
const {z} = require('zod');
const {JobError} = require('../engine/orchestrator');

const fields = z.record(z.string(), z.json());
const rules = z.array(z.strictObject({when: fields, values: fields})).min(1);

function resolveCaseDataset({dataset, flags}) {
  if (!Object.hasOwn(dataset, '$cases')) return dataset;
  const {$cases, ...base} = dataset;
  const matches = rules.parse($cases).filter(({when}) =>
    Object.entries(when).every(([name, value]) =>
      Object.hasOwn(flags, name) && isDeepStrictEqual(flags[name], value)));
  if (matches.length !== 1) {
    throw new JobError('INVALID_DATASET_CASE', 'Each flag combination must match exactly one dataset case');
  }
  return {...base, ...matches[0].values};
}

module.exports = {resolveCaseDataset};
