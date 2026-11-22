---
name: Public footage access
description: Shared authorization rules for public recordings, Bunny media, clips, and owner-request footage.
---

Public footage responses must keep hidden fields and explicitly hidden imported recordings private. New Admin camera recordings and imports default to Visible; imports must not overwrite an existing recording's visibility choice. An imported recording marked Visible bypasses date/time schedules, while an explicitly hidden imported recording stays private. Unimported Bunny videos still require a matching exact-date schedule. Owner-request videos are not excluded separately, and media proxies must authorize the underlying video using the same rules.

**Why:** The user requested that new Admin camera footage come out visible. Admins still need a direct per-recording override when a schedule is missing or incorrect, and field-level hiding plus an explicit per-recording hide must continue to protect footage.

**How to apply:** Extend the shared public-footage context and authorization helpers when adding a new public recording, clip, Bunny, or media-proxy route. Check field hiding first; then apply the imported recording's explicit visibility flag, and use schedules for unimported title-derived videos. Set new Admin camera-import rows Visible, but preserve existing rows. Do not reintroduce owner-specific exclusion.