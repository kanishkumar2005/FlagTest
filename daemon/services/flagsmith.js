'use strict';

const {isDeepStrictEqual} = require('node:util');

class FlagsmithError extends Error {
  constructor(message, {code, status, cause} = {}) {
    super(message, {cause});
    this.name = 'FlagsmithError';
    this.code = code;
    this.status = status;
  }
}

function numericId(value, label) {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return id;
}

function flagValue(value) {
  if (value === null) return null;
  if (!value || !['string', 'integer', 'boolean'].includes(value.type)
      || typeof value.value !== 'string') {
    throw new TypeError('Flag value must be null or a typed value with a string payload');
  }
  return {type: value.type, value: value.value};
}

function configuration(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => key !== 'enabled' && key !== 'value')) {
    throw new TypeError('Flag configuration must contain enabled, value, or both');
  }
  const result = {};
  if (Object.hasOwn(input, 'enabled')) {
    if (typeof input.enabled !== 'boolean') throw new TypeError('Flag enabled must be a boolean');
    result.enabled = input.enabled;
  }
  if (Object.hasOwn(input, 'value')) result.value = flagValue(input.value);
  if (!Object.keys(result).length) throw new TypeError('Flag configuration is empty');
  return result;
}

function flagChanges(entries, isSnapshot = false) {
  if (!Array.isArray(entries)) throw new TypeError('Expected an array of flag configurations');
  const seen = new Set();
  return entries.map(entry => {
    if (!entry || typeof entry !== 'object') throw new TypeError('Expected a flag configuration');
    const {featureId, ...fields} = entry;
    const id = numericId(featureId, 'Feature ID');
    if (seen.has(id)) throw new TypeError(`Duplicate feature ID ${id}`);
    seen.add(id);
    const config = configuration(fields);
    if (isSnapshot && (!Object.hasOwn(config, 'enabled') || !Object.hasOwn(config, 'value'))) {
      throw new TypeError('Snapshot flags must include both enabled and value');
    }
    return {featureId: id, ...config};
  });
}

