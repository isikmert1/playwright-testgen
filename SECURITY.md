# Security and trust boundaries

Use Testgen in a trusted project with a disposable test account, synthetic data
and an approved application origin. Never use a production session for
experiments. Read the candidate before approving execution.

## What can run

- Claude Code's top-level conversation coordinates the workflow. The bundled
  hooks govern identified Explorer, Author and Healer calls. They do not
  constrain unrelated agents or calls without a recognized agent type.
- Use the [supported runtime](README.md#prerequisites) with hooks enabled.
  Startup failures and timeouts block governed tool use on supported hosts.
  Stop if hooks are disabled, the plugin root is missing or a path cannot be
  verified. Do not work around a refusal with a broader shell command.
- Project scripts, Playwright configuration, imports, fixtures and adapters
  can run code with your account's permissions. Even collection can load
  project code. A disposable Git worktree isolates file edits. It does not
  isolate services, network access, the database or the host environment.
  Review the adapter and arrange a separate test data store before approval.
- Browser actions can change remote state. Confirm the scope and how to undo
  changes. Keep storage state opaque to the model and out of version control.
  Revoke access if a test account or state file is exposed.

## Reporting a concern

Keep credentials, session IDs, private URLs, raw reports and transcripts out
of public issues. For a sensitive finding, contact the maintainer privately
or request a private reporting channel without posting exploit details.
Include affected versions and a minimal reproduction using synthetic data.
If cleanup fails, preserve the recovery information privately and inspect the
named resources before running again. See [Architecture](docs/architecture.md)
for artifact ownership and cleanup.
