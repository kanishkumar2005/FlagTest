# FlagTest

FlagTest is a feature-flag-aware, data-driven browser testing orchestration daemon. It runs the same declarative Selenium test across selected configurations in a self-hosted Flagsmith environment and shows which combinations pass, fail, or encounter infrastructure errors.

A feature can work in isolation and break when another flag changes the same path. Manually testing those interactions means changing several toggles, waiting for the application to pick them up, repeating the workflow with different inputs, and returning the environment to its previous state. FlagTest automates that loop. The tested configuration space is the **Cartesian product of selected flag values and input datasets**. The cart demo has three two-state flags and two quantities, giving eight flag configurations and 16 browser executions.

![FlagTest dashboard during a completed demo showing 16 executions, 14 passes, two failed assertions, zero infrastructure errors, and restored flags](docs/screenshots/dashboard.png)

## What it does

- Discovers projects, dedicated test environments, and flags through the Flagsmith Management API.
- Runs JSON test steps in a fresh remote Chrome session for each case. An optional application probe checks the flags the app actually receives.
- Reports progress and cancellation, then records flag combinations, input datasets, expected and observed values, step timings, and failure screenshots.
- Restores and verifies the original flag states and values. It keeps a recovery snapshot if restoration is interrupted or fails.
- Keeps job history, results, and screenshots across daemon restarts.

## Architecture

```mermaid
flowchart LR
    Dashboard["Browser dashboard"] -->|"Same-origin REST API"| Daemon["FlagTest daemon · 3001"]
    Daemon -->|"Management API · 8000"| Flagsmith["Self-hosted Flagsmith"]
    Flagsmith --> Postgres[("PostgreSQL")]
    Daemon -->|"Remote WebDriver · 4444"| Selenium["Selenium Standalone Chrome"]
    Selenium -->|"Browser test · 3000"| App["Target app / sample cart"]
    App -->|"Flags API"| Flagsmith
    Daemon -->|"Optional effective-flags probe"| App
    Daemon --> Storage[("SQLite, screenshots and recovery snapshots")]
```

Node.js 24, Express, native `fetch`, Zod, Node's built-in SQLite, `selenium-webdriver`, HTML, CSS, vanilla JavaScript, Bootstrap, Chart.js, and Docker Compose. A target application can use any language or framework. It needs a browser-accessible URL and a Flagsmith integration. A probe can report what the target sees in the tested context.

## Install

You need Docker Engine with the Compose v2 plugin (or Docker Desktop), Git, OpenSSL for generating local secrets, and a browser. The default Compose deployment uses the pinned Selenium Standalone Chrome image on Linux x86-64 with 2 GiB of shared memory. Hosts that cannot run that image need a compatible remote Chrome deployment. Node.js 24 from [`.nvmrc`](.nvmrc) is needed for host-side development and tests. The Compose images provide Node for a Docker-only launch.

### 1. Start Flagsmith and Selenium

From the repository root, create the local configuration.

```sh
cp .env.example .env
chmod 600 .env
openssl rand -hex 32
openssl rand -hex 32
```

Put a different generated value in each of `FLAGSMITH_POSTGRES_PASSWORD` and `FLAGSMITH_DJANGO_SECRET_KEY` in the Git-ignored `.env`. Use the generated hex format for the database password because Compose uses it in a connection URL. Then start the core services.

```sh
docker compose up -d --wait
```

### 2. Provision an isolated Flagsmith environment

