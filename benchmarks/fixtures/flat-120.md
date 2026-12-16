# Writing Rules (Flat 120-rule Scale-Stress CLAUDE.md Fixture)

## D-2026-09-01-no-unsourced-feelings.md

---
id: D-2026-09-01-no-unsourced-feelings
scope: global
medium: null
draft: null
kind: fact-policy
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-01
source: drafts/sample-01/review-1.md#Q01
check:
  type: none
---

Never attribute unverified emotional states ("surprised", "frustrated", "delighted") to a person, author, or user unless a primary source explicitly states them. Keep every descriptive claim grounded in observable actions, written quotes, or measured behavior so speculative feelings never masquerade as reported fact.

## D-2026-09-02-no-tldr-label.md

---
id: D-2026-09-02-no-tldr-label
scope: global
medium: null
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-09-02
source: drafts/sample-02/review-1.md#Q02
check:
  type: regex
  pattern: "\\bTL;DR\\b|\\bTLDR\\b"
  message: "Avoid TL;DR shorthand"
---

Do not use the internet shorthand "TL;DR" or "TLDR" in headings, callouts, or opening paragraphs. Open directly with the core claim or use a plain descriptive heading such as "Summary" or "Key takeaway" so the prose reads cleanly in every context.

## D-2026-09-03-no-hype-superlatives.md

---
id: D-2026-09-03-no-hype-superlatives
scope: global
medium: null
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-09-03
source: drafts/sample-03/review-1.md#Q01
check:
  type: regex
  pattern: "\\b(game-changing|revolutionary|groundbreaking|mind-blowing)\\b"
  message: "Avoid hype superlatives"
---

Avoid empty promotional superlatives such as "game-changing", "revolutionary", "groundbreaking", or "mind-blowing". Replace inflated praise with concrete observations, specific trade-offs, or measured before-and-after numbers that let the reader judge the significance on their own.

## D-2026-09-04-no-war-metaphors.md

---
id: D-2026-09-04-no-war-metaphors
scope: global
medium: null
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-09-04
source: drafts/sample-04/review-1.md#Q03
check:
  type: regex
  pattern: "\\b(battleground|crush the competition|war room|silver bullet)\\b"
  message: "Avoid war/combat metaphors"
---

Do not lean on combat or military metaphors such as "battleground", "crush the competition", "war room", or "silver bullet". Use plain, domain-accurate verbs that describe what the system or writer actually does rather than dramatizing routine work.

## D-2026-09-05-modest-conclusions.md

---
id: D-2026-09-05-modest-conclusions
scope: global
medium: null
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-09-05
source: drafts/sample-05/review-1.md#Q01
check:
  type: regex
  pattern: "\\b(you must always|everyone should immediately)\\b"
  message: "Avoid prescriptive endings"
---

Keep conclusions proportional to the evidence presented. Avoid commanding readers with sweeping imperatives like "you must always" or "everyone should immediately". State the concrete conditions under which the approach worked and note where it may not apply.

## D-2026-09-06-cite-secondary-sources.md

---
id: D-2026-09-06-cite-secondary-sources
scope: global
medium: null
draft: null
kind: fact-policy
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-06
source: drafts/sample-06/review-1.md#Q02
check:
  type: none
---

Whenever a biographical date, historical detail, or benchmark figure comes from a secondary reference rather than a primary text or first-hand run, label it explicitly as a secondary source so readers can distinguish direct verification from background context.

## D-2026-09-07-distinguish-metric-units.md

---
id: D-2026-09-07-distinguish-metric-units
scope: global
medium: null
draft: null
kind: fact-policy
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-07
source: drafts/sample-07/review-1.md#Q01
check:
  type: none
---

Always name the exact unit and denominator when quoting percentages or counts (for example, "38% of distinct vocabulary tokens" rather than "38% of winter"). Ambiguous shorthand distorts statistical comparisons and invites misreading.

## D-2026-09-08-concrete-example-early.md

