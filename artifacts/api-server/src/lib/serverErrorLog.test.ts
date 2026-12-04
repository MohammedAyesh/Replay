import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import {
  beginRequestDiagnostics,
  logHttpServerError,
  observeWorkerAnalysisErrorResponses,
} from "./serverErrorLog";
import { createJsonErrorHandler } from "./jsonErrorHandler";

describe("structured HTTP server error logging", () => {
  it("logs route, request timing, nested error details and PostgreSQL pool counts without changing the response", async () => {
    const logger = { error: vi.fn() };
    const app = express();
    app.use(beginRequestDiagnostics);
    app.get("/api/private", (req, res) => {
      const cause = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
      const error = Object.assign(new Error("query failed", { cause }), { code: "08006" });
      logHttpServerError({ logger, req, res, error, status: 500 });
      res.status(500).json({ error: "Internal Server Error" });
    });

    const response = await request(app).get("/api/private").expect(500);

    expect(response.body).toEqual({ error: "Internal Server Error" });
    const [fields, message] = logger.error.mock.calls[0]!;
    expect(message).toBe("HTTP server error");
    expect(fields).toMatchObject({
      status: 500,
      method: "GET",
      route: "/api/private",
      requestId: expect.stringMatching(/^[0-9a-f]{8}$/),
      elapsedMs: expect.any(Number),
      postgresCode: "08006",
      pool: {
        totalCount: expect.any(Number),
        idleCount: expect.any(Number),
        waitingCount: expect.any(Number),
      },
      error: {
        name: "Error",
        message: "query failed",
        code: "08006",
        stack: expect.stringContaining("query failed"),
        cause: {
          name: "Error",
          message: "connection reset",
          code: "ECONNRESET",
          stack: expect.stringContaining("connection reset"),
        },
      },
    });
    expect(fields).not.toHaveProperty("headers");
    expect(fields).not.toHaveProperty("body");
    expect(fields).not.toHaveProperty("workerKey");
  });

  it("logs middleware-generated worker analysis 503 responses with the worker id and preserves the body", async () => {
    const logger = { error: vi.fn() };
    const app = express();
    app.use(express.json());
    app.use(beginRequestDiagnostics);
    app.use(observeWorkerAnalysisErrorResponses(logger));
    app.post("/api/worker/analysis/claim", (_req, res) => {
      res.status(503).json({ error: "temporarily unavailable" });
    });

    const response = await request(app)
      .post("/api/worker/analysis/claim")
      .send({ workerId: "cloud-gpu" })
      .expect(503);

    expect(response.body).toEqual({ error: "temporarily unavailable" });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 503,
        method: "POST",
        route: "/api/worker/analysis/claim",
        workerId: "cloud-gpu",
        error: expect.objectContaining({
          message: expect.stringContaining("without an Express error"),
        }),
      }),
      "HTTP server error",
    );
    const [fields] = logger.error.mock.calls[0]!;
    expect(fields).not.toHaveProperty("headers");
    expect(fields).not.toHaveProperty("body");
  });

  it("keeps the worker id and underlying stack in the global worker-route 500 log", async () => {
    const logger = { error: vi.fn() };
    const app = express();
    app.use(express.json());
    app.use(beginRequestDiagnostics);
    app.use(observeWorkerAnalysisErrorResponses(logger));
    app.post("/api/worker/analysis/claim", (_req, _res, next) => {
      next(new Error("database operation failed"));
    });
    app.use(createJsonErrorHandler(logger));

    const response = await request(app)
      .post("/api/worker/analysis/claim")
      .send({ workerId: "cloud-gpu" })
      .expect(500);

    expect(response.body).toEqual({ error: "Internal Server Error" });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 500,
        route: "/api/worker/analysis/claim",
        workerId: "cloud-gpu",
        error: expect.objectContaining({
          message: "database operation failed",
          stack: expect.stringContaining("database operation failed"),
        }),
      }),
      "HTTP server error",
    );
  });
});
