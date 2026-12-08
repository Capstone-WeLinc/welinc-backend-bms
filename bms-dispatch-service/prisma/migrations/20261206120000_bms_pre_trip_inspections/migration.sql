CREATE TABLE "bms_pre_trip_inspections" (
  "id" UUID NOT NULL,
  "booking_uuid" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "driver_user_id" UUID NOT NULL,
  "driver_id" UUID NOT NULL,
  "vehicle_id" UUID NOT NULL,
  "checklist_version" VARCHAR(80) NOT NULL,
  "checklist_snapshot" JSONB NOT NULL,
  "answers" JSONB NOT NULL,
  "attested" BOOLEAN NOT NULL,
  "outcome" VARCHAR(10) NOT NULL,
  "body_hash" CHAR(64) NOT NULL,
  "completed_at" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bms_pre_trip_inspections_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bms_pre_trip_inspections_outcome_check" CHECK ("outcome" IN ('PASS', 'FAIL'))
);

CREATE UNIQUE INDEX "bms_pre_trip_inspections_booking_uuid_revision_key"
  ON "bms_pre_trip_inspections"("booking_uuid", "revision");
CREATE INDEX "bms_pre_trip_inspections_booking_uuid_completed_at_idx"
  ON "bms_pre_trip_inspections"("booking_uuid", "completed_at");
CREATE INDEX "bms_pre_trip_inspections_vehicle_id_completed_at_idx"
  ON "bms_pre_trip_inspections"("vehicle_id", "completed_at");

CREATE TABLE "bms_pre_trip_hold_reviews" (
  "id" UUID NOT NULL,
  "booking_uuid" UUID NOT NULL,
  "failed_inspection_id" UUID NOT NULL,
  "status" VARCHAR(10) NOT NULL DEFAULT 'OPEN',
  "raised_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "cleared_by" UUID,
  "cleared_at" TIMESTAMPTZ(6),
  "clear_reason" TEXT,
  "passing_inspection_id" UUID,
  CONSTRAINT "bms_pre_trip_hold_reviews_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bms_pre_trip_hold_reviews_status_check" CHECK ("status" IN ('OPEN', 'CLEARED')),
  CONSTRAINT "bms_pre_trip_hold_reviews_clear_audit_check" CHECK (
    ("status" = 'OPEN' AND "cleared_by" IS NULL AND "cleared_at" IS NULL AND "clear_reason" IS NULL AND "passing_inspection_id" IS NULL)
    OR
    ("status" = 'CLEARED' AND "cleared_by" IS NOT NULL AND "cleared_at" IS NOT NULL AND "clear_reason" IS NOT NULL AND "passing_inspection_id" IS NOT NULL)
  )
);

CREATE UNIQUE INDEX "bms_pre_trip_hold_reviews_failed_inspection_id_key"
  ON "bms_pre_trip_hold_reviews"("failed_inspection_id");
CREATE INDEX "bms_pre_trip_hold_reviews_booking_uuid_status_idx"
  ON "bms_pre_trip_hold_reviews"("booking_uuid", "status");

CREATE TABLE "bms_pre_trip_starts" (
  "id" UUID NOT NULL,
  "booking_uuid" UUID NOT NULL,
  "inspection_id" UUID NOT NULL,
  "driver_user_id" UUID NOT NULL,
  "driver_id" UUID NOT NULL,
  "vehicle_id" UUID NOT NULL,
  "started_at" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bms_pre_trip_starts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "bms_pre_trip_starts_booking_uuid_key" ON "bms_pre_trip_starts"("booking_uuid");
CREATE UNIQUE INDEX "bms_pre_trip_starts_inspection_id_key" ON "bms_pre_trip_starts"("inspection_id");
CREATE INDEX "bms_pre_trip_starts_vehicle_id_started_at_idx"
  ON "bms_pre_trip_starts"("vehicle_id", "started_at");
