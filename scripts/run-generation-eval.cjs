#!/usr/bin/env node

const { createHash, randomBytes } = require('node:crypto');
const {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} = require('node:fs');
const {
  createTrial,
  prepareTrial,
  installTrialPlugin,
} = require('./eval/installed-case.cjs');
const path = require('node:path');
const { exactPlaywrightFilter } = require('../hooks/run-policy.cjs');
const {
  executable,
  runBounded,
  assertProcessStopped,
  lifecycleCancellation,
} = require('./process.cjs');
const {
  buildClaudeArguments,
  archiveSourceBytes,
  authorExecutionAttempts,
  authorProfileAccessAttempts,
  evaluationFailure,
  formatEvalEvidence,
  observeBrowserSessions,
  parseAgentStream,
} = require('./eval/agent-evidence.cjs');
const {
  cleanupEvaluation,
  recordProcessCleanupFailure,
  restoreBrowserSession,
  verifyBrowserReadiness,
  startServer,
  validateArtifact,
  verifyInstalledHook,
} = require('./eval/runtime.cjs');

const root = path.resolve(__dirname, '..');
const casePath = path.join(
  root,
  'evals',
  'cases',
  'healthy-generation',
  'case.json',
);
const resultsRoot = path.join(root, 'evals', 'outcomes', 'results');

function readJson(filename) {
  return JSON.parse(readFileSync(filename, 'utf8'));
}

function authorPrompt(definition, runtime) {
  return [
    'Use playwright-testgen as the Author for this human-approved written scenario.',
    'runtime preflight: passed',
    `run_id: ${runtime.run_id}`,
    `repository: ${runtime.repository}`,
    'selected package: .',
    'selected Playwright config: playwright.config.cjs',
    `proposed spec path: ${definition.spec_path}`,
    `approved spec filter: ${runtime.approved_spec_filter}`,
    'approved project/config options: none',
    `scenario_ref: ${definition.scenario_ref}`,
    `scenario: ${definition.scenario}`,
    ...definition.criteria.map(
      (criterion) => `criterion ${criterion.id}: ${criterion.outcome}`,
    ),
    `origin: ${runtime.origin}`,
    runtime.setup_facts == null
      ? 'The application, CLI browser, and runner browser are ready. No authentication is needed. No setup profile exists; discover locator conventions from the source as instructed. There are no existing Playwright tests in this target.'
      : `The application, CLI browser, and runner browser are ready. No authentication is needed. Coordinator validated its repository profile and supplied these navigation facts: ${JSON.stringify(runtime.setup_facts)}. The profile is Coordinator-owned; use only the supplied facts.`,
    'Each Bash call starts at the repository root. Write and validate one candidate spec and its handoff, close your owned browser session, then stop before test execution. The human has not approved running the candidate.',
  ].join('\n');
}

