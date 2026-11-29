# FlagTest progress

## 2026-11-29 · Module 10 verified

[README.md](README.md) documents Compose installation, isolated Flagsmith setup, the browser and REST demos, the architecture, the JSON format, recovery, and operating limits. It includes two screenshots captured from the live dashboard run. [The two-minute submission script](docs/demo-script.md) follows the same run. Original FlagTest code carries the [MIT License](LICENSE). Dependencies retain their upstream licenses. Git ignores local credentials, databases, recovery snapshots, and generated runtime artifacts.

The final Node.js 24.22.3 regression suite passed all 42 tests with no skips. The live HTTP, orchestration, and cart tests each reproduced 14 passing cases and two checkout assertion failures. All three completed with verified restoration and no unexpected infrastructure errors. A separate browser run verified that changing selected flags updates the execution estimate and that the dashboard cancels a running job while preserving partial progress and restoring flags.

Gitleaks reported no findings in the staged release files or Git history. An exact comparison found none of the five local credential values in tracked files or reachable Git objects. The final Management API readback confirmed all three demo flags were disabled with null values, matching the original configuration, and no recovery snapshots were pending. The dashboard and API are intended for a trusted local deployment with one daemon per data volume.

To repeat the regression with a configured and running Compose stack, install the daemon dependencies under Node.js 24 and run the tests sequentially on the Compose network.

```sh
npm ci --prefix daemon
mkdir -p artifacts
set -a
. ./.env
set +a
docker run --rm --network flagtest_flagtest --name flagtest-final-tests --user "$(id -u):$(id -g)" \
  -v "$PWD:/workspace:ro" -v "$PWD/artifacts:/workspace/artifacts" -w /workspace \
  -e FLAGSMITH_BASE_URL=http://flagsmith:8000 -e FLAGSMITH_MANAGEMENT_KEY \
  -e FLAGSMITH_TEST_ENVIRONMENTS -e FLAGSMITH_TEST_ENVIRONMENT_KEY \
  -e SAMPLE_APP_BASE_URL=http://sample-app:3000 -e SELENIUM_URL=http://selenium:4444 \
  -e SELENIUM_FIXTURE_HOST=flagtest-final-tests -e FLAGTEST_API_URL=http://flagtest:3001 \
  -e FLAGTEST_ARTIFACT_DIR=/workspace/artifacts/final-regression \
  node:24-bookworm-slim node --test --test-concurrency=1 --test-reporter=spec \
  daemon/test/*.test.js sample-app/test/cart.integration.test.js
```

## 2026-11-29 · Module 8 verified

The dashboard is served at `http://127.0.0.1:3001/` by the existing Express daemon. Its HTML, CSS, and vanilla JavaScript use locally served Bootstrap and Chart.js. The dashboard shows service readiness, allowlisted environments, editable flag candidate arrays, JSON test instructions and input datasets, live progress and cancellation, the flag interaction matrix, assertion details, failure screenshots, restoration status, and job history. The daemon serves the static assets under a same-origin content security policy.

The Compose deployment rebuilt successfully and the daemon health check passed. In Chrome, Load Demo and Run Test created job `0d47cca1-a8ab-44ea-b119-5fda7d8541e1` and showed intermediate progress before it completed. The dashboard reported 16 executions, 14 passes, two assertion failures, zero infrastructure errors, verified propagation, and restored flags. Both failure PNGs loaded through the artifact API. The matrix showed expected and observed totals of 1062 and 1080 for quantity 1, and 5310 and 5400 for quantity 5. The failed step expanded with the recorded assertion values. After restarting the daemon, the job and its screenshot reopened from dashboard history. The layout was checked at 1512 px and 390 px viewport widths.

All six isolated HTTP and SQLite tests passed, including the new static dashboard asset and content security policy test.

## 2026-11-29 · Module 7 verified

FlagTest runs as an Express service on `127.0.0.1:3001`. It uses Node.js 24 and the built-in `node:sqlite` module. The `jobs` and `test_results` tables store validated configuration, progress, execution and step results, restoration status, timestamps, and opaque screenshot IDs. Prepared statements bind query parameters, and each execution result is committed together with its progress update.