1. Open [local Flagsmith](http://127.0.0.1:8000/) and complete first-user onboarding. Use a dedicated organization for the demo.
2. Create a project named **FlagTest Demo** and an environment named **FlagTest Testing**. Keep this project separate from production.
3. Create the standard flags `discount_enabled`, `tax_enabled`, and `new_checkout`. Leave them disabled with no value in **FlagTest Testing**.
4. In the organization's **Settings → API Access**, select **Create API Key**. Give it management access to the dedicated organization and put the key in `FLAGSMITH_MANAGEMENT_KEY` in `.env`. [Flagsmith Management API authentication](https://docs.flagsmith.com/integrating-with-flagsmith/flagsmith-api-overview/management-api/authentication)
5. Put the numeric ID of **FlagTest Testing** in `FLAGSMITH_TEST_ENVIRONMENTS`. Put the same environment's client SDK key in `FLAGSMITH_TEST_ENVIRONMENT_KEY`. The SDK key is shown in the environment's Flagsmith settings.

To look up the numeric ID, use the self-hosted Management API with `Authorization: Api-Key <token>`. Get the project ID from `GET /api/v1/projects/`, then query `GET /api/v1/environments/?project=<project-id>` and use the matching environment's `id`. The running instance has an [API explorer](http://127.0.0.1:8000/api/v1/docs/).

| Environment setting | What it controls |
| --- | --- |
| `FLAGSMITH_MANAGEMENT_KEY` | Server-side authorization to discover and update flags. |
| `FLAGSMITH_TEST_ENVIRONMENTS` | Comma-separated numeric IDs of dedicated test environments. An empty list permits no writes. |
| `FLAGSMITH_TEST_ENVIRONMENT_KEY` | Client SDK key the sample app uses to read its flags. |
| `FLAGTEST_TRUSTED_ORIGINS` | Origins Selenium may navigate to and the daemon may probe. The demo uses `http://sample-app:3000` inside Compose. |
| `FLAGTEST_CART_URL` | Cart URL in the runnable example, defaulting to `http://sample-app:3000/`. |
| `SAMPLE_APP_ENABLE_TEST_ENDPOINT` | Enables the demo's effective-flags probe. Disable it when the sample is used outside testing. |
| `FLAGTEST_DATABASE_PATH`, `FLAGTEST_ARTIFACT_DIR` | Persistence locations for host runs. Compose uses the `flagtest-data` volume. |

See [`.env.example`](.env.example) for defaults and timeout settings.

### 3. Start FlagTest and run the demo

```sh
docker compose up -d --build --wait sample-app flagtest
```

1. Open [FlagTest](http://127.0.0.1:3001/). Wait for the FlagTest, Flagsmith, and Selenium readiness indicators.
2. Click **Load Demo**, then **Run Test**. The demo loads the target, environment, candidates, steps, datasets, and probe from the API.
3. Watch the run progress. On completion, choose **Assertion failures** in the matrix, then **Inspect** on each failing row to see the dataset, observed total, step results, and Selenium screenshot. The progress panel also reports flag restoration. Use **History** to reopen a run.

The sample is also available at [127.0.0.1:3000](http://127.0.0.1:3000/). Use the Compose address in a test configuration so remote Chrome can reach it. The [two-minute demo script](docs/demo-script.md) follows this workflow.

## The deliberate checkout bug

Each item costs 1000. The intended calculation applies the 10% discount before the 18% tax. When `new_checkout`, `discount_enabled`, and `tax_enabled` are all on, the new checkout mistakenly calculates tax on the original subtotal. The demo supplies independent expected totals in [the datasets](examples/cart-datasets.json) and asserts the value rendered by the application.

A verified browser run yielded 14 passes, two assertion failures, zero infrastructure errors, and verified restoration. Both failures shared the same flag combination.

| Quantity | Expected total | Observed total |
| ---: | ---: | ---: |
| 1 | 1062.00 | 1080.00 |
| 5 | 5310.00 | 5400.00 |

![Failed cart assertion showing a quantity of one, an expected total of 1062, and a Selenium screenshot of the observed total of 1080](docs/screenshots/dashboard-failure.png)

## JSON test format

A job provides `targetUrl`, the numeric `environmentId`, named flag candidate arrays, a list of dataset objects, and `steps`. Optional fields configure the application probe, maximum executions, and browser timeouts. The default execution cap is 256. A flag candidate can be a Boolean or an object specifying `enabled` and/or a typed `value`, such as `{"value":{"type":"integer","value":"10"}}`.

The dashboard's test editor accepts a `steps` object. This example expects a dataset such as `{"quantity":1,"expectedTotal":1062}` and runs with discount and tax enabled on the original checkout.

```json
{
  "steps": [
    {"action": "navigate", "url": "/"},
    {"action": "type", "selector": "#quantity", "value": "${quantity}"},
    {"action": "click", "selector": "#checkout"},
    {"action": "waitFor", "selector": "#status", "text": "Checkout calculated.", "timeoutMs": 5000},
    {"action": "assertNumber", "selector": "#total", "expected": "${expectedTotal}", "tolerance": 0.01}
  ]
}
```

| Action | Fields and behavior |
| --- | --- |
| `navigate` | Open `url`. Relative URLs resolve against the target URL. |
| `click` | Click an element matched by CSS `selector`. |
| `type` | Clear an element matched by `selector` and enter `value`. |
| `waitFor` | Wait for a visible `selector`. Provide `text` for exact text and `timeoutMs` to override the wait. |
| `assertExists` | Assert that an element matches `selector`. |
| `assertText` | Compare text at `selector` with `expected`. |
| `assertNumber` | Compare a numeric value at `selector` with numeric `expected`, optionally within `tolerance`. |

Placeholders read input variables such as `${quantity}` or test flag candidates such as `${flags.discount_enabled}`. A placeholder occupying the full value preserves its JSON type. The demo uses a `$cases` array in each dataset to choose assertion expectations by flag configuration. A dataset with `$cases` must match exactly one rule per configuration. See [the complete steps](examples/checkout.test.json), [demo datasets](examples/cart-datasets.json), and [job schema reference](docs/api.md).

## REST API quick start

Use the existing daemon to inspect connections, submit a job, and read its report.

```sh
curl -fsS http://127.0.0.1:3001/api/connections
curl -fsS http://127.0.0.1:3001/api/examples/cart \
  | curl -fsS -H 'Content-Type: application/json' --data-binary @- \
      http://127.0.0.1:3001/api/jobs

# Replace JOB_ID with the returned jobId.
curl -fsS 'http://127.0.0.1:3001/api/jobs/JOB_ID'
curl -fsS 'http://127.0.0.1:3001/api/jobs/JOB_ID/results'
```

Job creation returns HTTP 202. A completed job may include failed assertions. See the [API reference](docs/api.md) for cancellation, history, recovery, and screenshot URLs.

The [verification log](PROGRESS.md) includes the command to run the full regression suite against the Compose services.

## Safety and troubleshooting

- Use the loopback deployment and dedicated test environments. The daemon validates JSON and enforces the configured environment allowlist, target origins, and execution cap. The test format accepts declarative browser actions.
- FlagTest saves the original states and values before the first write. It locks the environment during testing and verifies restoration by reading the Management API. A pending recovery snapshot blocks new runs for that environment.
- If a job was interrupted, check `recoveryEnvironmentIds` in the connections API. Once Flagsmith is reachable, use `POST /api/environments/<id>/recover` to restore and verify the snapshot. Preserve the `flagtest-data` volume.
- If the demo cannot load, check that the Management API key has access to **FlagTest Demo**, the project and environment names match, and the numeric test environment ID is allowlisted. A propagation timeout can indicate a mismatched SDK key, a disabled probe, or caching in the target.
- A running test occupies the single Selenium slot. If readiness remains unavailable after a run, check `docker compose ps` and `docker compose logs flagtest selenium`.

## Known limitations

- Run one daemon per data volume and one Chrome execution at a time. The default setup is a trusted local deployment. The HTTP API has no multi-user authentication layer.
- Cancellation lets the current browser execution finish before flag restoration. Interrupted jobs retain partial results and require a new submission to run again.
- Flag writes target environment defaults. A custom probe must reflect the same context used by the browser. Jobs without a probe report application-level propagation as unverified.
- The Compose file pins Flagsmith 2.295.2. Reverify typed flag updates when upgrading because the connector uses that release's experimental Management API endpoint.

## Hackathon Track 3

FlagTest builds on a self-hosted Flagsmith instance as a reusable developer tool. The Management API drives each test configuration, the application reads the effective flags through the Flags API, and the dashboard connects those flags to real browser assertion evidence. [WeMakeDevs · Build on Open Source Flagsmith](https://www.wemakedevs.org/hackathons/flagsmith)

## License

FlagTest's original code is available under the [MIT License](LICENSE). Dependencies and container images retain their upstream licenses and notices. Bootstrap and Chart.js are installed from npm with their own MIT license files.
