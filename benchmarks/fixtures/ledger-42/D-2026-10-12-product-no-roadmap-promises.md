---
id: D-2026-10-12-product-no-roadmap-promises
scope: medium
medium: "ProductNotes"
draft: null
kind: fact-policy
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-10-12
source: drafts/prod-08/review-1.md#Q01
check:
  type: regex
  pattern: "(?i)\\b(coming next week|guaranteed in the next release)\\b"
  message: "Avoid unshipped date promises"
---

Document only shipped behavior in ProductNotes. Do not include speculative ship dates or commitments like "coming next week" or "guaranteed in the next release" that can quietly go stale after publication.
