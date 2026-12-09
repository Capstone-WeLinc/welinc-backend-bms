CREATE TABLE "bms_flow_e_trip_distance_snapshots" (
  "booking_uuid" UUID NOT NULL,
  "vmms_vehicle_id" UUID NOT NULL,
  "completed_at" TIMESTAMPTZ(6) NOT NULL,
  "distance_km" DECIMAL(12, 3) NOT NULL,
  "captured_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "bms_flow_e_trip_distance_snapshots_pkey"
    PRIMARY KEY ("booking_uuid", "vmms_vehicle_id"),
  CONSTRAINT "bms_flow_e_trip_distance_snapshots_distance_check"
    CHECK ("distance_km" >= 0)
);

CREATE INDEX "bms_flow_e_trip_distance_snapshots_vehicle_completed_at_idx"
  ON "bms_flow_e_trip_distance_snapshots"("vmms_vehicle_id", "completed_at");
