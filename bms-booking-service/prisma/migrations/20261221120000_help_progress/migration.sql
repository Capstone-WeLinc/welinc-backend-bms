-- Spec bms/0089: first time help progress per person (steps done, tips seen, welcome dismissed).
CREATE TABLE "help_progress" (
  "user_id" UUID NOT NULL,
  "welcome_dismissed_at" TIMESTAMPTZ(6),
  "steps_done" VARCHAR(30)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(30)[],
  "tips_seen" VARCHAR(30)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(30)[],
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  PRIMARY KEY ("user_id")
);
