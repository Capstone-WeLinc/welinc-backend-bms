-- Spec bms/0025: the messages VMMS sends BMS (routes A2 and A3), and the latest truck status.
-- CreateTable
CREATE TABLE "vmms_event_receipts" (
    "event_id" UUID NOT NULL,
    "route" VARCHAR(40) NOT NULL,
    "body_hash" CHAR(64) NOT NULL,
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vmms_event_receipts_pkey" PRIMARY KEY ("event_id")
);

-- CreateTable
CREATE TABLE "vmms_vehicle_statuses" (
    "vehicle_id" UUID NOT NULL,
    "plate_number" VARCHAR(40) NOT NULL,
    "status" VARCHAR(32) NOT NULL,
    "event_version" INTEGER NOT NULL,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vmms_vehicle_statuses_pkey" PRIMARY KEY ("vehicle_id")
);
