# Revert the BMS A1 baseline-version development push

## Scope

This BMS-only revert removes the baseline-version code change and its deployment-verification spec from the `development` branch after they were pushed directly instead of through the expected PR workflow. The changes are prepared on a separate branch for a revert PR; branch history is not rewritten.

## Runtime boundary

The revert PR changes repository code only. The already-running BMS dispatcher, its persisted impacts, and delivered notifications remain unchanged. The user selected GitHub-only rollback.

## Excluded

No VMMMS or VRMS repositories, databases, or containers are changed.
