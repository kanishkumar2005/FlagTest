# FlagTest in two minutes

Before recording, start the Compose services, open the dashboard, and wait for all three connections to be ready. Keep a completed run available in History in case the new run takes longer than the recording.

| Time | Show and say |
| --- | --- |
| 0:00–0:15 | Open the dashboard. “FlagTest runs browser tests against real feature flag combinations. This is our Track 3 integration for self-hosted Flagsmith.” |
| 0:15–0:30 | Click **Load Demo** and **Run Test**. “Three flags with two states each give eight configurations. Testing two cart quantities gives 16 executions from one test.” |
| 0:30–1:05 | Show live progress and the first rows appearing. “FlagTest sets each configuration through the Management API, checks what the cart actually sees, then runs the test in a fresh remote Chrome session.” |
| 1:05–1:35 | Show the counts and filter to **Assertion failures**. Inspect the first row and expand **Step results**. “Fourteen passed. Both failures have all three flags on. With one item, the test expects 1062. Chrome found 1080 because the new checkout taxed the subtotal before applying the discount.” |
| 1:35–1:50 | Inspect the quantity-five failure and its screenshot. Point to **Flags Restored**. “We have the observed result and screenshot for each input. FlagTest also verified that it restored the original flag states and values.” |
| 1:50–2:00 | Reopen the run from **History**. “Runs survive daemon restarts. The repository includes the Docker Compose stack, the cart, and the JSON test so you can reproduce this on your own Flagsmith instance.” |
