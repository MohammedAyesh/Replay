-- Link an admin-created footage request to its existing recording. Null keeps
-- all booking-created requests unchanged; the partial unique index makes a
-- recording/window action idempotent without constraining ordinary bookings.
ALTER TABLE "footage_requests"
  ADD COLUMN IF NOT EXISTS "source_recording_id" integer
  REFERENCES "recordings"("id") ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "footage_requests_source_recording_window_uq"
  ON "footage_requests" ("source_recording_id", "start_local", "end_local")
  WHERE "source_recording_id" IS NOT NULL;
