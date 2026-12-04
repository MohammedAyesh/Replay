import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockUser = vi.fn();
const mockRoles = vi.fn();

vi.mock("../lib/clerkUserBridge", () => ({
  getLocalUserRecord: (...args: unknown[]) => mockUser(...args),
}));
vi.mock("../lib/academyAccess", () => ({
  academyRolesForUser: (...args: unknown[]) => mockRoles(...args),
}));
vi.mock("../lib/academyPermissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/academyPermissions")>();
  return {
    ...actual,
    // The owner hid Chats and WhatsApp from coaches.
    loadAccess: async () => actual.resolveAccess({
      sections: { coach: actual.DEFAULT_SECTIONS.coach.filter((s) => s !== "chats" && s !== "whatsapp") },
    } as never),
  };
});

import { academyAccessGate } from "./academyAccessGate";
import { sectionForPath } from "../lib/academyPermissions";

function app() {
  const server = express();
  server.use("/api", academyAccessGate);
  server.all(/.*/, (_req, res) => { res.status(200).json({ reached: true }); });
  return server;
}

describe("sectionForPath", () => {
  it("reads the section whatever the case of the path, as Express routes it", () => {
    expect(sectionForPath("/academy/console/academies/3/whatsapp/chats")).toEqual({ academyId: 3, section: "chats" });
    expect(sectionForPath("/academy/console/academies/3/WhatsApp/chats")).toEqual({ academyId: 3, section: "chats" });
    expect(sectionForPath("/Academy/Console/Academies/3/WHATSAPP/CHATS/9")).toEqual({ academyId: 3, section: "chats" });
    expect(sectionForPath("/academy/console/academies/3/Finance/fees")).toEqual({ academyId: 3, section: "fees" });
    expect(sectionForPath("/academy/console/academies/3/Social/Threads/4")).toEqual({ academyId: 3, section: "chats" });
    expect(sectionForPath("/academy/console/academies/3/VENUE/Payments")).toEqual({ academyId: 3, section: "payments" });
  });

  it("keeps the academy page itself and unrelated paths outside the gate", () => {
    expect(sectionForPath("/academy/console/academies/3")).toBeNull();
    expect(sectionForPath("/academy/console/academies/3/")).toBeNull();
    expect(sectionForPath("/academy/console/me")).toBeNull();
    expect(sectionForPath("/user-clips/3")).toBeNull();
  });

  it("marks a path it cannot read as unparsed instead of letting it through", () => {
    expect(sectionForPath("/academy/console/academies/3/what%73app/chats")).toEqual({ academyId: 3, section: "unparsed" });
    expect(sectionForPath("/academy/console/academies/3/whatsapp/ch%61ts")).toEqual({ academyId: 3, section: "unparsed" });
    // The routes read the id with Number(), so "03" and "3.0" are academy 3 too.
    expect(sectionForPath("/academy/console/academies/03/whatsapp/chats")).toEqual({ academyId: 3, section: "chats" });
    expect(sectionForPath("/academy/console/academies/3.0/whatsapp/chats")).toEqual({ academyId: 3, section: "chats" });
  });
});

describe("academyAccessGate", () => {
  beforeEach(() => {
    mockUser.mockReset().mockResolvedValue({ id: 7, isGuest: false });
    mockRoles.mockReset().mockResolvedValue(["coach"]);
  });

  it("refuses a coach the hidden Chats section in any letter case", async () => {
    for (const path of [
      "/api/academy/console/academies/3/whatsapp/chats",
      "/api/academy/console/academies/3/WhatsApp/chats",
      "/api/academy/console/academies/3/WHATSAPP/Chats/12",
      "/api/Academy/Console/Academies/3/whatsapp/chats",
    ]) {
      const res = await request(app()).get(path);
      expect(res.status, path).toBe(403);
      expect(res.body.code, path).toBe("section_hidden");
    }
  });

  it("refuses a coach a console path it cannot read, and lets the owner through", async () => {
    const path = "/api/academy/console/academies/3/what%73app/chats";
    const coach = await request(app()).get(path);
    expect(coach.status).toBe(403);

    mockRoles.mockResolvedValue(["owner"]);
    const owner = await request(app()).get(path);
    expect(owner.status).toBe(200);
  });

  it("still lets a coach into sections the owner left open", async () => {
    const res = await request(app()).get("/api/academy/console/academies/3/Squads");
    expect(res.status).toBe(200);
    expect(res.body.reached).toBe(true);
  });

  it("refuses rather than waves through when the access check itself fails", async () => {
    mockRoles.mockRejectedValue(new Error("database unavailable"));
    const res = await request(app()).get("/api/academy/console/academies/3/whatsapp/chats");
    expect(res.status).toBe(503);
  });
});
