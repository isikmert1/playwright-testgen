#!/usr/bin/env node

const { randomBytes } = require('node:crypto');
const {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { command, lifecycleCancellation } = require('./process.cjs');
const { formatEvalEvidence } = require('./eval/agent-evidence.cjs');
const {
  cleanupEvaluation,
  copyTarget,
  installRunner,
  recordProcessCleanupFailure,
  runApprovedSpec,
  hashFile,
  hostProvenance,
  inspectRunnerBrowser,
  startServer,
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

function approvedTrial(args) {
  if (
    args.length !== 4 ||
    args[0] !== '--trial-id' ||
    !/^trial-[a-f0-9]{16}$/u.test(args[1]) ||
    args[2] !== '--approved-sha256' ||
    !/^[a-f0-9]{64}$/u.test(args[3])
  )
    throw new Error('approval-arguments-invalid');
  return { trialId: args[1], digest: args[3] };
}

async function executeCandidate(approval, signal, options = {}) {
  const startedAt = Date.now();
  const definition = readJson(options.casePath ?? casePath);
  const descriptor = readJson(
    path.join(root, 'evals', 'targets', definition.target_id, 'target.json'),
  );
  const trialDirectory = path.join(
    options.resultsRoot ?? resultsRoot,
    approval.trialId,
  );
  const candidatePath = path.join(
    trialDirectory,
    path.basename(definition.spec_path),
  );
  const candidateResult = readJson(path.join(trialDirectory, 'result.json'));
  const handoff = readJson(path.join(trialDirectory, 'handoff.json'));
  const executionPath = path.join(trialDirectory, 'execution.json');
  if (
    candidateResult.case_id !== definition.case_id ||
    candidateResult.trial_id !== approval.trialId ||
    candidateResult.status !== 'checkpoint' ||
    candidateResult.cleanup?.status !== 'passed' ||
    candidateResult.dataset_sha256 !==
      (options.datasetDigest?.() ??
        require('./score-outcomes.cjs').datasetDigest()) ||
    candidateResult.candidate_executed !== false ||
    handoff.run_id !== candidateResult.run_id ||
    handoff.spec_path !== definition.spec_path ||
    hashFile(candidatePath) !== approval.digest ||
    (candidateResult.candidate_sha256 != null &&
      candidateResult.candidate_sha256 !== approval.digest)
  )
    throw new Error('candidate-approval-mismatch');

  const state = {
    marketplace_added: false,
    plugin_installed: false,
    plugin_state_before: null,
    repository: null,
    server: null,
    temporaryRoot: null,
    temporaryPrefix: 'testgen-candidate-evaluation-',
  };
  const result = {
    schema_version: 'generation-eval-execution.v1',
    case_id: definition.case_id,
    trial_id: approval.trialId,
    candidate_sha256: approval.digest,
    dataset_sha256: candidateResult.dataset_sha256,
    status: 'incomplete',
    first_try: null,
    criterion_review: 'pending',
    mutation_sensitivity: 'unavailable',
    runtime: {
      node: process.versions.node,
      npm: null,
      playwright: null,
      platform: process.platform,
      host: hostProvenance(),
    },
  };
  try {
    writeFileSync(
      executionPath,
      `${formatEvalEvidence({ ...result, status: 'running' }, 2)}\n`,
      { flag: 'wx', mode: 0o600 },
    );
  } catch (error) {
    throw new Error(
      error.code === 'EEXIST'
        ? 'candidate-approval-mismatch'
        : 'candidate-execution-unavailable',
      { cause: error },
    );
  }
  try {
    state.temporaryRoot = mkdtempSync(
      path.join(tmpdir(), 'testgen-candidate-evaluation-'),
    );
    const repository = copyTarget(
      {
        target_path: path.join(
          'evals',
          'targets',
          definition.target_id,
          descriptor.source.path,
        ),
        spec_path: definition.spec_path,
        spec_source: candidatePath,
      },
      state.temporaryRoot,
    );
    state.repository = repository;
    const before = {
      spec: hashFile(path.join(repository, definition.spec_path)),
      app: hashFile(path.join(repository, 'public', 'app.js')),
      page: hashFile(path.join(repository, 'public', 'index.html')),
    };
    if (before.spec !== approval.digest)
      throw new Error('candidate-approval-mismatch');
    const npmCli = process.env.npm_execpath;
    if (typeof npmCli !== 'string' || !existsSync(npmCli))
      throw new Error('npm-unavailable');
    result.runtime.npm = await command(
      process.execPath,
      [npmCli, '--version'],
      {
        cwd: repository,
        error: 'npm-unavailable',
        signal,
      },
    );
    const { playwrightCli, version } = await installRunner(
      repository,
      npmCli,
      signal,
    );
    result.runtime.playwright = version;
    result.runtime.browser = await inspectRunnerBrowser(repository, signal);
    await startServer(state, descriptor.start.origin, signal);
    const reportPath = path.join(state.temporaryRoot, 'playwright-report.json');
    const { outcome } = await runApprovedSpec(
      repository,
      playwrightCli,
      descriptor.start.origin,
      definition.spec_path,
      reportPath,
      signal,
    );
    copyFileSync(
      reportPath,
      path.join(trialDirectory, 'playwright-report.json'),
    );
    if (
      hashFile(path.join(repository, definition.spec_path)) !== before.spec ||
      hashFile(path.join(repository, 'public', 'app.js')) !== before.app ||
      hashFile(path.join(repository, 'public', 'index.html')) !== before.page
    )
      throw new Error('target-state-changed');
    result.first_try = outcome;
    result.status = 'complete';
  } catch (error) {
    recordProcessCleanupFailure(state, error);
    result.error = /^[a-z][a-z0-9-]{0,79}$/u.test(
      error?.code ?? error?.message ?? '',
    )
      ? (error.code ?? error.message)
      : 'internal-error';
  } finally {
    result.cleanup = await cleanupEvaluation(state);
    if (result.cleanup.status !== 'passed') result.status = 'incomplete';
    result.elapsed_ms = Date.now() - startedAt;
    const temporary = `${executionPath}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(temporary, `${formatEvalEvidence(result, 2)}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
      renameSync(temporary, executionPath);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  return result;
}

async function main() {
  const approval = approvedTrial(process.argv.slice(2));
  const lifecycle = lifecycleCancellation();
  try {
    const result = await executeCandidate(approval, lifecycle.signal);
    process.stdout.write(`${formatEvalEvidence(result)}\n`);
    if (result.status !== 'complete') process.exitCode = 1;
  } finally {
    lifecycle.dispose();
  }
}

if (require.main === module) void main();

module.exports = {
  approvedTrial,
  executeCandidate,
};
