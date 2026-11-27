import { createElement } from "react";
import type { CameraSetupPolylines } from "@workspace/api-client-react";
import type { HalfwayGuide } from "./geometry";

const LINE_COLORS = {
  farTouchline: "#d4ff4f",
  nearTouchline: "#30e4ce",
  leftGoalLine: "#ffc55b",
  rightGoalLine: "#ffc55b",
  halfwayLine: "#fff27a",
} as const;

export function HalfwayGuideLine({ guide }: { guide: HalfwayGuide }) {
  return createElement("line", {
    "data-testid": "line-halfway-guide",
    x1: guide.x1,
    y1: guide.y1,
    x2: guide.x2,
    y2: guide.y2,
    stroke: "#d4ff4f",
    strokeWidth: 3,
    strokeDasharray: "12 8",
    strokeLinecap: "round",
    vectorEffect: "non-scaling-stroke",
    opacity: ".98",
  });
}

export function PitchModelPolylineOverlay({
  polylines,
  opacity = 1,
}: {
  polylines: CameraSetupPolylines;
  opacity?: number;
}) {
  return (Object.keys(LINE_COLORS) as Array<keyof typeof LINE_COLORS>).flatMap((name) =>
    polylines[name].map((segment, index) => createElement("polyline", {
      key: `${name}-${index}`,
      "data-testid": `pitch-model-line-${name}`,
      points: segment.map((point) => `${point[0]},${point[1]}`).join(" "),
      fill: "none",
      stroke: LINE_COLORS[name],
      strokeWidth: 3,
      vectorEffect: "non-scaling-stroke",
      strokeLinecap: "round",
      strokeLinejoin: "round",
      opacity,
    })),
  );
}

export function PitchModelSnapshotPreview({
  imageUrl,
  alt,
  imageWidth,
  imageHeight,
  polylines,
  testId,
}: {
  imageUrl?: string | null;
  alt: string;
  imageWidth: number;
  imageHeight: number;
  polylines?: CameraSetupPolylines | null;
  testId: string;
}) {
  return (
    <div
      data-testid={testId}
      className="relative w-full overflow-hidden rounded-xl border border-line bg-void"
      style={{ aspectRatio: `${imageWidth} / ${imageHeight}` }}
    >
      {imageUrl
        ? <img src={imageUrl} alt={alt} className="absolute inset-0 h-full w-full object-fill" />
        : <div className="grid h-full place-items-center text-xs text-muted-text">{alt}</div>}
      {polylines && <svg viewBox={`0 0 ${imageWidth} ${imageHeight}`} preserveAspectRatio="none" className="absolute inset-0 h-full w-full">
        <PitchModelPolylineOverlay polylines={polylines} />
      </svg>}
    </div>
  );
}
