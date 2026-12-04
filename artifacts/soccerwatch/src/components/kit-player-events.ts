export type PropagationEvent = { stopPropagation(): void };

/** Keep clicks and pointer actions in the portal from activating its setup row. */
export function stopKitPlayerRowEvent(event: PropagationEvent): void {
  event.stopPropagation();
}
