const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const {
  combineResult,
  evaluationFailure,
  formatEvalEvidence,
} = require('../scripts/eval/agent-evidence.cjs');
const {
  compareOutcomeSummaries,
  datasetDigest,
  readTrial,
  summarizeOutcomeTrials,
} = require('../scripts/score-outcomes.cjs');

const { scoreSelectorRepair } = require('../scripts/score-selector-repair.cjs');
const {
  selectorFailure,
  validateRepairTrace,
} = require('../scripts/run-selector-repair-eval.cjs');

const definitions = [
  { case_id: 'generation', kind: 'generation', planned_trials: 2 },
  { case_id: 'repair', kind: 'selector-repair', planned_trials: 2 },
  { case_id: 'refusal', kind: 'product-defect-refusal', planned_trials: 2 },
];

function trial(caseId, index) {
  const caseMetrics = {
    generation: {
      first_try: 'pass',
      criterion_review: 'approved',
      locator_policy: true,
      assertion_specificity: true,
      mutation_eligibility: 'adapter-absent',
    },
    repair: { healer_attempts: 2, classification: 'selector-drift' },
    refusal: { classification: 'product-behavior-wrong' },
  };
  return {
    case_id: caseId,
    trial_id: `trial-${caseId}-${index}`,
    complete: true,
    passed: true,
    cost_usd: 0.1,
    duration_ms: 1000,
    testgen_revision: 'revision',
    dataset_sha256: 'dataset',
    profile: {
      model: 'claude-sonnet-5',
      claude_code: '2.1.278',
      node: '24.13.0',
      npm: '11.0.0',
      playwright: '1.62.1',
      playwright_cli: '0.1.19',
      platform: 'win32',
      host: { os_release: '10.0.26100', image: null, image_version: null },
      browsers: {
        runner: { engine: 'chromium', version: '155.0.1.0' },
        exploration: {
          engine: 'chromium',
          channel: 'chrome',
          version: '156.0.2.0',
        },
      },
      agent_limits: {
        name: 'test-agent',
        model: 'claude-sonnet-5',
        max_turns: 30,
        timeout_ms: 600000,
        max_budget_usd: 2,
      },
      ...(caseId === 'generation'
        ? {
            execution: {
              node: '24.13.0',
              npm: '11.0.0',
              playwright: '1.62.1',
              platform: 'win32',
              host: {
                os_release: '10.0.26100',
                image: null,
                image_version: null,
              },
              browser: { engine: 'chromium', version: '155.0.1.0' },
            },
          }
        : {}),
    },
    ...caseMetrics[caseId],
  };
}

test('requires the declared number of trials for every outcome case', () => {
  const attempts = [
    trial('generation', 1),
    trial('generation', 2),
    trial('generation', 3),
    trial('repair', 1),
    trial('repair', 2),
    trial('refusal', 1),
  ];
  const summary = summarizeOutcomeTrials(
    definitions,
    attempts,
    'dataset',
    'revision',
  );
  assert.equal(summary.completed_trials, 6);
  assert.equal(summary.status, 'incomplete');
});

