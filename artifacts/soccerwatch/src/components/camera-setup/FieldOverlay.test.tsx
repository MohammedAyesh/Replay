import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HalfwayGuideLine, PitchModelPolylineOverlay } from "./FieldOverlay";

describe("camera setup field overlay", () => {
  it("keeps the halfway guide stroke visible at any zoom level", () => {
    const markup = renderToStaticMarkup(createElement(
      "svg",
      null,
      createElement(HalfwayGuideLine, {
        guide: { x1: 2100.5, y1: 172.8, x2: 2096, y2: 1150 },
      }),
    ));

    expect(markup).toContain('data-testid="line-halfway-guide"');
    expect(markup).toContain('vector-effect="non-scaling-stroke"');
    expect(markup).toContain('stroke-width="3"');
  });

  it("renders curved pitch segments as non-scaling SVG polylines", () => {
    const markup = renderToStaticMarkup(createElement(
      "svg",
      null,
      createElement(PitchModelPolylineOverlay, {
        polylines: {
          farTouchline: [[[120, 280], [200, 270], [300, 265]]],
          nearTouchline: [],
          leftGoalLine: [],
          rightGoalLine: [],
          halfwayLine: [],
        },
      }),
    ));

    expect(markup).toContain('<polyline');
    expect(markup).toContain('data-testid="pitch-model-line-farTouchline"');
    expect(markup).toContain('vector-effect="non-scaling-stroke"');
    expect(markup).toContain('stroke-width="3"');
    expect(markup).toContain('points="120,280 200,270 300,265"');
  });
});
