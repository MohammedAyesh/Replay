export type SourceCoordinateScale = { x: number; y: number };

/** Convert analysis-frame pixels to the decoded video's natural pixel grid. */
export function sourceCoordinateScale(
  videoWidth: number,
  videoHeight: number,
  analysisWidth: number,
  analysisHeight: number,
): SourceCoordinateScale {
  if (
    !Number.isFinite(videoWidth) || videoWidth <= 0
    || !Number.isFinite(videoHeight) || videoHeight <= 0
    || !Number.isFinite(analysisWidth) || analysisWidth <= 0
    || !Number.isFinite(analysisHeight) || analysisHeight <= 0
  ) {
    throw new RangeError("Video and analysis dimensions must be positive finite numbers");
  }
  return {
    x: videoWidth / analysisWidth,
    y: videoHeight / analysisHeight,
  };
}
