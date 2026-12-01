-- Spec bms/0040: card payments go through Xendit, so a card is not a payment method of its own.
-- Data only. updated_at moves so the analytics projection picks the change up; the booking
-- version stays, since no booking workflow state changes.
UPDATE "bookings"
SET "requested_payment_method" = 'Xendit', "updated_at" = now()
WHERE "requested_payment_method" ~* 'card';
