'use strict';

const {mkdirSync} = require('node:fs');
const {basename, dirname, join, resolve} = require('node:path');
const {DatabaseSync} = require('node:sqlite');

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function isId(value) {
  return typeof value === 'string' && uuidPattern.test(value);
}

function createSqliteJobRegistry({databasePath, artifactDirectory, redact = value => value}) {
  if (databasePath !== ':memory:') mkdirSync(dirname(databasePath), {recursive: true, mode: 0o700});
  const root = resolve(artifactDirectory);
  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
      created_at TEXT NOT NULL,
      config_json TEXT NOT NULL,
      executions_json TEXT NOT NULL,
      report_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS test_results (
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      artifact_id TEXT,
      result_json TEXT NOT NULL,
      PRIMARY KEY (job_id, position),
      UNIQUE (job_id, artifact_id)
    );
    CREATE INDEX IF NOT EXISTS jobs_created_at ON jobs(created_at, id);
  `);
  const statements = {
    insert: database.prepare(`
      INSERT INTO jobs (id, status, created_at, config_json, executions_json, report_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    job: database.prepare('SELECT * FROM jobs WHERE id = ?'),
    update: database.prepare('UPDATE jobs SET status = ?, report_json = ? WHERE id = ?'),
    results: database.prepare(`
      SELECT artifact_id, result_json FROM test_results WHERE job_id = ? ORDER BY position
    `),
    count: database.prepare('SELECT count(*) AS count FROM test_results WHERE job_id = ?'),
    append: database.prepare(`
      INSERT INTO test_results (job_id, position, artifact_id, result_json) VALUES (?, ?, ?, ?)
    `),
    artifact: database.prepare('SELECT 1 FROM test_results WHERE job_id = ? AND artifact_id = ?'),
    list: database.prepare('SELECT report_json FROM jobs ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?'),
    interrupted: database.prepare("SELECT id, status, report_json FROM jobs WHERE status IN ('queued', 'running')"),
    ping: database.prepare('SELECT 1 AS ok'),
  };
  const serialize = value => JSON.stringify(value, (_, item) => redact(item));

  function transaction(operation) {
    database.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      database.exec('COMMIT');
      return result;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }

  function writeReport(report, id) {
    statements.update.run(report.status, serialize(report), id);
  }

  function pathFor(jobId, artifactId) {
    return join(root, 'jobs', jobId, `${artifactId}.png`);
  }

  function identifyScreenshot(jobId, path) {
    if (path == null) return null;
    const artifactId = basename(path, '.png');
    if (!isId(jobId) || !isId(artifactId) || path !== pathFor(jobId, artifactId)) {
      throw new Error('Screenshot is outside the job artifact directory');
    }
    return artifactId;
  }

  return {
    insert({config, executions, report: {results, ...report}}) {
      if (!isId(report.jobId) || results.length !== 0) throw new Error('Invalid initial job record');
      const createdAt = new Date().toISOString();
      statements.insert.run(report.jobId, report.status, createdAt, serialize(config), serialize(executions),
        serialize({...report, createdAt}));
    },
    get(id) {
      const row = statements.job.get(id);
      if (!row) return undefined;
      const results = statements.results.all(id).map(({artifact_id: artifactId, result_json: json}) => ({
        ...JSON.parse(json),
        artifactId,
        screenshotPath: artifactId === null ? null : pathFor(id, artifactId),
      }));
      return {config: JSON.parse(row.config_json), executions: JSON.parse(row.executions_json),
        report: {...JSON.parse(row.report_json), results}};
    },
    updateReport(id, {results, ...patch}) {
      transaction(() => {
        const row = statements.job.get(id);
        if (!row) throw new Error('Job is missing from the registry');
        if (results !== undefined) {
          const {count} = statements.count.get(id);
          if (results.length < count) throw new Error('Job results must be appended');
          for (let position = count; position < results.length; position += 1) {
            const {screenshotPath, artifactId: _, ...result} = results[position];
            statements.append.run(id, position, identifyScreenshot(id, screenshotPath), serialize(result));
          }
        }
        writeReport({...JSON.parse(row.report_json), ...patch}, id);
      });
    },
    list(limit, offset) {
      return statements.list.all(limit, offset).map(row => JSON.parse(row.report_json));
    },
    artifactPath(jobId, artifactId) {
      if (!isId(jobId) || !isId(artifactId) || !statements.artifact.get(jobId, artifactId)) return null;
      return pathFor(jobId, artifactId);
    },
    markInterrupted(pendingEnvironments) {
      return transaction(() => {
        const rows = statements.interrupted.all();
        const completedAt = new Date().toISOString();
        for (const row of rows) {
          const report = JSON.parse(row.report_json);
          const running = row.status === 'running';
          if (running && pendingEnvironments.has(report.environmentId)) {
            report.restoration = {status: 'recovery_required'};
          } else if (running && report.restoration.status === 'pending') {
            // The engine removes a snapshot only after successful flag readback.
            report.restoration = {status: 'restored'};
          }
          writeReport({
            ...report, status: running ? 'failed' : 'cancelled', completedAt,
            error: {code: 'DAEMON_RESTARTED', message: running
              ? 'The daemon stopped before the job completed'
              : 'The daemon stopped before the queued job started'},
          }, row.id);
        }
        return rows.length;
      });
    },
    ping: () => statements.ping.get().ok === 1,
    close: () => database.close(),
  };
}

module.exports = {createSqliteJobRegistry, isId};
