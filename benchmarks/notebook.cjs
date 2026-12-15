const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { lifecycleCancellation } = require('../scripts/process.cjs');
const {
  allTests,
  cleanupEvaluation,
  copyTarget,
  hashFile,
  hashFiles,
  inspectRunnerBrowser,
  installRunner,
  recordProcessCleanupFailure,
  runApprovedSpec,
  startServer,
} = require('../scripts/eval/runtime.cjs');
const { formatEvalEvidence } = require('../scripts/eval/agent-evidence.cjs');

const target = 'evals/targets/semantic-only/repository';
const spec = 'tests/notebook-details.spec.ts';
const origin = 'http://127.0.0.1:4173';
const variants = {
  healthy: null,
  quantity: ['${order.quantity}', '12'],
  status: ['${order.status}', 'Not Ready'],
  item: ['${order.item}', 'Notebook Case'],
};

// Change only the dialog. The matching table row must stay correct.
function variantSource(source, variant) {
  if (variant === 'healthy') return source;
  const [from, to] = variants[variant];
  const line = source.match(/^ *dialogDescription\.textContent = .+$/gmu);
  if (line?.length !== 1 || !line[0].includes(from))
    throw new Error('fixture-drift');
  return source.replace(line[0], line[0].replace(from, to));
}

function verdict(report, candidate, lines) {
  const test = allTests(report.suites)[0];
  const result = test.results[0];
  if (result.status === 'passed') return 'missed';
  const error = result.errors?.[0];
  const location = error?.location;
  if (
    result.status !== 'failed' ||
    result.errors?.length !== 1 ||
    typeof location?.file !== 'string' ||
    path.resolve(path.dirname(path.dirname(candidate)), location.file) !==
      candidate ||
    !lines.includes(location.line) ||
    !/\bexpect\(/u.test(stripVTControlCharacters(error.message ?? ''))
  )
    return 'unattributed';
  return 'detected';
}

async function measure(args, signal) {
  const [trial, filename, digest, assertions] = args;
  if (
    args.length !== 4 ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(trial) ||
    !/^[a-f0-9]{64}$/u.test(digest) ||
    !/^[1-9]\d*(?:,[1-9]\d*)*$/u.test(assertions)
  )
    throw new Error(
      'Usage: npm run benchmark -- <trial> <spec> <approved-sha256> <assertion-lines>',
    );
  if (hashFile(filename) !== digest)
    throw new Error('candidate-approval-mismatch');
  const parent = path.join(__dirname, 'results');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const directory = path.join(parent, trial);
  mkdirSync(directory, { mode: 0o700 });
  const state = { temporaryPrefix: 'testgen-benchmark-' };
  const result = {
    trial,
    candidate_sha256: digest,
    assertion_lines: assertions.split(',').map(Number),
    node: process.versions.node,
    platform: process.platform,
    status: 'incomplete',
    outcomes: {},
  };
  const started = Date.now();
  try {
    state.temporaryRoot = mkdtempSync(
      path.join(tmpdir(), state.temporaryPrefix),
    );
    const repository = copyTarget(
      {
        target_path: target,
        spec_source: path.resolve(filename),
        spec_path: spec,
      },
      state.temporaryRoot,
    );
    state.repository = repository;
    const candidate = path.join(repository, spec);
    if (hashFile(candidate) !== digest)
      throw new Error('candidate-approval-mismatch');
    const app = path.join(repository, 'public/app.js');
    const source = readFileSync(app, 'utf8');
    const fixed = [
      'public/index.html',
      'public/styles.css',
      'server.cjs',
      'playwright.config.cjs',
      'package-lock.json',
      'package.json',
    ];
    result.fixture_sha256 = hashFiles(repository, [...fixed, 'public/app.js']);
    result.grader_sha256 = hashFile(__filename);
    const base = hashFiles(repository, fixed);
    const { playwrightCli, version } = await installRunner(
      repository,
      process.env.npm_execpath,
      signal,
    );
    result.playwright = version;
    result.browser = await inspectRunnerBrowser(repository, signal);
    await startServer(state, origin, signal);
    for (const variant of Object.keys(variants)) {
      const code = variantSource(source, variant);
      writeFileSync(app, code);
      const verify = () => {
        if (
          hashFile(candidate) !== digest ||
          hashFiles(repository, fixed) !== base ||
          readFileSync(app, 'utf8') !== code
        )
          throw new Error('target-state-changed');
      };
      verify();
      const { outcome, report } = await runApprovedSpec(
        repository,
        playwrightCli,
        origin,
        spec,
        path.join(state.temporaryRoot, variant + '.json'),
        signal,
      );
      verify();
      writeFileSync(
        path.join(directory, variant + '.json'),
        formatEvalEvidence(report, 2),
        { flag: 'wx', mode: 0o600 },
      );
      if (variant === 'healthy') {
        result.outcomes.healthy = outcome;
        if (outcome !== 'pass') break;
      } else {
        result.outcomes[variant] = verdict(
          report,
          candidate,
          result.assertion_lines,
        );
      }
    }
    result.status = Object.values(result.outcomes).includes('unattributed')
      ? 'incomplete'
      : 'complete';
  } catch (error) {
    recordProcessCleanupFailure(state, error);
    result.error = error.code ?? error.message;
  } finally {
    result.cleanup = await cleanupEvaluation(state);
    if (result.cleanup.status !== 'passed') result.status = 'incomplete';
    result.elapsed_ms = Date.now() - started;
    writeFileSync(
      path.join(directory, 'result.json'),
      formatEvalEvidence(result, 2),
      { flag: 'wx', mode: 0o600 },
    );
  }
  return result;
}

if (require.main === module) {
  const lifecycle = lifecycleCancellation();
  measure(process.argv.slice(2), lifecycle.signal)
    .then((result) => {
      console.log(formatEvalEvidence(result, 2));
      if (result.status !== 'complete') process.exitCode = 1;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    })
    .finally(() => lifecycle.dispose());
}

module.exports = { variantSource, verdict };
