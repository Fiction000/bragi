---
id: D-2026-09-25-x-alias-no-hashtag-spam
scope: medium
medium: "X（@sample_writer）"
draft: null
kind: tag-policy
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-25
source: drafts/x-07/review-1.md#Q02
check:
  type: regex
  pattern: "(?:#\\w+\\s*){3,}"
  message: "Avoid hashtag stacks on X"
---

Do not append clusters of three or more hashtags at the bottom of an X post. Use plain keywords inside the sentence itself; omit hashtags unless a specific event tag is explicitly requested.
