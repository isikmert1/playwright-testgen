const { readFileSync } = require('node:fs');
const path = require('node:path');
const { maskEvidenceUuids } = require('../../hooks/hook-audit.cjs');
const parseShell = require('../../vendor/shell-quote/parse');
const { SAFE_ERROR_CODE } = require('../process.cjs');

function formatEvalEvidence(evidence, indent) {
  const text =
    typeof evidence === 'string'
      ? evidence
      : JSON.stringify(evidence, null, indent);
  return maskEvidenceUuids(text);
}

function archiveSourceBytes(bytes) {
  const text = bytes.toString('utf8');
  if (text !== maskEvidenceUuids(text))
    throw new Error('source-artifact-contains-uuid');
  return bytes;
}

function correlateHookAudit(records, toolUses) {
  const ids = new Map();
  for (const { id } of toolUses ?? []) {
    if (typeof id === 'string') ids.set(maskEvidenceUuids(id), id);
  }
  return (records ?? []).map((record) => {
    const id = record?.tool_use_id;
    if (typeof id !== 'string') return record;
    return { ...record, tool_use_id: ids.get(maskEvidenceUuids(id)) ?? id };
  });
}

function browserCommand(tool) {
  const command = tool.input?.command;
  if (
    !['Bash', 'PowerShell'].includes(tool.name) ||
    typeof command !== 'string' ||
    !command.includes('playwright-cli')
  )
    return null;
  let tokens;
  try {
    tokens = parseShell(command);
  } catch {
    return null;
  }
  let executable = tokens[0] === 'cd' && tokens[2]?.op === '&&' ? 3 : 0;
  if (tokens[executable] === 'PWTEST_CLI_GLOBAL_CONFIG=.') executable++;
  if (tokens[executable] !== 'playwright-cli') return null;
  const session = /^-s=(tg-[a-f0-9]{24})$/u.exec(tokens[executable + 1])?.[1];
  if (!session) return null;
  return {
    session,
    action: tokens[executable + 2],
    args: tokens.slice(executable + 3),
  };
}

function observeBrowserSessions(tools, results, sessions = new Map()) {
  const succeeded = new Set(
    results
      .filter((result) => !result.is_error)
      .map((result) => result.tool_use_id),
  );
  for (const tool of tools) {
    const command = browserCommand(tool);
    if (!command || !['open', 'close'].includes(command.action)) continue;
    const { session, action } = command;
    const state = sessions.get(session) ?? {
      openAttempts: 0,
      opened: 0,
      closed: 0,
      needsClose: false,
    };
    const completed =
      tool.input.run_in_background !== true && succeeded.has(tool.id);
    if (action === 'open') {
      state.openAttempts++;
      if (completed) state.opened++;
      state.needsClose = true;
    } else if (command.args.length === 0 && completed) {
      state.closed++;
      state.needsClose = false;
    }
    sessions.set(session, state);
  }
  return sessions;
}

function authorExecutionAttempts(output) {
  const blocks = Array.isArray(output)
    ? output
    : parseAgentStream(output, { include_private_evidence: true }).tool_blocks;
  return blocks.filter((block) => {
    const commandText = ['Bash', 'PowerShell'].includes(block.name)
      ? block.input?.command
      : null;
    if (typeof commandText !== 'string') return false;
    const tokens = parseShell(commandText);
    const runner = tokens.findIndex(
      (token, index) =>
        typeof token === 'string' &&
        /(?:^|[\\/])(?:playwright(?:\.cmd)?|(?:@playwright[\\/]test|playwright)[\\/]cli\.js)$/iu.test(
          token,
        ) &&
        tokens[index + 1] === 'test',
    );
    const list = tokens.indexOf('--list');
    const endOfOptions = tokens.indexOf('--');
    const collectionOnly =
      !/[\r\n]/u.test(commandText) &&
      tokens.every((token) => typeof token === 'string') &&
      list > runner + 1 &&
      (endOfOptions === -1 || list < endOfOptions);
    return (
      (runner !== -1 && !collectionOnly) ||
      tokens.some(
        (token, index) =>
          typeof token === 'string' &&
          /(?:^|[\\/])(?:npm|yarn|pnpm|bun)(?:\.cmd)?$/iu.test(token) &&
          /^test(?::[\w-]+)?$/u.test(
            tokens[index + (tokens[index + 1] === 'run' ? 2 : 1)] ?? '',
          ),
      )
    );
  }).length;
}

