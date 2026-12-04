/**
 * Add a camera: what came off the sticker. The Replay sticker's QR opens `/kit?k=<token>`; the same token is printed
 * under it for typing. The camera's own Reolink QR carries its 16-character UID instead, which is not a secret and
 * can't claim a camera (contract P1), so we say so rather than failing quietly.
 */

export type ClaimInput =
  | { kind: "token"; token: string }
  | { kind: "uid"; uid: string }
  | { kind: "empty" }
  | { kind: "invalid" };

const TOKEN_PARAM = /[?&]k=([^&#\s]+)/;

export function parseClaimInput(raw: string | null | undefined): ClaimInput {
  const text = String(raw ?? "").trim();
  if (!text) return { kind: "empty" };

  // A link (scanned QR or pasted): the token is its k= parameter.
  const fromLink = TOKEN_PARAM.exec(text);
  if (fromLink) {
    let token = fromLink[1];
    try { token = decodeURIComponent(token); } catch { /* keep as is */ }
    token = token.trim();
    return /^[A-Za-z0-9_-]{8,64}$/.test(token) ? { kind: "token", token: /^[0-9a-f]{24}$/i.test(token) ? token.toLowerCase() : token } : { kind: "invalid" };
  }

  const compact = text.replace(/[\s-]/g, "");
  if (/^[0-9a-f]{24}$/i.test(compact)) return { kind: "token", token: compact.toLowerCase() };
  if (/^[0-9A-Z]{16}$/i.test(compact)) return { kind: "uid", uid: compact.toUpperCase() };

  // Reolink's own QR wraps the UID in other text (e.g. "UID:9527000ABCDEF123", or an XML-ish blob).
  const uid = /(?:^|[^0-9A-Z])([0-9A-Z]{16})(?:[^0-9A-Z]|$)/.exec(text.toUpperCase());
  if (uid && /^\d{4}/.test(uid[1]) && /[^A-Za-z0-9]/.test(text)) return { kind: "uid", uid: uid[1] };

  if (/^[A-Za-z0-9_]{12,64}$/.test(compact)) return { kind: "token", token: compact };
  return { kind: "invalid" };
}

/** `/kit` without the sticker token, keeping anything else in the query (after a claim, so a reload doesn't repeat it). */
export function withoutToken(search: string): string {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  params.delete("k");
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}
