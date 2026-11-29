'use strict';

const {randomUUID} = require('node:crypto');
const {join, resolve} = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const {z} = require('zod');
const {createFlagsmithClient} = require('../services/flagsmith');
const {createSeleniumConnector, normalizeTrustedOrigins, resolveTrustedUrl} = require('../services/selenium');
const {DEFAULT_MAX_EXECUTIONS, countExecutions, generateExecutions} = require('./combinations');
const {prepareTest, runTest} = require('./interpreter');
const {waitForPropagation} = require('./propagation');
const {createRecoveryStore} = require('./recovery-store');

const positiveId = z.number().int().positive();
const timeout = positiveId.max(2_147_483_647);
const nonEmpty = z.string().trim().min(1);
const flagValue = z.union([
  z.strictObject({type: z.literal('string'), value: z.string()}),
  z.strictObject({type: z.literal('boolean'), value: z.enum(['true', 'false'])}),
  z.strictObject({type: z.literal('integer'), value: z.string().regex(/^(?:0|-?[1-9]\d*)$/)}),
  z.null(),
]);
const candidate = z.union([
  z.boolean(),
  z.strictObject({enabled: z.boolean().optional(), value: flagValue.optional()})
    .refine(config => config.enabled !== undefined || config.value !== undefined),
]);
const datasetSchema = z.record(z.string(), z.json());
const jobSchema = z.strictObject({
  targetUrl: nonEmpty,
  environmentId: positiveId,
  flags: z.record(nonEmpty, z.array(candidate).min(1)),
  datasets: z.array(datasetSchema).min(1).optional(),
  steps: z.array(z.unknown()).min(1),
  maxExecutions: positiveId.optional(),
  browser: z.strictObject({
    commandTimeoutMs: timeout.optional(), pageLoadTimeoutMs: timeout.optional(),
    waitTimeoutMs: timeout.optional(),
  }).default({}),
  probe: z.strictObject({
    url: nonEmpty, flagsPath: z.array(nonEmpty).default([]),
    timeoutMs: timeout.default(5000), intervalMs: timeout.default(100),
  }).optional(),
});

class JobError extends Error {
  constructor(code, message, cause) {
    super(message, {cause});
    this.name = 'JobError';
    this.code = code;
  }
}

function createMemoryJobRegistry() {
  const jobs = new Map();
  return {
    insert: job => jobs.set(job.report.jobId, job),
    get: id => jobs.get(id),
    updateReport(id, patch) {
      const record = jobs.get(id);
      record.report = {...record.report, ...patch};
    },
  };
}

function patchFor(candidateValue) {
  return typeof candidateValue === 'boolean' ? {enabled: candidateValue} : candidateValue;
}

function selectFlags(config, available, snapshot) {
  const ids = new Map(available.map(flag => [flag.name, flag.featureId]));
  const originals = new Map(snapshot.flags.map(flag => [flag.featureId, flag]));
  return Object.entries(config).map(([name, candidates]) => {
    const original = originals.get(ids.get(name));
    if (!original) throw new JobError('UNKNOWN_FLAG', `Flag ${name} has no environment default`);
    const fields = [...new Set(candidates.flatMap(value => Object.keys(patchFor(value))))];
    return {name, original, fields};
  });
}

function desiredFlags(selected, choices) {
  return selected.map(({name, original}) => ({...original, ...patchFor(choices[name])}));
}

function changedFlags(current, desired) {
  return desired.flatMap(({featureId, enabled, value}, index) => {
    const previous = current[index];
    const patch = {};
    if (enabled !== previous.enabled) patch.enabled = enabled;
    if (!isDeepStrictEqual(value, previous.value)) patch.value = value;
    return Object.keys(patch).length ? [{featureId, ...patch}] : [];
  });
}

function probeExpectations(selected, desired) {
  return Object.fromEntries(selected.map(({name, fields}, index) => [
    name, Object.fromEntries(fields.map(field => [field, desired[index][field]])),
  ]));
}