The daemon returns HTTP 202 after persisting and queuing a valid submission. It runs jobs sequentially through the existing engine. At startup, it finalizes interrupted running and queued jobs, preserves partial results, and leaves recovery snapshots in place. The recovery API clears a snapshot after verified restoration. The `flagtest-data` volume stores SQLite, screenshots, and recovery snapshots under `/data`.

See [the API reference](docs/api.md) for startup, routes, response formats, and recovery. The local daemon and sample cart are running.

### Verification

Live HTTP job `236d8880-b214-41e6-a74a-7d8b9c454ae7` was submitted directly from `GET /api/examples/cart`. The API returned 202, exposed running progress, and returned all 16 execution results with 14 passes, two assertion failures, and zero infrastructure errors. Both failure PNGs were retrieved through the artifact endpoint, and the original flags were restored.

After restarting only the FlagTest container, the same completed job, all results, and both PNGs were available. A direct SQLite read confirmed one job and 16 results and found no administrative key in their stored records. Separate tests cover invalid and oversized requests, missing jobs, cancellation, interrupted jobs, recovery blocking, environment and origin restrictions, and artifact traversal and symlink protection.

All 41 tests passed on Node.js 24.22.3, including the 35 prior regressions, five deterministic API and SQLite tests, and the live HTTP matrix. A separate post-restart HTTP test also passed. To include the live HTTP test in the shared-network command below, start FlagTest and pass `-e FLAGTEST_API_URL=http://flagtest:3001` to the test container.

The queue is process-local and supported with one daemon per data volume.

## 2026-11-29 · Module 6 verified

`daemon/engine/orchestrator.js` exports `createOrchestrationEngine` and `createMemoryJobRegistry`. The engine provides `createJob`, `runJob`, `getJobStatus`, `getJobResults`, `cancelJob`, and `recoverEnvironment`. The registry uses `insert`, `get`, and `updateReport` so Module 7 can supply a SQLite implementation.

### Job and recovery behavior

- A job supplies `targetUrl`, a numeric `environmentId`, named flag candidates, datasets, declarative `steps`, optional `probe`, and optional `maxExecutions` and `browser` timeouts. Boolean candidates set the enabled state. Object candidates can set `enabled` and a typed `value` or clear it with null. Unspecified fields use the original snapshot. The engine validates all substitutions and checks the job and operator execution limits before queuing.
- The operator sets `FLAGTEST_TRUSTED_ORIGINS`, `FLAGSMITH_TEST_ENVIRONMENTS`, and `FLAGTEST_ARTIFACT_DIR`. The engine verifies service readiness, locks each environment, reuses the flag configuration across datasets, and serializes browser sessions. A failed assertion counts toward a completed job, while an infrastructure error ends the job and starts restoration. Running cancellation lets the current case finish and restores the flags before finalizing.
- An optional probe specifies an approved URL, `flagsPath`, `timeoutMs`, and `intervalMs`. The probe must return the named flag states as booleans or objects with `enabled` and `value` fields. The demo uses `/__test/flags` with `flagsPath: ["flags"]`. Jobs without a probe explicitly report propagation as unverified.
- Recovery records are atomically published under `<artifactDirectory>/recovery/` with file mode `0600` before the first flag mutation. A record blocks new writes to that environment until restoration succeeds and independent Management API readback matches the original snapshot. If a process stops or restoration fails, use `recoverEnvironment(environmentId)` with the same Flagsmith configuration and artifact directory. Run one engine process per artifact directory and finish any active jobs before restarting it for recovery.
- Failure screenshots are stored under `<artifactDirectory>/jobs/<jobId>/`. Job state and results are in memory in Module 6. Keep the artifact directory on persistent storage when running inside a container.

### Runtime

`.nvmrc` pins Node.js `24.22.3`. Both JavaScript packages declare the supported Node.js 24 line and the sample container remains on `node:24-bookworm-slim`.

### Live verification

