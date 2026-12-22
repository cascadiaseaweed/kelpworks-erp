"""KW-112: "Put stock back in this lot" links stock that is on hand but in no lot back to the lot a stocktake count took it from. Only the lot's quantity left and the count's
recorded use change (logged on the lot and its delivery); no stock moves and no ledger line is written. Correct receipt and this action also refresh the Inventory Items table."""
import os
import re

import pytest

from factories import approve_suppliers, sql
from harness import Server

PE, PA = "Port Edward Facility", "Port Alberni"
APP_JS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "public", "app.js")
_n = [0]


@pytest.fixture(scope="module")
def srv():
    with Server() as s:
        yield s


@pytest.fixture(scope="module")
def people(srv):
    a = srv.admin_client()
    r = a.post("/api/locations", {"name": PA})
    assert r.ok or r.status == 409, r.text
    return {"admin": a, "qm": srv.make_user(role="user", isQualityManager=True)[0], "pm": srv.make_user(role="user", isProductionManager=True)[0], "plain": srv.make_user(role="user")[0]}


def new_item(a, container=False):
    _n[0] += 1
    name = "Put back %d" % _n[0]
    body = {"name": name, "unit": "ea" if container else "kg", "onHand": 0, "manufacturer": "Test Maker", "grade": "Food"}
    if container:
        body.update(isContainer=True, litresEach=1000)
    a.post("/api/consumables", body).raise_for_status()
    cid = next(c["id"] for c in a.get("/api/consumables").json["consumables"] if c["name"] == name)
    approve_suppliers(a, cid)
    return cid


def receive(a, cid, qty, **kw):
    _n[0] += 1
    r = a.post("/api/consumables/%d/receive" % cid, dict({"qty": qty, "supplierLot": "L-%d" % _n[0], "supplier": "Acme Chemicals", "invoiceNo": "INV-%d" % _n[0]}, **kw))
    r.raise_for_status()
    return r.json["lot"]


def count(a, cid, counted, location=None):
    a.post("/api/consumables/%d/count" % cid, {"counted": counted, "reason": "Stocktake correction", "location": location}).raise_for_status()


def trace(a, lot):
    r = a.get("/api/lots/%d/trace" % lot["id"])
    r.raise_for_status()
    return r.json


def put_back(client, lot, **body):
    return client.post("/api/lots/%d/put-back" % lot["id"], body)


def stock_state(srv, cid):
    """Everything that must not change: the total, each location, the ledger and what was received."""
    return (sql(srv, "SELECT on_hand FROM consumables WHERE id=?", (cid,)), sql(srv, "SELECT location, on_hand FROM consumable_stock WHERE consumable_id=? ORDER BY location", (cid,)),
            sql(srv, "SELECT id, delta, reason, ref, location FROM consumable_txns WHERE consumable_id=? ORDER BY id", (cid,)),
            sql(srv, "SELECT id, qty_received FROM consumable_lots WHERE consumable_id=? ORDER BY id", (cid,)))


def lot_state(srv, cid):
    return (sql(srv, "SELECT id, qty_remaining FROM consumable_lots WHERE consumable_id=? ORDER BY id", (cid,)), sql(srv, "SELECT id, lot_id, qty FROM lot_uses WHERE consumable_id=? ORDER BY id", (cid,)),
            sql(srv, "SELECT COUNT(*) FROM consumable_lot_log"), sql(srv, "SELECT COUNT(*) FROM receipt_log"))


def test_the_example_60_received_counted_to_0_then_up_to_15_gives_15_left_and_moves_no_stock(srv, people):
    a = people["admin"]
    cid = new_item(a, container=True)
    lot = receive(a, cid, 60, location=PA)
    count(a, cid, 0, PA)
    count(a, cid, 15, PE)
    t = trace(a, lot)
    assert (t["lot"]["qtyRemaining"], t["notInALot"], [u["qty"] for u in t["countUses"]]) == (0, 15, [60])
    before = stock_state(srv, cid)
    r = put_back(people["qm"], lot, useId=t["countUses"][0]["useId"], qty=15, reason="Counted to 0 by mistake")
    assert r.status == 200 and (r.json["qtyRemaining"], r.json["qtyReceived"]) == (15, 60)
    t = trace(a, lot)
    assert (t["lot"]["qtyRemaining"], t["notInALot"], [u["qty"] for u in t["countUses"]], sum(u["qty"] for u in t["uses"])) == (15, 0, [45], 45)
    assert a.get("/api/consumables/%d/lots" % cid).json["untraced"] == 0
    assert stock_state(srv, cid) == before


