"""In-process diagnostic dispatch against isolated, query-only candidate storage."""
from __future__ import annotations

import sqlite3
from contextlib import contextmanager, nullcontext
from copy import deepcopy
from types import SimpleNamespace
from uuid import uuid4

import pytest

from genshin_app.dsh_plugin_worker import (
    domain_state,
    objective_draft,
    objective_trials,
    service,
)
from genshin_app.dsh_plugin_worker.jobs import Jobs, digest, input_bytes
from genshin_app.dsh_plugin_worker.protocol import HELLO_LIMIT, VERSION
from genshin_app.equipment.files import json_bytes, native_input
from tests.test_energy_trials import plan as two_q

DRAFT = "objective_draft"
TRIALS = "objective_trials"
OWNER = "test-room"


class ReadOnlyJobs:
    """Use the real Jobs reader. Only the fixture controls the separate writer."""

    candidate = Jobs.candidate

    def __init__(self, database, root, *, immutable_database):
        self.database, self.root = database, root
        uri = f"file:{uuid4().hex}?mode=memory&cache=shared"
        self.writer = sqlite3.connect(uri, uri=True, isolation_level=None)
        self.writer.executescript("""
            CREATE TABLE candidates (owner PRIMARY KEY, revision, sha, input);
            CREATE TABLE candidate_history (owner, revision, sha, input, PRIMARY KEY(owner,revision));
        """)
        self.reader = sqlite3.connect(uri, uri=True)
        self.reader.row_factory = sqlite3.Row
        self.reader.execute("PRAGMA query_only=ON")
        self.in_scope = False
        self.checkpoint = None
        self.workspaces = []

    def close(self):
        self.reader.close()
        self.writer.close()

    def connection(self):
        return nullcontext(self.reader)

    def put(self, plan, *, rev=3, owner=OWNER, prior=False, sha=None):
        raw = plan if isinstance(plan, bytes) else input_bytes(plan)
        sha = sha or digest(raw)
        statement = ("INSERT OR REPLACE INTO candidate_history VALUES (?,?,?,?)" if prior else
                     "INSERT OR REPLACE INTO candidates VALUES (?,?,?,?)")
        self.writer.execute(statement, (owner, rev, sha, raw))
        return {"revision": rev, "input_sha256": sha}

    @contextmanager
    def database_read_scope(self):
        assert not self.in_scope
        self.in_scope = True
        try:
            yield
        finally:
            self.in_scope = False

    @contextmanager
    def workspace(self, jobs, owner, revision):
        assert jobs is self and self.in_scope
        self.workspaces.append((owner, revision))
        yield self.checkpoint

    def matching_run(self, *args):
        pytest.fail("Current inputs must not be redirected to a previous run")


def _dispatch(worker, method, params, scope=None):
    return worker.dispatch({"protocol": VERSION, "request_id": "test", "method": method,
                            "params": params, "scope_id": scope})


@pytest.fixture
def route(monkeypatch, tmp_path):
    # No worker process, job executor, writable candidate connection or app session.
    monkeypatch.setattr(service, "Jobs", ReadOnlyJobs)
    monkeypatch.setattr(service, "Documents", lambda jobs: None)
    catalog = tmp_path / "catalog.db"
    catalog.touch()
    worker = service.Worker(catalog, tmp_path)
    jobs = worker.jobs
    monkeypatch.setattr(domain_state, "workspace", jobs.workspace)
    hello = _dispatch(worker, "runtime.hello", {})["data"]
    scope = _dispatch(worker, "domain.bind", {"session_id": OWNER})["data"]["scope_id"]

    def invoke(query, *, binding=scope):
        original = deepcopy(query)
        reply = _dispatch(worker, "candidate.inspect", {"action": "diagnostics", "request": query}, binding)
        assert query == original and jobs.reader.total_changes == 0 and not jobs.in_scope
        return reply

    try:
        yield SimpleNamespace(hello=hello, worker=worker, jobs=jobs, call=invoke, catalog=catalog)
    finally:
        worker.close()


