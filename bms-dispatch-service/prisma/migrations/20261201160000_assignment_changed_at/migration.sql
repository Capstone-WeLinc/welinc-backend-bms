-- Spec bms/0037: when an assignment last changed, set by Prisma on every write (@updatedAt),
-- so the analytics projection can ask for the assignments changed since its last run.
ALTER TABLE "dispatch_assignments" ADD COLUMN IF NOT EXISTS "changed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS "dispatch_assignments_changed_at_idx" ON "dispatch_assignments"("changed_at");
