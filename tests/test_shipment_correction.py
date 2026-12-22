"""Correcting a shipment after it was created: units or lots added or taken off, and the ship date.

Finished-goods stock follows at once, the change is recorded (who, when, why, from -> to) and in the audit chain, and the Ending Balance Report counts the units from the SHIP DATE,
whenever the shipment or its correction was entered.
"""
import json

import pytest

from factories import finalize_run, finished_run, harvest_totes, lots_of, sql
from harness import Server

REPORT = "/api/reports/ending-balance"


@pytest.fixture(scope="module")
def srv():
    with Server() as s:
        yield s


@pytest.fixture(scope="module")
def who(srv):
    pm, pm_info = srv.make_user(role="user", isProductionManager=True)
    plain, _ = srv.make_user(role="user")
    admin = srv.admin_client()
    customers = admin.post("/api/customers", {"name": "Buyer"}).json["customers"]
    return {"pm": pm, "pm_pw": pm_info["password"], "plain": plain, "admin": admin, "cust": next(c["id"] for c in customers if c["name"] == "Buyer")}


def stock(srv, who, units=20, sku="KELPIVEX"):
    """A released lot with `units` IBCs on hand -> its id."""
    rid = finished_run(who["admin"], sku=sku, pack=(("New 1,000 L IBC Tote", units),))
    sql(srv, "UPDATE production_runs SET release_state='legacy' WHERE id=?", (rid,))
    sql(srv, "UPDATE fg_lots SET status='on_hand' WHERE run_id=?", (rid,))
    return lots_of(srv, rid)[0]["id"]


def ship(who, *lines, date="2026-06-10"):
    r = who["admin"].post("/api/shipments", {"customerId": who["cust"], "shipDate": date, "lines": [{"fgLotId": i, "qty": q} for i, q in lines]})
    assert r.ok, r.text
    return r.json["shipment"]


def correct(who, s, lines=None, client="pm", **extra):
    body = dict({"reason": "18 left, 17 entered", "lines": [{"lineId": s["lines"][i]["id"], "qty": q} for i, q in (lines or {}).items()]}, **extra)
    return who[client].post("/api/shipments/%d/correct" % s["id"], body)


def lot(srv, i):
    return tuple(sql(srv, "SELECT qty, status FROM fg_lots WHERE id=?", (i,))[0])


def test_one_more_unit_left_than_was_entered(srv, who):
    i = stock(srv, who)
    s = ship(who, (i, 17))
    r = correct(who, s, {0: 18})
    assert r.ok, r.text
    out = r.json["shipment"]
    assert [(x["fgLotId"], x["qty"]) for x in out["lines"]] == [(i, 18)] and out["units"] == 18 and out["shipDate"] == "2026-06-10" and out["revision"] == 1
    assert lot(srv, i) == (2, "on_hand")
    log = out["log"][-1]
    assert log["event"] == "corrected" and log["reason"] == "18 left, 17 entered" and log["by"] and [(c["from"], c["to"]) for c in log["changes"]] == [("17", "18")]
    rid = sql(srv, "SELECT run_id FROM fg_lots WHERE id=?", (i,))[0][0]
    ev = [e for e in who["admin"].get("/api/release/runs/%d" % rid).json["events"] if e["type"] == "shipment_corrected"]
    assert len(ev) == 1 and ev[0]["comment"] == "18 left, 17 entered" and "17 -> 18" in ev[0]["meaning"]
    recall = who["admin"].get("/api/release/runs/%d/recall" % rid).json
    assert [x["qty"] for x in recall["lots"][0]["shipments"]] == [18]


def test_fewer_units_go_back_to_stock_and_a_sold_out_lot_is_on_hand_again(srv, who):
    i = stock(srv, who, 5)
    s = ship(who, (i, 5))
    assert lot(srv, i) == (0, "sold")
    assert correct(who, s, {0: 4}).ok
    assert lot(srv, i) == (1, "on_hand")


