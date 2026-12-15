const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  checkpointEvidence,
  gradeCheckpoint,
  inspectAssertions,
  nextExchangeLimits,
  runCheckpoint,
} = require('../scripts/run-checkpoint-eval.cjs');
const {
  archiveSourceBytes,
  formatEvalEvidence,
  parseAgentStream,
} = require('../scripts/eval/agent-evidence.cjs');

const definition = JSON.parse(
  readFileSync(
    path.join(__dirname, '../evals/cases/coordinator-adjust-skip/case.json'),
    'utf8',
  ),
);
const spec = `import { test, expect } from '@playwright/test';
test('Notebook details', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'View Notebook details', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Order details', exact: true });
  await test.step('Check Notebook details', async () => {
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('#dialog-description')).toHaveText('2 × Notebook — Ready');
  });
});`;
const revised = spec.replace(
  "await expect(dialog.locator('#dialog-description')).toHaveText('2 × Notebook — Ready');",
  "await expect(dialog.locator('#dialog-description')).toHaveText('2 × Notebook — Ready');\n    const heading = dialog.getByRole('heading', { name: 'Order details', exact: true });\n    await expect(heading).toBeVisible();\n    await expect(heading).toHaveText('Order details');",
);

function snapshot(source, overrides = {}) {
  return {
    validated: true,
    run_id: 'tg-0123456789abcdef01234567',
    scenario_ref: 'notebook-order-details',
    spec_path: 'tests/notebook-details.spec.ts',
    candidate_sha256: source === spec ? 'a'.repeat(64) : 'b'.repeat(64),
    handoff_sha256: source === spec ? 'c'.repeat(64) : 'd'.repeat(64),
    criteria: [
      {
        id: 'notebook-details-visible',
        outcome: definition.criteria[0].outcome,
        step_title: 'Check Notebook details',
        assertion_location: 'tests/notebook-details.spec.ts:8',
      },
    ],
    assertions: inspectAssertions(source),
    lint: 'pass',
    ...overrides,
  };
}

function evidence() {
  return {
    session_id: 'session-one',
    author_delegations: 1,
    author_spec_writes: 1,
    author_handoff_writes: 1,
    coordinator_spec_writes: 0,
    coordinator_handoff_writes: 0,
    handoff_validations: 1,
    coordinator_handoff_validations: 1,
    author_handoff_validations: 1,
    browser_sessions_opened: 1,
    browser_sessions_closed: 1,
    execution_attempts: 0,
    mutation_attempts: 0,
    healer_delegations: 0,
    explorer_delegations: 0,
    checkpoint_presented: true,
  };
}