---
id: D-2026-09-08-concrete-example-early
scope: global
medium: null
draft: null
kind: structure
layer: audience
evidence_status: observed
evidence_source: "Reader feedback survey 2026-08"
evidence_date: 2026-08-25
status: active
decided_by: SampleAuthor
decided_at: 2026-09-08
source: drafts/sample-08/review-1.md#Q01
check:
  type: none
---

Readers consistently ask for one concrete example before abstract taxonomy or architecture definitions. Place a minimal worked example within the first two sections so the reader sees the real artifact before reading the conceptual model.

## D-2026-09-09-define-acronyms-once.md

---
id: D-2026-09-09-define-acronyms-once
scope: global
medium: null
draft: null
kind: structure
layer: audience
evidence_status: inferred
status: active
decided_by: SampleAuthor
decided_at: 2026-09-09
source: drafts/sample-09/editor-run/v1#E01
check:
  type: none
---

Expand specialized acronyms on first appearance unless they are universal web terms (HTTP, JSON, URL). Assume a thoughtful reader from an adjacent discipline may be reading without memorizing project-internal abbreviations.

## D-2026-09-10-no-unverified-superlatives-in-titles.md

---
id: D-2026-09-10-no-unverified-superlatives-in-titles
scope: global
medium: null
draft: null
kind: tag-policy
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-10
source: drafts/sample-10/review-1.md#Q02
check:
  type: none
---

Keep titles and subheadings factual and bounded. Do not claim "fastest", "best", or "complete guide" unless the body actually benchmarks all relevant alternatives under documented conditions and defines the scope of comparison.

## D-2026-09-11-techblog-reproducible-command.md

---
id: D-2026-09-11-techblog-reproducible-command
scope: medium
medium: "TechBlog"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-11
source: drafts/tech-01/review-1.md#Q01
check:
  type: none
---

Every TechBlog post that reports a benchmark or workflow result must include a copy-pasteable command block or exact fixture reference so another engineer can reproduce the measurement locally without guessing hidden environment flags.

## D-2026-09-12-techblog-full-sentence-bullets.md

---
id: D-2026-09-12-techblog-full-sentence-bullets
scope: medium
medium: "TechBlog"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-09-12
source: drafts/tech-02/review-1.md#Q02
check:
  type: none
---

In TechBlog bullet lists, write complete, punctuated sentences rather than terse social-media noun fragments. Complete clauses make technical trade-offs explicit and prevent compressed X-style cadence from leaking into long-form engineering articles.

## D-2026-09-13-techblog-no-raw-internal-metrics.md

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

## D-2026-09-14-techblog-state-limitations.md

---
id: D-2026-09-14-techblog-state-limitations
scope: medium
medium: "TechBlog"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-14
source: drafts/tech-04/review-1.md#Q02
check:
  type: none
---

Include a short, honest "Limitations" or "Where this breaks down" note before the closing section of every TechBlog architecture post. Naming explicit boundaries builds more engineering trust than presenting a pattern as universally optimal.

## D-2026-09-15-techblog-name-versions.md

---
id: D-2026-09-15-techblog-name-versions
scope: medium
medium: "TechBlog"
draft: null
kind: fact
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-15
source: drafts/tech-05/review-1.md#Q01
check:
  type: none
---

Specify the runtime and major tool version (for example, Node.js 22.18+ or TypeScript 5.9) whenever a TechBlog walkthrough relies on recent standard-library or type-stripping features that silently fail on older LTS releases.

## D-2026-09-16-techblog-avoid-first-person-clutter.md

---
id: D-2026-09-16-techblog-avoid-first-person-clutter
scope: medium
medium: "TechBlog"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-09-16
source: drafts/tech-06/review-1.md#Q03
check:
  type: none
---

After stating the author context once in the opening, keep the body focused on the system under study rather than repeating "I personally think" or "In my own humble opinion" at the start of successive technical paragraphs.

## D-2026-09-17-techblog-no-bare-markdown-jargon.md

---
id: D-2026-09-17-techblog-no-bare-markdown-jargon
scope: medium
medium: "TechBlog"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-09-17
source: drafts/tech-07/review-1.md#Q01
check:
  type: none