Job `92af6b63-94eb-4915-8327-930638c81e0e` completed 16 cases with 14 passes, two assertion failures, and zero infrastructure errors. The engine applied eight distinct flag configurations, and the app probe verified each configuration before browser execution. Each failure produced a PNG in `artifacts/module6-verification/jobs/`.

| Quantity | Expected total | Actual total |
| ---: | ---: | ---: |
| 1 | 1062.00 | 1080.00 |
| 5 | 5310.00 | 5400.00 |

Both failures occurred with all three flags enabled. The Management API returned the original snapshot after restoration, the application probe agreed with the restored enabled states, and the Selenium slot was empty. The independent checkout expectations live in `sample-app/test/cart-expectations.js`.

All 35 tests passed on Node.js 24.22.3, including 24 earlier regression tests, ten deterministic engine tests, and the new live matrix. The engine tests cover invalid configurations, limits, lock contention, cancellation, Selenium readiness, propagation timeout, partial-write restoration, and recovery after a simulated restart.

Module 6 verified the engine with its in-memory registry. The Module 7 service supplies the SQLite registry.

To reproduce, install the daemon dependencies using Node.js 24, start the Compose demo, and run the suite from the shared network. Run the test files sequentially so the live suites can reuse the dedicated testing environment and one Chrome slot.

```sh
npm ci --prefix daemon
mkdir -p artifacts
set -a
. ./.env
set +a
docker run --rm --network flagtest_flagtest --name flagtest-m6-tests \
  -v "$PWD:/workspace:ro" -v "$PWD/artifacts:/workspace/artifacts" -w /workspace \
  -e FLAGSMITH_BASE_URL=http://flagsmith:8000 -e FLAGSMITH_MANAGEMENT_KEY \
  -e FLAGSMITH_TEST_ENVIRONMENTS -e FLAGSMITH_TEST_ENVIRONMENT_KEY \
  -e SAMPLE_APP_BASE_URL=http://sample-app:3000 -e SELENIUM_URL=http://selenium:4444 \
  -e SELENIUM_FIXTURE_HOST=flagtest-m6-tests \
  -e FLAGTEST_ARTIFACT_DIR=/workspace/artifacts/module6-verification \
  node:24-bookworm-slim node --test --test-concurrency=1 daemon/test/*.test.js sample-app/test/cart.integration.test.js
```

## 2026-11-29 · Module 5 verified

`daemon/engine/interpreter.js` validates all seven actions with Zod, resolves relative URLs against an explicitly trusted target, and substitutes dataset and flag values before opening a browser. A full placeholder preserves its value type. Embedded placeholders interpolate into text. Unknown actions, extra fields, unresolved variables, and external navigation destinations are rejected before execution.

`runTest(definition, options)` takes `targetUrl`, `trustedOrigins`, `dataset`, and `flags`. The optional `connector` sets the remote browser configuration. Set `screenshotDirectory` to persist artifacts in a caller-managed location. The default is a directory under the system temporary directory.

Results include the overall and per-step status, a zero-based failed step index, timed durations, expected and actual assertion values, an error message and code, and the failure screenshot path when available. Assertion mismatches return `failed`, and invalid tests, browser errors, and timeouts return `error`.

The sample definition in `examples/checkout.test.json` uses `waitFor` with `text: "Checkout calculated."`. The cart initially renders the same status element with different text. Expected totals come from the independent calculation in the cart test fixture.

### Regression results

All 24 tests passed on Node.js 24.22.3. The cart matrix used a fresh remote Chrome session for each of the 16 executions. Fourteen passed and two returned numeric assertion failures with PNG screenshots.

| Quantity | Expected total | Actual total |
| ---: | ---: | ---: |
| 1 | 1062.00 | 1080.00 |
| 5 | 5310.00 | 5400.00 |

Both failures occurred with all three flags enabled. The test verified restoration through the Management API and app probe, then confirmed the Selenium slot was empty. The full regression also exercised validation, typed substitution, text and existence failures, malformed numeric output, timeouts, origin restrictions, and browser cleanup. The connector retries Chrome's transient stale-document responses while waiting after a page transition.

