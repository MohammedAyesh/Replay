-- Worker-supplied retry delays for analysis jobs.
ALTER TABLE "analysis_jobs"
  ADD COLUMN IF NOT EXISTS "not_before" timestamp with time zone;