---

Refer to files as "plain Markdown files" or "frontmatter-backed Markdown" rather than treating the word "Markdown" as a standalone magic database. Make the actual storage layout and parser contract concrete for engineers evaluating the design.

## D-2026-09-18-techblog-code-before-prose-wall.md

---
id: D-2026-09-18-techblog-code-before-prose-wall
scope: medium
medium: "TechBlog"
draft: null
kind: structure
layer: audience
evidence_status: observed
evidence_source: "TechBlog reader comments 2026-09"
evidence_date: 2026-09-12
status: active
decided_by: SampleAuthor
decided_at: 2026-09-18
source: drafts/tech-08/review-1.md#Q02
check:
  type: none
---

Observed reader feedback shows engineers skim for the schema or code interface first. Never write more than three consecutive paragraphs of design rationale without anchoring them to a short interface snippet, table, or file tree.

## D-2026-09-19-x-no-version-first-line.md

---
id: D-2026-09-19-x-no-version-first-line
scope: medium
medium: "SNS（X @sample_writer）"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-19
source: drafts/x-01/review-1.md#Q01
check:
  type: none
---

Never start the first line of an X post with a version tag, package manager name, or release-channel label (such as "v0.2.0", "npm", or "GitHub Releases"). Lead with the concrete user problem solved or the single surprising observation.

## D-2026-09-20-x-noun-ending-bullets.md

---
id: D-2026-09-20-x-noun-ending-bullets
scope: medium
medium: "SNS（X @sample_writer）"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-09-20
source: drafts/x-02/review-1.md#Q01
check:
  type: none
---

When using bullet points inside an X post, keep each bullet tight and scannable as a short noun phrase without trailing period walls or multi-clause filler. Save full multi-sentence explanations for TechBlog or linked documentation.

## D-2026-09-21-x-no-casual-filler.md

---
id: D-2026-09-21-x-no-casual-filler
scope: medium
medium: "SNS（X @sample_writer）"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-09-21
source: drafts/x-03/review-1.md#Q02
check:
  type: regex
  pattern: "\\b(honestly kinda|lowkey|literally crazy|super wild)\\b"
  message: "Avoid vague casual filler"
---

Cut vague conversational padding such as "honestly kinda", "lowkey", "literally crazy", or "super wild". Direct, understated phrasing lands stronger on a crowded timeline and stays consistent with the author voice.

## D-2026-09-22-x-no-raw-code-identifiers.md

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

## D-2026-09-23-x-single-point-per-post.md

---
id: D-2026-09-23-x-single-point-per-post
scope: medium
medium: "SNS（X @sample_writer）"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-23
source: drafts/x-05/review-1.md#Q02
check:
  type: none
---

Keep each X post anchored to one clear takeaway rather than stacking three unrelated announcements into one block. If a second insight deserves attention, split it into a separate post or link to the full technical write-up.

## D-2026-09-24-x-alias-short-paragraphs.md

---
id: D-2026-09-24-x-alias-short-paragraphs
scope: medium
medium: "X（@sample_writer）"
draft: null
kind: structure
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-09-24
source: drafts/x-06/review-1.md#Q01
check:
  type: none
---

Break X posts into short visual paragraphs of one to two lines separated by blank lines so mobile readers can scan the opening claim, evidence, and link without hitting a dense wall of text.

## D-2026-09-25-x-alias-no-hashtag-spam.md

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

## D-2026-09-26-x-alias-no-engagement-bait.md

---
id: D-2026-09-26-x-alias-no-engagement-bait
scope: medium
medium: "X（@sample_writer）"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-09-26
source: drafts/x-08/review-1.md#Q01
check:
  type: regex
  pattern: "(?i)(let me know in the replies|like and repost|drop a comment below)"
  message: "Avoid engagement bait closers"
---

Never close an X post with formulaic engagement bait such as "Let me know in the replies!", "Like and repost if you agree", or "Drop a comment below". End cleanly on the observation or the link.

## D-2026-09-27-literary-appeal-first.md

