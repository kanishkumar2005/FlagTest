'use strict';

const assert = require('node:assert/strict');
const {once} = require('node:events');
const {createServer} = require('node:http');
const {test} = require('node:test');
const {setTimeout: delay} = require('node:timers/promises');
const {createFlagsmithClient} = require('../services/flagsmith');

const names = ['discount_enabled', 'tax_enabled', 'new_checkout'];
const baseUrl = process.env.FLAGSMITH_BASE_URL;
const sdkKey = process.env.FLAGSMITH_TEST_ENVIRONMENT_KEY;

function decodedValue(value) {
  if (value === null || value.type === 'string') return value?.value ?? null;
  return JSON.parse(value.value);
}

async function verifySdkFlags(flags, knownFlags) {
  const expected = Object.fromEntries(flags.map(({featureId, enabled, value}) => [
    featureId, {enabled, value: decodedValue(value)},
  ]));
  const deadline = Date.now() + 5000;
  let actual;
  do {
    const response = await fetch(new URL('/api/v1/flags/', baseUrl), {
      headers: {'X-Environment-Key': sdkKey},
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(response.status, 200);
    actual = Object.fromEntries((await response.json())
      .filter(({feature}) => knownFlags.has(feature.id))
      .map(({feature, enabled, feature_state_value: value}) => [feature.id, {enabled, value}]));
    if (Object.keys(expected).length === Object.keys(actual).length
        && Object.entries(expected).every(([id, state]) =>
          actual[id]?.enabled === state.enabled && actual[id]?.value === state.value)) return;
    await delay(100);
  } while (Date.now() < deadline);
  assert.deepEqual(actual, expected);
}

test('Flagsmith Management and SDK APIs against the isolated demo', {timeout: 60_000}, async t => {
  assert.ok(sdkKey, 'Set FLAGSMITH_TEST_ENVIRONMENT_KEY for the demo');
  const client = createFlagsmithClient({pageSize: 1});
  assert.deepEqual(await client.checkConnection(), {connected: true});
  const projects = await client.getProjects();
  const project = projects.find(item => item.name === 'FlagTest Demo');
  assert.ok(project);
  const environments = await client.getEnvironments(project.id);
  const environment = environments.find(item => item.name === 'FlagTest Testing');
  assert.ok(environment);
  assert.equal(environment.projectId, project.id);
  const flags = await client.getFlags(environment.id);
  assert.deepEqual(flags.map(flag => flag.name).sort(), [...names].sort());
  assert.ok(flags.every(flag => flag.type === 'STANDARD' && typeof flag.enabled === 'boolean'));
  const knownFlags = new Set(flags.map(flag => flag.featureId));
  const original = await client.captureSnapshot(environment.id);
  assert.deepEqual(new Set(original.flags.map(flag => flag.featureId)), knownFlags);
  const initial = JSON.parse(JSON.stringify(original));

  await t.test('toggles all flags, preserves typed values, and restores both APIs', async () => {
    await verifySdkFlags(initial.flags, knownFlags);
    try {
      const values = [{type: 'boolean', value: 'false'}, {type: 'integer', value: '0'},
        {type: 'string', value: '0'}];
      const typed = initial.flags.map((flag, i) => ({...flag, value: values[i]}));
      for (const {featureId, value} of typed) {
        assert.equal((await client.updateFlag(environment.id, featureId, {value})).enabled,
          initial.flags.find(flag => flag.featureId === featureId).enabled);
      }
      const typedSnapshot = await client.captureSnapshot(environment.id);
      assert.deepEqual(typedSnapshot.flags, typed);
      await verifySdkFlags(typed, knownFlags);

      const toggled = typed.map(flag => ({featureId: flag.featureId, enabled: !flag.enabled}));
      await client.applyCombination(environment.id, toggled);
      const expected = typed.map(flag => ({...flag, enabled: !flag.enabled}));
      assert.deepEqual((await client.captureSnapshot(environment.id)).flags, expected);
      await verifySdkFlags(expected, knownFlags);

      await client.updateFlag(environment.id, typed[0].featureId, {value: null});
      const modified = [{...expected[0], value: null}, ...expected.slice(1)];
      await verifySdkFlags(modified, knownFlags);
      await client.restoreSnapshot(typedSnapshot);
      assert.deepEqual(await client.captureSnapshot(environment.id), typedSnapshot);
      await verifySdkFlags(typed, knownFlags);
    } finally {
      await client.restoreSnapshot(initial);
      assert.deepEqual(await client.captureSnapshot(environment.id), initial);
      await verifySdkFlags(initial.flags, knownFlags);
    }
  });

  await t.test('rolls back earlier live writes when Flagsmith rejects a later update', async () => {
    const [first, second] = initial.flags;
    try {
      await assert.rejects(client.applyCombination(environment.id, [
        {featureId: first.featureId, enabled: !first.enabled},
        {featureId: second.featureId, value: {type: 'integer', value: 'not-an-integer'}},
      ]), error => error instanceof AggregateError && error.errors.length === 1
        && error.cause.status === 400 && /rolled back/.test(error.message));
      assert.deepEqual(await client.captureSnapshot(environment.id), initial);
      await verifySdkFlags(initial.flags, knownFlags);
    } finally {
      await client.restoreSnapshot(initial);
    }
  });

  await t.test('rejects bad credentials, feature IDs, and writes outside the allowlist', async () => {
    const invalidKey = createFlagsmithClient({managementKey: 'invalid-api-key'});
    await assert.rejects(invalidKey.checkConnection(), error => [401, 403].includes(error.status));
    const nonexistent = 2_000_000_000;
    await assert.rejects(client.getFlag(environment.id, nonexistent), {status: 404});
    await assert.rejects(client.updateFlag(environment.id, nonexistent, {enabled: true}), {
      status: 404,
    });
    await assert.rejects(client.getFlag(environment.id, '../flags'), TypeError);
    const readOnly = createFlagsmithClient({testingEnvironmentIds: []});
    await assert.rejects(readOnly.updateFlag(environment.id, flags[0].featureId, {enabled: true}), {
      code: 'ENVIRONMENT_NOT_ALLOWED',
    });
    await assert.rejects(readOnly.restoreSnapshot(initial), {code: 'ENVIRONMENT_NOT_ALLOWED'});
  });
});

test('reports request timeouts and network failures', async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = createFlagsmithClient({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    managementKey: 'test-key', timeoutMs: 100, testingEnvironmentIds: [],
  });
  try {
    await assert.rejects(client.checkConnection(), {code: 'TIMEOUT'});
  } finally {
    server.close();
    await once(server, 'close');
  }
  await assert.rejects(client.checkConnection(), {code: 'NETWORK_ERROR'});
});
