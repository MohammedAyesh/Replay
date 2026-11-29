import { describe, expect, it, vi } from "vitest";
import { controlPostWithRetry } from "./controlPostRetry";

const success = { ok: true, status: 200, body: { jobId: "job-1" } };

describe("controlPostWithRetry", () => {
  it("retries network failures and 5xx with the documented waits", async () => {
    const post = vi.fn()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ ok: false, status: 503, body: {} })
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValueOnce(success);
    const waits: number[] = [];
    const wait = vi.fn(async (milliseconds: number) => { waits.push(milliseconds); });

    const result = await controlPostWithRetry(post, wait);

    expect(result).toEqual({ ok: true, result: success, attempts: 4 });
    expect(post).toHaveBeenCalledTimes(4);
    expect(waits).toEqual([2_000, 10_000, 60_000]);
  });

  it("does not retry 4xx responses", async () => {
    const response = { ok: false, status: 409, body: { error: "conflict" } };
    const post = vi.fn(async () => response);
    const wait = vi.fn(async () => {});

    const result = await controlPostWithRetry(post, wait);

    expect(result).toEqual({ ok: false, result: response, attempts: 1 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it("does not retry errors unrelated to networking or timeouts", async () => {
    const post = vi.fn(async () => { throw new Error("invalid control request configuration"); });
    const wait = vi.fn(async () => {});

    const result = await controlPostWithRetry(post, wait);

    expect(result).toMatchObject({ ok: false, attempts: 1 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it("returns the final 5xx after all retry attempts", async () => {
    const response = { ok: false, status: 503, body: { error: "offline" } };
    const post = vi.fn(async () => response);
    const wait = vi.fn(async () => {});

    const result = await controlPostWithRetry(post, wait);

    expect(result).toEqual({ ok: false, result: response, attempts: 4 });
    expect(post).toHaveBeenCalledTimes(4);
    expect(wait).toHaveBeenCalledTimes(3);
  });
});