def test_advertised_only_with_candidate_inspection_and_active_database(route, tmp_path):
    features = {f"candidate.inspect.{name}.v1" for name in (DRAFT, TRIALS)}
    assert features.issubset(route.hello["features"])
    assert len(json_bytes(route.hello)) < HELLO_LIMIT
    history = service.Worker(None, tmp_path)
    try:
        hello = _dispatch(history, "runtime.hello", {})["data"]
        assert "candidate.inspect" not in hello["methods"]
        assert not features.intersection(hello["features"])
        scope = _dispatch(history, "domain.bind", {"session_id": OWNER})["data"]["scope_id"]
        error = _dispatch(history, "candidate.inspect", {"action": "diagnostics", "request": {"view": TRIALS}}, scope)
        assert error["error"]["code"] == "database_required"
    finally:
        history.close()


def test_draft_routes_to_real_whiteboard_and_never_enters_a_session(route):
    board = {"kind": "genshin-whiteboard", "duration": 10, "actions": [
        {"id": "untrusted", "start": 7.5, "action_type_id": "action.elemental_skill"}]}
    head = route.jobs.put(board)
    out = route.call({"view": DRAFT, "fps": 60, "window": 8, **head})["data"]
    assert out["writes"] is False and out["source"] == "current_input_trial" and "run_id" not in out
    assert {k: out[k] for k in head} == head and out["result"]["code"] == 0
    observed = out["result"]["data"]
    assert observed["view"] == DRAFT and observed["scope"] == "declared_only"
    assert observed["acceptance_effect"] == "none" and observed["timing"]["remaining_from_start"] == .5
    assert route.call({"view": TRIALS})["error"]["code"] == "native_plan_required"
    assert route.jobs.candidate(OWNER) == {"plan": board, **head} and not route.jobs.workspaces


@pytest.mark.parametrize("case", ["adjacent", "wrong_owner", "different_plan", "old", "bad_hash", "board", "broken", "list"])
def test_income_changes_only_from_adjacent_verified_revision_of_same_plan(route, case):
    current = two_q()
    route.jobs.put(current)
    earlier = deepcopy(current)
    earlier["rotation_model"]["events"][0]["amounts"]["a"] = 5
    if case == "different_plan":
        earlier["plan_id"] = "other"
    if case == "board":
        earlier["kind"] = "genshin-whiteboard"
    old = b"{" if case == "broken" else b"[]" if case == "list" else earlier
    route.jobs.put(old, prior=True, rev=1 if case == "old" else 2,
                   owner="another" if case == "wrong_owner" else OWNER, sha="1" * 64 if case == "bad_hash" else None)
    reply = route.call({"view": DRAFT})["data"]["result"]["data"]
    assert bool(reply["energy"].get("income_changed")) == (case == "adjacent")
    assert route.jobs.workspaces == []


@pytest.mark.parametrize("with_session", [False, True])
def test_trial_forwards_only_current_scoped_inputs_and_verified_energy_intent(route, monkeypatch, with_session):
    plan = native_input(two_q())
    head = route.jobs.put(plan)
    route.jobs.put(native_input(two_q()), owner="another")
    if with_session:
        route.jobs.checkpoint = SimpleNamespace(candidate=deepcopy(plan), stage_state={"energy_intent": "multi_round_legal"})
    seen = []

    def compare(current, path, **kwargs):
        assert route.jobs.in_scope and path == route.catalog and current == plan
        seen.append(kwargs)
        return {"status": "skipped", "acceptance_effect": "unexpected", "view": "ignored"}

    monkeypatch.setattr(objective_trials, "suggest_trials", compare)
    query = {"view": TRIALS, **head, **({"limit": 4, "window": 9, "actor": "a"} if with_session else {})}
    response = route.call(query)
    assert response["ok"], response
    out = response["data"]
    assert out == {**head, "source": "current_input_trial", "writes": False, "result": {"code": 0, "data": {
        "status": "skipped", "view": TRIALS, "acceptance_effect": "none"}}}
    assert seen == [{"actor": query.get("actor"), "limit": query.get("limit", 3), "window": query.get("window"),
                     "energy_intent": "multi_round_legal" if with_session else None}]
    assert route.jobs.workspaces == [(OWNER, 3)]
    assert route.jobs.candidate(OWNER) == {**head, "plan": plan}


def test_legacy_without_reference_returns_an_optional_skip_not_a_run(route):
    route.jobs.put(native_input(two_q()))
    out = route.call({"view": TRIALS})["data"]
    data = out["result"]["data"]
    assert out["writes"] is False and data["best"] is None and data["candidate_effect"] == "none"
    assert data["status"] in ("skipped", "inconclusive")