---
id: D-2026-09-27-literary-appeal-first
scope: medium
medium: "LiteraryNotes"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-27
source: drafts/lit-01/review-1.md#Q01
check:
  type: none
---

Open every LiteraryNotes essay with the aesthetic pull, image, or tension of the work itself. Never open the first paragraph with copyright status, public-domain housekeeping, or edition bibliography; place bibliographic notes later.

## D-2026-09-28-literary-no-section-count-preview.md

---
id: D-2026-09-28-literary-no-section-count-preview
scope: medium
medium: "LiteraryNotes"
draft: null
kind: structure
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-09-28
source: drafts/lit-02/review-1.md#Q01
check:
  type: regex
  pattern: "(?i)(in the following \\d+ sections|this essay has \\d+ parts)"
  message: "Avoid mechanical section-count previews"
---

Do not announce the outline mechanically ("In the following 5 sections we will examine..." or "This essay has 4 parts"). Let transitions carry the reader from close reading to historical context naturally.

## D-2026-09-29-literary-no-translator-intent-claim.md

---
id: D-2026-09-29-literary-no-translator-intent-claim
scope: medium
medium: "LiteraryNotes"
draft: null
kind: fact-policy
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-09-29
source: drafts/lit-03/review-1.md#Q02
check:
  type: regex
  pattern: "(?i)(deliberately chose archaic wording to|intended to evoke)"
  message: "Do not assert unverified translator intent"
---

Do not assert a translator's private intention ("deliberately chose archaic wording to...") unless a preface, letter, or note documents it. Describe the observable lexical effect in the target text instead.

## D-2026-09-30-literary-person-era-gloss.md

---
id: D-2026-09-30-literary-person-era-gloss
scope: medium
medium: "LiteraryNotes"
draft: null
kind: fact
layer: audience
evidence_status: observed
evidence_source: "Editorial review notes 2026-09"
evidence_date: 2026-09-20
status: active
decided_by: SampleAuthor
decided_at: 2026-09-30
source: drafts/lit-04/review-1.md#Q01
check:
  type: none
---

On first mention of a historical poet, novelist, or critic, add a brief era and role gloss (for example, "the 19th-century French poet") so readers unfamiliar with the literary period can orient immediately without leaving the page.

## D-2026-10-01-literary-no-generic-praise.md

---
id: D-2026-10-01-literary-no-generic-praise
scope: medium
medium: "LiteraryNotes"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-10-01
source: drafts/lit-05/review-1.md#Q01
check:
  type: regex
  pattern: "\\b(timeless masterpiece|hauntingly beautiful|unforgettable classic)\\b"
  message: "Avoid generic literary praise"
---

Avoid stock literary praise such as "timeless masterpiece", "hauntingly beautiful", or "unforgettable classic". Point to the exact line break, cadence, or contrast in diction that produces the effect.

## D-2026-10-02-literary-quote-exact-edition.md

---
id: D-2026-10-02-literary-quote-exact-edition
scope: medium
medium: "LiteraryNotes"
draft: null
kind: fact-policy
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-10-02
source: drafts/lit-06/review-1.md#Q02
check:
  type: none
---

Whenever quoting verse or a translation, preserve exact punctuation and line breaks from the cited edition and name the edition or translator beside the quote rather than silently normalizing orthography.

## D-2026-10-03-literary-vary-sentence-cadence.md

---
id: D-2026-10-03-literary-vary-sentence-cadence
scope: medium
medium: "LiteraryNotes"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-10-03
source: drafts/lit-07/review-1.md#Q01
check:
  type: none
---

Avoid repeating the exact same sentence-ending cadence across four or more consecutive sentences in an opening section. Alternate concise declarative lines with longer analytical sentences to maintain literary rhythm.

## D-2026-10-04-literary-gloss-sound-wordplay.md

---
id: D-2026-10-04-literary-gloss-sound-wordplay
scope: medium
medium: "LiteraryNotes"
draft: null
kind: structure
layer: audience
evidence_status: inferred
status: active
decided_by: SampleAuthor
decided_at: 2026-10-04
source: drafts/lit-08/editor-run/v1#E02
check:
  type: none
