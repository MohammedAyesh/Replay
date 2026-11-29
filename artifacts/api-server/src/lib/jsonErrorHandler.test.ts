import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createJsonErrorHandler } from "./jsonErrorHandler";

describe("API JSON error handler", () => {
  it("returns sanitized JSON for uncaught route errors and logs the cause", async () => {
    const logger = { error: vi.fn() };
    const app = express();
    app.get("/api/fail", (_req, _res, next) => next(new Error("database connection details")));
    app.use(createJsonErrorHandler(logger));

    const response = await request(app).get("/api/fail").expect(500);

    expect(response.type).toBe("application/json");
    expect(response.body).toEqual({ error: "Internal Server Error" });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 500,
        method: "GET",
        route: "/api/fail",
        requestId: expect.stringMatching(/^[0-9a-f]{8}$/),
        elapsedMs: expect.any(Number),
        error: expect.objectContaining({
          name: "Error",
          message: "database connection details",
          stack: expect.stringContaining("database connection details"),
        }),
        pool: expect.objectContaining({
          totalCount: expect.any(Number),
          idleCount: expect.any(Number),
          waitingCount: expect.any(Number),
        }),
      }),
      "HTTP server error",
    );
  });

  it("preserves explicit client-error status and message", async () => {
    const app = express();
    app.get("/api/fail", (_req, _res, next) => next(Object.assign(new Error("Invalid booking"), { status: 409 })));
    app.use(createJsonErrorHandler({ error: vi.fn() }));

    const response = await request(app).get("/api/fail").expect(409);

    expect(response.body).toEqual({ error: "Invalid booking" });
  });

  it("returns a retryable JSON 503 for dropped database connections", async () => {
    const app = express();
    const logger = { error: vi.fn() };
    app.get("/api/fail", (_req, _res, next) => next(Object.assign(
      new Error("Connection terminated unexpectedly"),
      { code: "ECONNRESET" },
    )));
    app.use(createJsonErrorHandler(logger));

    const response = await request(app).get("/api/fail").expect(503);

    expect(response.body).toEqual({ error: "Service Temporarily Unavailable" });
    expect(response.headers["retry-after"]).toBe("2");
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 503,
        method: "GET",
        route: "/api/fail",
        error: expect.objectContaining({ code: "ECONNRESET" }),
        pool: expect.objectContaining({
          totalCount: expect.any(Number),
          idleCount: expect.any(Number),
          waitingCount: expect.any(Number),
        }),
      }),
      "HTTP server error",
    );
  });
});
