# 0053. VMMS A1 baseline version: rationale

VMMS initializes existing vehicles with `availabilityVersion: 0`. Zero is a valid baseline, not a missing or invalid version. BMS previously required a version of at least one, so a valid A1 response containing existing fleet records was rejected as unavailable and startup/daily reconciliation could not complete.

Allowing zero matches the integer version contract and preserves the existing comparison rule: an initial baseline is stored, while lower versions never replace a previously observed higher version. Negative and non-integer values remain invalid.

The correction is confined to `welinc-backend-bms`; no VMMS or VRMS repository or database changes are needed.