---

When discussing phonetic echoes, rhyme, or non-Latin script wordplay, include a parenthetical pronunciation gloss (for example, "ka (か)") right beside the word so readers who do not read the original script can hear the correspondence.

## D-2026-10-05-product-user-outcome-first.md

---
id: D-2026-10-05-product-user-outcome-first
scope: medium
medium: "ProductNotes"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-10-05
source: drafts/prod-01/review-1.md#Q01
check:
  type: none
---

In ProductNotes release entries, state what the user can now do before mentioning the internal refactor or schema change that enabled it. Users scan release notes for workflow impact, not internal package names.

## D-2026-10-06-product-no-vague-enhancements.md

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

## D-2026-10-07-product-explicit-breaking-change.md

---
id: D-2026-10-07-product-explicit-breaking-change
scope: medium
medium: "ProductNotes"
draft: null
kind: fact-policy
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-10-07
source: drafts/prod-03/review-1.md#Q02
check:
  type: none
---

If a release alters a keyboard shortcut, config key, or file layout, call it out explicitly under a "Migration" or "Behavior change" note with the exact before and after syntax so upgrading users are never surprised.

## D-2026-10-08-product-calm-microcopy.md

---
id: D-2026-10-08-product-calm-microcopy
scope: medium
medium: "ProductNotes"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-10-08
source: drafts/prod-04/review-1.md#Q01
check:
  type: regex
  pattern: "!{2,}|(?i)\\b(awesome|magic|delightful|seamless)\\b"
  message: "Keep product microcopy calm"
---

Keep ProductNotes and UI microcopy calm and factual. Avoid exclamation chains ("!!") and marketing adjectives like "awesome", "magic", "delightful", or "seamless" when describing everyday editor features.

## D-2026-10-09-product-privacy-exact-scope.md

---
id: D-2026-10-09-product-privacy-exact-scope
scope: medium
medium: "ProductNotes"
draft: null
kind: fact-policy
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-10-09
source: drafts/prod-05/review-1.md#Q01
check:
  type: none
---

When describing local-first or offline behavior in ProductNotes, name what stays on disk and what (if anything) leaves the machine on explicit user action. Avoid blanket "zero network" claims if an optional integration calls an external API.

## D-2026-10-10-product-name-exact-ui-label.md

---
id: D-2026-10-10-product-name-exact-ui-label
scope: medium
medium: "ProductNotes"
draft: null
kind: fact
layer: audience
evidence_status: observed
evidence_source: "Support ticket triage 2026-10"
evidence_date: 2026-10-05
status: active
decided_by: SampleAuthor
decided_at: 2026-10-10
source: drafts/prod-06/review-1.md#Q02
check:
  type: none
---

Support tickets show users get lost when release notes paraphrase button names. Always quote the exact visible UI label in bold (for example, **Adopt** or **Connect agent**) matching the shipped interface.

## D-2026-10-11-product-short-scannable-items.md

---
id: D-2026-10-11-product-short-scannable-items
scope: medium
medium: "ProductNotes"
draft: null
kind: structure
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-10-11
source: drafts/prod-07/review-1.md#Q01
check:
  type: none
---

Limit each changelog bullet to one or two short sentences. If a feature needs a step-by-step walkthrough, link to the guide rather than embedding multi-paragraph tutorials inside the release summary.

## D-2026-10-12-product-no-roadmap-promises.md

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

## D-2026-11-10-newsletter-rule-01.md

---
id: D-2026-11-10-newsletter-rule-01
scope: medium
medium: "Newsletter"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-01/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #01: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-10-newsletter-rule-02.md

---
id: D-2026-11-10-newsletter-rule-02
scope: medium
medium: "Newsletter"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-02/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #02: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-10-newsletter-rule-03.md

---
id: D-2026-11-10-newsletter-rule-03
scope: medium
medium: "Newsletter"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-03/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #03: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-10-newsletter-rule-04.md

---
id: D-2026-11-10-newsletter-rule-04
scope: medium
medium: "Newsletter"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-04/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #04: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-10-newsletter-rule-05.md

