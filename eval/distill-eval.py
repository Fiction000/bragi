"""Offline eval for T0: distil decision candidates from a writer's own edits at finish time.

Replays real finishes in date order. Each finish sees the ledger snapshot plus the candidates
earlier finishes produced, so recurrence (the same judgment in a second article) is exercised.
Data lives outside the repo (it is the writer's unpublished text); pass its folder as argv[1].
"""
import json, re, subprocess, sys, pathlib, concurrent.futures as cf

DATA = pathlib.Path(sys.argv[1])
MODEL = sys.argv[2] if len(sys.argv) > 2 else ""
OUT = DATA / f"run-{MODEL or 'default'}.json"

PROMPT = """あなたは書き手の編集エージェントです。書き手が記事を確定しました。下の「直し」は、エージェントが書いた下書き（before）を書き手が自分で直した結果（after）です。

仕事: この直しから、**次の記事でもエージェントが守るべき書き手の判断**を0〜3件だけ取り出してください。

取り出すもの:
- 別の記事にもそのまま効く、言い回し・構成・事実の扱い・表記の方針。
- 1つの直しだけからでも、方針がはっきり読み取れるなら取り出してよい。

取り出さないもの:
- 書き手が自分の体験や意見、新しい情報を書き足しただけのもの（それは内容で、方針ではない）。
- この記事の題材にしか当てはまらない事実の修正。
- 誤字、改行、細かい語尾の揺れのように、方針として言えないもの。
- 既にある判断・候補と同じもの。その場合は新しく作らず recurrence に、その id と根拠の直しを入れる。

迷ったら出さないでください。0件は正しい答えです。

書き方:
- rule は、次の下書きを書くエージェントへの指示として、1〜2文の日本語で書く。「〜する」「〜しない」で終える。
- scope は global（どの媒体でも）、medium（この媒体だけ）、draft（この記事だけ）のどれか。draft になるものは原則出さない。
- evidence には、根拠にした直しの id を全部入れる。

既にある判断・候補:
{ledger}

この記事: {slug}（媒体: {medium}）
直し:
{pairs}

JSON だけを返してください。形:
{{"candidates":[{{"scope":"global|medium","kind":"phrasing|structure|fact|notation","rule":"…","why":"…","evidence":["E00"]}}],"recurrence":[{{"id":"P-…またはD-…","evidence":["E00"]}}]}}"""


def date_of(slug):
    m = re.search(r"(\d{8})", slug)
    return m.group(1) if m else "0"


def fmt_pairs(ps):
    return "\n\n".join(f"[{p['id']}]\nbefore: {p['before'] or '（なし）'}\nafter: {p['after'] or '（削除）'}" for p in ps)


def fmt_ledger(items):
    return "\n".join(f"- {x['id']}（{x['status']}・{x['scope']}・{x.get('medium') or '-'}）{x['body'][:160]}" for x in items)


def ask(prompt):
    # Isolated call: no settings, MCP, skills or tools, so the eval measures the prompt and nothing else.
    r = subprocess.run(["claude", "-p", *(["--model", MODEL] if MODEL else []), "--output-format", "json", "--max-turns", "1", "--tools", "",
                        "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands",
                        "--system-prompt", "Return only the JSON the user asks for."],
                       input=prompt, capture_output=True, text=True, timeout=600, cwd="/tmp")
    if r.returncode:
        raise RuntimeError(r.stderr[-500:] or r.stdout[-500:])
    text = json.loads(r.stdout)["result"]
    m = re.search(r"\{[\s\S]*\}", text)
    return json.loads(m.group(0))


def main():
    pairs = json.loads((DATA / "edit-pairs.json").read_text())
    ledger = json.loads((DATA / "ledger-snapshot.json").read_text())
    by = {}
    for p in pairs:
        by.setdefault(p["slug"], []).append(p)
    order = sorted(by, key=date_of)
    produced, log = [], []
    for slug in order:
        ps = by[slug]
        prompt = PROMPT.format(ledger=fmt_ledger(ledger + produced), slug=slug, medium=ps[0]["medium"], pairs=fmt_pairs(ps))
        out = ask(prompt)
        for i, c in enumerate(out.get("candidates", [])):
            c["id"] = f"P-eval-{slug}-{i}"
            c["medium"] = ps[0]["medium"] if c.get("scope") == "medium" else None
            c["status"] = "pending"
            c["body"] = c["rule"]
            produced.append(c)
        log.append({"slug": slug, "pairs": len(ps), "out": out})
        print(slug, len(out.get("candidates", [])), "new,", len(out.get("recurrence", [])), "recurrence", flush=True)
    OUT.write_text(json.dumps({"model": MODEL, "finishes": log, "candidates": produced}, ensure_ascii=False, indent=1))
    print("wrote", OUT)


if __name__ == "__main__":
    main()
