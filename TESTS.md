# Writing Tests

Read this before creating, modifying or reviewing any test.

## Core principle

**Every test must validate meaningful behaviour, a system invariant or an explicit contract.**

Tests should protect against regressions without creating unnecessary friction during development. Changes to configuration, reference data, translations, presentation or internal implementation should only require test changes when they affect the expected behaviour or contract.

A handful of tests that catch genuine regressions are worth more than hundreds that merely restate the implementation.

## Before writing a test

Ask yourself:

1. What realistic bug would cause this test to fail?
2. Would an intentional change that preserves correctness cause this test to fail?
3. Does another test already provide equivalent coverage?
4. Will this test exercise the actual behaviour it claims to validate?

If the test provides no meaningful regression protection, reconsider writing it.

## Testing behaviour

- **Exercise real application code.** Invoke the relevant function, service, endpoint, command or component and assert its observable outcomes, such as returned data, persisted state, side effects, access restrictions or exceptions.
- **Keep tests focused.** Each test should validate a clearly defined behaviour, with a name describing the expected outcome.
- **Test boundaries and failure paths.** Cover limits, invalid inputs, insufficient resources, unauthorised access, duplicate operations and other meaningful edge cases.
- **Calculate expectations independently.** Avoid reproducing the application's formula or algorithm within the test. Use controlled inputs with known outputs or an independent calculation.
- **Minimise mocking.** Mock external dependencies and system boundaries where appropriate. Always execute the implementation responsible for the behaviour being tested.
- **Create minimal test state.** Use factories, fixtures or builders to establish only the data required for the scenario.
- **Ensure deterministic execution.** Control time, randomness and external dependencies when they could produce inconsistent results.

## Configuration and reference data

Tests must accommodate intentional changes to configurable values and reference data.

- Use authoritative configuration or reference data when verifying that the application respects those sources.
- Explicitly control configuration values within a test when validating calculations, thresholds, rounding or conditional logic.
- Avoid hard-coding values that originate from configuration or reference data.
- Ensure the test setup reaches the intended execution path. Configuration changes must not silently cause a test to exercise a different scenario.

For example, a test for a configurable input limit should use the configured limit. A test for a rounding algorithm should establish controlled inputs and assert a known result.

## Avoid unnecessary assertions

| Avoid testing | Reason |
|---|---|
| Configuration values against hard-coded literals | Configuration changes intentionally. |
| Reference data against duplicated datasets | This merely restates the source data. |
| Internal structures, method names or source code contents | Refactoring should preserve behavioural tests. |
| Markup, CSS classes or presentation details | Visual changes should not break unrelated tests. |
| Literal user-facing messages | Wording and translations can change independently of behaviour. |
| Mocked return values alone | This validates the mock itself. |
| Duplicated application formulas | Shared defects may remain undetected. |
| Standard language, framework or dependency behaviour | These are generally covered by their maintainers. |

These assertions are appropriate when the tested value or structure forms part of an intentional contract, such as an API schema, database constraint, accessibility requirement or public interface.

## Prevent false positives

Every test must be capable of failing when its intended behaviour is incorrect.

Avoid:

- Catching expected exceptions without failing when no exception occurs.
- Using assertions that may be disabled at runtime.
- Asserting predetermined or constant values.
- Misusing assertion APIs or arguments.
- Querying invalid identifiers that always produce empty results.
- Placing assertions inside branches or loops that may never execute.
- Mocking the implementation responsible for the behaviour under test.

Verify that the intended execution path is reached and that the assertions genuinely evaluate its outcome.

## Reviewing existing tests

When reviewing or refactoring tests:

- Remove tests that provide no meaningful regression protection.
- Rewrite unnecessarily brittle tests while preserving their intended coverage.
- Consolidate equivalent tests where appropriate.
- Preserve distinct coverage across unit, integration and end-to-end tests when they protect against different failure modes.
- Never remove or weaken a test simply because it fails. Investigate the underlying cause first.
- Ensure meaningful coverage is preserved before completing the review.

## Organisation and execution

- Follow the project's established testing framework, naming conventions and directory structure.
- Ensure all tests are discoverable by the configured test runner.
- Keep tests isolated and independent of execution order.
- Use disposable test environments and databases. Never run destructive tests against production data.
- Use the appropriate runtime or infrastructure when testing platform-specific behaviour.
- Avoid permanently skipped tests, commented-out tests and unused test files.
- Run the relevant tests after making changes. Expand the scope when shared functionality may be affected.
