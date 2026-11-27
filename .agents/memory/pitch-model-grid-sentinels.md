---
name: Pitch-model grid sentinels
description: Valid off-pitch and above-horizon values in camera calibration grids.
---

Autocal emits a fixed 65×193 pitch grid. Cells outside the pitch or above the horizon can be clamped to finite coordinates of ±399; these are valid sentinel values, not failed calibration points. Accept finite x/y values in the inclusive [-400, 400] range.

**Why:** The analysis pipeline depends on these sentinels to identify image cells that do not map to the pitch. Rejecting them based on distance from the pitch prevents otherwise valid camera calibrations from saving.

**How to apply:** Keep the grid dimensions fixed at save time, validate each coordinate as a finite number in range, and do not impose an additional pitch-relative distance limit on cells.
