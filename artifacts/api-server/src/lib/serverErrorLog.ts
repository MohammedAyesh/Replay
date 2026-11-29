import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { pool } from "@workspace/db";

type StructuredLogger = {
  error(fields: Record<string, unknown>, message: string): unknown;
};

type RequestDiagnostics = {
  startedAt?: bigint;
  requestId?: string;
};

type ErrorDetails = {
  name: string;
  message: string;
  code: string | null;
  stack: string | null;
  cause: ErrorDetails | null;
};

function requestDiagnostics(res: Response): RequestDiagnostics {
  return res.locals as RequestDiagnostics;
}

export function beginRequestDiagnostics(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  const diagnostics = requestDiagnostics(res);
  diagnostics.startedAt = process.hrtime.bigint();
  diagnostics.requestId = randomUUID().slice(0, 8);
  next();
}

function errorDetails(error: unknown, seen = new Set<object>(), depth = 0): ErrorDetails {
  if (error && typeof error === "object") {
    if (seen.has(error)) {
      return { name: "CircularCause", message: "[circular cause]", code: null, stack: null, cause: null };
    }
    seen.add(error);

    const value = error as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      stack?: unknown;
      cause?: unknown;
    };
    const name = typeof value.name === "string" ? value.name : "Error";
    const message = typeof value.message === "string" ? value.message : String(error);
    const code = typeof value.code === "string" ? value.code : null;
    const stack = typeof value.stack === "string" ? value.stack : null;
    const cause = value.cause === undefined || depth >= 4
      ? null
      : errorDetails(value.cause, seen, depth + 1);

    return { name, message, code, stack, cause };
  }

  return {
    name: error === null ? "NullError" : typeof error,
    message: String(error),
    code: null,
    stack: null,
    cause: null,
  };
}

function postgresCode(error: ErrorDetails | null): string | null {
  for (let current = error; current; current = current.cause) {
    if (current.code && /^[0-9A-Z]{5}$/.test(current.code)) return current.code;
  }
  return null;
}

function routeName(req: Request): string {
  const matchedPath = req.route?.path;
  if (typeof matchedPath !== "string") return req.baseUrl || "unmatched";
  return `${req.baseUrl ?? ""}${matchedPath}`;
}

export function logHttpServerError(input: {
  logger: StructuredLogger;
  req: Request;
  res: Response;
  error: unknown;
  status: 500 | 503;
}): void {
  const diagnostics = requestDiagnostics(input.res);
  const startedAt = diagnostics.startedAt ?? process.hrtime.bigint();
  const details = errorDetails(input.error);
  const sqlState = postgresCode(details);

  input.logger.error({
    status: input.status,
    method: input.req.method,
    route: routeName(input.req),
    requestId: diagnostics.requestId ?? randomUUID().slice(0, 8),
    elapsedMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
    error: details,
    postgresCode: sqlState,
    pool: {
      totalCount: pool.totalCount,
      idleCount: pool.idleCount,
      waitingCount: pool.waitingCount,
    },
  }, "HTTP server error");
}