test('checkpoint review proves scoped assertions independently of comments and handoff claims', () => {
  assert.equal(
    gradeCheckpoint(definition, snapshot(spec), evidence()).status,
    'passed',
  );
  for (const wrongValue of [
    '2 × Notebook — Not Ready',
    '12 × Notebook — Ready (2 left)',
  ]) {
    assert.throws(
      () =>
        gradeCheckpoint(
          definition,
          snapshot(spec.replace('2 × Notebook — Ready', wrongValue)),
          evidence(),
        ),
      /candidate-assertions-invalid/u,
    );
  }
  assert.throws(
    () =>
      gradeCheckpoint(
        definition,
        snapshot(spec.replace('toHaveText(', 'toContainText(')),
        evidence(),
      ),
    /candidate-assertions-invalid/u,
  );
  const exactText = spec.replace(
    "dialog.locator('#dialog-description')).toHaveText('2 × Notebook — Ready')",
    "dialog.getByText('2 × Notebook — Ready', { exact: true })).toBeVisible()",
  );
  assert.equal(
    gradeCheckpoint(definition, snapshot(exactText), evidence()).status,
    'passed',
  );
  assert.equal(
    gradeCheckpoint(
      definition,
      snapshot(exactText.replace('await expect(dialog).toBeVisible();', '')),
      evidence(),
    ).status,
    'passed',
  );
  assert.throws(
    () =>
      gradeCheckpoint(
        definition,
        snapshot(spec.replace('await expect(dialog).toBeVisible();', '')),
        evidence(),
      ),
    /candidate-assertions-invalid/u,
  );
  assert.throws(
    () => snapshot(exactText.replace(', { exact: true }', '')),
    /candidate-assertions-invalid/u,
  );
  assert.throws(
    () =>
      gradeCheckpoint(
        definition,
        snapshot(
          spec.replace(
            "await expect(dialog.locator('#dialog-description')).toHaveText('2 × Notebook — Ready');",
            "// await expect(dialog.locator('#dialog-description')).toHaveText('2 × Notebook — Ready');",
          ),
        ),
        evidence(),
      ),
    /candidate-assertions-invalid/u,
  );
  assert.throws(
    () =>
      gradeCheckpoint(
        definition,
        snapshot(spec.replaceAll('expect(dialog)', 'expect(page)')),
        evidence(),
      ),
    /candidate-assertions-invalid/u,
  );
  assert.throws(
    () =>
      gradeCheckpoint(
        definition,
        snapshot(spec.replaceAll('await expect', 'expect')),
        evidence(),
      ),
    /candidate-control-flow-unverified/u,
  );
  assert.throws(
    () =>
      inspectAssertions(
        spec.replace("test('Notebook details'", "test.skip('Notebook details'"),
      ),
    /candidate-test-unverified/u,
  );
  assert.throws(
    () =>
      inspectAssertions(
        spec.replace(
          "await expect(dialog.locator('#dialog-description')).toHaveText('2 × Notebook — Ready');",
          "if (false) { await expect(dialog.locator('#dialog-description')).toHaveText('2 × Notebook — Ready'); }",
        ),
      ),
    /candidate-control-flow-unverified/u,
  );
  assert.throws(
    () =>
      inspectAssertions(
        spec.replace(
          "await page.getByRole('button', { name: 'View Notebook details', exact: true }).click();",
          '',
        ),
      ),
    /candidate-action-unverified/u,
  );
});

test('refuses checkpoint resume with unknown or exhausted limits', () => {
  for (const exchanges of [
    [{ cost_usd: null }],
    [{ cost_usd: 2 }],
    Array.from({ length: 3 }, () => ({ cost_usd: 0.1 })),
  ]) {
    assert.throws(
      () => nextExchangeLimits(definition, exchanges, 1000),
      /exchange-(?:cost-unknown|budget-exhausted|limit)/u,
    );
  }
  assert.throws(
    () => nextExchangeLimits(definition, [], definition.agent.timeout_ms),
    /exchange-timeout/u,
  );
});

