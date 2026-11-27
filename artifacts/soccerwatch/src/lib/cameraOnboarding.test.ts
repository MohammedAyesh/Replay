import { describe, expect, it } from "vitest";
import {
  buildCameraWifiPayloadBytes,
  CameraWifiInputError,
  normalizeReolinkUid,
} from "./cameraOnboarding";

const UID = "9527000LG66D18VG";

describe("new Reolink camera onboarding helpers", () => {
  it("normalizes and validates only the expected 16-character UID", () => {
    expect(normalizeReolinkUid(`  ${UID.toLowerCase()} `)).toBe(UID);
    expect(normalizeReolinkUid("9527-000LG66D18VG")).toBeNull();
    expect(normalizeReolinkUid("9527000LG66D18V")).toBeNull();
    expect(normalizeReolinkUid("9527000LG66D18V!")).toBeNull();
  });

  it("builds the exact WiFi XML as ISO-8859-1 bytes and uses the final four UID characters", () => {
    const bytes = buildCameraWifiPayloadBytes(UID, "Café pitch", "secret123");
    expect([...bytes]).toEqual([...Array.from(
      `<QR><S>Café pitch</S><P>secret123</P><C>18VG</C></QR>`,
      (character) => character.charCodeAt(0),
    )]);
    expect(bytes.includes(0xe9)).toBe(true);
    expect(bytes).not.toContain(0xc3);
  });

  it.each(["<", ">", "&"])("rejects XML metacharacter %s", (character) => {
    expect(() => buildCameraWifiPayloadBytes(UID, `wifi${character}`, "pw"))
      .toThrowError(new CameraWifiInputError("xml-character"));
    expect(() => buildCameraWifiPayloadBytes(UID, "wifi", `pw${character}`))
      .toThrowError(new CameraWifiInputError("xml-character"));
  });

  it("rejects non-Latin-1 characters and values over the byte limits", () => {
    expect(() => buildCameraWifiPayloadBytes(UID, "wifi😃", "pw"))
      .toThrowError(new CameraWifiInputError("not-latin1"));
    expect(() => buildCameraWifiPayloadBytes(UID, "x".repeat(33), "pw"))
      .toThrowError(new CameraWifiInputError("ssid-too-long"));
    expect(() => buildCameraWifiPayloadBytes(UID, "wifi", "x".repeat(65)))
      .toThrowError(new CameraWifiInputError("password-too-long"));
  });
});
