import { describe, expect, it } from "vitest";
import { ADMIN_DEFAULT_PATH, getLegacyAdminRedirect } from "./admin-routes";

describe("Admin URL redirects", () => {
  it("opens the To do page for the old Admin root", () => {
    expect(getLegacyAdminRedirect("/admin")).toBe(ADMIN_DEFAULT_PATH);
  });

  it("preserves old query-string tabs", () => {
    expect(getLegacyAdminRedirect("/admin?tab=accounts")).toBe("/admin/people/users");
    expect(getLegacyAdminRedirect("/admin?tab=reports")).toBe("/admin/to-do");
    expect(getLegacyAdminRedirect("/admin?tab=weekly-highlights")).toBe("/admin/clips-and-content/weekly-highlights");
  });

  it("redirects each old flat tab path to its new section", () => {
    expect(getLegacyAdminRedirect("/admin/live")).toBe("/admin/cameras/live");
    expect(getLegacyAdminRedirect("/admin/matches")).toBe("/admin/matches");
    expect(getLegacyAdminRedirect("/admin?tab=matches")).toBe("/admin/matches");
    expect(getLegacyAdminRedirect("/admin/recordings")).toBe("/admin/recordings/all");
    expect(getLegacyAdminRedirect("/admin/field-consoles")).toBe("/admin/fields-and-owners/field-consoles");
    expect(getLegacyAdminRedirect("/admin/claim-disputes")).toBe("/admin/to-do");
  });

  it("leaves canonical nested routes and non-Admin URLs alone", () => {
    expect(getLegacyAdminRedirect("/admin/cameras/var")).toBeNull();
    expect(getLegacyAdminRedirect("/admin/recordings/analysis")).toBeNull();
    expect(getLegacyAdminRedirect("/home")).toBeNull();
  });
});