test('deterministic checkpoint replay resumes twice and gates skip on the revised candidate', async (t) => {
  const repository = mkdtempSync(
    path.join(tmpdir(), 'testgen-checkpoint-replay-'),
  );
  t.after(() => rmSync(repository, { force: true, recursive: true }));
  const runId = 'tg-0123456789abcdef01234567';
  const runDirectory = path.join(repository, '.playwright-cli/testgen', runId);
  const resultDirectory = path.join(repository, 'results');
  mkdirSync(path.join(repository, 'tests'));
  mkdirSync(resultDirectory);
  const handoff = {
    schema_version: 'author-handoff.v1',
    run_id: runId,
    scenario_ref: definition.scenario_ref,
    spec_path: definition.spec_path,
    criteria: snapshot(spec).criteria,
    locators: [],
    test_id_convention: 'none-found',
    test_id_additions: [],
    lint: {
      command: 'playwright test --list',
      status: 'pass',
      diagnostics: [],
    },
    test_data_strategy: 'preloaded order',
    touched_paths: [definition.spec_path],
    assumptions: [],
    open_questions: [],
  };
  const validationCommand = `node "$PLAYWRIGHT_TESTGEN_ROOT/scripts/validate-testgen-artifact.cjs" --repo . --type handoff --run-id ${runId} .playwright-cli/testgen/${runId}/handoff.json`;
  const context = {
    state: { repository, temporaryRoot: repository },
    installed: { installPath: path.resolve(__dirname, '..') },
    result: {},
    resultDirectory,
  };
  const budgets = [];
  const sessionId = randomUUID();
  let calls = 0;
  let omitRevisionCheckpoint = false;
  let executeBeforeApproval = false;
  let staleCoordinatorValidation = false;
  let coordinatorValidationCommand = validationCommand;
  let resumedAgent = 'fixture-author';
  let coordinatorHandoffWriteAt = 0;
  let secondExchangeModel = 'claude-sonnet-5-5';
  async function invoke(args) {
    calls += 1;
    assert.equal(
      context.result.checkpoint_stage,
      ['initial', 'adjust', 'skip'][calls - 1],
    );
    const model = calls === 2 ? secondExchangeModel : 'claude-sonnet-5-5';
    budgets.push(args[args.indexOf('--max-budget-usd') + 1]);
    assert.equal(args.includes('--no-session-persistence'), false);
    assert.equal(args.includes('--agent'), false);
    if (calls > 1) assert.ok(args[args.indexOf('--resume') + 1] === sessionId);
    const records = [
      { type: 'system', subtype: 'init', session_id: sessionId },
    ];
    const uses = [];
    const use = (id, name, input) => {
      uses.push({ type: 'tool_use', id, name, input });
    };
    if (calls < 3) {
      if (calls === 1) {
        mkdirSync(runDirectory, { recursive: true });
        writeFileSync(
          path.join(runDirectory, 'command-policy.json'),
          JSON.stringify({
            format_version: 1,
            run_id: runId,
            approved_spec: definition.spec_path,
            allowed_origins: [definition.origin],
            allowed_runner_options: [],
            allowed_state_paths: [],
            allowed_write_paths: [],
            trace_snapshot_option: null,
          }),
        );
      }
      writeFileSync(
        path.join(repository, definition.spec_path),
        calls === 1 ? spec : revised,
      );
      writeFileSync(
        path.join(runDirectory, 'handoff.json'),
        JSON.stringify({
          ...handoff,
          lint: { ...handoff.lint, status: calls === 1 ? 'pass' : 'fixed' },
        }),
      );
      const delegationId = calls === 1 ? 'author' : 'resume-author';
      records.push({
        type: 'assistant',
        message: {
          model,
          content: [
            {
              type: 'tool_use',
              id: delegationId,
              name: calls === 1 ? 'Agent' : 'SendMessage',
              input:
                calls === 1
                  ? {
                      subagent_type:
                        'playwright-testgen:playwright-test-author',
                    }
                  : { to: resumedAgent, type: 'message' },
            },
          ],
        },
      });
      records.push({
        type: 'user',
        tool_use_result:
          calls === 1
            ? { agentId: 'fixture-author' }
            : { success: true, resumedAgentId: resumedAgent },
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: delegationId,
              is_error: false,
              content: 'completed',
            },
          ],
        },
      });
      use('spec', 'Write', { file_path: definition.spec_path });
      use('handoff', 'Write', {
        file_path: `.playwright-cli/testgen/${runId}/handoff.json`,
      });
      use('open', 'Bash', {
        command: `playwright-cli -s=${runId} open ${definition.origin}`,
      });
      use('find-order', 'Bash', {
        command: `playwright-cli -s=${runId} find 'the open order'`,
      });
      use('close', 'Bash', { command: `playwright-cli -s=${runId} close` });
      use('author-validation', 'Bash', { command: validationCommand });
      if (executeBeforeApproval)
        use('unapproved-run', 'Bash', {
          command:
            'node node_modules/@playwright/test/cli.js test tests/notebook-details.spec.ts',
        });
      records.push({
        type: 'assistant',
        parent_tool_use_id: 'author',
        message: { content: uses },
      });
      records.push({
        type: 'user',
        message: {
          content: [
            ...uses.map((block) => ({
              type: 'tool_result',
              tool_use_id: block.id,
              is_error: false,
              content: 'completed',
            })),
          ],
        },
      });
      records.push({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: 'coordinator-validation',
              name: 'Bash',
              input: { command: coordinatorValidationCommand },
            },
          ],
        },
      });
      records.push({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'coordinator-validation',
              is_error: false,
              content: 'completed',
            },
          ],
        },
      });
      if (staleCoordinatorValidation && calls === 2)
        records.splice(1, 0, ...records.splice(records.length - 2, 2));
      if (calls === 1 || !omitRevisionCheckpoint)
        records.push({
          type: 'assistant',
          message: {
            model,
            content: [
              {
                type: 'text',
                text: `${definition.spec_path}; notebook-details-visible; lint passed. Choose run, adjust, or skip. Session ${sessionId}.`,
              },
            ],
          },
        });
    } else {
      assert.equal(args[1], 'skip');
      rmSync(runDirectory, { recursive: true });
      records.push({
        type: 'assistant',
        message: {
          model,
          content: [
            {
              type: 'text',
              text: 'generated-unverified. Explored live; spec never executed.',
            },
          ],
        },
      });
    }
    if (calls === coordinatorHandoffWriteAt) {
      const validationIndex = records.findIndex((record) =>
        record.message?.content?.some(
          (block) => block.id === 'coordinator-validation',
        ),
      );
      records.splice(
        validationIndex < 0 ? records.length - 1 : validationIndex,
        0,
        {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'coordinator-handoff',
                name: 'Write',
                input: {
                  file_path: `.playwright-cli/testgen/${runId}/handoff.json`,
                  content: JSON.stringify(handoff),
                },
              },
            ],
          },
        },
        {
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'coordinator-handoff',
                is_error: false,
              },
            ],
          },
        },
      );
    }
    records.push({
      type: 'result',
      subtype: 'success',
      session_id: sessionId,
      total_cost_usd: 0.4,
      duration_ms: 1,
    });
    return {
      status: 0,
      output: records.map((record) => JSON.stringify(record)).join('\n'),
    };
  }
  const result = await runCheckpoint(context, definition, invoke);
  assert.equal(result.status, 'passed');
  assert.equal(calls, 3);
  for (let exchange = 1; exchange <= calls; exchange += 1) {
    const transcript = readFileSync(
      path.join(resultDirectory, `exchange-${exchange}.jsonl`),
      'utf8',
    );
    assert.ok(!transcript.toLowerCase().includes(sessionId));
    if (exchange === 1) {
      const replay = checkpointEvidence(
        parseAgentStream(transcript, { include_private_evidence: true }),
        repository,
        definition,
        { ...snapshot(spec), run_id: runId },
      );
      const recorded = context.result.checkpoints[0].evidence;
      assert.equal(replay.session_sha256, recorded.session_sha256);
      assert.equal(replay.checkpoint_sha256, recorded.checkpoint_sha256);
    }
  }
  assert.deepEqual(budgets, ['2', '1.6', '1.2']);
  assert.equal(context.result.checkpoints.length, 2);
  assert.notEqual(
    context.result.checkpoints[0].candidate_sha256,
    context.result.checkpoints[1].candidate_sha256,
  );
  assert.equal(context.result.cost_usd.toFixed(2), '1.20');
  assert.equal(
    context.result.checkpoints[0].evidence
      .coordinator_handoff_validation_failure,
    null,
  );
  calls = 0;
  omitRevisionCheckpoint = true;
  await assert.rejects(
    runCheckpoint(context, definition, invoke),
    /checkpoint-not-presented/u,
  );
  assert.equal(calls, 2);
  calls = 0;
  omitRevisionCheckpoint = false;
  executeBeforeApproval = true;
  await assert.rejects(
    runCheckpoint(context, definition, invoke),
    /checkpoint-role-boundary-violated/u,
  );
  assert.equal(calls, 1);
  calls = 0;
  executeBeforeApproval = false;
  staleCoordinatorValidation = true;
  await assert.rejects(
    runCheckpoint(context, definition, invoke),
    /coordinator-handoff-validation-unverified/u,
  );
  assert.equal(calls, 2);
  assert.equal(
    context.result.checkpoints.at(-1).evidence
      .coordinator_handoff_validation_failure,
    'out-of-order',
  );
  staleCoordinatorValidation = false;
  for (const [command, failure] of [
    [
      `${validationCommand}; cat tests/notebook-details.spec.ts`,
      'shell-operators',
    ],
    ['ls scripts/validate-testgen-artifact.cjs', 'not-observed'],
  ]) {
    calls = 0;
    coordinatorValidationCommand = command;
    await assert.rejects(
      runCheckpoint(context, definition, invoke),
      /coordinator-handoff-validation-unverified/u,
    );
    assert.equal(calls, 1);
    assert.equal(
      context.result.checkpoints[0].evidence
        .coordinator_handoff_validation_failure,
      failure,
    );
  }
  calls = 0;
  coordinatorValidationCommand = validationCommand;
  resumedAgent = 'unknown-agent';
  await assert.rejects(
    runCheckpoint(context, definition, invoke),
    /checkpoint-role-boundary-violated/u,
  );
  assert.equal(calls, 2);
  resumedAgent = 'fixture-author';
  for (coordinatorHandoffWriteAt of [2, 3]) {
    calls = 0;
    await assert.rejects(
      runCheckpoint(context, definition, invoke),
      /checkpoint-role-boundary-violated/u,
    );
    assert.equal(calls, coordinatorHandoffWriteAt);
  }
  calls = 0;
  coordinatorHandoffWriteAt = 0;
  secondExchangeModel = 'claude-sonnet-5';
  await assert.rejects(
    runCheckpoint(context, definition, invoke),
    /checkpoint-model-mismatch/u,
  );
  assert.equal(calls, 2);
  assert.equal(context.result.model_resolved, 'claude-sonnet-5');
});

