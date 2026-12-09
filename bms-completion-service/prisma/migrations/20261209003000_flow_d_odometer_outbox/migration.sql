ALTER TABLE "work_outcomes"
  ADD COLUMN "reported_vmms_vehicle_id" UUID,
  ADD COLUMN "reported_odometer_received_at" TIMESTAMPTZ(6),
  ADD COLUMN "flow_d_eligible" BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE "bms_trip_odometer_vmms_outbox" (
  "event_id" UUID NOT NULL,
  "booking_uuid" UUID NOT NULL,
  "trip_id" UUID,
  "vmms_vehicle_id" UUID,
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
  CONSTRAINT "bms_trip_odometer_vmms_outbox_pkey" PRIMARY KEY ("event_id"),
  CONSTRAINT "bms_trip_odometer_vmms_outbox_booking_uuid_key" UNIQUE ("booking_uuid"),
  CONSTRAINT "bms_trip_odometer_vmms_outbox_trip_id_key" UNIQUE ("trip_id"),
  CONSTRAINT "bms_trip_odometer_vmms_outbox_status_check"
    CHECK ("status" IN ('BLOCKED', 'PENDING', 'DELIVERED', 'FAILED'))
);

CREATE INDEX "bms_trip_odometer_vmms_outbox_status_next_attempt_at_idx"
  ON "bms_trip_odometer_vmms_outbox"("status", "next_attempt_at");
