"""tools/seed_test_runs.py: fills a staging / development server with test production runs through the API, and never writes to a live server."""
import os
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "tools"))
import seed_test_runs as S  # noqa: E402
from factories import sql  # noqa: E402
from harness import Server  # noqa: E402


@pytest.fixture(scope="module")
def staging():
    with Server(env={"KELP_ERP_ENV": "staging"}) as srv:
        yield srv


def _signer(srv, monkeypatch):
    _c, info = srv.make_user(role="admin", isProductionManager=True, isQualityManager=True)
    monkeypatch.setenv("KELP_SEED_PASSWORD", info["password"])
    return info["email"]


def _run(srv, who, *extra):
    lines = []
    code = S.main(["--target", srv.url, "--email", who, "--seed", "7", "--yes"] + list(extra), out=lines.append)
    return code, "\n".join(lines)


def test_refuses_a_live_server(server, monkeypatch):
    who = _signer(server, monkeypatch)
    before = sql(server, "SELECT COUNT(*) FROM production_runs")[0][0]
    code, text = _run(server, who, "--finalized", "1")
    assert code == 2 and "REFUSED" in text
    assert sql(server, "SELECT COUNT(*) FROM production_runs")[0][0] == before


@pytest.mark.parametrize("path", ["/no-such-place", "/index.html?x="], ids=["not-found", "a-web-page"])
def test_a_wrong_address_gets_a_plain_message(staging, path):
    lines = []
    code = S.main(["--target", staging.url + path, "--email", "x@example.com", "--drafts", "1"], out=lines.append)
    text = "\n".join(lines)
    assert code == 2 and text.startswith("ERROR: ") and "Check --target" in text and "Nothing was created" in text


@pytest.mark.parametrize("target", ["http://127.0.0.1:1", "kelpworks.example", "http://localhost:abc"], ids=["nothing-listening", "no-scheme", "bad-port"])
def test_an_unreachable_address_gets_a_plain_message(target):
    lines = []
    assert S.main(["--target", target, "--email", "x@example.com", "--drafts", "1"], out=lines.append) == 2
    assert lines[0].startswith("ERROR: ") and "Check --target" in lines[1]


def test_a_wrong_password_gets_a_plain_message(staging, monkeypatch):
    who = _signer(staging, monkeypatch)
    monkeypatch.setenv("KELP_SEED_PASSWORD", "not-the-password")
    code, text = _run(staging, who, "--drafts", "1")
    assert code == 2 and "could not sign in" in text and "Nothing was created" in text


def test_dry_run_creates_nothing(staging, monkeypatch):
    who = _signer(staging, monkeypatch)
    before = sql(staging, "SELECT COUNT(*) FROM production_runs")[0][0]
    code, text = _run(staging, who, "--finalized", "2", "--dry-run")
    assert code == 0 and "Dry run" in text
    assert sql(staging, "SELECT COUNT(*) FROM production_runs")[0][0] == before


def test_without_an_application_rate_released_stops_at_reviewed(staging, monkeypatch):
    sql(staging, "UPDATE settings SET value=0 WHERE key='coa_application_rate_kg_ha'")
    who = _signer(staging, monkeypatch)
    code, text = _run(staging, who, "--released", "1")
    assert code == 0, text
    assert "will stop at reviewed" in text


def test_every_kind_of_run_is_created(staging, monkeypatch):
    sql(staging, "UPDATE settings SET value=1000 WHERE key='coa_application_rate_kg_ha'")
    who = _signer(staging, monkeypatch)
    before = {r[0] for r in sql(staging, "SELECT id FROM production_runs")}
    code, text = _run(staging, who, "--drafts", "1", "--finalized", "1", "--reviewed", "1", "--released", "1")
    assert code == 0, text
    rows = sql(staging, "SELECT id, status, release_state, notes FROM production_runs")
    new = [r for r in rows if r[0] not in before]
    assert len(new) == 4
    assert sum(1 for r in new if r[1] == "draft") == 1
    done = sorted(r[2] for r in new if r[1] == "completed")
    assert done == ["pending_release", "pending_review", "released"], done
    assert all(S.TAG in (r[3] or "") for r in new)
    released = [r[0] for r in new if r[2] == "released"][0]
    assert sql(staging, "SELECT COUNT(*) FROM fg_lots WHERE run_id=? AND status='on_hand'", (released,))[0][0] >= 1


def test_values_are_repeatable_with_a_seed():
    ref = {"skus": [{"code": "X", "name": "X", "active": True, "species": [], "tdsTarget": 2.0, "ksorbateTarget": 0.1, "nabenzoateTarget": 0}],
           "species": [{"code": "SL"}], "sites": [{"code": "JAM", "active": True}]}
    import datetime
    import random
    a = S.plan_run(random.Random(3), ref, datetime.date(2026, 11, 1), 2)
    b = S.plan_run(random.Random(3), ref, datetime.date(2026, 11, 1), 2)
    assert a == b
    assert a["harvestDate"] < a["runDate"] and a["receivedDate"] <= a["runDate"]
    dil = a["stages"]["dilution"]
    assert dil["nabenzoateAddedL"] == 0 and dil["ksorbateAddedL"] > 0         # a preservative the SKU does not use is 0
