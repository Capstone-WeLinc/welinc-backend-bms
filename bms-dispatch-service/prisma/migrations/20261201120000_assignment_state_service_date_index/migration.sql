-- Vehicle availability reads confirmed assignments from today onward (spec bms/0032)
CREATE INDEX "dispatch_assignments_state_service_date_idx" ON "dispatch_assignments"("state", "service_date");
