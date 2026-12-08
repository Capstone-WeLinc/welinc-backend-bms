-- DropIndex
DROP INDEX "welinc_webhook_events_result_reviewed_at_idx";

-- AlterTable
ALTER TABLE "approval_audit_events" ALTER COLUMN "id" DROP DEFAULT;

-- AlterTable
ALTER TABLE "approval_outbox" ALTER COLUMN "id" DROP DEFAULT;

-- AlterTable
ALTER TABLE "booking_change_requests" ALTER COLUMN "id" DROP DEFAULT;

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "reschedule_approval_required" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "truck_rates" ALTER COLUMN "id" DROP DEFAULT,
ALTER COLUMN "updated_at" DROP DEFAULT;

-- RenameIndex
ALTER INDEX "approval_audit_events_actor_idx" RENAME TO "approval_audit_events_actor_id_created_at_idx";

-- RenameIndex
ALTER INDEX "approval_audit_events_item_idx" RENAME TO "approval_audit_events_item_type_item_id_created_at_idx";

-- RenameIndex
ALTER INDEX "approval_outbox_pending_idx" RENAME TO "approval_outbox_processed_at_created_at_idx";
