---
name: Portable-camera recording path
description: Product rule for how portable Labs cameras reach Replay for full-quality recordings.
---

Portable Labs cameras reached through Reolink Cloud provide live view only. Full-quality recordings require Replay's own camera software installed on the camera, connecting it directly to Replay. Do not offer router or FTP setup in this flow.

**Why:** The product rule is that a camera is never connected through a router or FTP; only Replay's camera software provides full-quality recordings.

**How to apply:** Keep portable-camera UI and API setup focused on Reolink Cloud live preview and Replay's direct camera software. Do not alter separate camera FTP push used by live, auto-pan, or VAR workflows.