def test_the_lot_and_its_delivery_record_the_count_old_and_new_values_reason_person_and_time(srv, people):
    a = people["admin"]
    cid = new_item(a)
    lot = receive(a, cid, 20)
    count(a, cid, 0)
    count(a, cid, 12.5)
    use = trace(a, lot)["countUses"][0]
    put_back(people["qm"], lot, useId=use["useId"], qty=12.5, reason="Wrong shelf counted").raise_for_status()
    rows = sql(srv, "SELECT detail, reason, user_name, created_at FROM consumable_lot_log WHERE lot_id=? AND event='put_back' ORDER BY id", (lot["id"],))
    assert [r[0] for r in rows] == ["Quantity used by 'Stocktake count: Stocktake correction' recorded %s (kg): 20 -> 7.5" % use["date"],
                                    "Quantity left in the lot (kg): 0 -> 12.5", "On hand but not in a lot (kg): 12.5 -> 0"]
    qm = people["qm"].get("/api/me").json["name"]
    assert all(r[1] == "Wrong shelf counted" and r[2] == qm and r[3] for r in rows)
    delivery = sql(srv, "SELECT old_value, new_value, reason, user_name FROM receipt_log WHERE receipt_id=? AND field LIKE ? ORDER BY id", (lot["receiptId"], "Lot %s: %%" % lot["lotCode"]))
    assert delivery == [("20", "7.5", "Wrong shelf counted", qm), ("0", "12.5", "Wrong shelf counted", qm), ("12.5", "0", "Wrong shelf counted", qm)]


def test_a_lot_with_no_delivery_is_put_back_and_a_count_taken_back_in_full_is_gone(srv, people):
    a = people["admin"]
    cid = new_item(a)
    lot = receive(a, cid, 10)
    sql(srv, "UPDATE consumable_lots SET receipt_id=NULL WHERE id=?", (lot["id"],))
    count(a, cid, 0)
    count(a, cid, 10)
    put_back(a, lot, useId=trace(a, lot)["countUses"][0]["useId"], qty=10, reason="Mistake").raise_for_status()
    t = trace(a, lot)
    assert (t["lot"]["qtyRemaining"], t["countUses"], t["uses"], t["notInALot"]) == (10, [], [], 0)


def test_what_is_not_allowed_is_refused_and_changes_nothing(srv, people):
    a = people["admin"]
    cid = new_item(a, container=True)
    lot, other = receive(a, cid, 30), receive(a, cid, 5)
    a.post("/api/consumables/%d/adjust" % cid, {"delta": -4, "reason": "Production run", "ref": "PR-TEST-112"}).raise_for_status()
    a.post("/api/consumables/%d/adjust" % cid, {"delta": -3, "reason": "Dropped"}).raise_for_status()
    count(a, cid, 18)                                                              # 10 more from the first lot
    count(a, cid, 24)                                                              # 6 back on the shelf, in no lot
    t = trace(a, lot)
    use = t["countUses"][0]["useId"]
    assert (t["notInALot"], [u["qty"] for u in t["countUses"]]) == (6, [10])
    uses = {r[1] or r[2]: r[0] for r in sql(srv, "SELECT id, ref, reason FROM lot_uses WHERE lot_id=?", (lot["id"],))}
    before = (stock_state(srv, cid), lot_state(srv, cid))
    good = {"useId": use, "qty": 6, "reason": "Mistake"}
    for client, change, status in ((people["pm"], {}, 403), (people["plain"], {}, 403), (a, {"reason": "  "}, 400), (a, {"reason": None}, 400), (a, {"qty": 7}, 409), (a, {"qty": 11}, 409),
                                   (a, {"qty": 2.5}, 400), (a, {"qty": 0}, 400), (a, {"qty": -1}, 400), (a, {"qty": "abc"}, 400), (a, {"qty": None}, 400), (a, {"useId": None}, 404),
                                   (a, {"useId": 999999}, 404), (a, {"useId": uses["PR-TEST-112"]}, 400), (a, {"useId": uses["Dropped"]}, 400)):
        r = put_back(client, lot, **dict(good, **change))
        assert r.status == status, (change, r.status, r.text)
    assert put_back(a, other, **good).status == 404                                # a count entry of another lot
    assert (stock_state(srv, cid), lot_state(srv, cid)) == before
    assert put_back(a, lot, **good).status == 200                                  # the same request, allowed
    assert put_back(a, lot, **dict(good, qty=1)).status == 409                     # nothing is left outside the lots


def test_no_more_than_the_count_took_can_be_put_back(srv, people):
    a = people["admin"]
    cid = new_item(a)
    lot = receive(a, cid, 10)
    count(a, cid, 8)
    count(a, cid, 13)                                                              # 5 in no lot, but the count took only 2
    use = trace(a, lot)["countUses"][0]["useId"]
    r = put_back(a, lot, useId=use, qty=3, reason="x")
    assert r.status == 409 and "took 2 kg" in r.text
    assert put_back(a, lot, useId=use, qty=2, reason="x").json["qtyRemaining"] == 10


def test_counts_with_the_same_reason_are_offered_one_by_one(srv, people):
    a = people["admin"]
    cid = new_item(a)
    lot = receive(a, cid, 10)
    count(a, cid, 7)
    count(a, cid, 5)
    t = trace(a, lot)
    assert [u["qty"] for u in t["countUses"]] == [2, 3] and [u["qty"] for u in t["uses"]] == [5]


def test_both_corrections_refresh_the_inventory_items_table_and_keep_the_trace_open():
    with open(APP_JS, encoding="utf-8") as f:
        js = f.read()
    for name in ("correctReceipt", "putBackInLot"):
        body = re.search(r"\nfunction %s\(|\nasync function %s\(" % (name, name), js)
        text = js[body.end():js.index("\n}\n", body.end())]
        assert "await lotReload(l.id); await refreshInventoryItems();" in text, name
