# FlagTest HTTP API

## Start the daemon

Use Node.js 24 for host commands. Put the Flagsmith organization Management API key and the numeric ID of the isolated testing environment in the local `.env`. Set `FLAGSMITH_TEST_ENVIRONMENT_KEY` to that environment's SDK key for the sample cart. See `.env.example` for the available settings.

```sh
docker compose up -d --build --wait sample-app
docker compose up -d --build --wait flagtest
curl --fail --silent --show-error http://127.0.0.1:3001/health
```

The host endpoint is `http://127.0.0.1:3001`. Compose containers on the trusted network use `http://flagtest:3001`. The `flagtest-data` volume stores SQLite, screenshots, and recovery snapshots under `/data`. Keep that volume when restarting the daemon. When running the daemon directly, `FLAGTEST_DATABASE_PATH` and `FLAGTEST_ARTIFACT_DIR` select its persistent paths.

## Routes

| Method and path | Successful response |
| --- | --- |
| `GET /` | `200` with the same-origin dashboard HTML. |
| `GET /health` | `200` with `{"status":"ok"}` when the database is ready. |
| `GET /api/connections` | `200` with `flagsmith.connected`, `selenium.connected`, and `recoveryEnvironmentIds`. The Selenium field reflects Grid readiness to take a session. |
| `GET /api/projects` | `200` with `projects`, an array of objects with numeric `id` and `name`. |
| `GET /api/projects/:projectId/environments` | `200` with `environments`, filtered to the operator's testing allowlist. |
| `GET /api/environments/:environmentId/flags` | `200` with `flags`, including each feature ID, name, type, enabled state, and value. |
| `GET /api/examples/cart` | `200` with a complete 16-case job configuration for the allowlisted demo environment. |
| `POST /api/jobs` | `202` with `{"jobId":"<UUID>","status":"queued"}` and a `Location` header for polling. |
| `GET /api/jobs?limit=20&offset=0` | `200` with `jobs`, `limit`, and `offset`. The limit is 1–100. The newest jobs are listed first. |
| `GET /api/jobs/:jobId` | `200` with a job status summary. |
| `GET /api/jobs/:jobId/results` | `200` with the job summary and all executions recorded so far in `results`. |
| `POST /api/jobs/:jobId/cancel` | `200` with the updated job summary. A running job finishes its current execution and restores flags. |
| `POST /api/environments/:environmentId/recover` | `200` with `{"environmentId":1,"status":"restored"}` after verified recovery. |
| `GET /api/jobs/:jobId/artifacts/:artifactId` | `200` with the job's recorded PNG as `image/png`. |

Job submission requires `Content-Type: application/json`. Cancellation and recovery accept an empty body or `{}`. JSON requests are capped at 256 KiB. Job and artifact IDs are UUIDs, and Flagsmith IDs are positive integers.

Errors have this shape.

```json
{"error":{"code":"RECOVERY_REQUIRED","message":"Resolve the pending environment snapshot first"}}
```

The API uses `400` for invalid input, `403` for requests outside the allowlists, `404` for missing resources, `409` for an active environment or unresolved recovery, `413` for an oversized body, `415` for an unsupported content type, and `502` for failed Flagsmith requests.

## Submit and monitor a run

Submit the response from the example route directly.

```sh
curl --fail --silent --show-error http://127.0.0.1:3001/api/examples/cart \
  | curl --fail --silent --show-error -H 'Content-Type: application/json' \
      --data-binary @- http://127.0.0.1:3001/api/jobs
```

A job includes `targetUrl`, `environmentId`, named `flags` with candidate values, `datasets`, and declarative `steps`. Supported optional fields are `probe`, `maxExecutions`, and `browser` timeouts. Each dataset can include a `$cases` array with `when` and `values` objects. Its matching rule adds values to the dataset for the current flag configuration. Every configuration must match exactly one rule when `$cases` is present. The cart example uses this to supply independent expected totals.

Poll `GET /api/jobs/:jobId`. A job can be `queued`, `running`, `completed`, `failed`, or `cancelled`. A summary includes the timestamps `createdAt`, `startedAt`, and `completedAt`, the planned `executionCount`, `progress.completed` and `progress.total`, `counts.passed`, `counts.failed`, `counts.error`, plus `propagation` and `restoration`. A completed job can contain failed assertions.

Results are persisted with progress after each execution. Each result includes its execution ID, flags, dataset, step results, failed step index, expected and actual values, duration, error fields, and propagation status. A screenshot is returned as a relative API URL.

```json
{
  "id": "execution-1",
  "status": "failed",
  "failedStepIndex": 8,
  "expected": 1062,
  "actual": 1080,
  "screenshot": {
    "id": "<artifact UUID>",
    "url": "/api/jobs/<job UUID>/artifacts/<artifact UUID>"
  }
}
```

## Restart and recover

Completed jobs and their screenshots stay available after a restart. At startup, persisted running jobs become failed and queued jobs become cancelled, with error code `DAEMON_RESTARTED`. Partial results remain available.

Recovery snapshots remain authoritative when a run is interrupted. The connections route lists affected environments, and job submission to an affected environment returns `409` until recovery succeeds. Use the recovery route to verify and clear the snapshot. A successful recovery updates the original job's restoration status independently of its execution status.