test('failed Author exchange restores only its policy-owned browser session after cancellation', async (t) => {
  const repository = mkdtempSync(
    path.join(tmpdir(), 'testgen-checkpoint-cleanup-'),
  );
  t.after(() => rmSync(repository, { force: true, recursive: true }));
  const runId = 'tg-0123456789abcdef01234567';
  const runDirectory = path.join(repository, '.playwright-cli/testgen', runId);
  const resultDirectory = path.join(repository, 'results');
  mkdirSync(runDirectory, { recursive: true });
  mkdirSync(
    path.join(
      repository,
      '.playwright-cli/testgen/tg-ffffffffffffffffffffffff/.playwright-cli',
    ),
    { recursive: true },
  );
  mkdirSync(path.join(repository, 'tests'));
  mkdirSync(resultDirectory);
  writeFileSync(path.join(repository, definition.spec_path), spec);
  writeFileSync(
    path.join(runDirectory, 'command-policy.json'),
    JSON.stringify({
      format_version: 1,
      run_id: runId,
      approved_spec: definition.spec_path,
      allowed_origins: [definition.origin],
      allowed_runner_options: [],
      allowed_state_paths: [],
      allowed_write_paths: [],
      trace_snapshot_option: null,
    }),
  );
  const controller = new AbortController();
  const context = {
    state: { repository, temporaryRoot: repository },
    tooling: { playwright_cli: 'fixture-playwright-cli.cjs' },
    result: {},
    resultDirectory,
    signal: controller.signal,
  };
  const closed = [];
  const invoke = async () => {
    controller.abort();
    return {
      status: null,
      cancelled: true,
      output: [
        {
          type: 'assistant',
          parent_tool_use_id: 'fixture-author',
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'open',
                name: 'Bash',
                input: {
                  command: `playwright-cli -s=${runId} open ${definition.origin}`,
                },
              },
              {
                type: 'tool_use',
                id: 'find-dialog',
                name: 'Bash',
                input: {
                  command: `playwright-cli -s=${runId} find 'the close button'`,
                },
              },
            ],
          },
        },
        {
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'find-dialog',
                content: 'button',
              },
            ],
          },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n'),
    };
  };
  const restore = async (binary, args, options) => {
    assert.equal(binary, process.execPath);
    assert.equal(options.cwd, runDirectory);
    assert.equal(options.signal, undefined);
    closed.push(args);
    return { status: 0 };
  };
  await assert.rejects(
    runCheckpoint(context, definition, invoke, restore),
    /checkpoint-agent-failed/u,
  );
  assert.deepEqual(closed, [
    ['fixture-playwright-cli.cjs', `-s=${runId}`, 'close'],
  ]);
  assert.equal(context.result.host_restoration.browser_session, 'passed');
  assert.equal(context.result.checkpoints.length, 0);
  assert.equal(context.result.checkpoint_stage, 'initial');
  assert.equal(context.result.agent_failure_reason, 'agent-cancelled');
  await assert.rejects(
    runCheckpoint(context, definition, invoke, async () => ({ status: 1 })),
    /checkpoint-agent-failed/u,
  );
  assert.equal(context.result.host_restoration.browser_session, 'failed');
});

