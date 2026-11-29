'use strict';

const {setTimeout: delay} = require('node:timers/promises');
const {isDeepStrictEqual} = require('node:util');

function valueMatches(value, expected) {
  if (isDeepStrictEqual(value, expected)) return true;
  if (expected?.type === 'string') return value === expected.value;
  if (expected?.type === 'boolean') return value === (expected.value === 'true');
  if (expected?.type === 'integer') {
    return Number.isSafeInteger(value) && BigInt(value) === BigInt(expected.value);
  }
  return false;
}

function matches(payload, path, expected) {
  let states = payload;
  for (const key of path) {
    states = states && typeof states === 'object' && Object.hasOwn(states, key) ? states[key] : null;
  }
  return states && typeof states === 'object' && Object.entries(expected).every(([name, config]) => {
    if (!Object.hasOwn(states, name)) return false;
    const state = states[name];
    const enabled = typeof state === 'boolean' ? state : state?.enabled;
    return (!Object.hasOwn(config, 'enabled') || enabled === config.enabled)
      && (!Object.hasOwn(config, 'value')
        || (state && Object.hasOwn(state, 'value') && valueMatches(state.value, config.value)));
  });
}

async function waitForPropagation(probe, expected, fetchProbe) {
  const deadline = performance.now() + probe.timeoutMs;
  let remaining = probe.timeoutMs;
  while (remaining > 0) {
    try {
      const response = await fetchProbe(probe.url, {
        headers: {Accept: 'application/json'}, cache: 'no-store',
        redirect: 'error', signal: AbortSignal.timeout(Math.ceil(remaining)),
      });
      if (response.ok) {
        if (matches(await response.json(), probe.flagsPath, expected)) return true;
      } else {
        await response.body?.cancel();
      }
    } catch {
      // A transient transport or response error is retried within the same deadline.
    }
    remaining = deadline - performance.now();
    if (remaining > 0) await delay(Math.min(probe.intervalMs, remaining));
    remaining = deadline - performance.now();
  }
  return false;
}

module.exports = {waitForPropagation};
