ALTER TABLE "work_outcomes"
  ADD COLUMN "reported_odometer_km" DECIMAL(12, 2);

ALTER TABLE "work_outcomes"
  ADD CONSTRAINT "work_outcomes_reported_odometer_km_check"
  CHECK ("reported_odometer_km" IS NULL OR "reported_odometer_km" >= 0);

ALTER TABLE "work_outcomes"
  ADD COLUMN "returned_at" TIMESTAMPTZ(6),
  ADD COLUMN "returned_by" UUID,
  ADD COLUMN "return_reason" VARCHAR(500);
