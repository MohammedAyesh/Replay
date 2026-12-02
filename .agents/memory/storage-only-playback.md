---
name: Storage-only recording playback
description: Product rule for full-recording playback sources and server-side exceptions.
---

Full recordings in the app must play only from the Bunny Storage master playlist at `/vod/<videoGuid>/play.m3u8`. Do not use Bunny Stream playback URLs or provider fallback for a full recording. When the Storage playlist is unavailable, show the localized preparation state instead. The master playlist offers a 720p H.264 first variant and the 4K original second; let hls.js choose based on screen size and measured bandwidth.

For browser availability probes that start at a same-origin share manifest and redirect to the Bunny CDN, set fetch `credentials: "same-origin"` (including the GET fallback after an unsupported HEAD). Do not use `"include"`: the redirect can carry credential mode to a wildcard-CORS CDN and be blocked.

**Why:** Bunny Stream encoding caused visible corruption, and the product decision was to stop using Stream for all full-recording playback.

**How to apply:** For new full-recording surfaces, normalize source URLs to the Storage master, check that playlist availability, use same-origin credentials for redirectable same-origin probes, and use decoded video dimensions for overlays. Keep server-side exports and moment-tile generation on their current sources unless the user explicitly asks to migrate them.