---
id: D-2026-11-10-newsletter-rule-05
scope: medium
medium: "Newsletter"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-05/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #05: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-10-newsletter-rule-06.md

---
id: D-2026-11-10-newsletter-rule-06
scope: medium
medium: "Newsletter"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-06/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #06: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-10-newsletter-rule-07.md

---
id: D-2026-11-10-newsletter-rule-07
scope: medium
medium: "Newsletter"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-07/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #07: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-10-newsletter-rule-08.md

---
id: D-2026-11-10-newsletter-rule-08
scope: medium
medium: "Newsletter"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-08/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #08: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-10-newsletter-rule-09.md

---
id: D-2026-11-10-newsletter-rule-09
scope: medium
medium: "Newsletter"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-09/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #09: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-10-newsletter-rule-10.md

---
id: D-2026-11-10-newsletter-rule-10
scope: medium
medium: "Newsletter"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-10/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #10: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-10-newsletter-rule-11.md

---
id: D-2026-11-10-newsletter-rule-11
scope: medium
medium: "Newsletter"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-11/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #11: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-10-newsletter-rule-12.md

---
id: D-2026-11-10-newsletter-rule-12
scope: medium
medium: "Newsletter"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-12/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #12: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-10-newsletter-rule-13.md

---
id: D-2026-11-10-newsletter-rule-13
scope: medium
medium: "Newsletter"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-10
source: drafts/newsletter-13/review-1.md#Q01
check:
  type: none
---

For Newsletter (weekly digest), apply editorial rule #13: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to Newsletter readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-01.md

---
id: D-2026-11-11-podcastnotes-rule-01
scope: medium
medium: "PodcastNotes"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-01/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #01: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-02.md

---
id: D-2026-11-11-podcastnotes-rule-02
scope: medium
medium: "PodcastNotes"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-02/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #02: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-03.md

---
id: D-2026-11-11-podcastnotes-rule-03
scope: medium
medium: "PodcastNotes"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-03/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #03: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-04.md

---
id: D-2026-11-11-podcastnotes-rule-04
scope: medium
medium: "PodcastNotes"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-04/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #04: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-05.md

---
id: D-2026-11-11-podcastnotes-rule-05
scope: medium
medium: "PodcastNotes"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-05/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #05: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-06.md

---
id: D-2026-11-11-podcastnotes-rule-06
scope: medium
medium: "PodcastNotes"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-06/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #06: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-07.md

---
id: D-2026-11-11-podcastnotes-rule-07
scope: medium
medium: "PodcastNotes"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-07/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #07: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-08.md

---
id: D-2026-11-11-podcastnotes-rule-08
scope: medium
medium: "PodcastNotes"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-08/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #08: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-09.md

---
id: D-2026-11-11-podcastnotes-rule-09
scope: medium
medium: "PodcastNotes"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-09/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #09: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-10.md

---
id: D-2026-11-11-podcastnotes-rule-10
scope: medium
medium: "PodcastNotes"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-10/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #10: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-11.md

---
id: D-2026-11-11-podcastnotes-rule-11
scope: medium
medium: "PodcastNotes"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-11/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #11: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-12.md

---
id: D-2026-11-11-podcastnotes-rule-12
scope: medium
medium: "PodcastNotes"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-12/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #12: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-11-podcastnotes-rule-13.md

---
id: D-2026-11-11-podcastnotes-rule-13
scope: medium
medium: "PodcastNotes"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-11
source: drafts/podcastnotes-13/review-1.md#Q01
check:
  type: none
---

For PodcastNotes (audio episode notes), apply editorial rule #13: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to PodcastNotes readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-01.md

---
id: D-2026-11-12-docsguide-rule-01
scope: medium
medium: "DocsGuide"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-01/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #01: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-02.md

---
id: D-2026-11-12-docsguide-rule-02
scope: medium
medium: "DocsGuide"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-02/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #02: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-03.md

---
id: D-2026-11-12-docsguide-rule-03
scope: medium
medium: "DocsGuide"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-03/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #03: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-04.md

