'use strict';

const {join, resolve} = require('node:path');
const {z} = require('zod');
const {createFlagsmithClient} = require('../services/flagsmith');
const {createSeleniumConnector} = require('../services/selenium');
const {createOrchestrationEngine} = require('../engine/orchestrator');
const {createRecoveryStore} = require('../engine/recovery-store');
const {resolveCaseDataset} = require('./case-datasets');
const {createSqliteJobRegistry} = require('./job-registry');
const {createJobQueue} = require('./job-queue');
const {createApp} = require('./app');

function csv(value) {
  return (value ?? '').split(',').map(item => item.trim()).filter(Boolean);
}

function protectSecrets(secrets) {
  const values = secrets.filter(value => typeof value === 'string' && value.length > 0);
  return {
    redact: value => typeof value === 'string'
      ? values.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value) : value,
    containsSecret(value) {
      const json = JSON.stringify(value);
      return json !== undefined && values.some(secret => json.includes(JSON.stringify(secret).slice(1, -1)));
    },
  };
}

async function createFlagTestService({
  databasePath = process.env.FLAGTEST_DATABASE_PATH ?? './artifacts/flagtest.sqlite',
  artifactDirectory = process.env.FLAGTEST_ARTIFACT_DIR ?? './artifacts',
  trustedOrigins = csv(process.env.FLAGTEST_TRUSTED_ORIGINS),
  testingEnvironmentIds = csv(process.env.FLAGSMITH_TEST_ENVIRONMENTS).map(Number),
  cartUrl = process.env.FLAGTEST_CART_URL ?? 'http://sample-app:3000/',
  secrets = [process.env.FLAGSMITH_MANAGEMENT_KEY],
  flagsmith = createFlagsmithClient({testingEnvironmentIds}),
  createBrowser = options => createSeleniumConnector(options),
  executeTest,
  fetchProbe,
  reportQueueError = () => console.error('A queued job could not be finalized'),
} = {}) {
  const root = resolve(artifactDirectory);
  const {redact, containsSecret} = protectSecrets(secrets);
  const registry = createSqliteJobRegistry({databasePath, artifactDirectory: root, redact});
  try {
    const recovery = createRecoveryStore(join(root, 'recovery'));
    const engine = createOrchestrationEngine({
      registry, artifactDirectory: root, trustedOrigins, testingEnvironmentIds, flagsmith,
      createBrowser, executeTest, fetchProbe, resolveDataset: resolveCaseDataset,
    });
    const queue = createJobQueue(engine, id => {
      reportQueueError();
      try {
        const status = engine.getJobStatus(id);
        if (status.status === 'running' || status.status === 'queued') {
          registry.updateReport(id, {
            status: 'failed', completedAt: new Date().toISOString(),
            error: {code: 'QUEUE_ERROR', message: 'Job execution could not be finalized'},
          });
        }
      } catch {
        reportQueueError();
      }
    });
    const app = createApp({
      engine, registry, queue, recovery, flagsmith, selenium: createBrowser({}),
      testingEnvironmentIds, trustedOrigins, artifactDirectory: root, cartUrl, redact, containsSecret,
    });
    const interrupted = registry.markInterrupted(new Set(await recovery.list()));
    return {
      app, interrupted,
      async close() {
        try {
          await queue.stop();
        } finally {
          registry.close();
        }
      },
    };
  } catch (error) {
    registry.close();
    throw error;
  }
}

async function main() {
  process.umask(0o077);
  const port = z.coerce.number().int().min(1).max(65535).parse(process.env.FLAGTEST_PORT ?? 3001);
  const service = await createFlagTestService();
  const server = service.app.listen(port, process.env.FLAGTEST_HOST ?? '127.0.0.1', () => {
    console.log(`FlagTest is listening on port ${port}`);
    if (service.interrupted) console.log(`Marked ${service.interrupted} interrupted jobs`);
  });
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    try {
      await Promise.all([new Promise((done, reject) => {
        server.close(error => error ? reject(error) : done());
      }), service.close()]);
    } catch {
      console.error('FlagTest shutdown did not finish cleanly');
      process.exitCode = 1;
    }
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  server.once('error', async () => {
    console.error('FlagTest could not listen on the configured address');
    await service.close();
    process.exitCode = 1;
  });
}

if (require.main === module) {
  main().catch(() => {
    console.error('FlagTest startup failed. Check the service configuration and the persistent data directory.');
    process.exitCode = 1;
  });
}

module.exports = {createFlagTestService};