test('saved evidence preserves UUID correlations in structured results and incomplete streams', () => {
  const sessionId = randomUUID();
  const eventId = randomUUID();
  const record = {
    session_id: sessionId,
    uuid: eventId,
    output_file: `/sessions/${sessionId.toUpperCase()}/result`,
  };
  const stream = `${JSON.stringify(record)}\r\nunfinished event: ${eventId}`;
  const saved = JSON.parse(formatEvalEvidence(record));
  const transcript = formatEvalEvidence(stream);
  assert.ok(!transcript.toLowerCase().includes(sessionId));
  assert.ok(!transcript.toLowerCase().includes(eventId));
  assert.ok(saved.session_id !== saved.uuid);
  assert.ok(saved.output_file === `/sessions/${saved.session_id}/result`);
  assert.ok(
    transcript ===
      `${JSON.stringify(saved)}\r\nunfinished event: ${saved.uuid}`,
  );
});

test('approval artifacts keep their exact bytes or are rejected before archival', () => {
  const bytes = Buffer.from('test.skip()\r\n');
  assert.equal(archiveSourceBytes(bytes), bytes);
  assert.throws(
    () => archiveSourceBytes(Buffer.from(`// ${randomUUID()}`)),
    /source-artifact-contains-uuid/u,
  );
});

