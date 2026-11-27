-- A Reolink's printed UID is distinct from Replay's logical camera id.
-- Existing cameras remain unchanged and may keep a null UID.
ALTER TABLE "cameras" ADD COLUMN IF NOT EXISTS "uid" text;
CREATE UNIQUE INDEX IF NOT EXISTS "cameras_uid_unique" ON "cameras" ("uid") WHERE "uid" IS NOT NULL;
