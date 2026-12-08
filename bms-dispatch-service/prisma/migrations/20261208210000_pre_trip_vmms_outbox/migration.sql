ALTER TABLE "bms_pre_trip_inspections"
  ADD COLUMN "trip_id" UUID;

WITH booking_trips AS (
  SELECT bookings."booking_uuid", gen_random_uuid() AS "trip_id"
  FROM (SELECT DISTINCT "booking_uuid" FROM "bms_pre_trip_inspections") AS bookings
)
UPDATE "bms_pre_trip_inspections" AS inspection
SET "trip_id" = booking_trips."trip_id"
FROM booking_trips
WHERE inspection."booking_uuid" = booking_trips."booking_uuid";

ALTER TABLE "bms_pre_trip_inspections"
  ALTER COLUMN "trip_id" SET NOT NULL;

CREATE INDEX "bms_pre_trip_inspections_trip_id_idx"
  ON "bms_pre_trip_inspections"("trip_id");

CREATE TABLE "bms_pre_trip_vmms_outbox" (
  "event_id" UUID NOT NULL,
  "inspection_id" UUID NOT NULL,
  "payload" JSONB NOT NULL,
  "status" VARCHAR(12) NOT NULL DEFAULT 'BLOCKED',
  "block_reason" VARCHAR(80),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "first_tried_at" TIMESTAMPTZ(6),
  "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "locked_until" TIMESTAMPTZ(6),
  "last_status_code" INTEGER,
  "last_error" VARCHAR(500),
  "delivered_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bms_pre_trip_vmms_outbox_pkey" PRIMARY KEY ("event_id"),
  CONSTRAINT "bms_pre_trip_vmms_outbox_inspection_id_key" UNIQUE ("inspection_id"),
  CONSTRAINT "bms_pre_trip_vmms_outbox_status_check" CHECK ("status" IN ('BLOCKED', 'PENDING', 'DELIVERED', 'FAILED'))
);

CREATE INDEX "bms_pre_trip_vmms_outbox_status_created_at_idx"
  ON "bms_pre_trip_vmms_outbox"("status", "next_attempt_at");
