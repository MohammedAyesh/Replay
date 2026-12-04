import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import express, { type Express } from "express";
import { eq, inArray } from "drizzle-orm";
import {
  db,
  academiesTable,
  academyAnnouncementsTable,
  academyMembersTable,
  fieldsTable,
  usersTable,
} from "@workspace/db";

vi.mock("../lib/clerkUserBridge", () => ({
  getLocalUserId: vi.fn(),
  getLocalAccountUserId: vi.fn(),
  deleteClerkUserAccount: vi.fn(),
  unauthenticatedResponse: vi.fn((res: any, _req: any, error = "Unauthenticated") => {
    res.status(401).json({ error });
  }),
}));

vi.mock("../lib/bunny", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/bunny")>()),
  deleteBunnyClipAssets: vi.fn().mockResolvedValue(undefined),
  deleteBunnyStoragePath: vi.fn().mockResolvedValue(undefined),
}));

import { deleteClerkUserAccount, getLocalAccountUserId } from "../lib/clerkUserBridge";
import { DELETED_PLAYER_EMAIL } from "../lib/accountDeletion";
import { logger } from "../lib/logger";

const mockedDeleteClerkUser = vi.mocked(deleteClerkUserAccount);
const mockedGetLocalAccountUserId = vi.mocked(getLocalAccountUserId);
const TAG = `acad-delete-${Date.now()}`;

let app: Express;
let fieldId: number;
let placeholderExisted = false;
let sequence = 0;
const userIds: number[] = [];
const academyIds: number[] = [];

async function createUser(label: string): Promise<number> {
  sequence += 1;
  const [user] = await db.insert(usersTable).values({
    name: `${label} ${TAG}`,
    email: `${label}-${TAG}-${sequence}@test.local`,
    clerkId: `clerk_${TAG}_${sequence}`,
    isGuest: false,
  }).returning({ id: usersTable.id });
  userIds.push(user.id);
  return user.id;
}

async function createAcademy(label: string): Promise<number> {
  const [academy] = await db.insert(academiesTable).values({ name: `${label} ${TAG}`, fieldId })
    .returning({ id: academiesTable.id });
  academyIds.push(academy.id);
  return academy.id;
}

beforeAll(async () => {
  placeholderExisted = (await db.select({ id: usersTable.id }).from(usersTable)
    .where(eq(usersTable.email, DELETED_PLAYER_EMAIL))).length > 0;
  const [field] = await db.insert(fieldsTable).values({ name: `Academy deletion field ${TAG}`, location: "Test" })
    .returning({ id: fieldsTable.id });
  fieldId = field.id;
  const { default: accountRouter } = await import("./account");
  app = express();
  app.use(express.json());
  app.use("/api", accountRouter);
});

beforeEach(() => {
  mockedDeleteClerkUser.mockReset().mockResolvedValue(undefined);
  mockedGetLocalAccountUserId.mockReset().mockResolvedValue(null);
});

afterAll(async () => {
  if (academyIds.length) await db.delete(academiesTable).where(inArray(academiesTable.id, academyIds));
  if (userIds.length) await db.delete(usersTable).where(inArray(usersTable.id, userIds));
  if (fieldId) await db.delete(fieldsTable).where(eq(fieldsTable.id, fieldId));
  if (!placeholderExisted) await db.delete(usersTable).where(eq(usersTable.email, DELETED_PLAYER_EMAIL));
});

describe("account deletion and academies", () => {
  it("keeps the announcements a deleted coach wrote, under Deleted player", async () => {
    const owner = await createUser("owner");
    const coach = await createUser("coach");
    const academyId = await createAcademy("Kept announcements");
    await db.insert(academyMembersTable).values([
      { userId: owner, academyId, role: "owner" },
      { userId: coach, academyId, role: "coach" },
    ]);
    const [announcement] = await db.insert(academyAnnouncementsTable).values({
      academyId, title: "Training moved", body: "Thursday at 6", createdBy: coach,
    }).returning({ id: academyAnnouncementsTable.id });

    mockedGetLocalAccountUserId.mockResolvedValue(coach);
    await request(app).delete("/api/account").expect(200);

    expect(await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.id, coach))).toHaveLength(0);
    const [kept] = await db.select().from(academyAnnouncementsTable).where(eq(academyAnnouncementsTable.id, announcement.id));
    expect(kept?.title).toBe("Training moved");
    const [placeholder] = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, DELETED_PLAYER_EMAIL));
    expect(kept?.createdBy).toBe(placeholder.id);
  });

  it("lets the last owner of an academy delete their account, keeps the academy's announcements and warns", async () => {
    const owner = await createUser("last-owner");
    const academyId = await createAcademy("Last owner");
    await db.insert(academyMembersTable).values({ userId: owner, academyId, role: "owner" });
    await db.insert(academyAnnouncementsTable).values({ academyId, title: "Welcome", body: "Hello", createdBy: owner });
    const warn = vi.spyOn(logger, "warn");

    try {
      mockedGetLocalAccountUserId.mockResolvedValue(owner);
      await request(app).delete("/api/account").expect(200);

      expect(mockedDeleteClerkUser).toHaveBeenCalledOnce();
      expect(await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.id, owner))).toHaveLength(0);
      expect(await db.select({ id: academyAnnouncementsTable.id }).from(academyAnnouncementsTable)
        .where(eq(academyAnnouncementsTable.academyId, academyId))).toHaveLength(1);
      const lastOwnerWarning = warn.mock.calls.find(([fields]) =>
        Array.isArray((fields as { academies?: unknown }).academies));
      expect(lastOwnerWarning?.[0]).toMatchObject({ userId: owner, academies: [{ id: academyId, name: `Last owner ${TAG}` }] });
      expect(String(lastOwnerWarning?.[1])).toMatch(/last owner/);
    } finally {
      warn.mockRestore();
    }
  });

  it("lets an owner go when another owner keeps the academy", async () => {
    const leaving = await createUser("co-owner-leaving");
    const staying = await createUser("co-owner-staying");
    const academyId = await createAcademy("Two owners");
    await db.insert(academyMembersTable).values([
      { userId: leaving, academyId, role: "owner" },
      { userId: staying, academyId, role: "owner" },
    ]);

    mockedGetLocalAccountUserId.mockResolvedValue(leaving);
    await request(app).delete("/api/account").expect(200);

    const owners = await db.select({ userId: academyMembersTable.userId }).from(academyMembersTable)
      .where(eq(academyMembersTable.academyId, academyId));
    expect(owners.map((row) => row.userId)).toEqual([staying]);
  });
});