function createFlagsmithClient({
  baseUrl = process.env.FLAGSMITH_BASE_URL,
  managementKey = process.env.FLAGSMITH_MANAGEMENT_KEY,
  testingEnvironmentIds = (process.env.FLAGSMITH_TEST_ENVIRONMENTS ?? '').split(',').filter(Boolean),
  timeoutMs = Number(process.env.FLAGSMITH_TIMEOUT_MS ?? 5000),
  pageSize,
} = {}) {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password
      || base.pathname !== '/' || base.search || base.hash) {
    throw new TypeError('FLAGSMITH_BASE_URL must be a Flagsmith HTTP(S) origin');
  }
  if (typeof managementKey !== 'string' || !/^\S+$/.test(managementKey)) {
    throw new TypeError('FLAGSMITH_MANAGEMENT_KEY must be set');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new TypeError('FLAGSMITH_TIMEOUT_MS must be a positive timeout in milliseconds');
  }
  const writableIds = new Set(testingEnvironmentIds.map(id =>
    numericId(typeof id === 'string' ? id.trim() : id, 'Testing environment ID')));

  async function request(path, operation, {method = 'GET', body} = {}) {
    const signal = AbortSignal.timeout(timeoutMs);
    const headers = {Accept: 'application/json', Authorization: `Api-Key ${managementKey}`};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    let text;
    try {
      response = await fetch(new URL(path, base), {
        method, headers, signal, redirect: 'manual', body: JSON.stringify(body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new FlagsmithError(`${operation} returned HTTP ${response.status}`, {
          code: 'HTTP_ERROR', status: response.status,
        });
      }
      text = await response.text();
    } catch (error) {
      if (error instanceof FlagsmithError) throw error;
      if (signal.aborted) {
        throw new FlagsmithError(`${operation} timed out after ${timeoutMs} ms`, {code: 'TIMEOUT'});
      }
      throw new FlagsmithError(`${operation} failed to reach Flagsmith`, {code: 'NETWORK_ERROR'});
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new FlagsmithError(`${operation} returned invalid JSON`, {code: 'INVALID_RESPONSE'});
    }
  }

  async function list(path, operation) {
    const first = new URL(path, base);
    const seen = new Set();
    const items = [];
    let next = first;
    while (next) {
      if (next.origin !== first.origin || next.pathname !== first.pathname
          || next.username || next.password || seen.has(next.href)) {
        throw new FlagsmithError(`${operation} returned an unexpected pagination link`, {
          code: 'INVALID_RESPONSE',
        });
      }
      seen.add(next.href);
      const page = await request(next, operation);
      if (Array.isArray(page) && items.length === 0) return page;
      if (!Array.isArray(page?.results) || (page.next !== null && typeof page.next !== 'string')) {
        throw new FlagsmithError(`${operation} returned an invalid list`, {code: 'INVALID_RESPONSE'});
      }
      items.push(...page.results);
      try {
        next = page.next ? new URL(page.next, next) : null;
      } catch {
        throw new FlagsmithError(`${operation} returned an invalid pagination URL`, {
          code: 'INVALID_RESPONSE',
        });
      }
    }
    return items;
  }

  async function getProjects() {
    return list('/api/v1/projects/', 'List projects');
  }

  async function checkConnection() {
    await getProjects();
    return {connected: true};
  }

  async function projectEnvironments(projectId) {
    const id = numericId(projectId, 'Project ID');
    return list(`/api/v1/environments/?project=${id}`, 'List environments');
  }

  async function getEnvironments(projectId) {
    const environments = await projectEnvironments(projectId);
    return environments.map(({id, name, project}) => ({id, name, projectId: project}));
  }

  async function resolveEnvironment(environmentId, write = false) {
    const id = numericId(environmentId, 'Environment ID');
    if (write && !writableIds.has(id)) {
      throw new FlagsmithError(`Environment ${id} is outside the testing allowlist`, {
        code: 'ENVIRONMENT_NOT_ALLOWED',
      });
    }
    let environment;
    for (const project of await getProjects()) {
      environment = (await projectEnvironments(project.id)).find(item => item.id === id);
      if (environment) break;
    }
    if (!environment) {
      throw new FlagsmithError(`Environment ${id} was not found`, {code: 'NOT_FOUND', status: 404});
    }
    if (write && /(?:^|[^a-z0-9])(?:prod(?:uction)?|live)(?:$|[^a-z0-9])/i.test(environment.name)) {
      throw new FlagsmithError(`Environment ${id} is labelled as production`, {
        code: 'ENVIRONMENT_NOT_ALLOWED',
      });
    }
    if (typeof environment.api_key !== 'string' || !/^[a-z0-9_-]+$/i.test(environment.api_key)) {
      throw new FlagsmithError(`Environment ${id} has an invalid API key`, {code: 'INVALID_RESPONSE'});
    }
    return environment;
  }

  async function projectFlags(environment) {
    const params = new URLSearchParams({environment: environment.id});
    if (pageSize !== undefined) params.set('page_size', numericId(pageSize, 'Page size'));
    const projectId = numericId(environment.project, 'Project ID');
    return list(`/api/v1/projects/${projectId}/features/?${params}`, 'List flags');
  }

  async function getFlags(environmentId) {
    const flags = await projectFlags(await resolveEnvironment(environmentId));
    return flags.map(({id, name, type, environment_feature_state: state}) => ({
      featureId: id, name, type, enabled: state?.enabled ?? null,
      value: state?.feature_state_value ?? null,
    }));
  }

  async function checkWritableEnvironment(environmentId) {
    await resolveEnvironment(environmentId, true);
  }

  async function accessFlag(environment, featureId, patch) {
    const id = numericId(featureId, 'Feature ID');
    const path = `/api/__future__/environments/${environment.api_key}/features/${id}/`;
    const response = patch
      ? await request(path, `Update flag ${id}`, {method: 'PATCH', body: {environment_default: patch}})
      : await request(path, `Read flag ${id}`);
    const state = response?.environment_default;
    if (typeof state?.enabled !== 'boolean' || !Object.hasOwn(state, 'value')) {
      throw new FlagsmithError(`Flag ${id} returned an invalid default state`, {code: 'INVALID_RESPONSE'});
    }
    return {featureId: id, enabled: state.enabled, value: flagValue(state.value)};
  }

  async function getFlag(environmentId, featureId) {
    return accessFlag(await resolveEnvironment(environmentId), featureId);
  }

  async function patchFlag(environment, featureId, patch) {
    const state = await accessFlag(environment, featureId, patch);
    if (Object.keys(patch).some(key => !isDeepStrictEqual(patch[key], state[key]))) {
      throw new FlagsmithError(`Flag ${featureId} did not return the requested state`, {
        code: 'UPDATE_MISMATCH',
      });
    }
    return state;
  }

  async function restoreStates(environment, flags) {
    const failures = [];
    for (const original of flags) {
      const {featureId, enabled, value} = original;
      try {
        const current = await accessFlag(environment, featureId);
        const patch = {};
        if (current.enabled !== enabled) patch.enabled = enabled;
        if (!isDeepStrictEqual(current.value, value)) patch.value = value;
        if (!Object.keys(patch).length) continue;
        await patchFlag(environment, featureId, patch);
        if (!isDeepStrictEqual(await accessFlag(environment, featureId), original)) {
          throw new FlagsmithError(`Readback for flag ${featureId} did not match its snapshot`, {
            code: 'RESTORE_MISMATCH',
          });
        }
      } catch (cause) {
        failures.push(new FlagsmithError(`Could not restore flag ${featureId}`, {
          code: 'RESTORE_FAILED', cause,
        }));
      }
    }
    return failures;
  }

  async function applyChanges(environment, changes) {
    const originals = [];
    for (const {featureId} of changes) originals.push(await accessFlag(environment, featureId));
    const attempted = [];
    const updated = [];
    try {
      for (const [index, {featureId, ...patch}] of changes.entries()) {
        attempted.push(originals[index]);
        updated.push(await patchFlag(environment, featureId, patch));
      }
    } catch (cause) {
      const failures = await restoreStates(environment, attempted.reverse());
      const message = failures.length
        ? 'Applying flags failed and rollback was incomplete'
        : 'Applying flags failed and the attempted changes were rolled back';
      throw new AggregateError([cause, ...failures], message, {cause});
    }
    return updated;
  }

  async function updateFlag(environmentId, featureId, config) {
    const change = {featureId: numericId(featureId, 'Feature ID'), ...configuration(config)};
    const [updated] = await applyChanges(await resolveEnvironment(environmentId, true), [change]);
    return updated;
  }

  async function applyCombination(environmentId, combination) {
    const changes = flagChanges(combination);
    return applyChanges(await resolveEnvironment(environmentId, true), changes);
  }

  async function captureSnapshot(environmentId) {
    const environment = await resolveEnvironment(environmentId);
    const flags = [];
    for (const feature of await projectFlags(environment)) {
      flags.push(await accessFlag(environment, feature.id));
    }
    return {
      origin: base.origin, environmentId: environment.id, environmentUuid: environment.uuid, flags,
    };
  }

  async function restoreSnapshot(snapshot) {
    if (snapshot?.origin !== base.origin || typeof snapshot?.environmentUuid !== 'string') {
      throw new TypeError('Snapshot must belong to this Flagsmith instance');
    }
    const flags = flagChanges(snapshot.flags, true);
    const environment = await resolveEnvironment(snapshot.environmentId, true);
    if (environment.uuid !== snapshot.environmentUuid) {
      throw new TypeError('Snapshot must belong to this Flagsmith environment');
    }
    const failures = await restoreStates(environment, flags);
    if (failures.length) throw new AggregateError(failures, 'Flagsmith snapshot restoration failed');
  }

  return {checkConnection, getProjects, getEnvironments, getFlags, getFlag, updateFlag,
    applyCombination, captureSnapshot, restoreSnapshot, checkWritableEnvironment};
}

module.exports = {createFlagsmithClient, FlagsmithError};
