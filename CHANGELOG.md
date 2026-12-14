# Changelog

## Unreleased

- Setup follows the current test layout after unstaged deletions and renames.
- Playwright CLI calls run in the foreground so session cleanup can be verified.
- Evaluation results distinguish role cleanup from host recovery, require
  consistent runtime evidence and support discovery of an uncovered dialog test.
- The [Notebook benchmark](benchmarks/README.md) measures assertion sensitivity
  with a healthy run and three controlled dialog defects.
- The installation guide refreshes the marketplace before updating the plugin.

## 0.2.0

- Added support for explicit local Playwright configuration selection.
- Kept Claude identifiers out of archived evaluation output and improved
  Windows process supervision and helper startup diagnostics.