---
id: D-2026-11-12-docsguide-rule-04
scope: medium
medium: "DocsGuide"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-04/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #04: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-05.md

---
id: D-2026-11-12-docsguide-rule-05
scope: medium
medium: "DocsGuide"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-05/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #05: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-06.md

---
id: D-2026-11-12-docsguide-rule-06
scope: medium
medium: "DocsGuide"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-06/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #06: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-07.md

---
id: D-2026-11-12-docsguide-rule-07
scope: medium
medium: "DocsGuide"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-07/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #07: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-08.md

---
id: D-2026-11-12-docsguide-rule-08
scope: medium
medium: "DocsGuide"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-08/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #08: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-09.md

---
id: D-2026-11-12-docsguide-rule-09
scope: medium
medium: "DocsGuide"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-09/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #09: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-10.md

---
id: D-2026-11-12-docsguide-rule-10
scope: medium
medium: "DocsGuide"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-10/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #10: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-11.md

---
id: D-2026-11-12-docsguide-rule-11
scope: medium
medium: "DocsGuide"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-11/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #11: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-12.md

---
id: D-2026-11-12-docsguide-rule-12
scope: medium
medium: "DocsGuide"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-12/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #12: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-12-docsguide-rule-13.md

---
id: D-2026-11-12-docsguide-rule-13
scope: medium
medium: "DocsGuide"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-12
source: drafts/docsguide-13/review-1.md#Q01
check:
  type: none
---

For DocsGuide (reference documentation), apply editorial rule #13: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to DocsGuide readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-01.md

---
id: D-2026-11-13-conferencetalk-rule-01
scope: medium
medium: "ConferenceTalk"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-01/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #01: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-02.md

---
id: D-2026-11-13-conferencetalk-rule-02
scope: medium
medium: "ConferenceTalk"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-02/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #02: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-03.md

---
id: D-2026-11-13-conferencetalk-rule-03
scope: medium
medium: "ConferenceTalk"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-03/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #03: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-04.md

---
id: D-2026-11-13-conferencetalk-rule-04
scope: medium
medium: "ConferenceTalk"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-04/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #04: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-05.md

---
id: D-2026-11-13-conferencetalk-rule-05
scope: medium
medium: "ConferenceTalk"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-05/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #05: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-06.md

---
id: D-2026-11-13-conferencetalk-rule-06
scope: medium
medium: "ConferenceTalk"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-06/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #06: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-07.md

---
id: D-2026-11-13-conferencetalk-rule-07
scope: medium
medium: "ConferenceTalk"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-07/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #07: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-08.md

---
id: D-2026-11-13-conferencetalk-rule-08
scope: medium
medium: "ConferenceTalk"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-08/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #08: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-09.md

---
id: D-2026-11-13-conferencetalk-rule-09
scope: medium
medium: "ConferenceTalk"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-09/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #09: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-10.md

---
id: D-2026-11-13-conferencetalk-rule-10
scope: medium
medium: "ConferenceTalk"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-10/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #10: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-11.md

---
id: D-2026-11-13-conferencetalk-rule-11
scope: medium
medium: "ConferenceTalk"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-11/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #11: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-12.md

---
id: D-2026-11-13-conferencetalk-rule-12
scope: medium
medium: "ConferenceTalk"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-12/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #12: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-13-conferencetalk-rule-13.md

---
id: D-2026-11-13-conferencetalk-rule-13
scope: medium
medium: "ConferenceTalk"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-13
source: drafts/conferencetalk-13/review-1.md#Q01
check:
  type: none
---

For ConferenceTalk (slide speaker notes), apply editorial rule #13: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ConferenceTalk readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-01.md

---
id: D-2026-11-14-casestudy-rule-01
scope: medium
medium: "CaseStudy"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-01/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #01: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-02.md

---
id: D-2026-11-14-casestudy-rule-02
scope: medium
medium: "CaseStudy"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-02/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #02: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-03.md

