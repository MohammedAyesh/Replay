/**
 * Replay Cameras v2: Games. pages/kit.tsx renders these two (contract §5):
 *   <GamesLibrary />            on the hub (/kit), no props, fetches /kits/games
 *   <GameView setupId={id} />   on /kit/s/:id once the game has started, fetches the set-up
 */
export { GamesLibrary } from "./GamesLibrary";
export { GameView } from "./GameView";
