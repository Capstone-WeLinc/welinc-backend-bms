-- Spec bms/0037: the analytics projection asks for bookings changed since its last run.
CREATE INDEX IF NOT EXISTS "bookings_updated_at_idx" ON "bookings"("updated_at");
