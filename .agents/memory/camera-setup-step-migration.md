---
name: Camera setup step migration
description: Preserving wizard progress when camera setup steps change order.
---

When reordering camera setup steps, store versioned identifiers for steps whose old and new meanings would otherwise be ambiguous. Convert legacy values on read, and persist the new identifiers as users move through the revised wizard.

**Why:** The previous wizard stored semantic step names such as `field` and `dimensions`. Reordering those steps changes where those same names should resume, so mapping them directly would either skip required dimensions or lose completed marking progress.

**How to apply:** For future camera setup order changes, keep a migration mapping for old semantic and numeric values, and use distinct persisted keys for the new order until legacy progress has aged out.
