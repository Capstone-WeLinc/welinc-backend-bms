ALTER TABLE "collections" ADD COLUMN "source_key" VARCHAR(100);
CREATE UNIQUE INDEX "collections_source_key_key" ON "collections"("source_key");

ALTER TABLE "daily_submissions" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;

CREATE TABLE "daily_sales_transactions" (
  "id" UUID NOT NULL,
  "booking_uuid" UUID NOT NULL,
  "booking_id" VARCHAR(50) NOT NULL,
  "booking_no" VARCHAR(50) NOT NULL,
  "client_name" VARCHAR(200) NOT NULL,
  "report_date" VARCHAR(10) NOT NULL,
  "finalized_at" TIMESTAMPTZ(6) NOT NULL,
  "finalized_by" UUID NOT NULL,
  "booking_amount" DECIMAL(12,2) NOT NULL,
  "add_on_amount" DECIMAL(12,2) NOT NULL,
  "total_amount" DECIMAL(12,2) NOT NULL,
  "booking_method" VARCHAR(20) NOT NULL,
  "add_on_method" VARCHAR(20),
  "garage" VARCHAR(120) NOT NULL DEFAULT 'Unassigned',
  "delivery_type" VARCHAR(20) NOT NULL DEFAULT 'Inhouse',
  "plate_number" VARCHAR(20) NOT NULL DEFAULT 'N/A',
  "assigned_team" VARCHAR(100) NOT NULL DEFAULT 'Unassigned',
  "issue_reported" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "daily_sales_transactions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "daily_sales_transactions_booking_uuid_key" ON "daily_sales_transactions"("booking_uuid");
CREATE INDEX "daily_sales_transactions_report_date_idx" ON "daily_sales_transactions"("report_date");

CREATE TABLE "daily_sales_reports" (
  "id" UUID NOT NULL,
  "date" VARCHAR(10) NOT NULL,
  "version" INTEGER NOT NULL,
  "submitted_at" TIMESTAMPTZ(6) NOT NULL,
  "submitted_by" UUID NOT NULL,
  "summary" JSONB NOT NULL,
  "items" JSONB NOT NULL,
  CONSTRAINT "daily_sales_reports_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "daily_sales_reports_date_version_key" ON "daily_sales_reports"("date", "version");
CREATE INDEX "daily_sales_reports_date_submitted_at_idx" ON "daily_sales_reports"("date", "submitted_at");
