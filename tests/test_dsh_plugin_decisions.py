"""Approval edges for the official desktop adapter. No model or user profile."""
import pytest

from genshin_app.dsh_plugin_worker import decisions, domain_state
from genshin_app.dsh_plugin_worker.jobs import Jobs, input_bytes
from genshin_app.dsh_plugin_worker.protocol import WorkerError
from tests.test_native_dsh_domain_approvals import prepare
from tests.test_provisional_authority import staged as staged
from genshin_app.publication_usage import publication_question


@pytest.mark.parametrize("answer", ["approved","declined"])
def test_exact_correction_survives_restart_and_lost_reply(staged, tmp_path, monkeypatch, answer):
    prepare(staged,monkeypatch)
    root = tmp_path / "plugin"
    jobs = Jobs(staged.db_path,root)
    try:
        jobs._commit("s","start",0,"first",lambda *_:input_bytes(domain_state.projected(staged)),
                     staged=domain_state.stage(staged))
        [card] = decisions.pending(jobs)
        assert '740.0' in card["text"] and '741.0' in card["text"]
        receipt = decisions.decide(jobs,card["ticket"],answer)
        assert receipt["authority"] == "task_correction_only"
        assert receipt["revision"] == 2 and not decisions.pending(jobs)
    finally:
        jobs.close()
    jobs = Jobs(staged.db_path,root)
    try:
        assert decisions.decide(jobs,card["ticket"],answer) == receipt
        with pytest.raises(WorkerError):
            decisions.decide(jobs,card["ticket"],"approved" if answer=="declined" else "declined")
        with domain_state.workspace(jobs,"s",2,required=True) as restored:
            approval = restored.candidate["provisional_entities"][0]["approval"]
            if answer == "approved":
                assert approval["status"] == "user_confirmed"
                assert approval["answer_receipt"] == receipt["decision_receipt"]
            else:
                assert approval is None
    finally:
        jobs.close()


def test_publication_scoped_separate_and_rechecks_before_answer(tmp_path,monkeypatch):
    database=tmp_path/"test.db"
    database.touch()
    jobs=Jobs(database,tmp_path/"work")
    states={"a":"unknown","b":"unreleased"}
    def prepare_usage(db,req,*,task_id):
        value={"task_id":task_id,"scope":req["scope"],"purpose":req["purpose"],
               "question_prompt":{"prefix":"采用","suffix":"？"},
               "entities":[{"usage_key":k,"question_label":k,"requires_usage_confirmation":True,
                            "entity_status":states[k],"response":{"status":"ask_user"}} for k in req["entities"]]}
        return {**value,"question":publication_question(value)}
    monkeypatch.setattr(decisions,"prepare_publication_usage",prepare_usage)
    def ask(*entities,owner="one",scope="task",purpose="calculation"):
        return decisions.publication(jobs,owner,dict(scope=scope,purpose=purpose,entities=entities),queue=True)
    try:
        first=ask("a")["ticket"]
        assert first==ask("a")["ticket"]
        states["a"]="conflicting"
        with pytest.raises(WorkerError):
            decisions.decide(jobs,first,"approved")
        ticket=ask("a")["ticket"]
        assert decisions.decide(jobs,ticket,"declined")["authority"]=="usage_notice_only"
        assert ask("a")["entities"][0]["response"]["answer"]=="declined"
        assert ask("a")["question"] is None
        assert ask("a","b")["question"]["question"]=="采用b？"
        assert ask("a",owner="two")["question"] and ask("a",scope="other")["question"]
        assert ask("a",purpose="answer")["question"]
    finally:
        jobs.close()
