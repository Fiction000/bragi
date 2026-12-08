/** Models sometimes wrap JSON in a Markdown fence despite the instruction; the review and edit parsers want bare JSON. */
export const unfence = text => { const m = text.trim().match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/); return m ? m[1] : text; };
