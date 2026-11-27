export type SnapshotPoint = { x: number; y: number };
export type HalfwayGuide = { x1: number; y1: number; x2: number; y2: number };

export function snapPointToHalfwayGuide(
  point: SnapshotPoint,
  guide: HalfwayGuide | null | undefined,
  maxDistancePx = 40,
): SnapshotPoint {
  if (!guide) return point;

  const dx = guide.x2 - guide.x1;
  const dy = guide.y2 - guide.y1;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0
    ? 0
    : Math.max(0, Math.min(1, ((point.x - guide.x1) * dx + (point.y - guide.y1) * dy) / lengthSquared));
  const projected = { x: guide.x1 + t * dx, y: guide.y1 + t * dy };
  return Math.hypot(point.x - projected.x, point.y - projected.y) <= maxDistancePx
    ? projected
    : point;
}