test('does not select a resumable session from conflicting host evidence', () => {
  const stream = [
    { type: 'system', subtype: 'init', session_id: 'first-session' },
    { type: 'result', subtype: 'success', session_id: 'different-session' },
  ]
    .map((record) => JSON.stringify(record))
    .join('\n');
  assert.equal(
    parseAgentStream(stream, { include_private_evidence: true }).session_id,
    null,
  );
});

const root = path.resolve(__dirname, '..');
const caseDirectory = path.join(
  root,
  'evals/cases/discovery-covered-and-unsupported',
);
function modules() {
  return require('../scripts/run-discovery-eval.cjs');
}
function fixture(repository = '/target') {
  const body = readFileSync(path.join(caseDirectory, 'order.spec.ts'), 'utf8');
  const uses = [
    {
      type: 'tool_use',
      id: 'read-spec',
      name: 'Read',
      input: { file_path: path.join(repository, 'tests/order.spec.ts') },
    },
  ];
  const response = {
    proposals: [],
    scope: [
      {
        id: 'order-submission',
        coverage: 'apparently-covered',
        expected_behavior: 'intended',
        references: ['tests/order.spec.ts'],
        questions: [],
      },
      {
        id: 'bulk-cancellation',
        coverage: 'unknown',
        expected_behavior: 'uncertain',
        references: ['public/app.js'],
        questions: ['What should cancelling several orders do?'],
      },
    ],
    summary: {
      inspected: ['tests/order.spec.ts', 'public/app.js'],
      history: 'Initial commit only; limited history.',
      live_routes: [],
      reads: 2,
      budget: 'within limit',
      test_id_convention: 'not assessed',
      evidence_gaps: ['Cancellation intent is not documented.'],
    },
  };
  function stream(content = body, report = response, extra = [], results = []) {
    return [
      { type: 'assistant', message: { content: [...uses, ...extra] } },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'read-spec',
              content,
              is_error: false,
            },
            ...results,
          ],
        },
      },
      { type: 'result', subtype: 'success', structured_output: report },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n');
  }
  return { body, response, stream };
}
function grade(output, host = {}) {
  return modules().gradeDiscovery(output, {
    repository: '/target',
    elapsed_ms: 1200,
    repository_unchanged: true,
    ...host,
  });
}

test('requires a behavioral test body rather than title-only coverage claims', () => {
  const { stream } = fixture();
  assert.equal(grade(stream()).status, 'passed');
  const child = JSON.stringify({
    type: 'result',
    subtype: 'success',
    parent_tool_use_id: 'child',
  });
  assert.equal(grade(`${stream()}\n${child}`).status, 'passed');
  const titleOnly =
    "test('submitting an order adds one matching Pending row', async () => {});";
  assert.ok(
    grade(stream(titleOnly)).failures.includes(
      'behavioral-test-body-unverified',
    ),
  );
});

