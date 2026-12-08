-- Spec bms/0071: pairs Customer Support marked "not a duplicate". The smaller booking id is booking_a.
CREATE TABLE "booking_duplicate_dismissals" (
  "booking_a" UUID NOT NULL REFERENCES "bookings"("id") ON DELETE CASCADE,
  "booking_b" UUID NOT NULL REFERENCES "bookings"("id") ON DELETE CASCADE,
  "dismissed_by" VARCHAR(100) NOT NULL,
  "dismissed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  PRIMARY KEY ("booking_a", "booking_b")
);
