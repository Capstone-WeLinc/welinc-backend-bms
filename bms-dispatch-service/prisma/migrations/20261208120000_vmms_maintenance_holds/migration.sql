CREATE TABLE "vmms_maintenance_holds" (
    "id" UUID NOT NULL,
    "hold_request_id" UUID NOT NULL,
    "body_hash" CHAR(64) NOT NULL,
    "vehicle_id" UUID NOT NULL,
    "plate_number" VARCHAR(40) NOT NULL,
    "maintenance_schedule_id" VARCHAR(80) NOT NULL,
    "start_date" VARCHAR(10) NOT NULL,
    "end_date" VARCHAR(10) NOT NULL,
    "state" VARCHAR(16) NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "work_order_number" VARCHAR(60),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vmms_maintenance_holds_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "vmms_maintenance_holds_hold_request_id_key" ON "vmms_maintenance_holds"("hold_request_id");
CREATE INDEX "vmms_maintenance_holds_vehicle_id_end_date_idx" ON "vmms_maintenance_holds"("vehicle_id", "end_date");