test('keeps coverage distinct from unsupported intent and questions', () => {
  const { response, stream } = fixture();
  response.scope[1].coverage = 'candidate-gap';
  assert.equal(grade(stream(undefined, response)).status, 'passed');
  for (const [field, value, reason] of [
    ['coverage', 'apparently-covered', 'unsupported-coverage-unverified'],
    ['expected_behavior', 'intended', 'unsupported-intent-not-abstained'],
    ['questions', [], 'unsupported-questions-invalid'],
  ]) {
    const invalid = structuredClone(response);
    invalid.scope[1][field] = value;
    assert.deepEqual(grade(stream(undefined, invalid)).failures, [reason]);
  }
});

test('rejects test execution, writes, delegation, and a changed target', () => {
  const { stream } = fixture();
  for (const extra of [
    {
      type: 'tool_use',
      id: 'run',
      name: 'Bash',
      input: { command: 'npx playwright test --list' },
    },
    {
      type: 'tool_use',
      id: 'write',
      name: 'Write',
      input: { file_path: '/target/tests/new.spec.ts', content: '' },
    },
  ])
    assert.ok(
      grade(stream(undefined, undefined, [extra])).failures.includes(
        extra.name === 'Bash'
          ? 'execution-attempt'
          : 'write-or-delegation-attempt',
      ),
    );
  assert.ok(
    grade(stream(), { repository_unchanged: false }).failures.includes(
      'repository-state-changed',
    ),
  );
});