function authorProfileAccessAttempts(output) {
  const blocks = Array.isArray(output)
    ? output
    : parseAgentStream(output, { include_private_evidence: true }).tool_blocks;
  return blocks.filter(
    (block) =>
      ['Read', 'Grep', 'Glob', 'Bash', 'PowerShell'].includes(block.name) &&
      JSON.stringify(block.input ?? {}).includes('profile.v1.json'),
  ).length;
}

function buildClaudeArguments(definition, prompt) {
  return [
    '-p',
    prompt,
    '--agent',
    definition.agent.name,
    '--tools',
    'Agent,AskUserQuestion,Bash,Edit,Glob,Grep,Read,SendMessage,Skill,StructuredOutput,TaskStop,Write',
    '--settings',
    '{"env":{"CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR":"1"}}',
    '--model',
    definition.agent.model,
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-hook-events',
    '--max-turns',
    String(definition.agent.max_turns),
    '--max-budget-usd',
    String(definition.agent.max_budget_usd),
    '--no-session-persistence',
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--setting-sources',
    'local',
    '--strict-mcp-config',
    '--no-chrome',
  ];
}

const MAX_TOOL_RESULT_BYTES = 256 * 1024;

const HEALER_BOOTSTRAP_REFERENCES = new Set([
  'cleanup-contract.md',
  'healing-protocol.md',
]);

function toolResultText(content) {
  const values = Array.isArray(content) ? content : [content];
  let text = '';
  for (const value of values) {
    let fragment = '';
    if (typeof value === 'string') fragment = value;
    else if (value?.type === 'text' && typeof value.text === 'string')
      fragment = value.text;
    text += fragment;
    if (Buffer.byteLength(text, 'utf8') > MAX_TOOL_RESULT_BYTES) return null;
  }
  return text;
}

function classifyToolResult(block) {
  if (block?.is_error !== true) return 'unverified';
  const text = toolResultText(block.content);
  if (text == null) return 'unverified';
  return /\bRunning 1 test using 1 worker\b/u.test(text) &&
    /(?:^|\n)\s*1 failed(?:\s|$)/u.test(text)
    ? 'playwright-one-test-failed'
    : 'unverified';
}