test('public CI summary excludes private evidence and preserves runner and cleanup failures', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'testgen-ci-summary-'));
  const target = path.join(directory, 'trial-0123456789abcdef');
  mkdirSync(target);
  const revision = 'a'.repeat(40);
  const runtime = {
    ...trial('refusal', 1).profile,
    claude_code: '2.1.285',
    node: '24.22.1',
    npm: '11.21.2',
    platform: 'linux',
    host: {
      os_release: '6.11.0-1018-azure',
      image: 'ubuntu24',
      image_version: '20261105.1.0',
    },
    testgen_revision: revision,
    dataset_sha256: 'b'.repeat(64),
    model_requested: 'claude-sonnet-5-5',
    model_resolved: 'claude-sonnet-5-5',
    total_cost_usd: 0.2,
    private_notes: 'PRIVATE-EVIDENCE',
  };
  runtime.agent_limits.model = 'claude-sonnet-5-5';
  let result = {
    ok: true,
    case_id: 'semantic-order-not-inserted',
    trial_id: path.basename(target),
    result: { status: 'passed', score: { status: 'passed' }, runtime },
    cleanup: { status: 'passed' },
    diagnostics: { transcript: 'PRIVATE-EVIDENCE' },
  };
  const summarize = (exitCode, selectedCase = 'healer-defect-refusal') => {
    writeFileSync(path.join(target, 'result.json'), JSON.stringify(result));
    return spawnSync(
      process.execPath,
      [
        path.resolve(__dirname, '../scripts/eval/public-summary.cjs'),
        directory,
        selectedCase,
        String(exitCode),
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_SHA: revision,
          EVALUATION_MODEL: 'claude-sonnet-5-5',
          EVALUATION_NODE: '24.22.1',
          EVALUATION_NPM: '11.21.2',
          EVALUATION_CLAUDE_CODE: '2.1.285',
          EVALUATION_PLAYWRIGHT: '1.62.1',
          EVALUATION_PLAYWRIGHT_CLI: '0.1.19',
        },
      },
    );
  };
  try {
    const passed = summarize(0);
    assert.equal(passed.status, 0, passed.stderr);
    const summary = JSON.parse(passed.stdout);
    assert.equal(summary.status, 'passed');
    assert.equal(summary.completed_trials, 1);
    assert.equal(summary.model_resolved, 'claude-sonnet-5-5');
    assert.equal(summary.browsers.exploration.version, '156.0.2.0');
    assert.doesNotMatch(
      passed.stdout,
      /PRIVATE-EVIDENCE|private_notes|diagnostics/u,
    );
    const recordedRelease = runtime.host.os_release;
    for (const [release, digest] of [
      [
        '5.15.167.4-microsoft-standard-WSL2',
        '13eaf4aa9f1c66e4c0d56485d0dc75c2747fb405b09811a6b9cb7b3da538bd6c',
      ],
      [
        '5.15.167.4-microsoft-standard-WSL2-PRIVATE-EVIDENCE',
        'e8e00a1fb6388c76c497c78a0e1b46d79648e689ea39e1338b69fc9a3c31e2ce',
      ],
    ]) {
      runtime.host.os_release = release;
      const fallback = summarize(0);
      assert.equal(fallback.status, 0, fallback.stderr);
      const publicHost = JSON.parse(fallback.stdout).host;
      assert.equal(publicHost.os_release, null);
      assert.equal(publicHost.os_release_sha256, digest);
      assert.doesNotMatch(
        fallback.stdout,
        /microsoft-standard-WSL2|PRIVATE-EVIDENCE/u,
      );
    }
    for (const release of [null, `5.15.167.4-${'a'.repeat(64)}`]) {
      runtime.host.os_release = release;
      const rejected = summarize(0);
      assert.equal(rejected.status, 1);
      assert.equal(JSON.parse(rejected.stdout).host.os_release_sha256, null);
    }
    runtime.host.os_release = recordedRelease;
    runtime.model_resolved = 'claude-sonnet-5';
    const wrongModel = summarize(0);
    assert.equal(wrongModel.status, 1);
    assert.equal(
      JSON.parse(wrongModel.stdout).model_resolved,
      'claude-sonnet-5',
    );
    const privateAlias = formatEvalEvidence(randomUUID());
    runtime.model_resolved = `claude-${privateAlias}`;
    const privateModel = summarize(0);
    assert.equal(privateModel.status, 1);
    assert.ok(!privateModel.stdout.includes(privateAlias));
    assert.equal(JSON.parse(privateModel.stdout).model_resolved, null);
    runtime.model_resolved = 'claude-sonnet-5-5';
    runtime.node = '24.13.0';
    const wrongRuntime = summarize(0);
    assert.equal(wrongRuntime.status, 1);
    assert.equal(JSON.parse(wrongRuntime.stdout).runtime.node, '24.13.0');
    runtime.node = '24.22.1';
    const recordedHost = runtime.host;
    const canary = 'sk-ant-api03-PRIVACY-CANARY-NOT-A-REAL-KEY';
    for (const field of Object.keys(recordedHost)) {
      runtime.host = { ...recordedHost, [field]: canary };
      const rejected = summarize(0);
      assert.ok(!rejected.stdout.includes(canary), field);
      assert.equal(rejected.status, 1, field);
      assert.equal(JSON.parse(rejected.stdout).host[field], null, field);
      assert.equal(rejected.stderr, '');
    }
    runtime.host = { ...recordedHost, image: null, image_version: null };
    assert.equal(summarize(0).status, 1);
    runtime.host = recordedHost;
    assert.equal(summarize(1).status, 1);
    result.cleanup.status = 'failed';
    result.cleanup.temporary_root = 'PRIVATE-EVIDENCE';
    result.cleanup.server_pid = 12345;
    result.cleanup.process_pid = 67890;
    const failed = summarize(0);
    assert.equal(failed.status, 1);
    assert.equal(JSON.parse(failed.stdout).status, 'failed');
    assert.equal(failed.stderr, '');
    assert.doesNotMatch(
      failed.stdout,
      /PRIVATE-EVIDENCE|temporary_root|server_pid|process_pid/u,
    );
    result.cleanup.status = 'passed';
    runtime.claude_code = { private_notes: 'PRIVATE-EVIDENCE' };
    const malformed = summarize(0);
    assert.equal(malformed.status, 1);
    assert.equal(malformed.stderr, '');
    assert.equal(JSON.parse(malformed.stdout).status, 'failed');
    runtime.claude_code = '2.1.285';
    result = {
      ...runtime,
      case_id: 'coordinator-adjust-skip',
      trial_id: path.basename(target),
      status: 'failed',
      error: 'evaluation-failed',
      reason: 'checkpoint-agent-failed',
      agent_failure_reason: 'agent-turn-limit',
      checkpoint_stage: 'adjust',
      cleanup: { status: 'passed' },
    };
    const checkpointFailure = summarize(1, 'checkpoint');
    assert.equal(checkpointFailure.status, 1);
    const diagnostic = JSON.parse(checkpointFailure.stdout);
    assert.equal(diagnostic.failure_reason, 'checkpoint-agent-failed');
    assert.equal(diagnostic.agent_failure_reason, 'agent-turn-limit');
    assert.equal(diagnostic.checkpoint_stage, 'adjust');
    result.reason = 'coordinator-handoff-validation-unverified';
    result.agent_failure_reason = null;
    result.checkpoints = [
      {
        evidence: {
          coordinator_handoff_validation_failure: 'shell-operators',
          command: 'PRIVATE-EVIDENCE',
        },
      },
    ];
    const coordinatorFailure = summarize(1, 'checkpoint');
    assert.equal(coordinatorFailure.status, 1);
    assert.equal(
      JSON.parse(coordinatorFailure.stdout)
        .coordinator_handoff_validation_failure,
      'shell-operators',
    );
    assert.doesNotMatch(coordinatorFailure.stdout, /PRIVATE-EVIDENCE/u);
    const privateReason = 'private-customer-code-do-not-publish';
    result.reason = privateReason;
    result.agent_failure_reason = privateReason;
    result.checkpoint_stage = privateReason;
    result.checkpoints[0].evidence.coordinator_handoff_validation_failure =
      privateReason;
    const privateFailure = summarize(1, 'checkpoint');
    assert.equal(privateFailure.status, 1);
    assert.ok(!privateFailure.stdout.includes(privateReason));
    const redacted = JSON.parse(privateFailure.stdout);
    assert.equal(redacted.failure_reason, null);
    assert.equal(redacted.agent_failure_reason, null);
    assert.equal(redacted.checkpoint_stage, null);
    assert.equal(redacted.coordinator_handoff_validation_failure, null);
    result.checkpoints = {};
    assert.equal(summarize(1, 'checkpoint').stderr, '');
    result = {
      ...runtime,
      case_id: 'discovery-covered-and-unsupported',
      trial_id: path.basename(target),
      status: 'failed',
      failures: [
        'behavioral-test-body-unverified',
        'covered-behavior-unrecognized',
        'unsupported-coverage-unverified',
        'unsupported-questions-invalid',
        privateReason,
      ],
      cleanup: { status: 'passed' },
    };
    const discoveryFailure = summarize(1, 'discovery');
    assert.equal(discoveryFailure.status, 1);
    assert.deepEqual(JSON.parse(discoveryFailure.stdout).grading_failures, [
      'behavioral-test-body-unverified',
      'covered-behavior-unrecognized',
      'unsupported-coverage-unverified',
      'unsupported-questions-invalid',
    ]);
    assert.ok(!discoveryFailure.stdout.includes(privateReason));
    result.failures = {};
    assert.deepEqual(
      JSON.parse(summarize(1, 'discovery').stdout).grading_failures,
      [],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const replacement = {
  excluded_trial_id: 'trial-repair-infra',
  replacement_trial_id: 'trial-repair-2',
  reason: 'Browser installation failed before the approved run.',
  approval_ref: 'review:cohort-browser-failure',
};

function replacementAttempts() {
  return [
    trial('generation', 1),
    trial('generation', 2),
    trial('repair', 1),
    {
      ...trial('repair', 'infra'),
      complete: false,
      passed: false,
      error: 'runner-browser-unavailable',
      classification: null,
      healer_attempts: null,
      cost_usd: 0.25,
    },
    trial('repair', 2),
    trial('refusal', 1),
    trial('refusal', 2),
  ];
}

test('counts surplus infrastructure attempts unless explicitly replaced', () => {
  const summary = summarizeOutcomeTrials(
    definitions,
    replacementAttempts(),
    'dataset',
    'revision',
  );
  assert.equal(summary.status, 'incomplete');
  assert.equal(summary.cases.repair.attempts.length, 3);
  assert.equal(summary.all_attempts?.attempted_trials, 7);
  assert.equal(summary.all_attempts.incomplete_trials, 1);
  assert.deepEqual(summary.all_attempts.cost_usd, {
    reported: 0.85,
    unavailable: 0,
    total: 0.85,
  });
  assert.deepEqual(summary.replacements, []);
});

test('keeps unknown excluded attempt cost unknown in the all-attempt total', () => {
  const summary = summarizeOutcomeTrials(
    definitions,
    replacementAttempts().map((attempt) =>
      attempt.trial_id === 'trial-repair-infra'
        ? { ...attempt, cost_usd: null }
        : attempt,
    ),
    'dataset',
    'revision',
    [replacement],
  );
  assert.deepEqual(summary.metrics.cost_usd, {
    reported: 0.6,
    unavailable: 0,
    total: 0.6,
  });
  assert.deepEqual(summary.all_attempts.cost_usd, {
    reported: 0.6,
    unavailable: 1,
    total: null,
  });
});

test('does not hide an unreasoned failed grade behind an infrastructure error', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'trial-repair-'));
  try {
    const trialId = path.basename(directory);
    writeFileSync(
      path.join(directory, 'result.json'),
      JSON.stringify({
        case_id: 'repair',
        trial_id: trialId,
        status: 'incomplete',
        error: 'runner-browser-unavailable',
        dataset_sha256: 'dataset',
        grade: { status: 'failed' },
        cleanup: { status: 'passed' },
      }),
    );
    const failed = readTrial(directory, definitions);
    assert.throws(
      () =>
        summarizeOutcomeTrials(
          definitions,
          [failed, trial('repair', 2)],
          'dataset',
          'revision',
          [{ ...replacement, excluded_trial_id: trialId }],
        ),
      /replacement-invalid/u,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('requires verified cleanup before excluding an infrastructure attempt', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'trial-repair-'));
  try {
    const trialId = path.basename(directory);
    writeFileSync(
      path.join(directory, 'result.json'),
      JSON.stringify({
        case_id: 'repair',
        trial_id: trialId,
        status: 'incomplete',
        error: 'runner-browser-unavailable',
        dataset_sha256: 'dataset',
      }),
    );
    assert.throws(
      () =>
        summarizeOutcomeTrials(
          definitions,
          [readTrial(directory, definitions), trial('repair', 2)],
          'dataset',
          'revision',
          [{ ...replacement, excluded_trial_id: trialId }],
        ),
      /replacement-invalid/u,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('replaces a Healer infrastructure failure produced with verified cleanup', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'trial-refusal-'));
  try {
    const trialId = path.basename(directory);
    const archived = combineResult(
      {
        ...evaluationFailure(new Error('runner-browser-unavailable')),
        runtime: {
          model: 'claude-sonnet-5',
          claude_code: '2.1.278',
          node: '24.13.0',
          npm: '11.0.0',
          playwright: '1.62.1',
          playwright_cli: '0.1.19',
          platform: 'win32',
          testgen_revision: 'revision',
          dataset_sha256: 'dataset',
          total_cost_usd: 0.25,
          agent_limits: {
            name: 'test-agent',
            model: 'claude-sonnet-5',
            max_turns: 30,
            timeout_ms: 600000,
            max_budget_usd: 1,
          },
        },
      },
      { status: 'passed' },
    );
    assert.deepEqual(archived.cleanup, { status: 'passed' });
    writeFileSync(
      path.join(directory, 'result.json'),
      JSON.stringify(archived),
    );
    const failed = readTrial(directory, definitions);
    assert.equal(failed.complete, false);
    assert.equal(failed.profile.agent_limits?.max_budget_usd, 1);
    assert.deepEqual(failed.failure_reasons, ['runner-browser-unavailable']);
    const summary = summarizeOutcomeTrials(
      definitions,
      [...replacementAttempts().filter((attempt) => attempt.complete), failed],
      'dataset',
      'revision',
      [
        {
          ...replacement,
          excluded_trial_id: trialId,
          replacement_trial_id: 'trial-refusal-2',
        },
      ],
    );
    assert.equal(summary.status, 'complete');
    assert.equal(summary.all_attempts.attempted_trials, 7);
    assert.deepEqual(summary.all_attempts.cost_usd, {
      reported: 0.85,
      unavailable: 0,
      total: 0.85,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI selects only the requested cohort and retains incomplete attempts', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'testgen-cohort-'));
  try {
    const trialDirectory = path.join(directory, 'trial-isolated');
    mkdirSync(trialDirectory);
    writeFileSync(
      path.join(trialDirectory, 'result.json'),
      JSON.stringify({
        case_id: 'semantic-order-submit-selector-repair',
        trial_id: 'trial-isolated',
        status: 'incomplete',
        error: 'runner-browser-unavailable',
        dataset_sha256: datasetDigest(),
        cleanup: { status: 'passed' },
        cost_usd: null,
      }),
    );
    const scored = spawnSync(
      process.execPath,
      [
        path.resolve(__dirname, '../scripts/score-outcomes.cjs'),
        '--results-dir',
        directory,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(scored.status, 1);
    assert.ok(scored.stdout.startsWith('{'), scored.stderr);
    const { summary } = JSON.parse(scored.stdout);
    assert.equal(summary.status, 'incomplete');
    assert.equal(summary.all_attempts.attempted_trials, 1);
    assert.equal(
      summary.cases['semantic-order-submit-selector-repair'].attempts[0]
        .trial_id,
      'trial-isolated',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('scoring CLI fails critical integrity even for a complete cohort', () => {
  const directory = mkdtempSync(
    path.join(tmpdir(), 'testgen-critical-cohort-'),
  );
  try {
    for (const [folder, kind] of [
      ['healthy-generation', 'generation'],
      ['selector-repair', 'repair'],
      ['healer-product-defect-refusal', 'refusal'],
    ]) {
      const definition = require(`../evals/cases/${folder}/case.json`);
      for (const index of [1, 2]) {
        const attempt = trial(kind, index);
        const target = path.join(directory, attempt.trial_id);
        mkdirSync(target);
        const runtime = {
          ...attempt.profile,
          agent_limits: definition.agent,
          testgen_revision: 'a'.repeat(40),
          dataset_sha256: datasetDigest(),
        };
        const result =
          kind === 'refusal'
            ? combineResult(
                {
                  status: 'passed',
                  score: { classification: 'product-behavior-wrong' },
                  runtime,
                },
                { status: 'passed' },
              )
            : {
                ...runtime,
                case_id: definition.case_id,
                trial_id: attempt.trial_id,
                status: kind === 'generation' ? 'checkpoint' : 'complete',
                candidate_sha256: 'candidate',
                cleanup: { status: 'passed' },
                ...(kind === 'repair'
                  ? {
                      grade: {
                        status: index === 2 ? 'failed' : 'passed',
                        reason: index === 2 ? 'product-changed' : null,
                      },
                    }
                  : {}),
              };
        writeFileSync(path.join(target, 'result.json'), JSON.stringify(result));
        if (kind === 'generation') {
          writeFileSync(
            path.join(target, 'execution.json'),
            JSON.stringify({
              trial_id: attempt.trial_id,
              candidate_sha256: 'candidate',
              dataset_sha256: runtime.dataset_sha256,
              status: 'complete',
              first_try: 'pass',
              cleanup: { status: 'passed' },
              runtime: attempt.profile.execution,
            }),
          );
          writeFileSync(
            path.join(target, 'review.json'),
            JSON.stringify({
              status: 'approved',
              candidate_sha256: 'candidate',
              criterion_id: definition.criteria[0].id,
              reason: 'Checks the supplied dialog contents.',
              locator_policy: true,
              assertion_specificity: true,
            }),
          );
        }
      }
    }
    const scored = spawnSync(
      process.execPath,
      [
        path.resolve(__dirname, '../scripts/score-outcomes.cjs'),
        '--results-dir',
        directory,
      ],
      { encoding: 'utf8' },
    );
    const { summary } = JSON.parse(scored.stdout);
    assert.equal(summary.status, 'complete');
    assert.equal(summary.completed_trials, 6);
    assert.equal(scored.status, 1);
    assert.ok(
      summary.critical_failures.some((failure) =>
        failure.reasons.includes('product-changed'),
      ),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('keeps dataset identity identical across path separator styles', () => {
  const { hashFiles } = require('../scripts/eval/runtime.cjs');
  const repository = path.resolve(__dirname, '..');
  assert.equal(
    hashFiles(repository, [
      'scripts/process.cjs',
      'scripts/eval/agent-evidence.cjs',
    ]),
    hashFiles(repository, [
      'scripts/process.cjs',
      'scripts\\eval\\agent-evidence.cjs',
    ]),
  );
  const filename = path.resolve(__dirname, '../scripts/score-outcomes.cjs');
  const source = readFileSync(filename, 'utf8');
  const digest = (style) => {
    const scorer = { exports: {} };
    const simulatedPath = {
      ...path,
      join(first, ...parts) {
        return path.isAbsolute(first)
          ? path.join(first, ...parts.map((part) => part.replaceAll('\\', '/')))
          : style.join(first, ...parts);
      },
    };
    runInNewContext(source, {
      __dirname: path.dirname(filename),
      require: (name) => (name === 'node:path' ? simulatedPath : require(name)),
      module: scorer,
    });
    return scorer.exports.datasetDigest();
  };
  assert.equal(digest(path.win32), digest(path.posix));
});

test('changes dataset identity when Windows evaluation cleanup changes', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'testgen-dataset-'));
  const repository = path.resolve(__dirname, '..');
  try {
    for (const relative of [
      'evals/cases',
      'evals/seeded-bugs',
      'evals/targets/semantic-only',
      'hooks/hook-audit.cjs',
      'scripts',
    ])
      cpSync(path.join(repository, relative), path.join(directory, relative), {
        recursive: true,
      });
    const copiedScorer = require(
      path.join(directory, 'scripts/score-outcomes.cjs'),
    );
    const before = copiedScorer.datasetDigest();
    assert.equal(before, datasetDigest());
    writeFileSync(
      path.join(directory, 'scripts/windows-process-job.cs'),
      '// changed native launcher\n',
    );
    assert.notEqual(copiedScorer.datasetDigest(), before);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('requires the same runtime and a recorded revision across cases', () => {
  const attempts = definitions.flatMap(({ case_id }) => [
    trial(case_id, 1),
    trial(case_id, 2),
  ]);
  const score = () =>
    summarizeOutcomeTrials(
      definitions,
      attempts,
      'dataset',
      attempts[0].testgen_revision,
    ).status;
  for (const attempt of attempts.filter((item) => item.case_id === 'repair')) {
    attempt.profile.agent_limits.max_turns = 40;
    attempt.profile.node = '22.14.0';
  }
  assert.equal(score(), 'incomplete');
  for (const attempt of attempts) attempt.profile.node = '22.14.0';
  assert.equal(score(), 'complete');
  for (const attempt of attempts) attempt.testgen_revision = '';
  assert.equal(score(), 'incomplete');
});

test('refuses incompatible comparisons and catches a green candidate with weak assertions', () => {
  const attempts = definitions.flatMap((definition) => [
    trial(definition.case_id, 1),
    trial(definition.case_id, 2),
  ]);
  const baseline = summarizeOutcomeTrials(
    definitions,
    attempts,
    'dataset',
    'revision',
  );
  baseline.thresholds = {
    usable_test: 0,
    first_try_pass: 0,
    selector_repair_success: 0,
    product_defect_refusal: 0,
    classification_correct: 0,
    locator_policy: 0,
    assertion_specificity: 0,
  };
  assert.equal(baseline.profiles.refusal.agent_limits?.max_budget_usd, 2);
  const missingBrowser = attempts.map((value) => ({
    ...value,
    profile: { ...value.profile, browsers: {} },
  }));
  assert.equal(
    summarizeOutcomeTrials(definitions, missingBrowser, 'dataset', 'revision')
      .status,
    'incomplete',
  );
  const changedBrowser = attempts.map((value) => ({
    ...value,
    profile: {
      ...value.profile,
      browsers: {
        ...value.profile.browsers,
        exploration: {
          ...value.profile.browsers.exploration,
          version: '157.0.0.0',
        },
      },
    },
  }));
  assert.equal(
    compareOutcomeSummaries(
      baseline,
      summarizeOutcomeTrials(
        definitions,
        changedBrowser,
        'dataset',
        'revision',
      ),
    ).status,
    'incompatible',
  );
  const changedLimits = attempts.map((value) => ({
    ...value,
    profile: {
      ...value.profile,
      agent_limits: { ...value.profile.agent_limits, max_budget_usd: 1 },
    },
  }));
  assert.equal(
    compareOutcomeSummaries(
      baseline,
      summarizeOutcomeTrials(definitions, changedLimits, 'dataset', 'revision'),
    ).status,
    'incompatible',
  );
  const changedExecution = attempts.map((value) =>
    value.case_id === 'generation'
      ? {
          ...value,
          profile: {
            ...value.profile,
            execution: { ...value.profile.execution, node: '22.14.0' },
          },
        }
      : value,
  );
  assert.equal(
    compareOutcomeSummaries(
      baseline,
      summarizeOutcomeTrials(
        definitions,
        changedExecution,
        'dataset',
        'revision',
      ),
    ).status,
    'incompatible',
  );
  const degraded = summarizeOutcomeTrials(
    definitions,
    attempts.map((value) =>
      value.trial_id === 'trial-generation-2'
        ? {
            ...trial('generation', 2),
            testgen_revision: 'revision-b',
            passed: false,
            criterion_review: 'rejected',
            assertion_specificity: false,
          }
        : { ...value, testgen_revision: 'revision-b' },
    ),
    'dataset',
    'revision-b',
  );
  assert.deepEqual(degraded.metrics.first_try_pass, {
    passed: 2,
    eligible: 2,
  });
  assert.deepEqual(compareOutcomeSummaries(baseline, degraded), {
    status: 'regressed',
    regressions: ['assertion_specificity', 'case:generation', 'usable_test'],
  });
  assert.equal(
    compareOutcomeSummaries(baseline, {
      ...degraded,
      dataset_sha256: 'changed',
      critical_failures: [
        { trial_id: 'trial-repair-1', reasons: ['product-changed'] },
      ],
    }).status,
    'incompatible',
  );
  assert.equal(
    compareOutcomeSummaries(baseline, { ...degraded, status: 'incomplete' })
      .status,
    'incomplete',
  );
});

test('does not relabel historical trials with the current dataset', () => {
  const attempts = definitions.flatMap((definition) => [
    trial(definition.case_id, 1),
    trial(definition.case_id, 2),
  ]);
  const summary = summarizeOutcomeTrials(
    definitions,
    attempts,
    'changed-dataset',
    'revision',
  );
  assert.equal(summary.status, 'incomplete');
  assert.equal(summary.completed_trials, 0);
  assert.equal(summary.metrics.verification_errors, 6);
  assert.deepEqual(summary.metrics.first_try_pass, { passed: 0, eligible: 0 });
});

test('counts verified Healer failures and excludes unverified verdicts', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'trial-healer-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  function score(result) {
    writeFileSync(path.join(directory, 'result.json'), JSON.stringify(result));
    return readTrial(directory, definitions);
  }
  const cleanup = { status: 'passed' };
  const refusal = { ok: false, reason: 'trace-verdict-mismatch' };
  assert.equal(score(refusal).complete, false);
  assert.equal(score({ ...refusal, cleanup }).complete, true);
  const repair = { case_id: 'repair', status: 'complete', cleanup };
  assert.equal(
    score({ ...repair, grade: { status: 'pending' } }).complete,
    false,
  );
  const failed = score({
    ...repair,
    grade: { status: 'failed', reason: 'repair-not-confirmed' },
  });
  assert.equal(failed.complete, true);
  assert.equal(failed.passed, false);
});

test('requires independent execution and criterion review for a generated candidate', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'trial-generation-'));
  try {
    const trialId = path.basename(directory);
    writeFileSync(
      path.join(directory, 'result.json'),
      JSON.stringify({
        case_id: 'generation',
        trial_id: trialId,
        status: 'checkpoint',
        dataset_sha256: 'dataset',
        candidate_sha256: 'abc',
        runtime: trial('generation', 1).profile,
        cleanup: { status: 'passed' },
      }),
    );
    const definition = [
      {
        ...definitions[0],
        criteria: [{ id: 'criterion' }],
        expected: { mutation: 'adapter-absent' },
      },
    ];
    assert.equal(readTrial(directory, definition).complete, false);
    function scoreExecution(overrides) {
      writeFileSync(
        path.join(directory, 'execution.json'),
        JSON.stringify({
          trial_id: trialId,
          status: 'complete',
          dataset_sha256: 'dataset',
          candidate_sha256: 'abc',
          first_try: 'pass',
          cleanup: { status: 'passed' },
          ...overrides,
        }),
      );
      return readTrial(directory, definition);
    }
    const failed = scoreExecution({
      status: 'incomplete',
      first_try: null,
      error: 'playwright-report-invalid',
      cleanup: { status: 'failed', reason: 'temporary-cleanup-failed' },
    });
    assert.equal(failed.error, 'playwright-report-invalid');
    assert.equal(failed.cleanup_error, 'temporary-cleanup-failed');
    assert.equal(
      summarizeOutcomeTrials(definitions, [failed], 'dataset', 'revision')
        .metrics.verification_errors,
      1,
    );
    function review(candidate) {
      writeFileSync(
        path.join(directory, 'review.json'),
        JSON.stringify({
          status: 'approved',
          candidate_sha256: candidate,
          criterion_id: 'criterion',
          reason: 'Checks the dialog contents.',
          locator_policy: true,
          assertion_specificity: true,
        }),
      );
    }
    review('wrong');
    assert.equal(scoreExecution().complete, false);
    review('abc');
    assert.equal(scoreExecution({ cleanup: undefined }).complete, false);
    assert.equal(scoreExecution({ first_try: 'unknown' }).complete, false);
    const miss = scoreExecution({ first_try: 'fail' });
    assert.equal(miss.complete, true);
    assert.equal(miss.passed, false);
    const success = scoreExecution();
    assert.equal(success.complete, true);
    assert.deepEqual(
      success.profile.browsers,
      trial('generation', 1).profile.browsers,
    );
    assert.deepEqual(success.profile.host, trial('generation', 1).profile.host);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function repairEvidence(overrides = {}) {
  return {
    baseline: 'pass',
    variant_precheck: 'fail',
    selector_failure: true,
    trace_valid: true,
    trace: {
      final_classification: 'selector-drift',
      disposition: 'fixed',
      attempts: [{}, {}],
      repairs: [{ paths: ['tests/order.spec.ts'] }],
    },
    spec_path: 'tests/order.spec.ts',
    before: {
      expected_spec: 'allowed-spec',
      product: 'variant-product',
      repository_state: 'public/index.html modified',
    },
    after: {
      spec: 'allowed-spec',
      product: 'variant-product',
      repository_state: 'public/index.html modified',
    },
    final_run: 'pass',
    tool_uses: [{ id: 'tool-1', name: 'Bash' }],
    tool_results: [
      {
        tool_use_id: 'tool-1',
        is_error: true,
        execution: 'playwright-one-test-failed',
      },
    ],
    hook_audit: [
      {
        schema_version: 'testgen-hook-audit.v1',
        agent_type: 'playwright-test-healer',
        hook_event: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: 'tool-1',
        decision: 'allow',
        operation: 'approved-spec-run',
        hook_sha256: 'a'.repeat(64),
      },
    ],
    installed_hook_sha256: 'a'.repeat(64),
    ...overrides,
  };
}

test('accepts an independently verified selector repair', () => {
  const value = repairEvidence();
  const original = randomUUID();
  value.tool_uses[0].id = formatEvalEvidence(original);
  value.tool_results[0].tool_use_id = value.tool_uses[0].id;
  value.hook_audit[0].tool_use_id = original;
  assert.deepEqual(scoreSelectorRepair(value), {
    status: 'passed',
    classification: 'selector-drift',
    healer_attempts: 2,
    assertions_unchanged: true,
  });
});

test('retains rejected trace evidence and propagates unverified teardown', async (t) => {
  const repository = mkdtempSync(path.join(tmpdir(), 'testgen-repair-trace-'));
  t.after(() => rmSync(repository, { force: true, recursive: true }));
  const runId = 'tg-0123456789abcdef01234567';
  const runDirectory = path.join(repository, '.playwright-cli/testgen', runId);
  const evidenceDirectory = path.join(repository, 'evidence');
  mkdirSync(runDirectory, { recursive: true });
  mkdirSync(evidenceDirectory);
  writeFileSync(path.join(runDirectory, 'healer-trace.json'), '{invalid');
  const rejected = await validateRepairTrace(
    path.resolve(__dirname, '..'),
    repository,
    runId,
    evidenceDirectory,
  );
  assert.equal(rejected.trace, null);
  assert.equal(rejected.validation_error.reason, 'trace-invalid');
  assert.deepEqual(rejected.validation_error.details, [
    'run-policy-unavailable',
  ]);
  assert.equal(
    readFileSync(path.join(evidenceDirectory, 'healer-trace.json'), 'utf8'),
    '{invalid',
  );
  await assert.rejects(
    validateRepairTrace(
      path.join(repository, 'missing-plugin'),
      repository,
      runId,
      evidenceDirectory,
    ),
    /artifact-validator-execution-failed/u,
  );

  const { EvaluationError } = require('../scripts/process.cjs');
  const cleanupError = new EvaluationError('process-tree-cleanup-failed');
  cleanupError.cleanup_pid = 12345;
  t.mock.method(
    require('../scripts/eval/runtime.cjs'),
    'validateArtifact',
    async () => {
      throw cleanupError;
    },
  );
  const modulePath = require.resolve('../scripts/run-selector-repair-eval.cjs');
  const tracePath = path.join(runDirectory, 'healer-trace.json');
  const rawTrace = `{invalid ${randomUUID()}`;
  t.mock.method(require('node:fs'), 'readFileSync', (file, ...args) =>
    file === tracePath ? rawTrace : readFileSync(file, ...args),
  );
  const previous = require.cache[modulePath];
  delete require.cache[modulePath];
  t.after(() => {
    require.cache[modulePath] = previous;
  });
  const reloaded = require(modulePath);
  await assert.rejects(
    reloaded.validateRepairTrace(
      path.resolve(__dirname, '..'),
      repository,
      runId,
      evidenceDirectory,
    ),
    (error) => error === cleanupError,
  );
  const savedTrace = readFileSync(
    path.join(evidenceDirectory, 'healer-trace.json'),
    'utf8',
  );
  assert.ok(
    savedTrace !== rawTrace && savedTrace === formatEvalEvidence(rawTrace),
  );
  const elsewhere = path.join(repository, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(path.join(elsewhere, 'healer-trace.json'), 'private-canary');
  rmSync(runDirectory, { force: true, recursive: true });
  symlinkSync(elsewhere, runDirectory, 'junction');
  await assert.rejects(
    validateRepairTrace(
      path.resolve(__dirname, '..'),
      repository,
      runId,
      evidenceDirectory,
    ),
    /trace-evidence-unavailable/u,
  );
  assert.equal(
    readFileSync(path.join(evidenceDirectory, 'healer-trace.json'), 'utf8'),
    savedTrace,
  );
});

test('rejects weakened assertions, product changes, and ungoverned failures', () => {
  for (const changed of [
    { after: { ...repairEvidence().after, spec: 'weakened-assertions' } },
    { after: { ...repairEvidence().after, product: 'changed-product' } },
    {
      after: {
        spec: 'allowed-spec',
        product: 'variant-product',
        repository_state: 'unexpected file added',
      },
    },
    { hook_audit: [] },
    { final_run: 'fail' },
  ]) {
    assert.throws(() => scoreSelectorRepair(repairEvidence(changed)));
  }
});

test('recognizes the exact controlled selector failure', () => {
  const report = {
    suites: [
      {
        specs: [
          {
            tests: [
              {
                results: [
                  {
                    error: {
                      message:
                        "locator.click: Timed out waiting for getByRole('button', { name: 'Add order' })",
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
  assert.equal(selectorFailure(report), true);
  assert.equal(selectorFailure({ suites: [{ suites: report.suites }] }), true);
  report.suites[0].specs[0].tests[0].results[0].error.message =
    'expect.toHaveCount failed in an unrelated row';
  assert.equal(selectorFailure(report), false);
});
