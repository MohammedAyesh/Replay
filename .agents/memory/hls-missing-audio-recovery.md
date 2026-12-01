---
name: HLS missing-audio recovery
description: How to handle original HLS recordings with fragments missing audio.
---

Do not configure a guessed `splitAudio` or `separateBuffers` option in hls.js 1.6.16. It can use separate buffers for alternate audio renditions, but it cannot split a single muxed stream on demand; damaged fragments should use the playback recovery/fallback path.

**Why:** Storage originals may have fragments without audio and hls.js can fail appending them. A nonexistent split option would silently do nothing and leave the player frozen.

**How to apply:** When playback depends on the original HLS stream, use hls.js defaults and ensure a failed media recovery can fall back to the compatible Bunny Stream source.
