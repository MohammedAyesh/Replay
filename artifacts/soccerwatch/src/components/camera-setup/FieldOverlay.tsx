import { createElement } from "react";
import type { HalfwayGuide } from "./geometry";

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
