CREATE TABLE "vmms_vehicle_lifecycles" (
    "vehicle_id" UUID NOT NULL,
    "change_type" VARCHAR(60) NOT NULL,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vmms_vehicle_lifecycles_pkey" PRIMARY KEY ("vehicle_id")
);

CREATE TABLE "vmms_work_impacts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "booking_uuid" UUID NOT NULL,
    "vehicle_id" UUID NOT NULL,
    "plate_number" VARCHAR(40),
    "cause" VARCHAR(60) NOT NULL,
    "service_date" VARCHAR(10) NOT NULL,
    "window_end" VARCHAR(10),
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vmms_work_impacts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "vmms_work_impacts_booking_uuid_key" ON "vmms_work_impacts"("booking_uuid");
CREATE INDEX "vmms_work_impacts_vehicle_id_idx" ON "vmms_work_impacts"("vehicle_id");
CREATE INDEX "vmms_work_impacts_service_date_idx" ON "vmms_work_impacts"("service_date");

CREATE TABLE "vmms_reconciliation_states" (
    "id" VARCHAR(40) NOT NULL DEFAULT 'fleet',
    "last_attempt_at" TIMESTAMPTZ(6),
    "last_run_at" TIMESTAMPTZ(6),
    "last_daily_run_date" VARCHAR(10),
    "corrected_vehicle_count" INTEGER NOT NULL DEFAULT 0,
    "last_error" VARCHAR(1000),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vmms_reconciliation_states_pkey" PRIMARY KEY ("id")
);