function sameSnapshot(expected, actual) {
  const normalized = ({flags, ...scope}) => ({
    ...scope, flags: [...flags].sort((a, b) => a.featureId - b.featureId),
  });
  return isDeepStrictEqual(normalized(expected), normalized(actual));
}

async function stage(code, message, operation) {
  try {
    return await operation();
  } catch (cause) {
    throw new JobError(code, message, cause);
  }
}

function splitSetting(value) {
  return (value ?? '').split(',').map(item => item.trim()).filter(Boolean);
}

function createOrchestrationEngine({
  trustedOrigins = splitSetting(process.env.FLAGTEST_TRUSTED_ORIGINS),
  testingEnvironmentIds = splitSetting(process.env.FLAGSMITH_TEST_ENVIRONMENTS).map(Number),
  artifactDirectory = process.env.FLAGTEST_ARTIFACT_DIR ?? './artifacts',
  maxExecutions = DEFAULT_MAX_EXECUTIONS,
  registry = createMemoryJobRegistry(),
  flagsmith = createFlagsmithClient({testingEnvironmentIds}),
  createBrowser = options => createSeleniumConnector(options),
  executeTest = runTest,
  resolveDataset = ({dataset}) => dataset,
  fetchProbe = fetch,
} = {}) {
  const origins = normalizeTrustedOrigins(trustedOrigins);
  const allowed = new Set(z.array(positiveId).parse(testingEnvironmentIds));
  const limit = positiveId.parse(maxExecutions);
  const artifacts = resolve(artifactDirectory);
  const recovery = createRecoveryStore(join(artifacts, 'recovery'));
  const environmentLocks = new Set();
  let browserQueue = Promise.resolve();

  function withBrowserSlot(task) {
    const next = browserQueue.then(task);
    browserQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  function assertAllowed(environmentId) {
    if (!allowed.has(environmentId)) {
      throw new JobError('ENVIRONMENT_NOT_ALLOWED', 'Environment is outside the testing allowlist');
    }
  }

  function lock(environmentId) {
    if (environmentLocks.has(environmentId)) {
      throw new JobError('ENVIRONMENT_BUSY', 'Another job or recovery is using this environment');
    }
    environmentLocks.add(environmentId);
  }

  function get(id) {
    const job = registry.get(id);
    if (!job) throw new JobError('JOB_NOT_FOUND', 'Job was not found');
    return job;
  }

  function getJobStatus(id) {
    const {results, ...report} = get(id).report;
    return structuredClone(report);
  }

  function getJobResults(id) {
    return structuredClone(get(id).report);
  }

  function createJob(input) {
    const config = jobSchema.parse(input);
    assertAllowed(config.environmentId);
    config.targetUrl = resolveTrustedUrl(config.targetUrl, origins);
    if (config.probe) config.probe.url = resolveTrustedUrl(config.probe.url, origins, config.targetUrl);
    const executionCount = countExecutions(config);
    const executions = generateExecutions(config, {
      maxExecutions: Math.min(config.maxExecutions ?? limit, limit),
    }).map(execution => {
      const dataset = datasetSchema.parse(resolveDataset(structuredClone(execution)));
      prepareTest({steps: config.steps}, {
        targetUrl: config.targetUrl, trustedOrigins: [...origins], dataset, flags: execution.flags,
      });
      return {...execution, dataset};
    });
    const jobId = randomUUID();
    registry.insert({
      config: structuredClone(config), executions,
      report: {
        jobId, environmentId: config.environmentId, status: 'queued',
        startedAt: null, completedAt: null, cancellationRequested: false,
        executionCount, progress: {completed: 0, total: executionCount},
        counts: {passed: 0, failed: 0, error: 0}, results: [],
        restoration: {status: 'not_needed'}, error: null,
        propagation: config.probe ? {status: 'pending'}
          : {status: 'unverified', reason: 'No application-level probe configured'},
      },
    });
    return getJobStatus(jobId);
  }

  function cancelJob(id) {
    const {status} = get(id).report;
    if (status === 'queued') {
      registry.updateReport(id, {
        status: 'cancelled', cancellationRequested: true, completedAt: new Date().toISOString(),
      });
    }
    if (status === 'running') registry.updateReport(id, {cancellationRequested: true});
    return getJobStatus(id);
  }

  function recordExecution(id, execution, outcome) {
    const {results, counts, progress, propagation} = get(id).report;
    registry.updateReport(id, {
      results: [...results, {...execution, ...outcome, propagation}],
      counts: {...counts, [outcome.status]: counts[outcome.status] + 1},
      progress: {...progress, completed: progress.completed + 1},
    });
  }

  async function restore(environmentId, snapshot) {
    await flagsmith.restoreSnapshot(snapshot);
    if (!sameSnapshot(snapshot, await flagsmith.captureSnapshot(environmentId))) {
      throw new JobError('RESTORE_MISMATCH', 'Original flag state did not match readback');
    }
    await recovery.remove(environmentId);
  }

  async function recoverEnvironment(environmentId) {
    assertAllowed(positiveId.parse(environmentId));
    lock(environmentId);
    try {
      return await stage('RESTORE_FAILED', 'Recovery failed. The environment still requires inspection', async () => {
        const {snapshot} = await recovery.load(environmentId);
        if (snapshot.environmentId !== environmentId) throw new Error('Recovery environment mismatch');
        await restore(environmentId, snapshot);
        return {environmentId, status: 'restored'};
      });
    } finally {
      environmentLocks.delete(environmentId);
    }
  }

  async function verifyServices(config) {
    await stage('FLAGSMITH_UNAVAILABLE', 'Flagsmith connection could not be verified', async () => {
      if (!(await flagsmith.checkConnection()).connected) throw new Error('Flagsmith is not connected');
    });
    return stage('SELENIUM_UNAVAILABLE', 'Selenium readiness could not be verified', async () => {
      const connector = createBrowser(config.browser);
      await withBrowserSlot(async () => {
        if (!(await connector.checkConnection()).connected) throw new Error('Selenium is not ready');
      });
      return connector;
    });
  }

  async function executeCases(id, job, connector, selected, snapshot, onSaved) {
    const {config, executions} = job;
    const environmentId = config.environmentId;
    let current = selected.map(({original}) => original);
    let lastVerified;
    let saved = false;
    const cancelled = () => get(id).report.cancellationRequested;
    for (const execution of executions) {
      if (cancelled()) break;
      const start = performance.now();
      let outcome;
      try {
        const desired = desiredFlags(selected, execution.flags);
        const changes = changedFlags(current, desired);
        if (changes.length) {
          if (!saved) {
            await stage('SNAPSHOT_PERSIST_FAILED', 'Could not persist the flag recovery snapshot',
              () => recovery.save(environmentId, {jobId: id, snapshot}));
            saved = true;
            onSaved();
          }
          if (cancelled()) break;
          await stage('FLAG_APPLY_FAILED', 'Could not apply the flag combination',
            () => flagsmith.applyCombination(environmentId, changes));
          current = desired;
        }
        if (cancelled()) break;
        if (config.probe && !isDeepStrictEqual(lastVerified, desired)) {
          registry.updateReport(id, {propagation: {status: 'pending'}});
          const propagated = await waitForPropagation(config.probe, probeExpectations(selected, desired), fetchProbe);
          if (!propagated) {
            registry.updateReport(id, {propagation: {status: 'failed'}});
            throw new JobError('PROPAGATION_TIMEOUT', 'Application probe did not confirm the requested flag state');
          }
          registry.updateReport(id, {propagation: {status: 'verified'}});
          lastVerified = desired;
        }
        outcome = await withBrowserSlot(() => cancelled() ? null : executeTest({steps: config.steps}, {
          connector, targetUrl: config.targetUrl, trustedOrigins: [...origins],
          dataset: execution.dataset, flags: execution.flags,
          screenshotDirectory: join(artifacts, 'jobs', id),
        }));
        if (outcome === null) break;
        if (!['passed', 'failed', 'error'].includes(outcome?.status)) {
          throw new JobError('BROWSER_EXECUTION_FAILED', 'Browser execution returned an invalid outcome');
        }
      } catch (error) {
        const {code, message} = publicError(error);
        recordExecution(id, execution, {
          status: 'error', steps: [], expected: null, actual: null, failedStepIndex: null,
          errorCode: code, errorMessage: message, screenshotPath: null,
          durationMs: Math.round(performance.now() - start),
        });
        throw error;
      }
      recordExecution(id, execution, redactOutcome(outcome));
      if (outcome.status === 'error') {
        throw new JobError('BROWSER_EXECUTION_FAILED', 'Browser execution failed');
      }
    }
  }

  async function runJob(id) {
    const job = get(id);
    const {environmentId} = job.config;
    if (job.report.status !== 'queued') throw new JobError('JOB_NOT_QUEUED', 'Only queued jobs can run');
    registry.updateReport(id, {status: 'running', startedAt: new Date().toISOString()});
    let status = 'completed';
    let failure = null;
    let locked = false;
    let saved = false;
    let snapshot;
    try {
      const connector = await verifyServices(job.config);
      if (!get(id).report.cancellationRequested) {
        assertAllowed(environmentId);
        lock(environmentId);
        locked = true;
        if (await recovery.has(environmentId)) {
          throw new JobError('RECOVERY_REQUIRED', 'This environment has a pending flag recovery snapshot');
        }
        await stage('ENVIRONMENT_NOT_ALLOWED', 'Flagsmith did not confirm write access to the testing environment',
          () => flagsmith.checkWritableEnvironment(environmentId));
        snapshot = await stage('SNAPSHOT_FAILED', 'Could not read the original flag configuration',
          () => flagsmith.captureSnapshot(environmentId));
        const available = await stage('FLAG_LOOKUP_FAILED', 'Could not read the available flags',
          () => flagsmith.getFlags(environmentId));
        const selected = selectFlags(job.config.flags, available, snapshot);
        await executeCases(id, job, connector, selected, snapshot, () => {
          saved = true;
          registry.updateReport(id, {restoration: {status: 'pending'}});
        });
      }
    } catch (error) {
      status = 'failed';
      failure = publicError(error);
    } finally {
      try {
        if (saved) {
          try {
            await restore(environmentId, snapshot);
            registry.updateReport(id, {restoration: {status: 'restored'}});
          } catch {
            registry.updateReport(id, {restoration: {
              status: 'failed', errorCode: 'RESTORE_FAILED',
              errorMessage: 'Flags could not be restored or verified. Recovery must be resolved.',
            }});
          }
        }
      } finally {
        if (locked) environmentLocks.delete(environmentId);
        if (status === 'completed' && get(id).report.cancellationRequested) status = 'cancelled';
        registry.updateReport(id, {status, error: failure, completedAt: new Date().toISOString()});
      }
    }
    return getJobResults(id);
  }

  return {createJob, runJob, getJobStatus, getJobResults, cancelJob, recoverEnvironment};
}

function publicError(error) {
  return error instanceof JobError ? {code: error.code, message: error.message}
    : {code: 'JOB_FAILED', message: 'The execution pipeline could not complete'};
}

function redactOutcome(outcome) {
  if (outcome.status !== 'error' && !outcome.screenshotError) return outcome;
  return {
    ...outcome,
    errorMessage: outcome.status === 'error' ? 'Browser execution failed' : outcome.errorMessage,
    steps: outcome.steps.map(step => step.status === 'error'
      ? {...step, errorMessage: 'Browser operation failed'} : step),
    screenshotError: outcome.screenshotError ? 'Could not save the browser screenshot' : null,
  };
}

module.exports = {createOrchestrationEngine, createMemoryJobRegistry, JobError};
