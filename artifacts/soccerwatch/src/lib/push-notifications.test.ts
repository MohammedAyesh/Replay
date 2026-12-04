import { afterEach, describe, expect, it, vi } from "vitest";
import { isIos, keyBytes, readChatLink, stopPushOnThisDevice } from "./push-notifications";

describe("chat notifications on this device", () => {
  it("reads a notification's link: the academy and the chat", () => {
    expect(readChatLink("?a=12&phone=962790000001")).toEqual({ academyId: 12, phone: "962790000001", thread: null });
    expect(readChatLink("?a=3&thread=41")).toEqual({ academyId: 3, phone: null, thread: 41 });
    expect(readChatLink("?a=x&phone=<script>&thread=-2")).toEqual({ academyId: null, phone: null, thread: null });
    expect(readChatLink("")).toEqual({ academyId: null, phone: null, thread: null });
  });
  it("turns the base64url key into bytes", () => {
    expect([...keyBytes("AQID_-8")]).toEqual([1, 2, 3, 255, 239]);
  });
  it("knows an iPhone (which needs the Home Screen app for notifications)", () => {
    expect(isIos("Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15")).toBe(true);
    expect(isIos("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130")).toBe(false);
  });
});

describe("signing out stops this device's chat notifications", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const device = (opts: { academyId?: string | null; fetch?: () => Promise<Response> } = {}) => {
    const store = new Map<string, string>();
    if (opts.academyId) store.set("replay.push.academyId", opts.academyId);
    const unsubscribe = vi.fn(async () => true);
    const sub = { endpoint: "https://push.example.test/abc", unsubscribe };
    const fetchMock = vi.fn(opts.fetch ?? (async () => new Response("{}", { status: 200 })));
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    });
    vi.stubGlobal("navigator", { serviceWorker: { getRegistrations: async () => [{ pushManager: { getSubscription: async () => sub } }] } });
    vi.stubGlobal("fetch", fetchMock);
    return { store, unsubscribe, fetchMock };
  };

  it("deletes the subscription on the server, then unsubscribes the browser", async () => {
    const d = device({ academyId: "7" });
    await stopPushOnThisDevice();
    expect(d.fetchMock).toHaveBeenCalledOnce();
    const [url, init] = d.fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/academy/console/academies/7/notifications");
    expect(init.method).toBe("DELETE");
    expect(JSON.parse(String(init.body))).toEqual({ endpoint: "https://push.example.test/abc" });
    expect(d.unsubscribe).toHaveBeenCalledOnce();
    expect(d.store.has("replay.push.academyId")).toBe(false);
  });

  it("still unsubscribes when the server call fails, or no academy was remembered", async () => {
    const failing = device({ academyId: "7", fetch: async () => { throw new Error("offline"); } });
    await stopPushOnThisDevice();
    expect(failing.unsubscribe).toHaveBeenCalledOnce();

    const unknown = device();
    await stopPushOnThisDevice();
    expect(unknown.fetchMock).not.toHaveBeenCalled();
    expect(unknown.unsubscribe).toHaveBeenCalledOnce();
  });

  it("never holds up signing out", async () => {
    device({ academyId: "7", fetch: () => new Promise<Response>(() => undefined) });
    const started = Date.now();
    await stopPushOnThisDevice(30);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("does nothing where there is no service worker", async () => {
    vi.stubGlobal("navigator", {});
    await expect(stopPushOnThisDevice()).resolves.toBeUndefined();
  });
});
