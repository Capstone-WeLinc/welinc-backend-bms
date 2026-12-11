ALTER TABLE "bookings"
  ADD COLUMN "archived_at" TIMESTAMPTZ(6),
  ADD COLUMN "archive_business_date" VARCHAR(10),
  ADD COLUMN "archived_by" VARCHAR(50);

CREATE INDEX "bookings_archived_at_date_idx" ON "bookings"("archived_at", "date");
