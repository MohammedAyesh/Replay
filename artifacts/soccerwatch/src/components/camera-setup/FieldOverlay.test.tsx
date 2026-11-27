import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HalfwayGuideLine } from "./FieldOverlay";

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
});