def test_a_lot_can_be_swapped_for_another(srv, who):
    a, b = stock(srv, who, 5), stock(srv, who, 5)
    s = ship(who, (a, 3))
    r = correct(who, s, {0: 0}, add=[{"fgLotId": b, "qty": 3}])
    assert r.ok, r.text
    assert [(x["fgLotId"], x["qty"]) for x in r.json["shipment"]["lines"]] == [(b, 3)]
    assert lot(srv, a) == (5, "on_hand") and lot(srv, b) == (2, "on_hand")


def test_cancelling_after_a_correction_returns_the_corrected_units(srv, who):
    i = stock(srv, who)
    s = ship(who, (i, 17))
    assert correct(who, s, {0: 18}).ok
    assert who["admin"].put("/api/shipments/%d" % s["id"], {"status": "cancelled"}).ok
    assert lot(srv, i) == (20, "on_hand")
    r = correct(who, s, {0: 19})
    assert r.status == 409 and r.json["code"] == "shipment_cancelled"


@pytest.mark.parametrize("change, status, text", [
    ({"lines": {0: 99}}, 400, "on hand"), ({"lines": {0: 0}}, 400, "cancel it"), ({"lines": {0: 17.5}}, 400, "whole number"), ({"lines": {0: -1}}, 400, "whole number"),
    ({"lines": {0: 17}}, 400, "Nothing was changed"), ({"lines": {0: 18}, "reason": " "}, 400, "reason"), ({"shipDate": "2099-01-01"}, 400, "future"),
    ({"shipDate": "10/06/2026"}, 400, "valid ship date"), ({"shipDate": "2020-01-01"}, 400, "was produced on"), ({"lines": {0: 18}, "client": "plain"}, 403, "Manager"),
    ({"lines": {0: 18}, "client": "admin"}, 403, "Manager"), ({"lines": {0: 18}, "revision": 3}, 409, "Someone else"),
], ids=["too-many", "nothing-left", "half", "negative", "same", "no-reason", "future", "bad-date", "before-production", "plain-user", "admin-only", "stale"])
def test_what_is_refused_changes_nothing(srv, who, change, status, text):
    i = stock(srv, who)
    s = ship(who, (i, 17))
    r = correct(who, s, **change)
    assert r.status == status and text in r.text, r.text
    assert lot(srv, i) == (3, "on_hand") and who["admin"].get("/api/shipments/%d" % s["id"]).json["shipment"] == s


def test_a_refused_part_undoes_the_whole_correction(srv, who):
    a, b, held = stock(srv, who, 5), stock(srv, who, 5), stock(srv, who, 5)
    s = ship(who, (a, 3))
    sql(srv, "UPDATE fg_lots SET status='hold' WHERE id=?", (held,))
    r = correct(who, s, {0: 1}, add=[{"fgLotId": b, "qty": 1}, {"fgLotId": held, "qty": 1}])
    assert r.status == 400 and "not released for sale" in r.text
    assert (lot(srv, a), lot(srv, b), lot(srv, held)) == ((2, "on_hand"), (5, "on_hand"), (5, "hold"))


def test_a_lot_with_no_sku_yet_joins_the_line_it_belongs_to_and_is_signed(srv, who):
    parent = stock(srv, who, 20, sku="SACC-LKE")
    r = who["pm"].post("/api/shipments", {"customerId": who["cust"], "shipDate": "2026-06-10", "password": who["pm_pw"], "lines": [{"fgLotId": parent, "qty": 17, "skuCode": "KELPIVEX"}]})
    assert r.ok, r.text
    s = r.json["shipment"]
    more = [{"fgLotId": parent, "qty": 1, "skuCode": "KELPIVEX"}]
    assert correct(who, s, add=more).status == 400                                     # no signature
    r = correct(who, s, add=more, password=who["pm_pw"])
    assert r.ok, r.text
    assert [x["qty"] for x in r.json["shipment"]["lines"]] == [18] and lot(srv, parent) == (2, "on_hand")


# ---- the Ending Balance Report goes by the ship date ----
def units_on(client, day):
    sec = next(x for x in client.get(REPORT + "?asOf=" + day).json["sections"] if x["key"] == "finishedGoods")
    return sec["total"][[c["label"] for c in sec["columns"]].index("Units")]


