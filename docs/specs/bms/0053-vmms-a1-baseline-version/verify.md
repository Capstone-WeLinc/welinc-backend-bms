# Verify: VMMS A1 baseline version

## Automated checks

- [x] A fresh A1 snapshot with `availabilityVersion: 0` is accepted.
- [x] Fleet-provider and Flow A reconciliation tests pass: 25 tests.
- [x] BMS dispatch typecheck passes.
- [x] BMS dispatch build passes.

## Runtime follow-up

- [x] Run the updated provider against authenticated VMMS A1 and reconcile successfully in the isolated restored BMS database.
- [x] Confirm persisted state has a successful `lastRunAt`, `lastError: null`, and four corrected vehicles; the isolated clone recorded five statuses, three impacts, and six new notification rows.
- [x] Back up the persistent BMS database before deployment and verify the archive.
- [x] Rebuild and restart only the BMS dispatcher; `/health/live` and `/health/ready` both return HTTP 200.
- [x] Confirm startup reconciliation completed with `lastError: null` and `lastRunAt` set.
- [x] Confirm impacts for JO-2026-2080 (Dec 4), JO-2026-2082 (Dec 5), and JO-2026-2083 (Dec 7), with the seven-day window ending Dec 10.
- [x] Confirm six impact notifications were delivered to Booking: three for Operations and three for Customer Support.

The persistent BMS database was changed by the approved reconciliation. No VMMS or VRMS repositories, databases, or containers were changed. No database migration was needed for this code correction.
