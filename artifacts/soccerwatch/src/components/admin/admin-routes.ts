export const ADMIN_DEFAULT_PATH = "/admin/to-do";

export const ADMIN_LEGACY_PATHS: Record<string, string> = {
  clips: "/admin/clips-and-content/clips",
  accounts: "/admin/people/users",
  access: "/admin/people/users",
  fields: "/admin/fields-and-owners/fields",
  owners: "/admin/fields-and-owners/owners-billing",
  banners: "/admin/clips-and-content/banners",
  academies: "/admin/people/academies",
  live: "/admin/cameras/live",
  matches: "/admin/matches",
  recordings: "/admin/recordings/all",
  var: "/admin/cameras/var",
  "stat-payments": "/admin/to-do",
  reports: "/admin/to-do",
  "claim-disputes": "/admin/to-do",
  analysis: "/admin/recordings/analysis",
  branding: "/admin/clips-and-content/branding",
  settings: "/admin/marketing-and-system/settings",
  "demo-leads": "/admin/marketing-and-system/demo-leads",
  "weekly-highlights": "/admin/clips-and-content/weekly-highlights",
  whatsapp: "/admin/marketing-and-system/whatsapp",
  "meta-ads": "/admin/marketing-and-system/meta-ads",
  "field-consoles": "/admin/fields-and-owners/field-consoles",
  "creative-music": "/admin/clips-and-content/music",
  "template-library": "/admin/clips-and-content/templates",
};

/** Translate the previous flat tab URL or query tab into its new canonical route. */
export function getLegacyAdminRedirect(location: string): string | null {
  const [pathPart = "", queryAndHash = ""] = location.split("?");
  const pathname = pathPart.split("#")[0].replace(/\/+$/, "") || "/";
  const query = queryAndHash.split("#")[0];

  if (pathname === "/admin") {
    const tab = new URLSearchParams(query).get("tab");
    return (tab && ADMIN_LEGACY_PATHS[tab]) || ADMIN_DEFAULT_PATH;
  }

  const segment = pathname.startsWith("/admin/") ? pathname.slice("/admin/".length) : "";
  return ADMIN_LEGACY_PATHS[segment] ?? null;
}
