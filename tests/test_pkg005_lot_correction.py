"""One-time correction of lot PKG-005-20260410-01 (requested by N. Wrana 2026-12-16): received 75 -> 60, left 0 -> 15, the 15 on hand at Port Edward back in the lot,
no stock movement, every change recorded. It runs once, and only when the records are exactly as described."""
import pytest

from factories import sql
from harness import Server

PA, PE = "Port Alberni", "Port Edward Facility"
LOT = "PKG-005-20260410-01"
FLAG = "migrated_pkg005_lot_correction_20261216"


def build(s):
    """The live sequence: receive 60, count to 0, correct to 75, count up, count down, transfer. Ends as live does: 75 / 0 left, 15 on hand outside any lot."""
    a = s.admin_client()
    r = a.post("/api/locations", {"name": PA})
    assert r.ok or r.status == 409, r.text
    sql(s, "UPDATE consumables SET item_number='PKG-905' WHERE item_number='PKG-005'")
    r = a.post("/api/consumables", {"name": "New 1,000 L IBC Tote - Mauser", "unit": "ea", "isContainer": True, "litresEach": 1000, "onHand": 0, "itemNumber": "PKG-005"})
    assert r.ok, r.text
    cid = sql(s, "SELECT id FROM consumables WHERE item_number='PKG-005'")[0][0]

    def post(what, body):
        res = a.post("/api/consumables/%d/%s" % (cid, what), body)
        assert res.ok, res.text
    post("receive", {"location": PA, "poNumber": "1085", "receivedDate": "2026-04-10", "lines": [{"qty": 60}]})
    lot_id, code = sql(s, "SELECT id, lot_code FROM consumable_lots WHERE consumable_id=?", (cid,))[0]
    assert code == LOT
    count = lambda n: post("count", {"counted": n, "reason": "Stocktake correction", "location": PA})
    count(0)
    r = a.post("/api/lots/%d/correct" % lot_id, {"packId": None, "qtyReceived": 75, "reason": "put 15 back"})
    assert r.ok, r.text
    count(30)
    count(15)
    post("transfer", {"fromLocation": PA, "toLocation": PE, "qty": 15, "reason": "to Port Edward"})
    sql(s, "DELETE FROM app_flags WHERE key=?", (FLAG,))
    return cid, lot_id


def state(s, cid, lot_id):
    a = s.admin_client()
    d = a.get("/api/consumables/%d/lots" % cid).json
    stock = {x["location"]: x["onHand"] for x in next(c for c in a.get("/api/consumables").json["consumables"] if c["id"] == cid)["stock"]}
    used = sum(u["qty"] for u in a.get("/api/lots/%d/trace" % lot_id).json["uses"])
    return d["lots"][0]["qtyReceived"], d["lots"][0]["qtyRemaining"], d["untraced"], d["item"]["onHand"], stock, used


def test_the_lot_is_corrected_once_without_moving_stock_and_every_change_is_recorded():
    with Server() as s:
        cid, lot_id = build(s)
        assert state(s, cid, lot_id) == (75, 0, 15, 15, {PE: 15}, 75)                             # as the screenshots of live
        ledger = sql(s, "SELECT * FROM consumable_txns WHERE consumable_id=?", (cid,))
        old_log = sql(s, "SELECT * FROM consumable_lot_log WHERE lot_id=? ORDER BY id", (lot_id,))
        s.restart()
        assert state(s, cid, lot_id) == (60, 15, 0, 15, {PE: 15}, 45)
        assert sql(s, "SELECT * FROM consumable_txns WHERE consumable_id=?", (cid,)) == ledger     # no ledger line added or changed
        log = sql(s, "SELECT * FROM consumable_lot_log WHERE lot_id=? ORDER BY id", (lot_id,))
        assert log[:len(old_log)] == old_log                                                     # earlier history untouched
        new = sql(s, "SELECT detail, reason, user_name FROM consumable_lot_log WHERE lot_id=? ORDER BY id", (lot_id,))[len(old_log):]
        assert [d.rsplit(": ", 1)[1] for d, _r, _u in new] == ["15 -> 0", "60 -> 45", "75 -> 60", "0 -> 15", "15 -> 0"]
        assert all("N. Wrana" in r and "invoice" in r and "N. Wrana" in u for _d, r, u in new)
        assert len(sql(s, "SELECT 1 FROM receipt_log WHERE reason LIKE 'One-time correction%'")) == 5
        assert len(sql(s, "SELECT 1 FROM config_log WHERE field LIKE ?", ("Lot " + LOT + "%",))) == 5
        s.restart()                                                                              # once only
        assert len(sql(s, "SELECT 1 FROM consumable_lot_log WHERE lot_id=?", (lot_id,))) == len(log)
        assert state(s, cid, lot_id)[:2] == (60, 15)


@pytest.mark.parametrize("change, why", [
    ("UPDATE consumable_stock SET on_hand=14 WHERE consumable_id=(SELECT id FROM consumables WHERE item_number='PKG-005')", "not 15 at Port Edward"),
    ("UPDATE consumable_lots SET qty_received=90, qty_remaining=15 WHERE lot_code='PKG-005-20260410-01'", "not 75 and 0"),
    ("UPDATE lot_uses SET ref='PR-20261216-001' WHERE qty=60", "stocktake counts"),
], ids=["stock", "lot", "run-use"])
def test_records_that_do_not_match_are_left_alone_and_the_reason_is_recorded(change, why):
    with Server() as s:
        cid, lot_id = build(s)
        sql(s, change)
        before = (sql(s, "SELECT * FROM consumable_lots"), sql(s, "SELECT * FROM lot_uses"), sql(s, "SELECT * FROM consumable_lot_log"))
        s.restart()
        assert before == (sql(s, "SELECT * FROM consumable_lots"), sql(s, "SELECT * FROM lot_uses"), sql(s, "SELECT * FROM consumable_lot_log"))
        rows = sql(s, "SELECT field, new_value FROM config_log WHERE field LIKE ?", ("Lot " + LOT + "%",))
        assert len(rows) == 1 and "NOT applied" in rows[0][0] and why in rows[0][1]


def test_a_database_without_the_lot_gets_no_record():
    with Server() as s:
        assert sql(s, "SELECT 1 FROM config_log WHERE field LIKE ?", ("Lot " + LOT + "%",)) == []
