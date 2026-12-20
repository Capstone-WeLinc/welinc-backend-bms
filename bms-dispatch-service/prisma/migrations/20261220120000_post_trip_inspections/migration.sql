-- Spec bms/0085: post-trip inspection, vehicle-level next-trip hold, and the failed-only VMMS outbox.
CREATE TABLE "bms_post_trip_inspections" (
  "id" UUID NOT NULL,
  "booking_uuid" UUID NOT NULL,
  "trip_id" UUID NOT NULL,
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
  CONSTRAINT "bms_post_trip_inspections_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bms_post_trip_inspections_trip_id_key" UNIQUE ("trip_id"),
  CONSTRAINT "bms_post_trip_inspections_outcome_check" CHECK ("outcome" IN ('PASS', 'FAIL'))
);

CREATE INDEX "bms_post_trip_inspections_booking_uuid_idx"
  ON "bms_post_trip_inspections"("booking_uuid");
CREATE INDEX "bms_post_trip_inspections_vehicle_id_completed_at_idx"
  ON "bms_post_trip_inspections"("vehicle_id", "completed_at");

CREATE TABLE "bms_post_trip_vehicle_holds" (
  "id" UUID NOT NULL,
  "vehicle_id" UUID NOT NULL,
  "trip_id" UUID NOT NULL,
  "failed_inspection_id" UUID NOT NULL,
  "status" VARCHAR(10) NOT NULL DEFAULT 'OPEN',
  "raised_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "cleared_by" UUID,
  "cleared_at" TIMESTAMPTZ(6),
  "clear_reason" TEXT,
  "passing_inspection_id" UUID,
  CONSTRAINT "bms_post_trip_vehicle_holds_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "bms_post_trip_vehicle_holds_failed_inspection_id_key" UNIQUE ("failed_inspection_id"),
  CONSTRAINT "bms_post_trip_vehicle_holds_status_check" CHECK ("status" IN ('OPEN', 'CLEARED'))
);

CREATE INDEX "bms_post_trip_vehicle_holds_vehicle_id_status_idx"
  ON "bms_post_trip_vehicle_holds"("vehicle_id", "status");

CREATE TABLE "bms_post_trip_vmms_outbox" (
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
  CONSTRAINT "bms_post_trip_vmms_outbox_pkey" PRIMARY KEY ("event_id"),
  CONSTRAINT "bms_post_trip_vmms_outbox_inspection_id_key" UNIQUE ("inspection_id"),
  CONSTRAINT "bms_post_trip_vmms_outbox_status_check" CHECK ("status" IN ('BLOCKED', 'PENDING', 'DELIVERED', 'FAILED'))
);

CREATE INDEX "bms_post_trip_vmms_outbox_status_next_attempt_at_idx"
  ON "bms_post_trip_vmms_outbox"("status", "next_attempt_at");
