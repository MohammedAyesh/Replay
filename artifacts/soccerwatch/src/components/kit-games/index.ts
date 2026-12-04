// TEMPORARY STUB (pc2-ui-setup branch only). The real components come from the pc2-ui-games branch
// (contract §5/§6); the coordinator drops this file at merge. It exists only so this branch typechecks.
import { createElement } from "react";

export function GamesLibrary() {
  return createElement("div", { "data-testid": "stub-games-library", className: "rounded-2xl border border-dashed border-line p-4 text-xs text-muted-text" }, "Games");
}

export function GameView({ setupId }: { setupId: number }) {
  return createElement("div", { "data-testid": "stub-game-view", "data-setup-id": setupId, className: "mt-4 rounded-2xl border border-dashed border-line p-4 text-xs text-muted-text" }, "Game");
}
