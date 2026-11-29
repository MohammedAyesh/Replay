type WarningLike = Error & { name?: string };
type WarningProcess = {
  on(event: "warning", listener: (warning: WarningLike) => void): unknown;
};
type WarningLogger = {
  warn(fields: Record<string, unknown>, message: string): unknown;
};

export function logMaxListenersWarningOnce(
  processLike: WarningProcess,
  logger: WarningLogger,
): void {
  let logged = false;
  processLike.on("warning", (warning) => {
    if (logged || warning.name !== "MaxListenersExceededWarning") return;
    logged = true;
    logger.warn({
      name: warning.name,
      message: warning.message,
      stack: warning.stack ?? null,
    }, "MaxListenersExceededWarning observed");
  });
}
