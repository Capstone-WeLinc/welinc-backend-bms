# Verify: VMMS A1 baseline version

## Automated checks

- [x] A fresh A1 snapshot with `availabilityVersion: 0` is accepted.
- [x] Fleet-provider and Flow A reconciliation tests pass: 25 tests.
- [x] BMS dispatch typecheck passes.
- [x] BMS dispatch build passes.

## Runtime follow-up

- [x] Run the updated provider against authenticated VMMS A1 and reconcile successfully in the isolated restored BMS database.
- [x] Confirm persisted state has a successful `lastRunAt`, `lastError: null`, and four corrected vehicles; the isolated clone recorded five statuses, three impacts, and six new notification rows.

Only the disposable restored clone was changed; the persistent BMS database and VMMS/VRMS databases were not changed.