---
id: D-2026-11-14-casestudy-rule-03
scope: medium
medium: "CaseStudy"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-03/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #03: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-04.md

---
id: D-2026-11-14-casestudy-rule-04
scope: medium
medium: "CaseStudy"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-04/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #04: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-05.md

---
id: D-2026-11-14-casestudy-rule-05
scope: medium
medium: "CaseStudy"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-05/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #05: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-06.md

---
id: D-2026-11-14-casestudy-rule-06
scope: medium
medium: "CaseStudy"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-06/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #06: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-07.md

---
id: D-2026-11-14-casestudy-rule-07
scope: medium
medium: "CaseStudy"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-07/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #07: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-08.md

---
id: D-2026-11-14-casestudy-rule-08
scope: medium
medium: "CaseStudy"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-08/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #08: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-09.md

---
id: D-2026-11-14-casestudy-rule-09
scope: medium
medium: "CaseStudy"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-09/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #09: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-10.md

---
id: D-2026-11-14-casestudy-rule-10
scope: medium
medium: "CaseStudy"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-10/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #10: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-11.md

---
id: D-2026-11-14-casestudy-rule-11
scope: medium
medium: "CaseStudy"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-11/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #11: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-12.md

---
id: D-2026-11-14-casestudy-rule-12
scope: medium
medium: "CaseStudy"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-12/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #12: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-14-casestudy-rule-13.md

---
id: D-2026-11-14-casestudy-rule-13
scope: medium
medium: "CaseStudy"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-14
source: drafts/casestudy-13/review-1.md#Q01
check:
  type: none
---

For CaseStudy (customer workflow study), apply editorial rule #13: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to CaseStudy readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-01.md

---
id: D-2026-11-15-changelogfeed-rule-01
scope: medium
medium: "ChangelogFeed"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-01/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #01: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-02.md

---
id: D-2026-11-15-changelogfeed-rule-02
scope: medium
medium: "ChangelogFeed"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-02/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #02: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-03.md

---
id: D-2026-11-15-changelogfeed-rule-03
scope: medium
medium: "ChangelogFeed"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-03/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #03: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-04.md

---
id: D-2026-11-15-changelogfeed-rule-04
scope: medium
medium: "ChangelogFeed"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-04/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #04: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-05.md

---
id: D-2026-11-15-changelogfeed-rule-05
scope: medium
medium: "ChangelogFeed"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-05/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #05: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-06.md

---
id: D-2026-11-15-changelogfeed-rule-06
scope: medium
medium: "ChangelogFeed"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-06/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #06: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-07.md

---
id: D-2026-11-15-changelogfeed-rule-07
scope: medium
medium: "ChangelogFeed"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-07/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #07: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-08.md

---
id: D-2026-11-15-changelogfeed-rule-08
scope: medium
medium: "ChangelogFeed"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-08/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #08: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-09.md

---
id: D-2026-11-15-changelogfeed-rule-09
scope: medium
medium: "ChangelogFeed"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-09/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #09: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-10.md

---
id: D-2026-11-15-changelogfeed-rule-10
scope: medium
medium: "ChangelogFeed"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-10/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #10: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-11.md

---
id: D-2026-11-15-changelogfeed-rule-11
scope: medium
medium: "ChangelogFeed"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-11/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #11: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-12.md

---
id: D-2026-11-15-changelogfeed-rule-12
scope: medium
medium: "ChangelogFeed"
draft: null
kind: phrasing
layer: voice
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-12/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #12: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.

## D-2026-11-15-changelogfeed-rule-13.md

---
id: D-2026-11-15-changelogfeed-rule-13
scope: medium
medium: "ChangelogFeed"
draft: null
kind: structure
layer: style
status: active
decided_by: SampleAuthor
decided_at: 2026-11-15
source: drafts/changelogfeed-13/review-1.md#Q01
check:
  type: none
---

For ChangelogFeed (syndicated release feed), apply editorial rule #13: maintain consistent formatting, audience pacing, citation hygiene, and domain terminology tailored specifically to ChangelogFeed readers without carrying these medium-specific conventions into unrelated channels or long-form archives.