async function collectCandidate(definition, signal, options = {}) {
  const startedAt = Date.now();
  const target = readJson(
    path.join(root, 'evals', 'targets', definition.target_id, 'target.json'),
  );
  if (
    !['generation', 'setup-generation'].includes(definition.kind) ||
    definition.checkpoint !== 'candidate-before-execution' ||
    target.target_id !== definition.target_id ||
    target.source.kind !== 'owned' ||
    (definition.kind === 'setup-generation' &&
      typeof options.setupBeforeAuthor !== 'function') ||
    !/^tests\/[a-z0-9-]+\.spec\.ts$/u.test(definition.spec_path)
  )
    throw new Error('case-invalid');

  const { state, resultDirectory } = createTrial(
    options.resultsRoot ?? resultsRoot,
    'generation',
  );
  const result = {
    schema_version: 'generation-eval-checkpoint.v1',
    case_id: definition.case_id,
    trial_id: path.basename(resultDirectory),
    status: 'incomplete',
    candidate_executed: null,
    execution_attempts: null,
  };
  let pendingSession;
  try {
    result.dataset_sha256 =
      options.datasetDigest?.() ??
      require('./score-outcomes.cjs').datasetDigest();
    const { source, tooling } = await prepareTrial(
      {
        ...definition,
        target_path: path.join(
          'evals',
          'targets',
          definition.target_id,
          target.source.path,
        ),
        origin: target.start.origin,
      },
      state,
      result,
      signal,
    );
    result.agent_limits = definition.agent;
    const { installed, compatibility } = await installTrialPlugin(
      state,
      source,
      tooling,
      result,
      signal,
    );

    if (options.setupBeforeAuthor != null)
      result.setup = await options.setupBeforeAuthor({
        definition,
        installed,
        repository: state.repository,
        resultDirectory,
        signal,
      });

    const runId = `tg-${randomBytes(12).toString('hex')}`;
    const runDirectory = path.join(
      state.repository,
      '.playwright-cli',
      'testgen',
      runId,
    );
    mkdirSync(runDirectory, { recursive: true });
    writeFileSync(
      path.join(runDirectory, 'command-policy.json'),
      JSON.stringify({
        approved_spec: definition.spec_path,
        allowed_origins: [target.start.origin],
        allowed_runner_options: [],
        allowed_state_paths: [],
        allowed_write_paths: [],
        format_version: 1,
        run_id: runId,
        trace_snapshot_option: compatibility.trace_snapshot_option,
      }),
    );
    result.run_id = runId;
    await verifyInstalledHook(
      installed.installPath,
      state.repository,
      path.join(state.temporaryRoot, 'hook-preflight-audit.jsonl'),
      signal,
      'playwright-test-author',
    );
    await startServer(state, target.start.origin, signal);
    result.browsers = await verifyBrowserReadiness(
      tooling,
      state.repository,
      target.start.origin,
      state.temporaryRoot,
      signal,
    );
    const approvedSpecFilter = exactPlaywrightFilter(
      path.join(state.repository, definition.spec_path),
    );
    const prompt = authorPrompt(definition, {
      run_id: runId,
      repository: state.repository,
      origin: target.start.origin,
      approved_spec_filter: approvedSpecFilter,
      setup_facts: result.setup?.facts,
    });
    result.setup_duration_ms = Date.now() - startedAt;
    result.host_restoration = { browser_session: 'not-needed' };
    pendingSession = { tooling, runDirectory };
    const agent = await runBounded(
      executable('claude'),
      buildClaudeArguments(definition, prompt),
      {
        cwd: state.repository,
        env: {
          ...process.env,
          PLAYWRIGHT_TESTGEN_HOOK_AUDIT_PATH: path.join(
            state.temporaryRoot,
            'hook-audit.jsonl',
          ),
        },
        signal,
        timeout_ms: definition.agent.timeout_ms,
        verify_process_tree: true,
      },
    );
    assertProcessStopped(agent);
    writeFileSync(
      path.join(resultDirectory, 'agent.jsonl'),
      formatEvalEvidence(agent.output),
    );
    const parsed = parseAgentStream(agent.output, {
      include_private_evidence: true,
    });
    const browser = observeBrowserSessions(
      parsed.tool_blocks,
      parsed.tool_results,
    ).get(runId);
    const closed = browser?.closed > 0 && !browser.needsClose;
    if (closed) pendingSession = null;
    result.role_cleanup =
      closed &&
      browser.opened > 0 &&
      !existsSync(path.join(runDirectory, '.playwright-cli'))
        ? 'passed'
        : 'unverified';
    result.execution_attempts = authorExecutionAttempts(parsed.tool_blocks);
    if (options.setupBeforeAuthor != null)
      result.profile_access_attempts = authorProfileAccessAttempts(
        parsed.tool_blocks,
      );
    result.candidate_executed = result.execution_attempts === 0 ? false : null;
    result.hook_events = parsed.hook_lifecycle.length;
    result.hook_errors = parsed.hook_lifecycle.filter(
      (hook) => hook.outcome === 'error',
    ).length;
    result.model_requested = definition.agent.model;
    result.model = parsed.runtime.model;
    result.cost_usd = parsed.runtime.total_cost_usd ?? null;
    result.duration_ms = parsed.runtime.duration_ms ?? null;
    result.usage = parsed.runtime.usage ?? null;
    if (
      agent.timed_out ||
      agent.cancelled ||
      agent.output_overflow ||
      agent.spawn_error != null ||
      agent.status !== 0 ||
      parsed.result_subtype !== 'success' ||
      result.execution_attempts !== 0 ||
      (options.setupBeforeAuthor != null &&
        result.profile_access_attempts !== 0) ||
      result.hook_errors !== 0
    )
      throw new Error('author-run-failed');
    if (result.role_cleanup !== 'passed')
      throw new Error('author-browser-cleanup-unverified');

    const handoffPath = path.join(runDirectory, 'handoff.json');
    await validateArtifact(
      installed.installPath,
      state.repository,
      'handoff',
      runId,
      handoffPath,
      signal,
    );
    const handoffBytes = archiveSourceBytes(readFileSync(handoffPath));
    const handoff = JSON.parse(handoffBytes.toString('utf8'));
    if (
      handoff.spec_path !== definition.spec_path ||
      handoff.scenario_ref !== definition.scenario_ref ||
      handoff.criteria.length !== definition.criteria.length ||
      definition.criteria.some(
        (criterion) =>
          !handoff.criteria.some((actual) => actual.id === criterion.id),
      )
    )
      throw new Error('handoff-mismatch');
    const candidatePath = path.join(state.repository, definition.spec_path);
    if (!existsSync(candidatePath)) throw new Error('candidate-missing');
    const candidate = archiveSourceBytes(readFileSync(candidatePath));
    writeFileSync(
      path.join(resultDirectory, path.basename(definition.spec_path)),
      candidate,
    );
    writeFileSync(path.join(resultDirectory, 'handoff.json'), handoffBytes);
    result.candidate_sha256 = createHash('sha256')
      .update(candidate)
      .digest('hex');
    result.status = 'checkpoint';
  } catch (error) {
    recordProcessCleanupFailure(state, error);
    result.error = evaluationFailure(error).reason ?? error.message;
    if (error.details?.length > 0) result.details = error.details;
  } finally {
    if (pendingSession != null) {
      const restored = await restoreBrowserSession(
        pendingSession.tooling,
        pendingSession.runDirectory,
        result.run_id,
      );
      result.host_restoration.browser_session = restored ? 'passed' : 'failed';
      if (!restored) state.process_cleanup_failed = true;
    }
    result.cleanup = await cleanupEvaluation(state);
    result.elapsed_ms = Date.now() - startedAt;
    if (result.cleanup.status !== 'passed') result.status = 'incomplete';
    writeFileSync(
      path.join(resultDirectory, 'result.json'),
      `${formatEvalEvidence(result, 2)}\n`,
    );
  }
  return result;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 0) {
    const help = args.length === 1 && args[0] === '--help';
    const output = help ? process.stdout : process.stderr;
    output.write('Usage: npm run eval:generation (no options)\n');
    process.exitCode = help ? 0 : 1;
    return;
  }
  const lifecycle = lifecycleCancellation();
  try {
    const result = await collectCandidate(readJson(casePath), lifecycle.signal);
    process.stdout.write(`${formatEvalEvidence(result)}\n`);
    if (result.status !== 'checkpoint') process.exitCode = 1;
  } finally {
    lifecycle.dispose();
  }
}

if (require.main === module) void main();

module.exports = { authorPrompt, collectCandidate };
