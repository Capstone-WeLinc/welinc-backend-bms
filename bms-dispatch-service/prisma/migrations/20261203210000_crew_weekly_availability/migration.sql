CREATE TABLE "crew_weekly_availability" (
    "id" UUID NOT NULL,
    "crew_type" VARCHAR(10) NOT NULL,
    "crew_id" UUID NOT NULL,
    "weekday" VARCHAR(10) NOT NULL,
    "is_available" BOOLEAN NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "crew_weekly_availability_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "crew_weekly_availability_crew_type_check" CHECK ("crew_type" IN ('DRIVER', 'HELPER')),
    CONSTRAINT "crew_weekly_availability_weekday_check" CHECK ("weekday" IN ('MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY')),
    CONSTRAINT "crew_weekly_availability_crew_day_key" UNIQUE ("crew_type", "crew_id", "weekday")
);
CREATE INDEX "crew_weekly_availability_crew_idx" ON "crew_weekly_availability"("crew_id", "crew_type");
