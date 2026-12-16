---
id: D-2026-09-13-techblog-no-raw-internal-metrics
scope: medium
medium: "TechBlog"
draft: null
kind: fact-policy
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-13
source: drafts/tech-03/review-1.md#Q01
check:
  type: regex
  pattern: "48\\.2s|19\\.3s|14\\.43ms"
  message: "Do not expose unverified raw scratch timings"
---

Do not paste uncontextualized scratch timing logs (such as raw 48.2s or 14.43ms one-off runs) into TechBlog prose. Report reproducible medians, sample counts, and exact measurement boundaries instead of raw debugging snapshots.