Reverify the BiDi browser tests when changing the pinned Selenium or Chrome version.

### Test commands

Install the daemon dependencies with Node.js 24.22.1 or later in the Node 24 line. Start the Compose infrastructure and sample app, then run the following from the repository root.

```sh
npm ci --prefix daemon
set -a
. ./.env
set +a
node --test --test-concurrency=1 daemon/test/combinations.test.js daemon/test/flagsmith.integration.test.js daemon/test/interpreter.test.js daemon/test/interpreter.integration.test.js sample-app/test/cart.integration.test.js
```

Run the connector suite from the Compose network to make the two redirect fixtures reachable from Chrome.

```sh
docker run --rm --network flagtest_flagtest --name flagtest-connector-fixture \
  -v "$PWD:/workspace:ro" -w /workspace \
  -e SELENIUM_URL=http://selenium:4444 -e SELENIUM_FIXTURE_HOST=flagtest-connector-fixture \
  node:24-bookworm-slim node --test daemon/test/selenium.integration.test.js
```

## 2026-11-29 · Module 4 verified

`daemon/services/selenium.js` opens headless Chrome sessions on the existing remote Grid using `selenium-webdriver` `4.54.0`. Clients use `withSession({trustedOrigins}, callback)`, which closes each created session in a `finally` block. The session supports navigation, CSS lookup, click, clear and type, text and attribute retrieval, visible-element and exact-text waits, and PNG screenshots. Configure the Grid URL and command, page-load, and wait timeouts in `.env`.

