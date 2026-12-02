-- Spec bms/0037: when a collection or refund last changed, set by Prisma on every write (@updatedAt),
-- so the analytics projection can ask for the payments changed since its last run.
ALTER TABLE "collections" ADD COLUMN IF NOT EXISTS "changed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now();
ALTER TABLE "refunds" ADD COLUMN IF NOT EXISTS "changed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS "collections_changed_at_idx" ON "collections"("changed_at");
CREATE INDEX IF NOT EXISTS "refunds_changed_at_idx" ON "refunds"("changed_at");
CREATE INDEX IF NOT EXISTS "work_outcomes_updated_at_idx" ON "work_outcomes"("updated_at");
