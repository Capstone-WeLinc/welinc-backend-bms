-- Spec bms/0072: Acknowledge replaces Approve and Reject; resolution is tracked per trip.
ALTER TABLE "vmms_maintenance_holds" ADD COLUMN "acknowledged_version" INTEGER;

CREATE TABLE "vmms_maintenance_conflicts" (
    "hold_id" UUID NOT NULL,
    "booking_uuid" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vmms_maintenance_conflicts_pkey" PRIMARY KEY ("hold_id", "booking_uuid")
);

-- Blocks approved before this count as acknowledged.
UPDATE "vmms_maintenance_holds" SET "acknowledged_version" = "schedule_version"
WHERE "state" = 'CONFIRMED' AND "reviewed_at" IS NOT NULL;
