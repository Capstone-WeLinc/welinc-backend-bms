CREATE TABLE "bms_utilization_vmms_outbox" (
  "event_id" UUID NOT NULL,
  "summary_id" UUID NOT NULL,
  "revision" INTEGER NOT NULL,
  "vmms_vehicle_id" UUID NOT NULL,
  "period_start" VARCHAR(10) NOT NULL,
  "period_end" VARCHAR(10) NOT NULL,
  "completed_trip_count" INTEGER NOT NULL,
  "total_distance_km" DECIMAL(12, 3),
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
  CONSTRAINT "bms_utilization_vmms_outbox_pkey" PRIMARY KEY ("event_id"),
  CONSTRAINT "bms_utilization_vmms_outbox_summary_revision_key"
    UNIQUE ("summary_id", "revision"),
  CONSTRAINT "bms_utilization_vmms_outbox_vehicle_period_revision_key"
    UNIQUE ("vmms_vehicle_id", "period_start", "period_end", "revision"),
  CONSTRAINT "bms_utilization_vmms_outbox_status_check"
    CHECK ("status" IN ('BLOCKED', 'PENDING', 'DELIVERED', 'FAILED')),
  CONSTRAINT "bms_utilization_vmms_outbox_count_check"
    CHECK ("completed_trip_count" >= 0),
  CONSTRAINT "bms_utilization_vmms_outbox_distance_check"
    CHECK ("total_distance_km" IS NULL OR "total_distance_km" >= 0),
  CONSTRAINT "bms_utilization_vmms_outbox_revision_check"
    CHECK ("revision" >= 1)
);

CREATE INDEX "bms_utilization_vmms_outbox_status_next_attempt_at_idx"
  ON "bms_utilization_vmms_outbox"("status", "next_attempt_at");
