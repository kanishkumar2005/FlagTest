'use strict';

const {constants} = require('node:fs');
const {open, realpath} = require('node:fs/promises');
const {dirname, join, resolve} = require('node:path');
const {pipeline} = require('node:stream/promises');
const express = require('express');
const {z} = require('zod');
const {JobError} = require('../engine/orchestrator');
const {TestValidationError} = require('../engine/interpreter');
const {normalizeTrustedOrigins, resolveTrustedUrl} = require('../services/selenium');
const {isId} = require('./job-registry');
const checkout = require('../../examples/checkout.test.json');
const datasets = require('../../examples/cart-datasets.json');

const integer = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int());
const positiveId = integer.pipe(z.number().positive());
const pagination = z.strictObject({
  limit: integer.pipe(z.number().min(1).max(100)).optional(),
  offset: integer.pipe(z.number().min(0)).optional(),
});
const uuid = z.string().refine(isId);
const emptyBody = z.strictObject({});
const localHosts = new Set(['127.0.0.1', '[::1]', '::1', 'localhost', 'flagtest']);

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function upstream(operation) {
  try {
    return await operation();
  } catch (error) {
    if (error.status === 404) throw new HttpError(404, 'NOT_FOUND', 'Flagsmith resource was not found');
    throw new HttpError(502, 'FLAGSMITH_UNAVAILABLE', 'Flagsmith request failed');
  }
}

async function connection(check) {
  try {
    return {connected: (await check()).connected === true};
  } catch {
    return {connected: false};
  }
}

function validateEmptyBody(req) {
  if ((Number(req.get('Content-Length')) > 0 || req.get('Transfer-Encoding'))
      && !req.is('application/json')) {
    throw new HttpError(415, 'INVALID_CONTENT_TYPE', 'Use application/json for request bodies');
  }
  emptyBody.parse(req.body ?? {});
}

async function streamArtifact(res, root, path, jobId, artifactId) {
  let file;
  try {
    const filePath = await realpath(path);
    const canonical = join(await realpath(root), 'jobs', jobId, `${artifactId}.png`);
    if (filePath !== canonical) throw new Error('Artifact path mismatch');
    file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await file.stat()).isFile()) throw new Error('Artifact is not a file');
  } catch {
    await file?.close();
    throw new HttpError(404, 'ARTIFACT_NOT_FOUND', 'Screenshot was not found');
  }
  res.type('png');
  await pipeline(file.createReadStream(), res);
}

function respondToError(error, _req, res, next) {
  if (res.headersSent) return next(error);
  let response = error;
  if (!(response instanceof HttpError)) {
    const errors = {
      JOB_NOT_FOUND: [404, 'Job was not found'],
      ENVIRONMENT_NOT_ALLOWED: [403, 'Environment is outside the testing allowlist'],
      NAVIGATION_BLOCKED: [403, 'URL is outside the trusted application origins'],
      ENVIRONMENT_BUSY: [409, 'A job or recovery is using this environment'],
      RESTORE_FAILED: [409, 'Flag recovery failed and still requires inspection'],
      INVALID_DATASET_CASE: [400, 'Each flag combination must match exactly one dataset case'],
    };
    const known = (error instanceof JobError || error instanceof TestValidationError
      || error.name === 'SeleniumError') && errors[error.code];
    if (known) response = new HttpError(known[0], error.code, known[1]);
    else if (error.type === 'entity.too.large') {
      response = new HttpError(413, 'REQUEST_TOO_LARGE', 'Request body exceeds 256 KB');
    } else if (error instanceof z.ZodError || error instanceof TestValidationError
        || error instanceof RangeError || error.type === 'entity.parse.failed' || error instanceof URIError) {
      response = new HttpError(400, 'INVALID_REQUEST', 'Request parameters or job configuration are invalid');
    } else if (error.status === 400 || error.status === 415) {
      response = new HttpError(error.status, 'INVALID_REQUEST', 'Request body could not be parsed');
    } else {
      response = new HttpError(500, 'INTERNAL_ERROR', 'The daemon could not complete the request');
    }
  }
  res.status(response.status).json({error: {code: response.code, message: response.message}});
}

