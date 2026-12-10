-- Spec bms/0072: a schedule read from VMMS waits as a PENDING block until BMS reviews it.
ALTER TABLE "vmms_maintenance_holds"
  ADD COLUMN "schedule_version" INTEGER,
  ADD COLUMN "reviewed_by" VARCHAR(100),
  ADD COLUMN "reviewed_at" TIMESTAMPTZ(6),
  ADD COLUMN "review_reason" VARCHAR(300);
