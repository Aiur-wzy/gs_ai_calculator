"""Workspace-local saved inputs. Named copies survive automatic retention and older workers."""
import hashlib
import json
import unicodedata

from .documents import Documents


def initialize(db):
    # The old editor writes the five auto columns positionally and trims by
    # revision. Leave that table intact. Never reuse a deleted head number.
    db.execute("""CREATE TABLE IF NOT EXISTS editor_kept(
        owner TEXT, revision INTEGER, created INTEGER, content BLOB, sha TEXT, label TEXT,
        PRIMARY KEY(owner, revision))""")


def entries(db, owner):
    # No large payload in a list operation. A named auto revision appears once.
    return [dict(row, history_version=1) for row in db.execute("""
        SELECT revision,created,sha,label,length(content) AS bytes FROM editor_kept WHERE owner=?
        UNION ALL
        SELECT revision,created,sha,'',length(content) FROM editor_drafts d WHERE owner=?
        AND NOT EXISTS (SELECT 1 FROM editor_kept k WHERE k.owner=d.owner AND k.revision=d.revision)
        ORDER BY revision DESC""", (owner,owner))]


def read(db, owner, revision):
    if revision is not None and (type(revision) is not int or not 0 < revision < 2**53):
        raise ValueError("revision")
    return db.execute("""SELECT revision,created,content,sha,label FROM editor_kept
        WHERE owner=? AND revision=? UNION ALL
        SELECT revision,created,content,sha,'' FROM editor_drafts WHERE owner=?
        AND (? IS NULL OR revision=?) AND NOT EXISTS
        (SELECT 1 FROM editor_kept WHERE owner=? AND revision=?)
        ORDER BY revision DESC LIMIT 1""", (owner,revision,owner,revision,revision,owner,revision)).fetchone()


def checked(row):
    return row is not None and hashlib.sha256(row["content"]).hexdigest() == row["sha"]


def selected(db, owner, ref):
    if not isinstance(ref,dict) or set(ref) != {"revision","sha","label"} or ref["revision"] is None:
        raise ValueError("checkpoint reference")
    row = read(db,owner,ref["revision"])
    if row and row["sha"] == ref["sha"] and row["label"] == ref["label"]:
        return row
    return None


def describe(row):
    data = json.loads(row["content"])
    # Short labels and counts are enough to identify a plan. Never return the
    # full input in a preview, even for a large imported document.
    details = []
    for part, title in (("board","白板"),("plan","方案"),("template","模板")):
        obj = data.get(part)
        if not isinstance(obj,dict):
            continue
        name = obj.get("name") or obj.get("title") or obj.get("label")
        if isinstance(name,str) and name.strip():
            details.append(title+" · "+name[:96])
        for key, unit in (("characters","位角色"),("actions","个动作"),("hits","次命中")):
            if isinstance(obj.get(key),list):
                details.append(f"{title} · {len(obj[key])} {unit}")
    return data, dict(revision=row["revision"], label=row["label"], bytes=len(row["content"]), details=details,
                      parts=[name for name in ("board","plan","template","equipment") if data.get(name)],
                      page=data.get("page") if isinstance(data.get("page"),str) else None)


def manage(editor, action, ref, value=None):
    from .editor import ok, problem
    owner = editor.owner
    stale = problem("checkpoint_changed","这份恢复点已变更或不再保留。请重新打开列表核对。")
    corrupt = problem("draft_corrupt","保存的内容未通过核对。请先保留其他副本。")
    with editor.jobs.connection() as db:
        db.execute("BEGIN IMMEDIATE" if action in ("label","remove") else "BEGIN")
        row = selected(db,owner,ref)
        if row is None:
            return stale
        if not checked(row):
            return corrupt
        revision = row["revision"]
        if action == "preview":
            draft, info = describe(row)
            if value is not None:
                other = selected(db,owner,value)
                if other is None:
                    return stale
                if not checked(other):
                    return corrupt
                before, info["from"] = describe(other)
                info["changes"] = Documents._differences(before,draft)
            return ok(info)
        if action == "label":
            label = value.strip() if isinstance(value,str) else ""
            if not 1 <= len(label) <= 60 or any(unicodedata.category(ch).startswith("C") for ch in label):
                return problem("invalid_checkpoint_name","名称请用 1 到 60 个可见字符。")
            db.execute("""INSERT INTO editor_kept VALUES(?,?,?,?,?,?)
                ON CONFLICT(owner,revision) DO UPDATE SET label=excluded.label""",
                (owner,revision,row["created"],row["content"],row["sha"],label))
        elif action == "remove":
            head = db.execute("SELECT max(revision) FROM editor_drafts WHERE owner=?", (owner,)).fetchone()[0]
            if revision == head:
                return problem("current_checkpoint","当前输入需要保留。请先保存另一份输入，再删除这份。")
            for table in ("editor_kept","editor_drafts"):
                db.execute(f"DELETE FROM {table} WHERE owner=? AND revision=?", (owner,revision))
        elif action == "restore":
            head = db.execute("SELECT max(revision) FROM editor_drafts WHERE owner=?", (owner,)).fetchone()[0]
            if type(value) is not int or value != head:
                return problem("draft_changed","当前输入已被其他窗口修改。请先另存，再核对两个版本。")
            return ok(dict(revision=revision,draft=json.loads(row["content"])))
        else:
            raise ValueError("unknown history request")
        return ok(entries(db,owner))