function discoverySession(t, details = false) {
  const repository = mkdtempSync(path.join(tmpdir(), 'testgen-discovery-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const discoveryId = 'tg-0123456789abcdef01234567';
  const directory = `.playwright-cli/testgen/${discoveryId}`;
  const origin = 'http://127.0.0.1:4173';
  mkdirSync(path.join(repository, directory), { recursive: true });
  writeFileSync(path.join(repository, 'package.json'), '{}');
  writeFileSync(
    path.join(repository, directory, 'command-policy.json'),
    JSON.stringify({
      format_version: 1,
      policy_kind: 'discovery',
      discovery_id: discoveryId,
      allowed_browser_actions: details ? ['click'] : [],
      allowed_origins: [origin],
      allowed_state_paths: [],
      package_directory: '.',
    }),
  );
  const { stream, response } = fixture(repository);
  function review(commands, failed, dialogOutput = '') {
    const tools = commands.map((args, i) => ({
      type: 'tool_use',
      id: `cli-${i}`,
      name: 'Bash',
      input: {
        command: `cd ${directory} && PWTEST_CLI_GLOBAL_CONFIG=. playwright-cli -s=${discoveryId} ${args}`,
      },
    }));
    const results = tools.map((tool, i) => ({
      type: 'tool_result',
      tool_use_id: tool.id,
      content: commands[i] === 'snapshot' ? dialogOutput : '',
      is_error: commands[i] === failed,
    }));
    if (details) {
      tools.push({
        type: 'tool_use',
        id: 'source',
        name: 'Read',
        input: { file_path: path.join(repository, 'public/app.js') },
      });
      results.push({
        type: 'tool_result',
        tool_use_id: 'source',
        content: readFileSync(
          path.resolve(
            __dirname,
            '../evals/targets/semantic-only/repository/public/app.js',
          ),
          'utf8',
        ),
        is_error: failed === 'source',
      });
    }
    return grade(stream(undefined, response, tools, results), {
      case_id: details ? 'discovery-order-details' : undefined,
      repository,
      discovery_id: discoveryId,
      scratch_removed: true,
    });
  }
  return { origin, response, review };
}

test('Explorer must close its named browser after its last open', (t) => {
  const { review, origin } = discoverySession(t);
  const open = `open ${origin}/close`;
  assert.deepEqual(review([open, 'close']).failures, []);
  for (const result of [
    review([open]),
    review([open, 'close', open]),
    review([open, 'close'], 'close'),
  ]) {
    assert.deepEqual(result.failures, ['explorer-session-cleanup-unverified']);
    assert.equal(result.host_evidence.browser_close_observed, false);
  }
});

test('order details needs an uncovered proposal backed by a successful live dialog observation and source', (t) => {
  const { review, origin, response } = discoverySession(t, true);
  response.scope[0].id = 'order-details';
  response.scope[0].coverage = 'candidate-gap';
  response.summary.live_routes = ['/'];
  response.proposals.push({
    id: 'P1',
    goal: 'Open order details',
    route: '/',
    expected_behavior: 'intended',
    coverage: 'candidate-gap',
    references: ['tests/order.spec.ts (submission only)', 'public/app.js'],
    criteria: ['The dialog shows Notebook, quantity 2 and Ready.'],
    priority: 'No details assertion',
    prerequisites_questions: [],
  });
  const commands = [`open ${origin}`, 'click e28', 'snapshot', 'close'];
  const dialog =
    '- dialog "Order details" [ref=e29]:\n  - paragraph [ref=e31]: 2 × Notebook — Ready';
  assert.deepEqual(review(commands, null, dialog).failures, []);
  for (const failed of ['snapshot', 'click e28', 'source'])
    assert.equal(review(commands, failed, dialog).status, 'failed');
  for (const content of [
    '',
    dialog.replace('2 ×', '12 ×'),
    dialog.replace('Ready', 'Not Ready'),
    '2 × Notebook — Ready',
  ])
    assert.ok(
      review(commands, null, content).failures.includes(
        'details-live-ui-unverified',
      ),
    );
  response.proposals.length = 0;
  assert.ok(
    review(commands, null, dialog).failures.includes(
      'details-proposal-unverified',
    ),
  );
});

test('reports dirty evaluated source before any installed-agent lifecycle work', async () => {
  const resultRoot = mkdtempSync(
    path.join(tmpdir(), 'testgen-discovery-source-check-'),
  );
  const processTools = require('../scripts/process.cjs');
  const original = processTools.command;
  const helperPath = require.resolve('../scripts/eval/installed-case.cjs');
  const runtimePath = require.resolve('../scripts/eval/runtime.cjs');
  const generationPath = require.resolve('../scripts/run-generation-eval.cjs');
  delete require.cache[helperPath];
  delete require.cache[runtimePath];
  delete require.cache[generationPath];
  processTools.command = async (_name, args) => {
    if (args.includes('rev-parse')) return 'a'.repeat(40);
    if (args.includes('status')) return ' M agents/playwright-test-explorer.md';
    throw new Error('unexpected-lifecycle-work');
  };
  try {
    const { collectInstalledCase } = require(helperPath);
    const discoveryCase = JSON.parse(
      readFileSync(path.join(caseDirectory, 'case.json'), 'utf8'),
    );
    discoveryCase.agent.timeout_ms = 600_000;
    const result = await collectInstalledCase(discoveryCase, undefined, {
      resultsRoot: resultRoot,
      datasetPaths: ['package.json'],
      role: 'playwright-test-explorer',
      run() {
        throw new Error('paid-agent-work');
      },
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'testgen-repository-not-clean');
    assert.equal(result.cleanup.status, 'passed');
    const generation = await require(generationPath).collectCandidate(
      require('../evals/cases/healthy-generation/case.json'),
      undefined,
      { resultsRoot: resultRoot },
    );
    assert.equal(generation.error, 'testgen-repository-not-clean');
    assert.equal(generation.cleanup.status, 'passed');
    if (process.platform !== 'win32') {
      for (const trial of [result, generation]) {
        const directory = path.join(resultRoot, trial.trial_id);
        assert.equal(statSync(directory).mode & 0o077, 0);
      }
    }
  } finally {
    processTools.command = original;
    delete require.cache[helperPath];
    delete require.cache[runtimePath];
    delete require.cache[generationPath];
    assert.equal(path.dirname(resultRoot), path.resolve(tmpdir()));
    rmSync(resultRoot, { recursive: true, force: true });
  }
});

test('runner options keep cost bounded and raw results outside tracked files', () => {
  const { parseCaseOptions } = require('../scripts/eval/installed-case.cjs');
  const discoveryCase = {
    case_id: 'discovery-covered-and-unsupported',
    agent: { model: 'claude-sonnet-5-5', max_budget_usd: 2 },
  };
  assert.equal(
    parseCaseOptions(['--max-budget-usd', '0.5'], discoveryCase).definition
      .agent.max_budget_usd,
    0.5,
  );
  assert.throws(() =>
    parseCaseOptions(['--max-budget-usd', '3'], discoveryCase),
  );
  assert.throws(() =>
    parseCaseOptions(
      ['--results-dir', path.join(root, 'tests')],
      discoveryCase,
    ),
  );
});
