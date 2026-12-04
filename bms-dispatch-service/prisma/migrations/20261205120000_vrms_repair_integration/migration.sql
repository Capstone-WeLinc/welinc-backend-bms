-- Spec bms/0057: VRMS repair integration (routes 9 to 13). Adds three tables, changes nothing else.
CREATE TABLE "vrms_event_receipts" (
    "event_id" UUID NOT NULL,
    "route" VARCHAR(40) NOT NULL,
    "body_hash" CHAR(64) NOT NULL,
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vrms_event_receipts_pkey" PRIMARY KEY ("event_id")
);

CREATE TABLE "vrms_repairs" (
    "repair_ticket_id" UUID NOT NULL,
    "repair_ticket_number" VARCHAR(40) NOT NULL,
    "vehicle_id" UUID NOT NULL,
    "plate_number" VARCHAR(40) NOT NULL,
    "repair_status" VARCHAR(40) NOT NULL,
    "repair_status_label" VARCHAR(60) NOT NULL,
    "reason" TEXT NOT NULL,
    "expected_return_at" TIMESTAMPTZ(6),
    "change_reason" VARCHAR(200) NOT NULL,
    "event_version" INTEGER NOT NULL,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vrms_repairs_pkey" PRIMARY KEY ("repair_ticket_id")
);
CREATE INDEX "vrms_repairs_vehicle_id_idx" ON "vrms_repairs"("vehicle_id");
CREATE INDEX "vrms_repairs_repair_status_idx" ON "vrms_repairs"("repair_status");

CREATE TABLE "vrms_expedite_requests" (
    "request_id" UUID NOT NULL,
    "vehicle_id" UUID NOT NULL,
    "job_order_number" VARCHAR(50) NOT NULL,
    "booking_uuid" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "needed_by" VARCHAR(10),
    "repair_ticket_id" UUID,
    "repair_ticket_number" VARCHAR(40),
    "send_status" VARCHAR(10) NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "first_tried_at" TIMESTAMPTZ(6),
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_until" TIMESTAMPTZ(6),
    "last_error" VARCHAR(500),
    "decision" VARCHAR(10),
    "decision_reason" TEXT,
    "priority" VARCHAR(20),
    "expected_return_at" TIMESTAMPTZ(6),
    "decided_at" TIMESTAMPTZ(6),
    "requested_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "vrms_expedite_requests_pkey" PRIMARY KEY ("request_id")
);
CREATE INDEX "vrms_expedite_requests_send_status_next_attempt_at_idx" ON "vrms_expedite_requests"("send_status", "next_attempt_at");
CREATE INDEX "vrms_expedite_requests_vehicle_id_idx" ON "vrms_expedite_requests"("vehicle_id");
