-- The dashboards count bookings by service date and status (spec bms/0033)
CREATE INDEX "bookings_date_idx" ON "bookings"("date");
CREATE INDEX "bookings_status_date_idx" ON "bookings"("status", "date");
