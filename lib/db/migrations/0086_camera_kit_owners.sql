-- Replay Cameras v2: a camera can be owned by one person (claimed with its sticker token),
-- carries its Reolink UID and Replay link number, and each game (set-up) chooses whether
-- it is analysed and can carry the pitch marked by hand. Additive only.
ALTER TABLE "camera_kits" ADD COLUMN IF NOT EXISTS "owner_user_id" integer CONSTRAINT "camera_kits_owner_user_id_users_id_fk" REFERENCES "users"("id") ON DELETE SET NULL;
ALTER TABLE "camera_kits" ADD COLUMN IF NOT EXISTS "claimed_at" timestamp with time zone;
ALTER TABLE "camera_kits" ADD COLUMN IF NOT EXISTS "uid" text;
ALTER TABLE "camera_kits" ADD COLUMN IF NOT EXISTS "link_n" integer;
CREATE INDEX IF NOT EXISTS "camera_kits_owner_idx" ON "camera_kits" ("owner_user_id");
CREATE UNIQUE INDEX IF NOT EXISTS "camera_kits_uid_unique" ON "camera_kits" ("uid") WHERE "uid" is not null;
ALTER TABLE "camera_setups" ADD COLUMN IF NOT EXISTS "analyse" boolean DEFAULT true NOT NULL;
ALTER TABLE "camera_setups" ADD COLUMN IF NOT EXISTS "pitch_marks" jsonb;
