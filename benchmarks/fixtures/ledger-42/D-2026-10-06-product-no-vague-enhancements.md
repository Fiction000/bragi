---
id: D-2026-10-06-product-no-vague-enhancements
scope: medium
medium: "ProductNotes"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-10-06
source: drafts/prod-02/review-1.md#Q01
check:
  type: regex
  pattern: "(?i)\\b(various improvements and bug fixes|improved overall experience|enhanced performance)\\b"
  message: "Avoid vague release-note filler"
---

Never write empty release-note placeholders like "various improvements and bug fixes", "improved overall experience", or "enhanced performance". Name the exact screen, action, or edge case that changed.
