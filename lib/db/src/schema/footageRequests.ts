import { pgTable, serial, integer, text, boolean, timestamp, unique, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { usersTable } from "./users";
import { fieldsTable } from "./fields";
import { academiesTable } from "./academies";
import { recordingsTable } from "./recordings";

export const footageRequestsTable = pgTable("footage_requests", {
  id: serial("id").primaryKey(),
  fieldId: integer("field_id").notNull().references(() => fieldsTable.id, { onDelete: "cascade" }),
  academyId: integer("academy_id").references(() => academiesTable.id, { onDelete: "set null" }),
  /** The source recording when an admin creates a match without pulling footage. */
  sourceRecordingId: integer("source_recording_id").references(() => recordingsTable.id, { onDelete: "set null" }),
  cameraId: text("camera_id").notNull(),
  requestedBy: integer("requested_by").notNull().references(() => usersTable.id, { onDelete: "restrict" }),
  startLocal: text("start_local").notNull(),
  endLocal: text("end_local").notNull(),
  requestedSeconds: integer("requested_seconds").notNull(),
  status: text("status").notNull().default("queued"),
  progress: integer("progress").notNull().default(0),
  message: text("message"),
  vpsJobId: text("vps_job_id"),
  varState: text("var_state"),
  videoId: text("video_id"),
  deliveredSeconds: integer("delivered_seconds"),
  rateFils: integer("rate_fils").notNull().default(1000),
  billableHours: integer("billable_hours").notNull().default(0),
  amountFils: integer("amount_fils").notNull().default(0),
  shareToken: text("share_token").unique(),
  shareExpiresAt: timestamp("share_expires_at", { withTimezone: true }),
  shareRevoked: boolean("share_revoked").notNull().default(false),
  readyAt: timestamp("ready_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("footage_requests_academy_id_idx").on(table.academyId),
  uniqueIndex("footage_requests_source_recording_window_uq")
    .on(table.sourceRecordingId, table.startLocal, table.endLocal)
    .where(sql`${table.sourceRecordingId} IS NOT NULL`),
]);

export type FootageRequest = typeof footageRequestsTable.$inferSelect;