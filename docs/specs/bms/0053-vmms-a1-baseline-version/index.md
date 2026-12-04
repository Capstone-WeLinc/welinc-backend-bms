# BMS accepts VMMS A1 baseline versions

## Scope

This BMS-only correction allows an A1 fleet snapshot with an initial `availabilityVersion` of zero to be reconciled. It does not change VMMS or VRMS code, databases, or behavior.

## Behavior

- Accept non-negative integer A1 availability versions, including zero.
- Continue rejecting negative, non-integer, or missing versions.
- Preserve the version fence used to prevent an older A1 snapshot from overwriting a newer A2 status.

## Related Flow A behavior

The existing Flow A reconciliation, impact-window, notification, and availability-page behavior is unchanged.
