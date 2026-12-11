ALTER TABLE "work_outcomes"
  ADD COLUMN "archive_queued" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "work_outcomes_archive_queue_idx"
  ON "work_outcomes"("status", "finalized", "archive_queued", "service_date");

CREATE TABLE "bms_booking_archive_outbox" (
  "id" UUID NOT NULL,
  "booking_uuid" UUID NOT NULL,
  "business_date" VARCHAR(10) NOT NULL,
  "status" VARCHAR(12) NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "locked_until" TIMESTAMPTZ(6),
  "archived_at" TIMESTAMPTZ(6),
  "last_error" VARCHAR(300),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "bms_booking_archive_outbox_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "bms_booking_archive_outbox_booking_uuid_key"
  ON "bms_booking_archive_outbox"("booking_uuid");

CREATE INDEX "bms_booking_archive_outbox_status_next_attempt_idx"
  ON "bms_booking_archive_outbox"("status", "next_attempt_at");
