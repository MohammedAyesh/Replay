import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { logMaxListenersWarningOnce } from "./processWarnings";

describe("MaxListeners warning logging", () => {
  it("logs the first warning stack once per process and ignores other warnings", () => {
    const processLike = new EventEmitter();
    const logger = { warn: vi.fn() };
    logMaxListenersWarningOnce(processLike as never, logger);

    const otherWarning = Object.assign(new Error("other"), { name: "DeprecationWarning" });
    const first = Object.assign(new Error("too many listeners"), { name: "MaxListenersExceededWarning" });
    const second = Object.assign(new Error("another listener warning"), { name: "MaxListenersExceededWarning" });
    processLike.emit("warning", otherWarning);
    processLike.emit("warning", first);
    processLike.emit("warning", second);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith({
      name: "MaxListenersExceededWarning",
      message: "too many listeners",
      stack: first.stack,
    }, "MaxListenersExceededWarning observed");
  });
});