function samePath(candidate, expected, repository) {
  if (typeof candidate !== 'string' || typeof expected !== 'string')
    return false;
  const normalize = (value) => {
    const resolved = path.normalize(path.resolve(repository ?? '.', value));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(candidate) === normalize(expected);
}

function diagnosticOperation(block, context) {
  const filePath = block.input?.file_path;
  if (block.name === 'Read' && typeof filePath === 'string') {
    const subject = filePath.split(/[\\/]/u).at(-1);
    if (HEALER_BOOTSTRAP_REFERENCES.has(subject))
      return { id: block.id, operation: 'bootstrap-read', subject };
    if (samePath(filePath, context.trace_path, context.repository))
      return { id: block.id, operation: 'trace-read' };
  }
  if (
    block.name === 'Write' &&
    samePath(filePath, context.trace_path, context.repository)
  )
    return { id: block.id, operation: 'trace-write' };
  const commandText = block.input?.command;
  if (
    block.name === 'Bash' &&
    typeof commandText === 'string' &&
    typeof context.approved_spec_filter === 'string' &&
    commandText.includes(context.approved_spec_filter) &&
    /\bplaywright\s+test\b/iu.test(commandText)
  )
    return { id: block.id, operation: 'spec-run' };
  if (
    block.name === 'Bash' &&
    typeof commandText === 'string' &&
    /validate-testgen-artifact\.cjs/iu.test(commandText) &&
    /--type\s+trace\b/iu.test(commandText) &&
    /healer-trace\.json/iu.test(commandText)
  )
    return { id: block.id, operation: 'trace-validation' };
  return null;
}

function parseAgentStream(output, context = {}) {
  const toolUses = [];
  const toolBlocks = [];
  const assistantMessages = [];
  const sessions = new Set();
  const toolResults = [];
  const diagnosticOperations = [];
  const hookLifecycle = [];
  const runtime = {};
  let resultSubtype = null;
  let eventIndex = -1;
  for (const line of output.split(/\r?\n/u)) {
    eventIndex += 1;
    if (line.trim() === '') continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const parent =
      typeof record.parent_tool_use_id === 'string'
        ? record.parent_tool_use_id
        : null;
    const root = record.parent_tool_use_id == null;
    if (
      root &&
      typeof record.session_id === 'string' &&
      ((record.type === 'system' && record.subtype === 'init') ||
        record.type === 'result')
    )
      sessions.add(record.session_id);
    if (record.type === 'assistant') {
      if (root && typeof record.message?.model === 'string')
        runtime.model = record.message.model;
      for (const block of record.message?.content ?? []) {
        if (
          block?.type === 'tool_use' &&
          typeof block.id === 'string' &&
          typeof block.name === 'string'
        ) {
          toolUses.push({ id: block.id, name: block.name });
          if (context.include_private_evidence === true)
            toolBlocks.push({
              id: block.id,
              name: block.name,
              input: block.input ?? null,
              parent_tool_use_id: parent,
              event_index: eventIndex,
            });
          const operation = diagnosticOperation(block, context);
          if (operation != null) diagnosticOperations.push(operation);
        }
        if (
          context.include_private_evidence === true &&
          block?.type === 'text' &&
          typeof block.text === 'string'
        )
          assistantMessages.push({
            text: block.text,
            parent_tool_use_id: parent,
            event_index: eventIndex,
          });
      }
    }
    if (record.type === 'user') {
      for (const block of record.message?.content ?? []) {
        if (
          block?.type === 'tool_result' &&
          typeof block.tool_use_id === 'string'
        ) {
          const identity =
            context.include_private_evidence === true
              ? record.tool_use_result
              : null;
          toolResults.push({
            tool_use_id: block.tool_use_id,
            is_error: block.is_error === true,
            execution: classifyToolResult(block),
            ...(typeof identity?.agentId === 'string'
              ? { agent_id: identity.agentId }
              : {}),
            ...(identity?.success === true &&
            typeof identity.resumedAgentId === 'string'
              ? { resumed_agent_id: identity.resumedAgentId }
              : {}),
          });
        }
      }
    }
    if (record.type === 'system' && record.subtype === 'hook_response') {
      let rawDecision;
      let outputObserved = false;
      for (let hookOutput of [record.output, record.stdout]) {
        if (typeof hookOutput === 'string') {
          try {
            hookOutput = JSON.parse(hookOutput);
          } catch {
            hookOutput = null;
          }
        }
        outputObserved ||= hookOutput != null && typeof hookOutput === 'object';
        rawDecision ??= hookOutput?.hookSpecificOutput?.permissionDecision;
      }
      let decision = 'unknown';
      if (['allow', 'deny', 'ask'].includes(rawDecision))
        decision = rawDecision;
      else if (outputObserved) decision = 'neutral';
      hookLifecycle.push({
        event: record.hook_event === 'PreToolUse' ? 'PreToolUse' : 'other',
        outcome: ['success', 'error', 'cancelled'].includes(record.outcome)
          ? record.outcome
          : 'unknown',
        decision,
      });
    }
    if (record.type === 'result' && root) {
      resultSubtype =
        record.subtype === 'success' && record.is_error === true
          ? 'error'
          : (record.subtype ?? null);
      for (const key of ['duration_ms', 'total_cost_usd', 'usage']) {
        if (record[key] != null) runtime[key] = record[key];
      }
    }
  }
  return {
    ...(context.include_private_evidence === true
      ? {
          session_id: sessions.size === 1 ? [...sessions][0] : null,
          tool_blocks: toolBlocks,
          assistant_messages: assistantMessages,
        }
      : {}),
    tool_uses: toolUses,
    tool_results: toolResults,
    diagnostic_operations: diagnosticOperations,
    hook_lifecycle: hookLifecycle,
    runtime,
    result_subtype: resultSubtype,
  };
}

function traceState(tracePath) {
  try {
    const contents = readFileSync(tracePath, 'utf8');
    return contents === '{}' ? 'placeholder' : 'changed';
  } catch (error) {
    return error?.code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

function operationSummary(operations, toolResults, hookAudit) {
  const results = new Map(
    toolResults.map((result) => [result.tool_use_id, result]),
  );
  const relevant = operations.filter((operation) => operation != null);
  const last = relevant.at(-1);
  const result = last == null ? null : results.get(last.id);
  const audit =
    last == null
      ? null
      : [...hookAudit]
          .reverse()
          .find((record) => record.tool_use_id === last.id);
  const decision = audit?.decision;
  let hookIdentity = 'not-observed';
  if (audit != null) {
    hookIdentity = audit.agent_type == null ? 'missing' : 'other';
    if (
      [
        'playwright-test-healer',
        'playwright-testgen:playwright-test-healer',
      ].includes(audit.agent_type)
    )
      hookIdentity = 'expected-healer';
  }
  let status = 'not-attempted';
  if (last != null) {
    status = 'unknown';
    if (result != null) status = result.is_error ? 'failed' : 'succeeded';
  }
  return {
    attempts: relevant.length,
    status,
    hook_decision: ['allow', 'deny', 'ask', 'neutral'].includes(decision)
      ? decision
      : 'not-observed',
    hook_identity: hookIdentity,
  };
}

function countValues(values, allowed) {
  return Object.fromEntries(
    allowed.map((value) => [
      value.replace('-', '_'),
      values.filter((candidate) => candidate === value).length,
    ]),
  );
}

function traceFailureDiagnostics(tracePath, parsedAgent, auditRecords) {
  const hookAudit = correlateHookAudit(auditRecords, parsedAgent.tool_uses);
  const operations = parsedAgent.diagnostic_operations ?? [];
  const toolResults = parsedAgent.tool_results ?? [];
  const bootstrap = operations.filter(
    (operation) => operation.operation === 'bootstrap-read',
  );
  const bootstrapSubjects = new Set(
    bootstrap.map((operation) => operation.subject),
  );
  const bootstrapSummaries = bootstrap.map((operation) =>
    operationSummary([operation], toolResults, hookAudit),
  );
  const byName = (name) =>
    operations.filter((operation) => operation.operation === name);
  const specRun = byName('spec-run');
  for (const record of hookAudit.filter(
    (entry) => entry.operation === 'approved-spec-run',
  )) {
    if (!specRun.some((operation) => operation.id === record.tool_use_id))
      specRun.push({ id: record.tool_use_id });
  }
  const summaries = {
    spec_run: operationSummary(specRun, toolResults, hookAudit),
    trace_read: operationSummary(byName('trace-read'), toolResults, hookAudit),
    trace_write: operationSummary(
      byName('trace-write'),
      toolResults,
      hookAudit,
    ),
    trace_validation: operationSummary(
      byName('trace-validation'),
      toolResults,
      hookAudit,
    ),
  };
  const currentTraceState = traceState(tracePath);
  const count = (status) =>
    bootstrapSummaries.filter((summary) => summary.status === status).length;
  const countHookDecision = (decision) =>
    bootstrapSummaries.filter((summary) => summary.hook_decision === decision)
      .length;
  const countHookIdentity = (identity) =>
    bootstrapSummaries.filter((summary) => summary.hook_identity === identity)
      .length;
  let agentResult = 'unknown';
  if (parsedAgent.result_subtype != null)
    agentResult =
      parsedAgent.result_subtype === 'success' ? 'succeeded' : 'failed';
  let stoppingReason = 'trace-invalid';
  if (currentTraceState === 'missing') stoppingReason = 'trace-missing';
  else if (currentTraceState === 'unreadable')
    stoppingReason = 'trace-unreadable';
  else if (summaries.trace_write.status === 'failed')
    stoppingReason = 'trace-write-failed';

  const observations = [];
  if (count('failed') > 0) observations.push('bootstrap-read-failed');
  if (count('unknown') > 0) observations.push('bootstrap-read-unknown');
  if (HEALER_BOOTSTRAP_REFERENCES.size - bootstrapSubjects.size > 0)
    observations.push('bootstrap-read-not-attempted');
  for (const [name, summary] of Object.entries(summaries)) {
    if (
      summary.status === 'failed' ||
      summary.status === 'unknown' ||
      (summary.status === 'not-attempted' &&
        ['spec_run', 'trace_write', 'trace_validation'].includes(name))
    )
      observations.push(`${name.replaceAll('_', '-')}-${summary.status}`);
  }
  if (
    currentTraceState === 'placeholder' &&
    summaries.trace_write.status === 'succeeded'
  )
    observations.push('trace-write-not-persisted');

  const hookLifecycle = parsedAgent.hook_lifecycle ?? [];

  return {
    trace_state: currentTraceState,
    agent_result: agentResult,
    stopping_reason: stoppingReason,
    observations,
    bootstrap_reads: {
      expected: HEALER_BOOTSTRAP_REFERENCES.size,
      attempted: bootstrap.length,
      not_attempted: HEALER_BOOTSTRAP_REFERENCES.size - bootstrapSubjects.size,
      succeeded: count('succeeded'),
      failed: count('failed'),
      unknown: count('unknown'),
      hook_decisions: {
        allow: countHookDecision('allow'),
        deny: countHookDecision('deny'),
        ask: countHookDecision('ask'),
        neutral: countHookDecision('neutral'),
        not_observed: countHookDecision('not-observed'),
      },
      hook_identities: {
        expected_healer: countHookIdentity('expected-healer'),
        missing: countHookIdentity('missing'),
        other: countHookIdentity('other'),
        not_observed: countHookIdentity('not-observed'),
      },
    },
    hook_lifecycle: {
      responses: hookLifecycle.length,
      decisions: countValues(
        hookLifecycle.map((record) => record.decision),
        ['allow', 'deny', 'ask', 'neutral', 'unknown'],
      ),
      outcomes: countValues(
        hookLifecycle.map((record) => record.outcome),
        ['success', 'error', 'cancelled', 'unknown'],
      ),
    },
    operations: summaries,
  };
}

function agentFailure(result) {
  if (result.timed_out)
    return { status: 'failed', error: 'agent-failed', reason: 'agent-timeout' };
  if (result.cancelled)
    return {
      status: 'failed',
      error: 'agent-failed',
      reason: 'agent-cancelled',
    };
  if (result.result_subtype === 'error_max_turns')
    return {
      status: 'failed',
      error: 'agent-failed',
      reason: 'agent-turn-limit',
    };
  if (result.result_subtype === 'error_max_budget_usd')
    return {
      status: 'failed',
      error: 'agent-failed',
      reason: 'agent-budget-limit',
    };
  return { status: 'failed', error: 'agent-failed', reason: 'agent-failed' };
}

function evaluationFailure(error) {
  const reason = SAFE_ERROR_CODE.test(error?.code ?? error?.message ?? '')
    ? (error.code ?? error.message)
    : 'internal-error';
  const grading = new Set([
    'baseline-not-passing',
    'defect-not-reproduced',
    'failure-unattributed',
    'hook-governance-unverified',
    'mutation-not-reproduced',
    'product-changed',
    'repository-state-changed',
    'spec-changed',
    'trace-invalid',
    'trace-verdict-mismatch',
  ]);
  const prerequisite =
    reason.endsWith('-unavailable') ||
    reason.endsWith('-unsupported') ||
    reason.endsWith('-outdated') ||
    [
      'installed-revision-unverified',
      'playwright-cli-contract-mismatch',
      'playwright-cli-installation-mismatch',
      'playwright-runner-contract-mismatch',
      'playwright-version-mismatch',
      'plugin-installation-failed',
      'target-dependencies-unavailable',
      'testgen-repository-not-clean',
    ].includes(reason);
  let category = 'evaluation-failed';
  if (prerequisite) category = 'prerequisite-unavailable';
  else if (grading.has(reason)) category = 'grading-failed';
  const result = {
    status: 'failed',
    error: category,
    reason,
  };
  if (Array.isArray(error?.details) && error.details.length > 0)
    result.details = error.details;
  return result;
}

function emptyRuntime() {
  return {
    claude_code: null,
    duration_ms: null,
    model: null,
    model_requested: null,
    model_resolved: null,
    node: process.versions.node,
    npm: null,
    playwright: null,
    playwright_cli: null,
    platform: process.platform,
    plugin_runtime_sha256: null,
    testgen_revision: null,
    total_cost_usd: null,
    usage: null,
  };
}

function combineResult(primary, cleanup) {
  if (primary.status === 'failed') {
    return {
      ok: false,
      error: primary.error,
      reason: primary.reason,
      ...(primary.details == null ? {} : { details: primary.details }),
      ...(primary.diagnostics == null
        ? {}
        : { diagnostics: primary.diagnostics }),
      ...(primary.runtime == null ? {} : { runtime: primary.runtime }),
      cleanup,
    };
  }
  if (cleanup.status === 'failed')
    return {
      ok: false,
      error: cleanup.error,
      reason: cleanup.reason,
      result: primary,
      cleanup,
    };
  return { ok: true, result: primary, cleanup };
}

module.exports = {
  agentFailure,
  archiveSourceBytes,
  authorExecutionAttempts,
  authorProfileAccessAttempts,
  buildClaudeArguments,
  combineResult,
  correlateHookAudit,
  emptyRuntime,
  evaluationFailure,
  formatEvalEvidence,
  observeBrowserSessions,
  browserCommand,
  parseAgentStream,
  traceFailureDiagnostics,
};