function createApp({
  engine, registry, queue, recovery, flagsmith, selenium, testingEnvironmentIds,
  trustedOrigins, artifactDirectory, cartUrl, redact, containsSecret,
}) {
  const origins = normalizeTrustedOrigins(trustedOrigins);
  const allowed = new Set(testingEnvironmentIds);
  const root = resolve(artifactDirectory);
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  app.set('json replacer', (_, value) => redact(value));
  app.use((req, res, next) => {
    res.set({'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
    if (!localHosts.has(req.hostname?.toLowerCase())) {
      return next(new HttpError(403, 'UNTRUSTED_HOST', 'Use the local FlagTest service hostname'));
    }
    if (req.method === 'POST' && req.get('Origin')
        && req.get('Origin') !== `${req.protocol}://${req.get('Host')}`) {
      return next(new HttpError(403, 'UNTRUSTED_ORIGIN', 'Cross-origin writes are unavailable'));
    }
    next();
  });
  app.use(express.json({limit: '256kb'}));

  function assertAllowed(environmentId) {
    if (!allowed.has(environmentId)) {
      throw new HttpError(403, 'ENVIRONMENT_NOT_ALLOWED', 'Environment is outside the testing allowlist');
    }
  }

  app.get('/health', (_, res) => {
    if (!registry.ping()) throw new HttpError(503, 'DATABASE_UNAVAILABLE', 'Database is not ready');
    res.json({status: 'ok'});
  });

  app.get('/api/connections', async (_, res) => {
    const [flagsmithStatus, seleniumStatus, pending] = await Promise.all([
      connection(flagsmith.checkConnection), connection(selenium.checkConnection), recovery.list(),
    ]);
    res.json({flagsmith: flagsmithStatus, selenium: seleniumStatus,
      recoveryEnvironmentIds: pending.filter(id => allowed.has(id) && !queue.isActiveIn(id))});
  });

  app.get('/api/projects', async (_, res) => {
    const projects = await upstream(() => flagsmith.getProjects());
    res.json({projects: projects.map(({id, name}) => ({id, name}))});
  });

  app.get('/api/projects/:projectId/environments', async (req, res) => {
    const id = positiveId.parse(req.params.projectId);
    const environments = await upstream(() => flagsmith.getEnvironments(id));
    res.json({environments: environments.filter(environment => allowed.has(environment.id))});
  });

  app.get('/api/environments/:environmentId/flags', async (req, res) => {
    const id = positiveId.parse(req.params.environmentId);
    assertAllowed(id);
    res.json({flags: await upstream(() => flagsmith.getFlags(id))});
  });

  app.post('/api/jobs', async (req, res) => {
    if (!req.is('application/json')) {
      throw new HttpError(415, 'INVALID_CONTENT_TYPE', 'Send job configurations as application/json');
    }
    if (containsSecret(req.body)) {
      throw new HttpError(400, 'INVALID_REQUEST', 'Job configurations cannot contain server credentials');
    }
    const environmentId = z.number().int().positive().parse(req.body?.environmentId);
    assertAllowed(environmentId);
    if (!queue.isActiveIn(environmentId) && await recovery.has(environmentId)) {
      throw new HttpError(409, 'RECOVERY_REQUIRED', 'Resolve the pending environment snapshot first');
    }
    const {jobId, status} = engine.createJob(req.body);
    queue.enqueue(jobId);
    res.status(202).location(`/api/jobs/${jobId}`).json({jobId, status});
  });

  app.get('/api/jobs', (req, res) => {
    const {limit = 20, offset = 0} = pagination.parse(req.query);
    res.json({jobs: registry.list(limit, offset), limit, offset});
  });

  app.get('/api/jobs/:jobId', (req, res) => {
    res.json(engine.getJobStatus(uuid.parse(req.params.jobId)));
  });

  app.get('/api/jobs/:jobId/results', (req, res) => {
    const jobId = uuid.parse(req.params.jobId);
    const report = engine.getJobResults(jobId);
    res.json({...report, results: report.results.map(({screenshotPath: _, artifactId, ...result}) => ({
      ...result,
      screenshot: artifactId === null ? null : {id: artifactId,
        url: `/api/jobs/${jobId}/artifacts/${artifactId}`},
    }))});
  });

  app.post('/api/jobs/:jobId/cancel', (req, res) => {
    validateEmptyBody(req);
    res.json(engine.cancelJob(uuid.parse(req.params.jobId)));
  });

  app.post('/api/environments/:environmentId/recover', async (req, res) => {
    validateEmptyBody(req);
    const id = positiveId.parse(req.params.environmentId);
    assertAllowed(id);
    if (queue.isActiveIn(id)) throw new HttpError(409, 'ENVIRONMENT_BUSY', 'A job is using this environment');
    if (!await recovery.has(id)) throw new HttpError(404, 'RECOVERY_NOT_FOUND', 'No recovery snapshot exists');
    let owner;
    try {
      ({jobId: owner} = await recovery.load(id));
    } catch {
      throw new HttpError(409, 'RESTORE_FAILED', 'Flag recovery snapshot could not be read');
    }
    const result = await engine.recoverEnvironment(id);
    if (isId(owner) && registry.get(owner)?.report.environmentId === id) {
      registry.updateReport(owner, {restoration: {status: 'restored'}});
    }
    res.json(result);
  });

  app.get('/api/jobs/:jobId/artifacts/:artifactId', async (req, res) => {
    const jobId = uuid.parse(req.params.jobId);
    const artifactId = uuid.parse(req.params.artifactId);
    const path = registry.artifactPath(jobId, artifactId);
    if (!path) throw new HttpError(404, 'ARTIFACT_NOT_FOUND', 'Screenshot was not found');
    await streamArtifact(res, root, path, jobId, artifactId);
  });

  app.get('/api/examples/cart', async (_, res) => {
    const projects = await upstream(() => flagsmith.getProjects());
    const project = projects.find(item => item.name === 'FlagTest Demo');
    const environments = project ? await upstream(() => flagsmith.getEnvironments(project.id)) : [];
    const environment = environments.find(item => item.name === 'FlagTest Testing' && allowed.has(item.id));
    if (!environment) throw new HttpError(404, 'DEMO_NOT_FOUND', 'The allowlisted demo environment was not found');
    res.json({
      targetUrl: resolveTrustedUrl(cartUrl, origins),
      environmentId: environment.id,
      flags: {discount_enabled: [true, false], tax_enabled: [true, false], new_checkout: [true, false]},
      datasets,
      steps: checkout.steps,
      probe: {url: '/__test/flags', flagsPath: ['flags'], timeoutMs: 5000, intervalMs: 100},
      maxExecutions: 16,
    });
  });

  app.get('/vendor/bootstrap.min.css', (_, res) => {
    res.sendFile(require.resolve('bootstrap/dist/css/bootstrap.min.css'));
  });
  app.get('/vendor/chart.umd.js', (_, res) => {
    res.sendFile(join(dirname(require.resolve('chart.js')), 'chart.umd.js'));
  });
  app.use(express.static(join(__dirname, '..', 'public'), {setHeaders(res) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  }}));

  app.use((_, res) => res.status(404).json({error: {code: 'NOT_FOUND', message: 'Route was not found'}}));
  app.use(respondToError);
  return app;
}

module.exports = {createApp};
