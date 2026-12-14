const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const {
  evaluationFailure,
  formatEvalEvidence,
} = require('./agent-evidence.cjs');
const { executable, fail } = require('../process.cjs');
const {
  cleanupEvaluation,
  recordProcessCleanupFailure,
  verifyBrowserReadiness,
  evaluatedRevision,
  installPlugin,
  hashFiles,
  preflight,
  preparePluginSource,
  prepareTarget,
  startServer,
  verifyInstalledHook,
} = require('./runtime.cjs');

const root = path.resolve(__dirname, '../..');

function validateResultsRoot(destination) {
  let ancestor = path.resolve(destination);
  const suffix = [];
  while (!existsSync(ancestor)) {
    suffix.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
  const resolved = path.join(realpathSync(ancestor), ...suffix);
  const git = spawnSync(executable('git'), ['rev-parse', '--show-toplevel'], {
    cwd: realpathSync(ancestor),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  if (git.error != null) fail('results-directory-invalid');
  if (git.status === 0) {
    const gitRoot = realpathSync(git.stdout.trim());
    if (gitRoot !== realpathSync(root)) fail('results-directory-invalid');
    const ignored = spawnSync(
      executable('git'),
      [
        'check-ignore',
        '--quiet',
        '--',
        path.join(resolved, 'trial-result.json'),
      ],
      { cwd: root, windowsHide: true, timeout: 10_000 },
    );
    if (ignored.status !== 0) fail('results-directory-must-be-ignored');
    const tracked = spawnSync(executable('git'), ['ls-files', '--', resolved], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    });
    if (tracked.status !== 0 || tracked.stdout.trim() !== '')
      fail('results-directory-invalid');
  } else if (git.status !== 128) fail('results-directory-invalid');
  return resolved;
}

function parseCaseOptions(args, definition) {
  const { values, tokens } = parseArgs({
    args,
    options: {
      model: { type: 'string' },
      'max-budget-usd': { type: 'string' },
      'results-dir': { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
    tokens: true,
  });
  const optionNames = tokens
    .filter((token) => token.kind === 'option')
    .map((token) => token.name);
  if (new Set(optionNames).size !== optionNames.length)
    fail('case-options-invalid');
  const budget =
    values['max-budget-usd'] == null
      ? definition.agent.max_budget_usd
      : Number(values['max-budget-usd']);
  const model = values.model ?? definition.agent.model;
  if (
    !Number.isFinite(budget) ||
    budget <= 0 ||
    budget > definition.agent.max_budget_usd ||
    budget > 2 ||
    typeof model !== 'string' ||
    !/^claude-[a-z0-9][a-z0-9.-]{0,99}$/u.test(model)
  )
    fail('case-options-invalid');
  return {
    definition: {
      ...definition,
      agent: { ...definition.agent, model, max_budget_usd: budget },
    },
    resultsRoot: validateResultsRoot(
      values['results-dir'] ??
        path.join(root, 'evals/capabilities/results', definition.case_id),
    ),
  };
}

function createTrial(resultsRoot, kind) {
  const resultDirectory = path.join(
    resultsRoot,
    'trial-' + randomBytes(8).toString('hex'),
  );
  mkdirSync(resultDirectory, { recursive: true, mode: 0o700 });
  return {
    resultDirectory,
    state: { temporaryPrefix: 'testgen-' + kind + '-evaluation-' },
  };
}

async function prepareTrial(definition, state, result, signal) {
  result.testgen_revision = await evaluatedRevision(signal);
  const tooling = await preflight(signal, result);
  result.node = process.versions.node;
  result.platform = process.platform;
  state.temporaryRoot = mkdtempSync(path.join(tmpdir(), state.temporaryPrefix));
  const source = await preparePluginSource(
    root,
    state.temporaryRoot,
    result.testgen_revision,
    signal,
  );
  state.repository = await prepareTarget(
    definition,
    state.temporaryRoot,
    tooling,
    signal,
  );

  return { source, tooling };
}

// Repair verifies the failing baseline before installing the plugin.
async function installTrialPlugin(state, source, tooling, result, signal) {
  const { installed, compatibility } = await installPlugin(
    state,
    source,
    tooling,
    signal,
  );
  result.playwright = compatibility.playwright.version;
  result.playwright_cli = compatibility.playwright_cli.version;
  result.installed_runtime_sha256 = installed.runtime_sha256;

  return { installed, compatibility };
}

async function collectInstalledCase(definition, signal, options) {
  const startedAt = Date.now();
  const { state, resultDirectory } = createTrial(
    validateResultsRoot(options.resultsRoot),
    'capability',
  );
  const result = {
    schema_version: 'installed-capability-result.v1',
    case_id: definition.case_id,
    trial_id: path.basename(resultDirectory),
    status: 'failed',
    planned_trials: 1,
    retries: 0,
    agent_limits: definition.agent,
    evidence_level: definition.evidence_level,
  };
  try {
    if (
      definition.planned_trials !== 1 ||
      definition.retries !== 0 ||
      !Number.isInteger(definition.agent.timeout_ms) ||
      definition.agent.timeout_ms <= 0 ||
      definition.agent.timeout_ms > 600_000 ||
      !Number.isFinite(definition.agent.max_budget_usd) ||
      definition.agent.max_budget_usd <= 0 ||
      definition.agent.max_budget_usd > 2
    )
      fail('case-invalid');
    result.dataset_sha256 =
      options.datasetDigest?.() ?? hashFiles(root, options.datasetPaths);
    const { source, tooling } = await prepareTrial(
      definition,
      state,
      result,
      signal,
    );
    const { installed, compatibility } = await installTrialPlugin(
      state,
      source,
      tooling,
      result,
      signal,
    );
    result.source_runtime_sha256 = installed.runtime_sha256;
    await verifyInstalledHook(
      installed.installPath,
      state.repository,
      path.join(state.temporaryRoot, 'hook-preflight-audit.jsonl'),
      signal,
      options.role,
    );
    result.installed_hook_sha256 = installed.hook_sha256;
    await startServer(state, definition.origin, signal);
    result.browsers = await verifyBrowserReadiness(
      tooling,
      state.repository,
      definition.origin,
      state.temporaryRoot,
      signal,
    );
    result.setup_duration_ms = Date.now() - startedAt;
    const agentStartedAt = Date.now();
    Object.assign(
      result,
      await options.run({
        state,
        installed,
        tooling,
        compatibility,
        result,
        resultDirectory,
        signal,
        startedAt: agentStartedAt,
        deadline: agentStartedAt + definition.agent.timeout_ms,
      }),
    );
  } catch (error) {
    recordProcessCleanupFailure(state, error);
    Object.assign(result, evaluationFailure(error));
  } finally {
    if (result.host_restoration?.browser_session === 'failed')
      state.process_cleanup_failed = true;
    result.cleanup = await cleanupEvaluation(state);
    if (result.cleanup.status !== 'passed') result.status = 'failed';
    result.elapsed_ms = Date.now() - startedAt;
    writeFileSync(
      path.join(resultDirectory, 'result.json'),
      `${formatEvalEvidence(result, 2)}\n`,
    );
  }
  return result;
}

module.exports = {
  collectInstalledCase,
  parseCaseOptions,
  createTrial,
  prepareTrial,
  installTrialPlugin,
};
