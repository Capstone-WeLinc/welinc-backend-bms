CREATE TABLE "driver_license_renewal_requests" (
    "id" UUID NOT NULL,
    "driver_id" UUID NOT NULL,
    "proposed_expiry" DATE NOT NULL,
    "status" VARCHAR(12) NOT NULL DEFAULT 'Requested',
    "requested_by" UUID NOT NULL,
    "requested_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_reason" TEXT,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "driver_license_renewal_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "driver_license_renewal_requests_driver_id_requested_at_idx"
    ON "driver_license_renewal_requests"("driver_id", "requested_at");
CREATE INDEX "driver_license_renewal_requests_status_requested_at_idx"
    ON "driver_license_renewal_requests"("status", "requested_at");
ALTER TABLE "driver_license_renewal_requests"
    ADD CONSTRAINT "driver_license_renewal_requests_driver_id_fkey"
    FOREIGN KEY ("driver_id") REFERENCES "drivers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "driver_license_reminders" (
    "id" UUID NOT NULL,
    "driver_id" UUID NOT NULL,
    "license_expiry" DATE NOT NULL,
    "next_reminder_at" TIMESTAMPTZ(6),
    "expired_notice_sent_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "driver_license_reminders_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "driver_license_reminders_driver_expiry_key"
    ON "driver_license_reminders"("driver_id", "license_expiry");
ALTER TABLE "driver_license_reminders"
    ADD CONSTRAINT "driver_license_reminders_driver_id_fkey"
    FOREIGN KEY ("driver_id") REFERENCES "drivers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