@pytest.fixture()
def dated():
    """20 IBCs made on 4 May, on hand; the balance history begins on 5 May. 17 shipped 10 June and entered that day."""
    with Server() as s:
        a = s.admin_client()
        pm, _ = s.make_user(role="user", isProductionManager=True)
        w = {"admin": a, "pm": pm, "cust": next(c["id"] for c in a.post("/api/customers", {"name": "Buyer"}).json["customers"] if c["name"] == "Buyer")}
        i = stock(s, w)
        sql(s, "UPDATE balance_history SET at='2026-05-05T20:00:00Z'")
        sh = ship(w, (i, 17))
        sql(s, "UPDATE balance_history SET at='2026-06-10T20:00:00Z' WHERE at>'2026-05-05T20:00:00Z'")
        sql(s, "UPDATE shipments SET created_at='2026-06-10T20:00:00Z'")
        yield s, w, i, sh


def test_a_correction_entered_later_counts_from_the_ship_date(dated):
    s, w, i, sh = dated
    a = w["admin"]
    assert (units_on(a, "2026-06-09"), units_on(a, "2026-06-10"), units_on(a, "2026-06-20")) == (20, 3, 3)
    assert correct(w, sh, {0: 18}).ok
    assert (units_on(a, "2026-06-09"), units_on(a, "2026-06-10"), units_on(a, "2026-06-20")) == (20, 2, 2)


def test_a_corrected_ship_date_moves_the_day_the_units_left(dated):
    s, w, i, sh = dated
    a = w["admin"]
    assert correct(w, sh, shipDate="2026-06-15").ok
    assert (units_on(a, "2026-06-10"), units_on(a, "2026-06-14"), units_on(a, "2026-06-15")) == (20, 20, 3)
    assert correct(w, a.get("/api/shipments/%d" % sh["id"]).json["shipment"], {0: 20}, shipDate="2026-06-08").ok      # everything left, two days earlier
    assert (units_on(a, "2026-06-07"), units_on(a, "2026-06-08"), units_on(a, "2026-06-20")) == (20, 0, 0)
    assert correct(w, a.get("/api/shipments/%d" % sh["id"]).json["shipment"], shipDate="2026-06-20").ok               # a lot that is Sold by then was still here before
    assert (units_on(a, "2026-06-19"), units_on(a, "2026-06-20")) == (20, 0)


def test_a_shipment_entered_late_counts_from_its_ship_date_also_in_the_estimate(dated):
    s, w, i, sh = dated
    a = w["admin"]
    ship(w, (i, 1), date="2026-06-01")                                                     # entered now
    assert (units_on(a, "2026-05-31"), units_on(a, "2026-06-01"), units_on(a, "2026-06-10")) == (20, 19, 2)
    sql(s, "UPDATE balance_history SET at='2026-07-01T20:00:00Z' WHERE at<='2026-06-10T20:00:00Z'")                     # the history begins on 1 July: June is an estimate
    first = sql(s, "SELECT MIN(id) FROM balance_history WHERE kind='fg'")[0][0]
    sql(s, "DELETE FROM balance_history WHERE kind='fg' AND at='2026-07-01T20:00:00Z' AND id!=?", (first,))
    sql(s, "UPDATE balance_history SET qty=3, status='on_hand' WHERE id=?", (first,))
    assert (units_on(a, "2026-05-31"), units_on(a, "2026-06-01"), units_on(a, "2026-06-09"), units_on(a, "2026-06-10")) == (20, 19, 19, 2)


def test_a_cancelled_shipment_counts_as_it_was_entered(dated):
    s, w, i, sh = dated
    assert correct(w, sh, {0: 18}).ok and w["admin"].put("/api/shipments/%d" % sh["id"], {"status": "cancelled"}).ok
    assert units_on(w["admin"], "2026-06-20") == 3
    log = sql(s, "SELECT event, before_json, after_json FROM shipment_log ORDER BY id")
    assert [x[0] for x in log] == ["corrected", "status"] and json.loads(log[1][2])["status"] == "cancelled"