@pytest.mark.parametrize("view", [DRAFT, TRIALS])
def test_empty_stale_unbound_and_changed_database_never_start_inspection(route, view):
    empty = {"view": view}
    assert route.call(empty)["error"]["code"] == "candidate_empty"
    head = route.jobs.put(two_q())
    assert route.call(empty, binding="elsewhere")["error"]["code"] == "scope_required"
    assert route.call({**empty, "run_id": "history"})["error"]["code"] == "invalid_diagnostic_query"
    for stale in ({"revision": 2}, {"input_sha256": "0" * 64}):
        assert route.call({**empty, **head, **stale})["error"]["code"] == "candidate_changed"
    route.jobs.put(two_q(), sha=head["input_sha256"])
    assert route.call({**empty, **head})["error"]["code"] == "candidate_changed"
    route.catalog.write_bytes(b"changed after handshake")
    assert route.call(empty)["error"]["code"] == "database_changed"
    assert not route.jobs.workspaces


@pytest.mark.parametrize(("view", "invalid"), [
    (DRAFT, {"window": True}), (TRIALS, {"window": -1}), (DRAFT, {"window": float("inf")}),
    (TRIALS, {"window": 86401}), (DRAFT, {"window": 0}), (DRAFT, {"fps": False}),
    (DRAFT, {"fps": 1001}), (DRAFT, {"fps": None}), (DRAFT, {"fps": "60"}),
    (DRAFT, {"actor": "a"}), (DRAFT, {"limit": 1}), (DRAFT, {"previous": {}}),
    (TRIALS, {"fps": 30}), (TRIALS, {"actor": ""}), (TRIALS, {"actor": ["a"]}),
    (TRIALS, {"limit": 0}), (TRIALS, {"limit": 5}), (TRIALS, {"limit": True}),
    (TRIALS, {"limit": 1.5}), (TRIALS, {"revision": True}), (DRAFT, {"revision": 0}),
    (TRIALS, {"operations": []}), (TRIALS, {"energy_intent": "single_window_legal"}),
    (TRIALS, {"include_baseline": False}), (TRIALS, {"run_id": None}),
])
def test_strict_view_specific_fields_before_workspace(route, view, invalid):
    route.jobs.put(two_q())
    error = route.call({"view": view, **invalid})["error"]
    assert error["code"] in ("invalid_request", "invalid_diagnostic_query")
    assert not route.jobs.workspaces


def test_existing_checkpoint_cannot_lend_energy_intent_to_another_input(route, monkeypatch):
    route.jobs.put(native_input(two_q()))
    route.jobs.checkpoint = SimpleNamespace(candidate=native_input(two_q()), stage_state={"energy_intent": "sustainable_loop"})
    monkeypatch.setattr(objective_trials, "suggest_trials", lambda *a, **kw: pytest.fail("borrowed another checkpoint"))
    assert route.call({"view": TRIALS})["error"]["code"] == "checkpoint_changed"


def test_database_generation_changed_during_a_read_discards_the_trial(route, monkeypatch):
    route.jobs.put(native_input(two_q()))

    def finish_on_previous_generation(*args, **kwargs):
        route.catalog.write_bytes(b"new snapshot")
        return {"best": {"id": "previous-generation"}}

    monkeypatch.setattr(objective_trials, "suggest_trials", finish_on_previous_generation)
    result = route.call({"view": TRIALS})
    assert result["error"]["code"] == "database_changed" and result["error"]["retry"] == "rebind"
    assert "data" not in result


@pytest.mark.parametrize("view", [DRAFT, TRIALS])
@pytest.mark.parametrize("change", ["new_revision_same_input", "changed_sha", "changed_blob", "deleted"])
def test_late_response_discarded_even_if_other_owner_has_same_revision(route, monkeypatch, view, change):
    plan = native_input(two_q())
    head = route.jobs.put(plan)
    route.jobs.put(plan, owner="another")

    def replace(*args, **kwargs):
        if change == "deleted":
            route.jobs.writer.execute("DELETE FROM candidates WHERE owner=?", (OWNER,))
        elif change == "new_revision_same_input":
            route.jobs.put(plan, rev=4)
        else:
            route.jobs.put(native_input(two_q()), sha=head["input_sha256"] if change == "changed_blob" else None)
        return {"best": {"id": "late-result"}}

    monkeypatch.setattr(objective_trials, "suggest_trials", replace)
    monkeypatch.setattr(objective_draft, "inspect_objective_draft", replace)
    reply = route.call({"view": view, **head})
    assert reply["error"]["code"] == "candidate_changed" and "data" not in reply
