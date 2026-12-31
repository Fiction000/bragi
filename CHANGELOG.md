# Changelog

## 0.2.6

[Changes since 0.2.5](https://github.com/Fiction000/bragi/pull/207)

- Set `mediumAliases` in your Bragi configuration to match different names for the same channel in context, editor briefs, and `bragi learn`. Bragi keeps the original names in Markdown. It warns and ignores the mapping if names are empty or ambiguous.
- Run `bragi context --medium blog` before you have a draft. Add `--register r2-builder` to this command or to `bragi context <draft>` to filter rules and Golden Examples by writing purpose. The MCP tool `get_context` accepts the same `register` filter.
- Filtered context includes unrestricted entries and matches for the selected register. Matching examples appear first. Without a filter, Bragi labels register restrictions and keeps all applicable rules.
- Decisions, proposals, and examples can specify one or more [registers](docs/reference.md#core-editorial-tools). Both MCP proposal tools (`propose_decision` and `propose_decision_v2`) accept `register`. Bragi preserves it when you adopt a proposal and distinguishes otherwise identical proposals and examples for different registers.
- The editor and `bragi learn` carry register restrictions through suggestions and examples. Updated agent instructions ask agents to limit tone changes to the relevant register or keep only an example when the purpose is unclear.
