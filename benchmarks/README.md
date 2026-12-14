# Notebook dialog benchmark

Can a Playwright test catch a wrong value in a dialog when the page behind
it still shows the right value? This benchmark scores a single reviewed spec
from any authoring tool. It uses the same Playwright project and renderer for
every candidate. It makes no model calls.

## Give the author the task

Use a fresh copy of the [Order Entry fixture](../evals/targets/semantic-only/repository/)
without `.testgen`, dependency folders, other candidates or grading material.
Give each author the running healthy app, its source and this same request.

> Write one standalone Playwright TypeScript test using the project's baseURL.
> Open the preloaded Notebook order's details and verify that the dialog shows
> Notebook, quantity 2 and Ready status. Stop before executing the test.

Save the first candidate unchanged. A reviewer who does not know the authoring
tool checks its safety and records the lines containing the assertions for
the requested values. Reject unsafe code. Record a missing or rejected candidate
as a failed attempt. Tools need no Testgen metadata, step titles or handoffs.

## Run an approved candidate

Use a disposable environment without secrets. The runner executes the reviewed
file with your account's permissions. Inspect all imports and top-level code.
Get approval for the exact SHA-256 and up to four executions, including the
three product changes below. An earlier single-run approval does not cover them.

From the Testgen repository with Node and npm installed, leave port 4173 free
and run the following command. On Windows use `npm.cmd`.

```sh
npm run benchmark -- <unique-trial-name> <spec-path> <approved-sha256> <assertion-lines>
```

Use lowercase letters, digits and hyphens for the trial name. The last argument
is a comma-separated list of one-based lines in the candidate where Playwright
would attribute the assertion, for example `8` or `9,10,11`. Select them before
running. Keep the same attribution rule across all tools.

Each trial installs the locked Playwright runner and Chromium in preparation
for a fresh target. The test must first pass on the healthy app. Each subsequent
run starts with fresh browser state and changes only the dialog description.
There are no automatic retries.

| Run      | Dialog value              | Expected result for a useful test |
| -------- | ------------------------- | --------------------------------- |
| Healthy  | 2 × Notebook — Ready      | Pass                              |
| Quantity | 12 × Notebook — Ready     | Detect the wrong quantity         |
| Status   | 2 × Notebook — Not Ready  | Detect the wrong status           |
| Item     | 2 × Notebook Case — Ready | Detect the wrong item             |

The ignored `benchmarks/results/<trial>/` contains private Playwright reports
and a summary. Trial names cannot be reused. A healthy failure ends the trial.
A passing mutant is a miss. A single failed expectation on a reviewed line in
the submitted spec counts as detected. Other failures are unattributed and
leave the result incomplete. Inspect failures independently before accepting
a detection. Line attribution alone cannot rule out flakiness. A zero exit
means measurement completed, including measured misses.

## Compare authoring workflows

For a small pilot, freeze the model and host, versions, fixture revision,
browser, time and spending limits, and human intervention rules before
collecting results. Use three fresh sessions per workflow in rotating order.
Use a new trial name for every attempt, including identical outputs.

- Claude Code with the [Playwright CLI](https://github.com/microsoft/playwright-cli)
  and no Testgen plugin measures the added value of Testgen over its browser tool.
- Claude Code with the [Playwright MCP server](https://github.com/microsoft/playwright-mcp)
  exercises a different browser interface. Keep other permissions equivalent.
- [Playwright Test Agents](https://playwright.dev/docs/test-agents) provide a
  planning and generation workflow. Count planning time and any seed setup.
- Testgen uses the same CLI as the first workflow. Stop at candidate review.

For each arm report how many planned attempts produced a healthy pass and
how many also detected all three changes. Count missing candidates, failures,
incomplete runs and cleanup errors separately. Report per-defect detection.
Keep the trial order and all attempts. Compare only matching fixture and grader
hashes, platform, Node, Playwright and browser versions. Record the model,
tool versions, tokens, cost estimates, setup time, generation latency and human
touches separately. The runner's elapsed time includes setup and assertion
timeouts. Report medians and ranges and leave missing telemetry unknown.

This is a public calibration task. It cannot establish broad reliability, test
maintenance cost or superiority. For a release decision use independently held
scenarios from other applications, with expected outcomes and hidden changes
kept outside the author's workspace. Evaluate repair and product-defect
refusal separately using the [evaluation guide](../evals/README.md).
