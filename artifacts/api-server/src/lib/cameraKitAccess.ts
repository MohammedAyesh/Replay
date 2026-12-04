/**
 * Who may reach a portable camera, its games (set-ups) and their recordings.
 *
 * Kept apart from lib/cameraKits.ts (which pulls in the footage booking code) so the media
 * access checks in lib/publicFootage.ts can use it without an import cycle.
 *
 * - Admins manage everything.
 * - A camera's owner (`camera_kits.owner_user_id`, set by claiming the sticker) manages the
 *   camera and its personal games (set-ups with no academy) made since they claimed it, so a
 *   sold camera never shows its new owner what was recorded before.
 * - Academy owners and managers manage the academy's cameras; coaches use them. A game keeps
 *   the academy it was recorded for: moving the camera never moves who sees old games.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  cameraKitsTable,
  cameraSetupsTable,
  db,
  footageRequestsTable,
  recordingsTable,
  type CameraKit,
  type CameraSetup,
} from "@workspace/db";

import { academyRolesForUser } from "./academyAccess";
import { sourceVideoGuidFromUrl } from "./analysisJobs";
import { normalizeUhdVideoGuid } from "./uhdPlayback";

export type KitUser = { id: number; isAdmin: boolean };
export type KitRole = "manage" | "use";

async function academyRole(userId: number, academyId: number): Promise<KitRole | null> {
  const roles = await academyRolesForUser(userId, academyId);
  if (roles.includes("owner") || roles.includes("manager")) return "manage";
  return roles.length ? "use" : null;
}

/** The camera itself: owner → manage; owners and managers of its academy → manage; coaches → use. */
export async function kitRole(user: KitUser, kit: Pick<CameraKit, "academyId"> & Partial<Pick<CameraKit, "ownerUserId">>): Promise<KitRole | null> {
  if (user.isAdmin) return "manage";
  if (kit.ownerUserId != null && kit.ownerUserId === user.id) return "manage";
  if (kit.academyId == null) return null;
  return academyRole(user.id, kit.academyId);
}

/**
 * One game. An academy game belongs to the academy it was recorded for; a personal game to
 * whoever owns the camera, if it was made after they claimed it.
 */
export async function setupRole(
  user: KitUser,
  setup: Pick<CameraSetup, "academyId" | "createdAt">,
  kit: Pick<CameraKit, "ownerUserId" | "claimedAt"> | null | undefined,
): Promise<KitRole | null> {
  if (user.isAdmin) return "manage";
  if (setup.academyId != null) return academyRole(user.id, setup.academyId);
  if (!kit || kit.ownerUserId == null || kit.ownerUserId !== user.id) return null;
  if (kit.claimedAt && setup.createdAt.getTime() < kit.claimedAt.getTime()) return null;
  return "manage";
}

/**
 * The best role the user has on any game whose footage is exactly this video. Matching is on
 * the footage request's own video id (dashed or compact), never on titles or windows.
 */
export async function kitRoleForVideo(rawVideoId: string | null | undefined, user: KitUser): Promise<KitRole | null> {
  const videoGuid = normalizeUhdVideoGuid(rawVideoId);
  if (!videoGuid) return null;
  const compactGuid = videoGuid.replace(/-/g, "");
  let rows: Array<{ setup: Pick<CameraSetup, "academyId" | "createdAt">; kit: Pick<CameraKit, "ownerUserId" | "claimedAt"> }>;
  try {
    rows = await db.select({
      setup: { academyId: cameraSetupsTable.academyId, createdAt: cameraSetupsTable.createdAt },
      kit: { ownerUserId: cameraKitsTable.ownerUserId, claimedAt: cameraKitsTable.claimedAt },
    })
      .from(cameraSetupsTable)
      .innerJoin(footageRequestsTable, eq(footageRequestsTable.id, cameraSetupsTable.footageRequestId))
      .innerJoin(cameraKitsTable, eq(cameraKitsTable.id, cameraSetupsTable.kitId))
      .where(inArray(sql`lower(${footageRequestsTable.videoId})`, [videoGuid, compactGuid]))
      .orderBy(desc(cameraSetupsTable.id));
  } catch {
    return null; // a database without the kit tables has no kit games
  }
  let best: KitRole | null = null;
  for (const row of rows) {
    const role = await setupRole(user, row.setup, row.kit);
    if (role === "manage") return role;
    best ??= role;
  }
  return best;
}

/** The kit role attached to the set-up whose footage produced this recording. */
export async function kitRoleForRecording(recordingId: number, user: KitUser): Promise<KitRole | null> {
  const [recording] = await db.select({ videoUrl: recordingsTable.videoUrl })
    .from(recordingsTable).where(eq(recordingsTable.id, recordingId)).limit(1);
  return kitRoleForVideo(sourceVideoGuidFromUrl(recording?.videoUrl), user);
}

/** Does this user own at least one camera that is in use? */
export async function ownsCameras(userId: number): Promise<boolean> {
  try {
    const [row] = await db.select({ id: cameraKitsTable.id }).from(cameraKitsTable)
      .where(and(eq(cameraKitsTable.ownerUserId, userId), eq(cameraKitsTable.archived, false)))
      .limit(1);
    return Boolean(row);
  } catch {
    return false;
  }
}
