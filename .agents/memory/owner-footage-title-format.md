---
name: Owner footage title format
description: Machine-readable Bunny title convention for footage requested from the owner console.
---

Generated owner-request footage is titled:

`cam{N}_owner-{requestId}_{YYYY-MM-DD}_{HH:MM}`

The date and time are the Amman-local booking start, not the end time. A booking that crosses midnight keeps the start date. Owner-requested recordings are visible by default whether created when the footage request completes or imported later. The persisted recording visibility flag remains authoritative afterward.

**Why:** Field owners explicitly request these games, so requiring a separate admin visibility toggle delayed access. Re-syncing must not override later admin choices to hide or show a recording.

**How to apply:** Set new owner-requested recordings visible when they are created or imported, but preserve any later explicit hide/show choice during completion callbacks and sync. Academy recordings remain hidden by default; field-level hiding remains authoritative.