-- Spec bms/0039: Customer Service finalizes post-service records. The finalized state is its own
-- column, the "Finalized" status is gone, and add-ons are priced on the record.
ALTER TABLE "work_outcomes"
  ADD COLUMN "finalized" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "add_on_items" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "add_on_total" DECIMAL(12,2) NOT NULL DEFAULT 0;

-- Records already finalized stay finalized: Completed, or Issue Reported when an issue was reported.
UPDATE "work_outcomes"
SET "finalized" = true,
    "post_service_status" = CASE WHEN "issue_reported" THEN 'Issue Reported' ELSE 'Completed' END
WHERE "post_service_status" = 'Finalized';

-- Every other record waits for Customer Service. finalized_by/at only meant "saved by CS" before,
-- and Daily Sales read them as the draft's owner, so they are cleared.
UPDATE "work_outcomes"
SET "post_service_status" = CASE WHEN "issue_reported" THEN 'Issue Reported' ELSE 'Pending Review' END,
    "finalized_by" = NULL,
    "finalized_at" = NULL
WHERE NOT "finalized";

-- updated_at is left as it is: the demo seed reads updated_at <> created_at as "edited by someone".
CREATE INDEX "work_outcomes_finalized_idx" ON "work_outcomes"("finalized");
