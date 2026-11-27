export const REOLINK_UID_PATTERN = /^9527[0-9A-Z]{12}$/;

export type CameraWifiInputErrorCode =
  | "missing-ssid"
  | "invalid-uid"
  | "xml-character"
  | "not-latin1"
  | "ssid-too-long"
  | "password-too-long";

export class CameraWifiInputError extends Error {
  constructor(readonly code: CameraWifiInputErrorCode) {
    super(code);
    this.name = "CameraWifiInputError";
  }
}

export function normalizeReolinkUid(value: string): string | null {
  const uid = value.trim().toUpperCase();
  return REOLINK_UID_PATTERN.test(uid) ? uid : null;
}

function latin1Bytes(value: string, allowXmlMarkup = false): Uint8Array {
  const bytes: number[] = [];
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint > 0xff) throw new CameraWifiInputError("not-latin1");
    if (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) {
      throw new CameraWifiInputError("xml-character");
    }
    if (!allowXmlMarkup && (character === "<" || character === ">" || character === "&")) {
      throw new CameraWifiInputError("xml-character");
    }
    bytes.push(codePoint);
  }
  return Uint8Array.from(bytes);
}

export function buildCameraWifiPayloadBytes(uidValue: string, wifiName: string, wifiPassword: string): Uint8Array {
  const uid = normalizeReolinkUid(uidValue);
  if (!uid) throw new CameraWifiInputError("invalid-uid");
  if (!wifiName) throw new CameraWifiInputError("missing-ssid");

  const nameBytes = latin1Bytes(wifiName);
  const passwordBytes = latin1Bytes(wifiPassword);
  if (nameBytes.length > 32) throw new CameraWifiInputError("ssid-too-long");
  if (passwordBytes.length > 64) throw new CameraWifiInputError("password-too-long");

  const payload = `<QR><S>${wifiName}</S><P>${wifiPassword}</P><C>${uid.slice(-4)}</C></QR>`;
  return latin1Bytes(payload, true);
}
