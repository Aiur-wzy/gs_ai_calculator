"""Two separate user decisions. Neither authorizes a document write or an installation."""
import json
import time

from genshin_app.equipment.files import fingerprint
from genshin_app.publication_usage import prepare_publication_usage
from .domain_state import workspace, stage, projected
from .jobs import input_bytes
from .protocol import WorkerError

LIFETIME = 30 * 60


def publication(jobs, owner, request, *, queue=False):
    # A decision is valid only in the named task, purpose and selected entities.
    if queue and not request.get("scope"):
        raise WorkerError("task_scope_required", "请为本次任务设置稳定的 scope。新任务使用新名称。")
    now = int(time.time())
    value = prepare_publication_usage(jobs.database, request, task_id=owner)
    with jobs.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        rows = db.execute("""SELECT ticket,question,answer FROM user_decisions
            WHERE owner=? AND kind='publication' AND answer IS NOT NULL ORDER BY rowid""", (owner,))
        answered = {}
        for ticket, raw, answer in rows:
            previous = json.loads(raw)
            if (previous["purpose"], previous["scope"]) != (value["purpose"], value["scope"]):
                continue
            for key, identity in previous["subjects"].items():
                answered[key] = (identity, answer, ticket)
        subjects = {}
        for row in value["entities"]:
            if not row["requires_usage_confirmation"]:
                continue
            key, identity = row["usage_key"], fingerprint(row)
            prior = answered.get(key)
            if prior and prior[0] == identity:
                row["response"] = {"status": "decided", "answer": prior[1], "ticket": prior[2],
                                   "verified_by_app": True}
            else:
                subjects[key] = identity
        from genshin_app.publication_usage import publication_question
        value["question"] = publication_question(value)
        if not value["question"]:
            value["decision_source"] = "plugin_owner_or_not_required"
            return value
        if not queue:
            return value
        question = {"kind": "publication", "session": owner, "scope": value["scope"],
                    "purpose": value["purpose"], "subjects": subjects, "text": value["question"]["question"]}
        old = db.execute("""SELECT ticket,question FROM user_decisions WHERE owner=? AND kind='publication'
                            AND expires>? AND answer IS NULL""", (owner, now)).fetchall()
        ticket = next((t for t, raw in old if json.loads(raw) == question), None)
        if ticket is None:
            from uuid import uuid4
            ticket = uuid4().hex
            db.execute("INSERT INTO user_decisions VALUES(?,?,?,?,?,NULL,NULL,?,?)",
                       (ticket,owner,"publication",json.dumps(request),json.dumps(question),now,now+LIFETIME))
        return {**value, "ticket": ticket, "state": "awaiting_user",
                "next": "请用户在原神拉表的方案审核页确认资料。确认后以相同 scope 再查 publication。拒绝的条目不可采用。"}


def corrections(db):
    for row in db.execute("""SELECT d.owner,d.revision,d.questions FROM domain_revisions d
        JOIN candidates c ON d.owner=c.owner AND d.revision=c.revision AND d.sha=c.sha WHERE d.questions!='[]'"""):
        for item in json.loads(row["questions"]):
            question = item["question"]
            text = question["question"] + "\n" + question["detail"]
            yield {"kind": "correction", "session": row["owner"], "revision": row["revision"],
                   "ticket": fingerprint([row["owner"],row["revision"],item]), "text": text, "item": item}


def pending(jobs):
    with jobs.connection() as db:
        drafts = list(corrections(db))
        notices = [{**json.loads(raw), "ticket": ticket} for ticket, raw in db.execute(
            "SELECT ticket,question FROM user_decisions WHERE answer IS NULL AND expires>? ORDER BY created",
            (int(time.time()),))]
    return [{key: item[key] for key in ("ticket","kind","session","text","revision","scope") if key in item}
            for item in notices + drafts]


def decide(jobs, ticket, answer):
    if answer not in ("approved", "declined"):
        raise ValueError("decision")
    now = int(time.time())
    with jobs.connection() as db:
        row = db.execute("SELECT * FROM user_decisions WHERE ticket=?", (ticket,)).fetchone()
        card = None if row else next((item for item in corrections(db) if item["ticket"] == ticket), None)
    if row and row["answer"]:
        if row["answer"] != answer:
            raise WorkerError("decision_conflict", "这项决定已有不同答复。")
        return json.loads(row["receipt"])
    if row and row["kind"] == "publication" and row["expires"] > now:
        value = publication(jobs,row["owner"],json.loads(row["request"]))
        wanted = json.loads(row["question"])
        subjects = {r["usage_key"]: fingerprint(r) for r in value["entities"]
                    if r["response"]["status"] == "ask_user"}
        if value["question"] and subjects == wanted["subjects"] and value["question"]["question"] == wanted["text"]:
            receipt = {"ticket":ticket,"answer":answer,"authority":"usage_notice_only"}
            with jobs.connection() as db:
                db.execute("BEGIN IMMEDIATE")
                # Two overlapping notices must not silently contradict one another.
                for raw, in db.execute("SELECT question FROM user_decisions WHERE owner=? AND kind='publication' AND answer IS NOT NULL",
                                       (row["owner"],)):
                    old = json.loads(raw)
                    if (old["purpose"],old["scope"]) == (wanted["purpose"],wanted["scope"]) and any(
                            old["subjects"].get(k)==v for k,v in subjects.items()):
                        raise WorkerError("decision_stale","已有答复，请重新查询剩余条目。")
                changed = db.execute("UPDATE user_decisions SET answer=?,receipt=? WHERE ticket=? AND answer IS NULL AND expires>?",
                                     (answer,json.dumps(receipt),ticket,int(time.time()))).rowcount
                if changed:
                    for other, raw in db.execute("SELECT ticket,question FROM user_decisions WHERE owner=? AND kind='publication' AND answer IS NULL", (row["owner"],)).fetchall():
                        candidate = json.loads(raw)
                        if (candidate["purpose"],candidate["scope"]) == (wanted["purpose"],wanted["scope"]) and subjects.keys() & candidate["subjects"].keys():
                            db.execute("UPDATE user_decisions SET expires=0 WHERE ticket=?", (other,))
                    return receipt
    if card:
        from genshin_app.agent_chat.native_dsh_domain_approvals import decide_approval
        owner, revision = card["session"], card["revision"]
        request = {k:card["item"][k] for k in ("question_id","expected_candidate_revision","expected_stage_revision")}
        request["decision"] = "approve" if answer=="approved" else "reject"
        with workspace(jobs,owner,revision,required=True) as session:
            result = decide_approval(session, request)
            staged, raw = stage(session), input_bytes(projected(session))
        def record(db, receipt):
            db.execute("INSERT INTO user_decisions VALUES(?,?,?,?,?,?,?,?,?)",
                       (ticket,owner,"correction",json.dumps(request),json.dumps(card),answer,json.dumps(receipt),now,now))
        return jobs._commit(owner,"owner-"+ticket,revision,fingerprint(request),lambda *_:raw,staged=staged,decision=record,
                            extra={"ticket":ticket,"answer":answer,"authority":"task_correction_only",
                                   "decision_receipt":result["decision_receipt"]})
    raise WorkerError("decision_stale", "问题已变化或已过期。请刷新并让助手核对当前资料。")
