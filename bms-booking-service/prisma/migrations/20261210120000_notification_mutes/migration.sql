-- Spec bms/0077: notification categories a person has turned off. No row means on.
CREATE TABLE "notification_mutes" (
  "user_id" UUID NOT NULL,
  "category" VARCHAR(60) NOT NULL,
  "muted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  PRIMARY KEY ("user_id", "category")
);
