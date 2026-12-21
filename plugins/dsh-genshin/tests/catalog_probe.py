"""Build local round-trip cases for assistant-probe.cjs from one accepted snapshot."""
import json
import sys
from pathlib import Path

from genshin_db import queries
from genshin_db.context_query import SECTIONS, query_context
from genshin_db.equipment_queries import equipment_read_session


def cases(path):
    with equipment_read_session(path):
        for family, kind, selector in [
            ("characters", "character", {"levels": [10, 13]}),
            ("weapons", "weapon", {"refinement": 1}),
            ("artifact_sets", "artifact_set", {}),
        ]:
            query = getattr(queries, "list_" + family)
            page = 1
            seen = set()
            while True:
                options = {} if kind == "character" else {"catalog_scope": "all"}
                rows = query(path, "release", page=page, page_size=30, **options)
                for row in rows["items"]:
                    assert row["id"] not in seen
                    seen.add(row["id"])
                    item = {"id": row["id"], "sections": list(SECTIONS[kind]), **selector}
                    request = {family: [item]}
                    raw = query_context(path, request)
                    yield {"request": request, "raw": raw}
                if len(seen) >= rows["total"]:
                    break
                assert rows["items"]
                page += 1


if __name__ == "__main__":
    with Path(sys.argv[2]).open("x", encoding="utf8") as output:
        for case in cases(Path(sys.argv[1]).resolve(strict=True)):
            print(json.dumps(case, ensure_ascii=False, allow_nan=False), file=output)