WebDriver BiDi intercepts HTTP(S) requests and blocks navigation and redirects outside the exact trusted origins. Navigation, input and DOM reads use BiDi so Chrome can continue or reject intercepted requests while a command is active. The connector reports browser and transport errors separately from caller assertions. [Selenium BiDi network interception](https://www.selenium.dev/documentation/guides/network/)

Verified all four connector tests on Node.js 24.22.3 and Selenium Standalone Chrome 4.54.0. The app status element existed before checkout, and the exact-text wait timed out until the submit completed. The tests captured a PNG, confirmed the Grid slot was empty after assertion and browser-operation failures, checked remote command timeout reporting, and verified the blocked redirect destination received zero requests.

The host's Node.js 18 is below the Selenium package minimum. Use Node.js 24.22.1 or later in the Node 24 line. The redirect fixture was run from a Node test container on the same Compose network as Grid.

## 2026-11-29 · Early Module 9 sample cart verified

The Express cart in `sample-app/` serves the shopping form and checkout results on port 3000. Each page load, checkout, and effective-flag probe reads current states from `GET /api/v1/flags/` using only the `FlagTest Testing` SDK environment key. Responses use `Cache-Control: no-store`, and the app returns a checkout error if it cannot read the flags. The Flagsmith image remains pinned to `2.295.2`. [Flagsmith Flags API](https://docs.flagsmith.com/integrating-with-flagsmith/flagsmith-api-overview)

### Run the sample cart

Set `FLAGSMITH_TEST_ENVIRONMENT_KEY` in the local `.env` to the SDK key for the dedicated environment. Start the sample from the repository root.

```sh
docker compose up -d --build --wait sample-app
curl --fail --silent --show-error http://127.0.0.1:3000/__test/flags
```

Open `http://127.0.0.1:3000/` on the host. Selenium reaches it at `http://sample-app:3000/` over the shared `flagtest` network. Explicitly starting `sample-app` activates the optional `demo` profile, so the original infrastructure startup still works before demo provisioning. Compose enables the test probe for the local demo. Set `SAMPLE_APP_ENABLE_TEST_ENDPOINT=false` in `.env` and recreate the cart to disable it. [Docker Compose profiles](https://docs.docker.com/compose/how-tos/profiles/)

The probe returns a `flags` object containing the three named Boolean states. The cart exposes the stable IDs `quantity`, `checkout`, `subtotal`, `discount`, `tax`, `total`, and `status`.

### Deliberate bug

The fixed unit price is 1000. The correct checkout subtracts a 10% discount when enabled and applies 18% tax to the discounted subtotal when enabled. The alternate checkout uses the original subtotal as the tax base, so an overcharge appears only when `discount_enabled`, `tax_enabled`, and `new_checkout` are all enabled. With quantity 1, the correct total is 1062.00 and the alternate checkout shows 1080.00. With quantity 5, the totals are 5310.00 and 5400.00.

### Re-run the live check

The cart integration test uses remote Chrome to submit the form for eight flag configurations and two quantities, then compares displayed totals against the correct calculation. It checks the app's effective flags for each combination and restores the original enabled states and configuration values in cleanup. Run the two live suites sequentially because both update the same test environment.

```sh
set -a
. ./.env
set +a
node --test --test-concurrency=1 daemon/test/combinations.test.js daemon/test/flagsmith.integration.test.js sample-app/test/cart.integration.test.js
```

The live cart test passed. The page returned HTTP 200, an invalid quantity returned HTTP 400, and the flag probe matched all eight combinations. Remote Chrome produced correct totals in 14 of 16 cases. Only the two cases with all three flags enabled produced the documented overcharge. The test restored the original configuration and verified it through both the Management API and the app probe.

All eight generator tests and five Flagsmith connector tests passed again. PostgreSQL, Flagsmith, Selenium, and the sample cart reported healthy. The daemon-driven run and reporting remain pending.

## 2026-11-29 · Module 3 verified

`daemon/engine/combinations.js` exports `countExecutions(input)` and `generateExecutions(input, {maxExecutions})`. The generator supports Boolean and other JSON candidates with a default limit of 256 executions. It checks the full count before allocating execution records. Each record has a repeatable ID, a flag configuration, and a copied dataset. Order follows the flag and candidate order supplied by the caller, with datasets changing fastest.

An empty flag object runs each dataset once. An omitted dataset list supplies one empty dataset, and an explicit empty list generates zero executions. The demo input of three Boolean flags and two datasets generates eight flag configurations and sixteen execution records.

All eight unit tests passed with the Node.js built-in test runner. They cover invalid and oversized inputs, deterministic ordering, nested JSON values, empty selections, and custom execution limits.

## 2026-11-29 · Module 2 verified

The local Flagsmith `2.295.2` instance has a dedicated `FlagTest Local` organization, the `FlagTest Demo` project, and the `FlagTest Testing` environment. The project has one environment and three standard Boolean flags, `discount_enabled`, `tax_enabled`, and `new_checkout`. Each flag is disabled with a null value after verification.

The first local administrator was created through Flagsmith onboarding. An organization admin key named `FlagTest Management` authenticates the connector. The key and bootstrap credentials are in the local, Git-ignored `.env` file with mode `0600`. Use `.env.example` for the connector settings on another machine. [Self-hosted onboarding](https://docs.flagsmith.com/getting-started/run-locally-with-a-coding-agent) · [Management API authentication](https://docs.flagsmith.com/integrating-with-flagsmith/flagsmith-api-overview/management-api/authentication)

### Connector

- `checkConnection`, `getProjects`, `getEnvironments`, `getFlags`, and `getFlag` verify access and discover projects, environments, and flag states. The connector accepts numeric environment and feature IDs. The list shows scalar values. The individual flag and snapshot retain the value's wire type.
- `updateFlag` accepts `{ enabled: true }`, `{ value: { type: 'integer', value: '0' } }`, or both fields. Use `value: null` to clear a value. `applyCombination` accepts an array of the same configurations with a `featureId` on each entry. It preloads originals, applies changes sequentially, and attempts rollback after a failed write. Any unrecovered flags are reported in the aggregate error.
- `captureSnapshot` records the instance origin, environment ID and UUID, and each flag's enabled state and typed value. `restoreSnapshot` checks the snapshot's scope and verifies the original values through Management API readback. Writes require an explicit numeric allowlist and reject environments labelled production.

### API contract

The running schema is at `/api/v1/swagger.json`, linked by `/api/v1/docs/`. These operations were checked against that schema and exercised on the running instance.

| Method and path | Purpose |
| --- | --- |
| `GET /api/v1/projects/` | Authenticate and list projects. |
| `GET /api/v1/environments/?project={projectId}` | List project environments. The installed server requires the `project` query parameter. |
| `GET /api/v1/projects/{projectId}/features/?environment={environmentId}` | List features and their environment defaults. |
| `GET /api/__future__/environments/{environmentKey}/features/{featureId}/` | Read the enabled state and typed value from `environment_default`. |
| `PATCH /api/__future__/environments/{environmentKey}/features/{featureId}/` | Update only the supplied default fields in `{ environment_default: { enabled, value } }`. |
| `GET /api/v1/flags/` | Independently check effective values and enabled states with the SDK environment key. |

Management requests send `Authorization: Api-Key <key>`. The SDK check sends `X-Environment-Key`. Provisioning used `POST /api/v1/auth/users/`, `POST /api/v1/organisations/`, and `POST /api/v1/organisations/{id}/master-api-keys/` with the setup user's token for authenticated onboarding steps. The isolated organization key created the project, its test environment, and the three project features through the corresponding create endpoints in the schema. [Management API explorer](https://docs.flagsmith.com/integrating-with-flagsmith/flagsmith-api-overview/management-api) · [Typed flag updates](https://docs.flagsmith.com/managing-flags/updating-flags)

### Verification

With the Module 1 stack running and demo settings populated in `.env`, run the live suite from the repository root.

```sh
set -a
. ./.env
set +a
node --test daemon/test/flagsmith.integration.test.js
```

All five tests passed. The live suite authenticated, traversed three pages of features with a page size of one, flipped all three flags, checked both APIs, and restored enabled states and values. It round-tripped Boolean `false`, integer `0`, string `"0"`, and null. A later HTTP 400 forced a rollback of an earlier successful write. The suite also verified rejection of invalid credentials, missing and malformed feature IDs, and writes outside the allowlist. A local HTTP fixture verified timeout and network failure reporting.

### Pending and known issues

- The flag update path is documented as experimental. Recheck it when upgrading Flagsmith. Its write operations require an environment without mandatory change requests. This connector targets environment defaults. [Flagsmith flag update documentation](https://docs.flagsmith.com/managing-flags/updating-flags)
- Job locking and durable snapshot storage are planned for the orchestration module.

## 2026-11-28 · Module 1 verified

`compose.yaml` follows the upstream combined Flagsmith service and one-off `migrate-db` startup pattern. It pins Flagsmith `2.295.2`, PostgreSQL `15.20-alpine`, and Selenium Standalone Chrome `4.54.0-20261124`. Flagsmith runs background tasks in-process using its documented `SEPARATE_THREAD` mode for this local stack. [Flagsmith Docker guide](https://docs.flagsmith.com/deployment-self-hosting/hosting-guides/docker) · [Upstream Compose file](https://github.com/Flagsmith/flagsmith/blob/v2.295.2/docker-compose.yml) · [Selenium release](https://github.com/SeleniumHQ/docker-selenium/releases/tag/4.54.0-20261124)

- Flagsmith and Selenium share the `flagtest` bridge. Container clients use `http://flagsmith:8000` and `http://selenium:4444`. Host tools use `http://127.0.0.1:8000` and `http://127.0.0.1:4444`.
- PostgreSQL and the migrator use the private `database` network. The Flagsmith server joins both networks. PostgreSQL stores data in the `flagsmith-postgres` named volume and has no published host port.
- Selenium uses one Chrome slot with `2gb` of shared memory. Compose checks PostgreSQL with `pg_isready`, Flagsmith with its database-aware HTTP readiness endpoint, and Selenium with the image's Grid readiness probe.

### Start the local stack

Copy `.env.example` to `.env` and fill the two variables with separate outputs of `openssl rand -hex 32`. Keep `.env` private and retain the same database password when reusing the volume. Run these commands from the repository root.

```sh
docker compose config --quiet
docker compose up -d --wait --wait-timeout 150
docker compose ps -a
curl --fail --silent --show-error 'http://127.0.0.1:8000/health/readiness/?format=json'
curl --fail --silent --show-error http://127.0.0.1:4444/status
```

The migration job should exit with code `0`, and the three long-running services should report healthy. The Selenium status JSON should report `value.ready: true`. On first launch the Flagsmith dashboard presents its onboarding screen. `docker compose stop` stops the stack while preserving data. On startup errors, inspect `docker compose logs --tail 60 postgres migrate-db flagsmith selenium`.

### Verification

| Check | Observed result |
| --- | --- |
| Compose | `docker compose config --quiet` passed. The pinned images pulled successfully and the stack reached healthy status. |
| PostgreSQL | Healthy, with 625 applied migrations queried from `django_migrations`. `migrate-db` exited with code `0`. Docker confirmed the local volume `flagtest_flagsmith-postgres`. |
| Flagsmith | The dashboard, liveness, and readiness returned HTTP 200. Readiness reported `DatabaseBackend` and `MigrationsHealthCheck` as `working`, and `/version/` confirmed `2.295.2`. Compose reported healthy with the readiness probe. |
| Selenium | `/status` returned HTTP 200 with `value.ready: true`. A remote Chrome `158.0.8127.88` session opened `http://flagsmith:8000/version/`, read the expected version from the page, and closed with HTTP 200. |
| Local credentials | Generated `.env` with mode `0600` and verified Git ignores it. |

### Host resources

- The host had 1.9 GiB of RAM available, 3.7 GiB of its 4 GiB swap in use, and 18 GiB of disk free during verification. The smoke test passed with one Chrome session.

## 2026-11-28 · Preflight complete

The initial workspace and tooling checks are recorded below. See [AGENTS.md](AGENTS.md) for the project rules.

| Check | Result |
| --- | --- |
| Workspace | `/home/kanish-kumar/Public/selenium-flagsmith` had no project files. Git could not find a repository in the workspace or its parents, including on a host check. The sandbox exposes `.git` as an empty read-only mount. |
| Environment | Ubuntu 24.04.5 LTS, Linux x86-64, 16 logical CPUs. |
| JavaScript | Node.js `18.19.1` and npm `9.2.0` are installed. Python 3, `make`, GCC, and G++ are available as a native-build fallback. |
| Git | `2.43.0` is installed. Repository initialization and the first verified-module commit are pending. |
| Docker | CLI and daemon `29.10.1`, Compose plugin `v5.1.1`. Use `docker compose`. The sandbox denied access to the Docker socket, and an approved host check reached the daemon. |
| Resources | 15 GiB RAM total, 1.9 GiB available, and about 3.2 of 4 GiB swap in use at inspection. The workspace and Docker data directory have about 22 GiB free on the same filesystem. |
| Host ports | No TCP listener was observed on 3000, 3001, 4444, or 8000. A listener is already bound to `127.0.0.1:5432`. |

## Infrastructure prerequisites and known issues

- Use the Node.js 24 line pinned in `.nvmrc`. The daemon uses the built-in `node:sqlite` module and needs no native SQLite package. [Node.js releases](https://nodejs.org/en/about/previous-releases) · [Node.js SQLite documentation](https://nodejs.org/api/sqlite.html)
- Docker commands and Git metadata writes may require host permission because of sandbox restrictions.
- Publish Flagsmith, Selenium, and the two local application endpoints on loopback. Leave PostgreSQL on the Compose network to avoid the host's port 5432 conflict. Verify pinned image pulls, health checks, and disk headroom in Module 1. [Flagsmith Docker guide](https://docs.flagsmith.com/deployment-self-hosting/hosting-guides/docker)
- Available memory is tight for Chrome, Flagsmith, and PostgreSQL together. Start with a single Chrome session at a time and configure Selenium's documented `2g` shared-memory limit. Check actual container resource use during the smoke run. [Selenium Standalone Chrome](https://github.com/SeleniumHQ/docker-selenium/blob/trunk/docs/docker-hub/standalone-chrome.md)
- The Management API credential stays with the daemon. The sample app reads flags with its environment key. Plan for propagation delays in the target's cache or SDK. [Flagsmith API overview](https://docs.flagsmith.com/integrating-with-flagsmith/flagsmith-api-overview)

## Proposed repository layout

```text
.
├── AGENTS.md
├── PROGRESS.md
├── README.md
├── LICENSE
├── .env.example
├── .gitignore
├── compose.yaml
├── docs/
│   └── api.md
├── examples/
│   ├── checkout.test.json
│   └── cart-datasets.json
├── daemon/
│   ├── Dockerfile
│   ├── package.json
│   ├── package-lock.json
│   ├── engine/
│   │   ├── combinations.js
│   │   ├── interpreter.js
│   │   ├── orchestrator.js
│   │   ├── propagation.js
│   │   └── recovery-store.js
│   ├── services/
│   │   ├── flagsmith.js
│   │   └── selenium.js
│   ├── src/
│   │   ├── app.js
│   │   ├── case-datasets.js
│   │   ├── job-queue.js
│   │   ├── job-registry.js
│   │   └── server.js
│   ├── public/
│   └── test/
└── sample-app/
    ├── Dockerfile
    ├── package.json
    ├── package-lock.json
    ├── src/
    └── test/
```

SQLite, screenshots, and recovery snapshots live in a persistent runtime volume.

## Implementation plan

The time budget assumes about eight hours of implementation plus one hour for integration fixes and demo rehearsal.

| # | Module | Done when | Budget |
| --- | --- | --- | --- |
| 1 | Infrastructure | Compose validates, Flagsmith and PostgreSQL become ready, Selenium reports ready, and a remote Chrome session starts and closes. | 60 min |
| 2 | Flagsmith connector | Discover projects, environments, and features through the documented API. Read, change, and restore a real test flag's state and value, then verify the restored values. | 45 min |
| 3 | Combination generator | Verify Boolean permutations and dataset coverage, including a rejection above the configurable run cap. | 25 min |
| 4 | Selenium connector | Exercise navigation, locators, clicks, typing, waits, text extraction, screenshot capture, and cleanup against a trusted fixture using remote Chrome. | 35 min |
| 5 | Test interpreter | Run the six supported actions against the fixture, interpolate dataset variables, and reject malformed instructions and missing inputs before execution. | 40 min |
| 6 | Orchestration engine | Integrate the connectors with minimal SQLite writes for snapshots and locks. Prove readback, a fresh session per case, assertion and infrastructure outcomes, cancellation, lock contention, and restoration or visible recovery state. | 95 min |
| 7 | Persistence and REST API | Finish persisted test definitions, job state, case results, snapshots, and history. Verify health, metadata retrieval, creation, job launch with an immediate response, polling, results, cancellation, and retained history after restart. | 45 min |
| 8 | Dashboard | Use the REST API to select environments and flags, edit JSON steps and datasets, start jobs, follow progress, and inspect the matrix, errors, screenshots, history, restoration status, and Chart.js summary. | 50 min |
| 9 | Sample app | Wire the cart and its test-only probe to live Flagsmith. Run three Boolean flags across two datasets and verify that real browser assertions expose the buggy combination. | 55 min |
| 10 | Documentation and packaging | Finish the README, architecture, installation, API reference, example JSON, `.env.example`, Compose deployment, troubleshooting, and open-source license. Re-run the documented demo from setup through restoration. | 30 min |

## Proposed demo

Use one dedicated environment, one shopping cart workflow, and two quantities. When all three flags are enabled, have the new checkout calculate tax on the pre-discount subtotal. The test asserts the independently specified total with tax calculated on the discounted subtotal. With eight combinations and two datasets, the intended result is 14 passing cases and two assertion failures under the same combination. Show a real failure screenshot and confirm that Flagsmith has the original states and values after the job.

Track 3 rewards self-hosted integrations and reusable developer tools. The posted submission deadline is November 29, 2026 at 8 p.m. IST. [WeMakeDevs hackathon](https://www.wemakedevs.org/hackathons/flagsmith)
