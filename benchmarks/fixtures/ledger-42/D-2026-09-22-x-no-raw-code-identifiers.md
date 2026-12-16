---
id: D-2026-09-22-x-no-raw-code-identifiers
scope: medium
medium: "SNS（X @sample_writer）"
draft: null
kind: phrasing
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-22
source: drafts/x-04/review-1.md#Q01
check:
  type: regex
  pattern: "\\b(taskId|progressToken|internalStateRef)\\b"
  message: "Avoid raw camelCase identifiers in X posts"
---

Do not drop unexplained camelCase internal identifiers (such as taskId or progressToken) into general X posts. Translate protocol fields into plain words that convey what changed for the user without requiring source-code context.
