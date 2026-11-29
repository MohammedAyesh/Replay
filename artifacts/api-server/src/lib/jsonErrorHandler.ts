import type { ErrorRequestHandler } from "express";
import { isTransientConnectionError } from "@workspace/db";
import { logHttpServerError } from "./serverErrorLog";

type ErrorLogger = {
  error(fields: Record<string, unknown>, message: string): unknown;
};

function statusOf(error: unknown): number {
  if (isTransientConnectionError(error)) return 503;
  if (!error || typeof error !== "object") return 500;
  const value = error as { status?: unknown; statusCode?: unknown };
  const status = typeof value.status === "number" ? value.status : value.statusCode;
  return typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599
    ? status
    : 500;
}

export function createJsonErrorHandler(logger: ErrorLogger): ErrorRequestHandler {
  return (error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = statusOf(error);
    if (status === 500 || status === 503) {
      logHttpServerError({ logger, req, res, error, status });
    } else {
      logger.error({ err: error, status, method: req.method, path: req.path }, "API request failed");
    }
    const message = status >= 500
      ? status === 503 ? "Service Temporarily Unavailable" : "Internal Server Error"
      : error instanceof Error ? error.message : "Request failed";
    if (status === 503) res.setHeader("Retry-After", "2");
    res.status(status).json({ error: message });
  };
}
