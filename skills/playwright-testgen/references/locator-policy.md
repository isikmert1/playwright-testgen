# Locator policy

Every locator must be grounded in the current rendered state. Source markup is
a hypothesis, not proof that a target exists or is unique at runtime.

## Verification gate

Before writing a locator into the spec:

1. Navigate the live app to the exact UI state where it will be used.
2. Build the candidate with the highest available rung below.
3. Verify it resolves to exactly one element in that state.
4. Verify that element is visible; for an interaction, also verify it is the
   intended actionable control.

For Author's direct clicks, let Playwright check the locator during the intended
action. After confirming the target in the current snapshot, pass the full
locator chain as one quoted CLI argument, omitting `page.` and `.click()`:

```sh
click 'getByRole("button", { name: /^Review order \d+$/ })'
```

Use the normal run prefix. Check the successful CLI action and expected
result. Keep its scope, name, pattern and options in the spec. A click by
ref proves only the ref worked. If the expression is unsupported, ambiguous
or misses, choose a supported locator in the same state or report a blocker.
Never add or repeat a click for verification. For assertion-only targets,
use read-only evidence in the expected state. Clicking an input to verify
focus would create the state being tested. Existing page objects still
require the live checks above.

If count-one and visibility cannot be demonstrated, do not write the locator.
`generate-locator` output is a candidate, not proof: verify the complete
accessible text or name, uniqueness, visibility, and intended element against
current evidence. Do not accept a truncated text prefix merely because it is
currently unique.

## Degradation ladder

Use the first rung that can be verified:

1. Role plus accessible name, such as `getByRole`.
2. Associated label, placeholder, or visible text.
3. The repository's existing test-id convention, but only when grounded
   evidence identifies it. It may be `data-testid`, `data-test`, `data-cy`,
   `test-id`, or another bare custom attribute. Use configured
   `testIdAttribute` or a narrowly scoped `page.locator()` when
   `getByTestId()` does not match that convention.
4. Scoped CSS inside a verified semantic container.
5. `.first()`, `.nth()`, or `.last()` only as a last resort. Add a why-comment
   at the call site stating what scoping and filtering were tried and why no
   stable identifier is feasible.

Never skip a stronger verified rung because a weaker selector is shorter.

## Convention detection

Only a validated `/setup` profile supplies a convention. Without one, Author
can run up to four native `Grep` calls in parallel outside the grounding
budget. Use `output_mode: count` on the same bounded application source for
`data-testid`, `data-test`, `data-cy` and `test-id`. Match each exact attribute
with a pattern like `(?:^|[^\w-])data-test\s*=`. This excludes `data-testid`
without lookaround. Exclude tests, generated files, dependencies, docs and
scratch. Never use shell searches or open the matches.

Use only conclusive counts. An incomplete scan cannot establish a dominant
convention. Use a custom attribute only if ordinary grounding already found
its explicit Playwright `testIdAttribute`. Record the convention or `none-found`.

When multiple conventions appear, keep the result ambiguous instead of picking
a global winner. Use a test ID only when the selected feature scope and live DOM
establish the exact attribute and one unique target; otherwise skip rung 3.
Setup never rewrites or standardizes application attributes.

If inconclusive, skip rung 3 and continue to scoped CSS.

Adding a test-id to product source is allowed only when the repository already
uses that convention, only within the feature under test, and Coordinator pre-approved
the exact existing source file in `allowed_write_paths`. Report the source edit
explicitly; it is never the default response to ambiguity. A path discovered
after dispatch requires approval and redispatch.

## Ambiguity and escalation

- Scope to the owning dialog, form, navigation, row, active panel, or verified
  overlay before filtering by intent.
- When the accessibility snapshot lacks required attribute or containment
  evidence, use a scoped `find` or `generate-locator --raw`. If those bounded
  commands remain insufficient, stop with the evidence blocker.
- Prefer literal `find` text for ordinary searches. In Windows Git Bash,
  slash-delimited regex can be rewritten as a filesystem path; use it only when
  a literal cannot answer the question and the runtime preserves the argument.
- Do not mutate the DOM, dispatch events, or retrieve full-page markup to prove
  a locator.
- If the intended element remains ambiguous, stop or route to Author. Do not
  manufacture uniqueness with visibility filters or an unexplained index.

XPath, positional CSS, hard sleeps, `networkidle`, and unverified locator
chains are prohibited.
