# FlagTest development guide

FlagTest is a standalone, open-source daemon for the WeMakeDevs Flagsmith hackathon, Track 3. It runs browser tests against a trusted web application while changing flags in a dedicated, self-hosted Flagsmith environment. The demo is scoped to one development day. See [PROGRESS.md](PROGRESS.md) for module order and verification criteria.

## Architecture

| Service | Port | Responsibility |
| --- | --- | --- |
| Flagsmith | 8000 | Self-hosted dashboard, Management API and application-facing Flags API |
| PostgreSQL | 5432, internal to Compose | Persistent Flagsmith database |
| Selenium Standalone Chrome | 4444 | Remote WebDriver sessions |
| FlagTest | 3001 | Express REST API, orchestration, SQLite persistence and dashboard |
| Sample application | 3000 | Express shopping cart and test-only effective-flag probe |

- The dashboard uses only the FlagTest REST API. FlagTest reads and writes environment-level flag states through the Flagsmith Management API using native `fetch`. The target consumes flags through its own Flagsmith integration. Selenium runs browser steps through WebDriver.
- Use JavaScript on Node.js 24, with the verified patch release in `.nvmrc`. Use Express, `selenium-webdriver`, the built-in `node:sqlite` module, and Zod. Build the dashboard with HTML, CSS, vanilla JavaScript, Bootstrap, and Chart.js. Use Docker Compose and Git. Keep dependencies minimal and exclude React, TypeScript, Kubernetes, and Redis.
- Keep the target application language-independent. It needs a testable web interface and an application-level way for FlagTest to verify the effective flags for the tested context.

## Development and verification

- Implement one numbered module at a time. Verify it before starting the next, update `PROGRESS.md` with evidence and known issues, and create one Git commit for each verified module.
- Keep functions small, readable, and modular. Report upstream and cleanup errors explicitly. Preserve unrelated files and ask before destructive or system-wide privileged operations.
- Use the official Flagsmith Management API documentation and the OpenAPI schema for the pinned self-hosted release to verify paths, verbs, authentication, and payloads. Exercise each connector against its real service. Use real Flagsmith and Selenium services for the final demo.
- Keep secrets out of source, the dashboard, API responses, and logs. Provide credentials through environment configuration. Bind development ports to loopback where appropriate, and use Compose service names for container-to-container calls.

## Execution rules

- Require a server-side allowlist of dedicated environment IDs and trusted target origins before accepting jobs. Reject production environments. Keep browser traffic within the trusted demo network and enforce the target boundary for navigation and redirects.
- Validate all resolved JSON steps with Zod before opening a browser. Support `navigate`, `click`, `type`, `waitFor`, `assertText`, `assertExists`, and `assertNumber`, with dataset and flag placeholders. Keep the trusted origin list in server-side configuration and treat submitted values as data.
- Use waits that match the target application's completed state. For the demo checkout, wait for the exact status text `Checkout calculated.`.
- Cap the Cartesian product of flag values and datasets before mutating flags. Start with Boolean flag states and execute cases sequentially, with a fresh browser session per case.
- Acquire an environment lock and durably save the original states and values before the first write. Poll the target's effective flag state with a deadline before starting its browser assertions. Use an application-level probe for the same flag context as the browser. Report unverified propagation when the job has no probe.
- Classify assertion failures separately from infrastructure failures. Persist each result with its flag combination and dataset. Capture a failure screenshot when a session is available, and always attempt to close the session.
- Restore and verify original flags after success, failure, or cancellation. Keep a failed restoration visible and hold the environment for recovery. Retain and reconcile recovery snapshots before allowing new writes to affected environments.
- Run one engine process per artifact directory. Keep the orchestration API independent of Express and the dashboard. Store job state through the registry interface and place screenshots and recovery records in the configured persistent artifact directory.
- The daemon persists job progress and result rows in the same SQLite transaction. Validate local API inputs and serve screenshots through their recorded job and artifact IDs. Keep the recovery snapshots on the persistent data volume and finalize interrupted jobs at startup.

## Demo acceptance

The shopping cart uses `discount_enabled`, `tax_enabled`, and `new_checkout`. Document a calculation bug that occurs under one combination. Drive the UI through Selenium, capture the computed total through an assertion, and show the affected combination, screenshot, and restoration status in FlagTest. The documented run must be reproducible from Compose setup, a dedicated environment, and an example JSON definition.
