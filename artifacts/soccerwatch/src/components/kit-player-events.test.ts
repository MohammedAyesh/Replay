import { describe, expect, it } from "vitest";
import { stopKitPlayerRowEvent } from "./kit-player-events";

describe("kit recording player event isolation", () => {
  it.each(["click", "pointerdown"])("does not let a player %s open its setup row", () => {
    let openRow: number | null = null;
    let stopped = false;
    const event = { stopPropagation: () => { stopped = true; } };
    const parentRowHandler = () => { openRow = 42; };

    stopKitPlayerRowEvent(event);
    if (!stopped) parentRowHandler();

    expect(stopped).toBe(true);
    expect(openRow).toBeNull();
  });
});
