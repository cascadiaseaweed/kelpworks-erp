"""KW-111: the Reports tab is a report picker whose first report is the Ending Balance Report -- the inventory held at the end of one day.

Decisions N. Wrana 2026-12-16: one As of date; a history of every change to a tote, a finished-goods lot and a unit cost is kept from release on (triggers,
`balance_history`), so balances are exact from then; on earlier days feedstock and finished goods are a marked estimate; a change counts from the day it was ENTERED;
the day ends at midnight Pacific; write-offs cover January 1 to the As of date; Print / PDF / Excel / CSV hold the screen's numbers.
"""
import csv
import datetime
import io
import os
import re
import sqlite3
import sys
import zipfile

import pytest

from factories import K, approve_suppliers, finalize_run, finished_run, harvest_totes, lots_of, sql
from harness import Server

sys.path.insert(0, os.path.join(K.BASE_DIR, "tools"))

URL = "/api/reports/ending-balance"
SETUP = datetime.datetime(2026, 3, 1, 20, 0, 0)                           # the history of these tests begins here (1 March 2026, noon Pacific)
DAY1, DAY2 = "2026-03-10", "2026-03-20"


@pytest.fixture(scope="module")
def srv():
    with Server() as s:
        yield s


@pytest.fixture(scope="module")
def admin(srv):
    return srv.admin_client()


@pytest.fixture(scope="module")
def qm(srv):
    return srv.make_user(role="user", isQualityManager=True, isProductionManager=True)[0]


def report(client, day=None):
    r = client.get(URL + ("?asOf=" + day if day else ""))
    assert r.ok, r.text
    return r.json


def section(rep, key):
    return next(s for s in rep["sections"] if s["key"] == key)


def rows(rep, key):
    """The rows as dicts. In a grouped section only the innermost rows, each with the names of its groups filled in."""
    s = section(rep, key)
    labels = [c["label"] for c in s["columns"]]
    if "levels" not in s:
        return [dict(zip(labels, r)) for r in s["rows"]]
    path, out = {}, []
    for level, r in zip(s["levels"], s["rows"]):
        path[level] = r[level] or path[level]
        if level == s["depth"]:
            out.append(dict(zip(labels, r), **{labels[i]: path[i] for i in range(level + 1)}))
    return out


def total(rep, key, label):
    s = section(rep, key)
    return dict(zip([c["label"] for c in s["columns"]], s["total"]))[label]


def stamp(srv, when):
    """Everything entered since the last call was entered at `when`: move its time stamps there (the clock of the real server cannot be set)."""
    recent = "2026-03-31T00:00:00Z"
    sql(srv, "UPDATE balance_history SET at=? WHERE at>?", (when, recent))
    sql(srv, "UPDATE consumable_txns SET created_at=? WHERE created_at>?", (when, recent))


def live(srv):
    """What the live tables hold now: (totes, kg, units, litres)."""
    t = sql(srv, "SELECT COUNT(*), ROUND(COALESCE(SUM(avg_weight_kg),0),1) FROM tote_lots WHERE status IN ('in_stock','wip','hold')")[0]
    f = sql(srv, "SELECT COALESCE(SUM(qty),0), ROUND(COALESCE(SUM(qty*litres_each),0),1) FROM fg_lots WHERE status NOT IN ('sold','disposed') AND qty>0")[0]
    return t + f


def same_as_live(srv, client):
    rep = report(client)
    assert (total(rep, "feedstock", "Totes"), total(rep, "feedstock", "Weight (kg)"), total(rep, "finishedGoods", "Units"), total(rep, "finishedGoods", "Litres")) == pytest.approx(live(srv))
    stock = {r["Item"].replace(" (CIP)", ""): r["On hand"] for k in ("packaging", "reagents") for r in rows(rep, k)}
    assert stock == pytest.approx(dict(sql(srv, "SELECT name, on_hand FROM consumables")))
    return rep


# ---- the list and the rules of the date ----
def test_the_tab_lists_its_reports_and_an_unknown_one_is_refused(admin):
    assert admin.get("/api/reports").json == {"reports": [{"key": "ending-balance", "title": "Ending Balance Report"}]}
    assert admin.get("/api/reports/nope").status == 404 and admin.get("/api/reports/nope/pdf").status == 404
    assert admin.get(URL, token="bad").status == 401


def test_a_future_or_invalid_date_is_refused_with_a_plain_message(admin):
    ahead = (datetime.date.today() + datetime.timedelta(days=3)).isoformat()
    for path in (URL, URL + "/pdf"):
        r = admin.get(path + "?asOf=" + ahead)
        assert r.status == 400 and "future" in r.json["error"]
    for bad in ("2026-02-30", "yesterday", "0001-01-01"):
        assert admin.get(URL + "?asOf=" + bad).status == 400


def test_the_day_ends_at_midnight_pacific_in_winter_and_summer_and_on_the_change_days():
    end = lambda d: K.pacific_day_end(datetime.date.fromisoformat(d))
    assert end("2025-01-15") == "2025-01-16T07:59:59Z"
    assert end("2025-07-15") == "2025-07-16T06:59:59Z"
    assert end("2025-03-08") == "2025-03-09T07:59:59Z" and end("2025-03-09") == "2025-03-10T06:59:59Z"           # the clocks go forward on the 9th
    assert end("2025-11-01") == "2025-11-02T06:59:59Z" and end("2025-11-02") == "2025-11-03T07:59:59Z"           # and back on the 2nd


def test_the_rule_without_time_zone_data_gives_the_same_hours(monkeypatch):
    monkeypatch.setitem(sys.modules, "zoneinfo", None)
    test_the_day_ends_at_midnight_pacific_in_winter_and_summer_and_on_the_change_days()


# ---- every way a balance changes is in the history ----
def test_after_every_kind_of_change_the_report_equals_the_live_stock(srv, admin, qm):
    same_as_live(srv, admin)
    ids = harvest_totes(admin, 6, date="2026-05-06")
    same_as_live(srv, admin)
    assert admin.post("/api/totes/hold", {"ids": ids[:1], "hold": True, "reason": "smell"}).ok
    assert admin.post("/api/locations", {"name": "Port Alberni"}).status in (200, 201, 409)
    assert admin.post("/api/totes/set-bulk", {"ids": ids[1:2], "avgWeightKg": 333}).ok
    rep = same_as_live(srv, admin)
    assert {r["Status"] for r in rows(rep, "feedstock")} >= {"In stock", "Hold"}
    rid, f = finalize_run(admin, ids[2:4], pack=(("New 1,000 L IBC Tote", 5),))
    assert f.ok, f.text
    same_as_live(srv, admin)
    assert admin.post("/api/dispose", {"type": "tote", "itemIds": ids[4:5], "reason": "spoiled"}).ok
    same_as_live(srv, admin)
    sql(srv, "UPDATE fg_lots SET status='on_hand' WHERE run_id=?", (rid,))
    sql(srv, "UPDATE production_runs SET release_state='legacy' WHERE id=?", (rid,))
    lot = lots_of(srv, rid)[0]["id"]
    assert admin.post("/api/fg/%d/move" % lot, {"toLocation": "Port Alberni", "qty": 2}).ok
    rep = same_as_live(srv, admin)
    assert {(r["Location"], r["Units"]) for r in rows(rep, "finishedGoods")} == {("Port Alberni", 2), ("Port Edward Facility", 3)}
    assert qm.post("/api/fg/hold", {"ids": [lot], "hold": True, "reason": "check"}).ok
    assert {r["Status"] for r in rows(same_as_live(srv, admin), "finishedGoods")} == {"On hand", "Hold"}
    assert qm.post("/api/fg/hold", {"ids": [lot], "hold": False, "reason": "fine"}).ok
    cust = next(c for c in admin.post("/api/customers", {"name": "Buyer"}).json["customers"] if c["name"] == "Buyer")["id"]
    ship = admin.post("/api/shipments", {"customerId": cust, "shipDate": "2026-05-10", "lines": [{"fgLotId": lot, "qty": 3}]})
    assert ship.ok, ship.text
    same_as_live(srv, admin)
    assert admin.put("/api/shipments/%d" % sql(srv, "SELECT MAX(id) FROM shipments")[0][0], {"status": "cancelled"}).ok                 # the units come back: nothing else records when
    same_as_live(srv, admin)
    assert admin.post("/api/dispose", {"type": "fg", "itemIds": [lot], "reason": "leak"}).ok
    rep = same_as_live(srv, admin)
    assert len(rows(rep, "writeOffs")) == 2 and {r["Reason"] for r in rows(rep, "writeOffs")} == {"spoiled", "leak"}
    assert admin.delete("/api/totes/%d" % ids[5]).ok
    same_as_live(srv, admin)


def test_groups_add_up_to_the_totals_and_every_number_has_its_text(admin):
    rep = report(admin)
    for key, labels in (("feedstock", ("Totes", "Weight (kg)")), ("finishedGoods", ("Units", "Litres")), ("packaging", ("Total value",)), ("reagents", ("Total value",))):
        for label in labels:
            assert sum(r[label] or 0 for r in rows(rep, key)) == pytest.approx(total(rep, key, label))
    for s in rep["sections"]:
        assert [len(t) for t in s["text"]] == [len(s["columns"])] * len(s["rows"])
    groups = [tuple(r[k] for k in ("Species", "Location", "Site", "Status")) for r in rows(rep, "feedstock")]
    assert len(groups) == len(set(groups))


def test_each_group_has_its_own_column_with_subtotals_and_a_name_is_written_once():
    rows, levels = K.report_tree({("Sugar", "Dock", "B", "Hold"): [1, 50.0], ("Giant", "Dock", "A", "In stock"): [2, 900.0], ("Sugar", "Dock", "A", "In stock"): [3, 100.0], ("Sugar", "Cold", "A", "WIP"): [4, 7.0], ("Sugar", "Dock", "A", "WIP"): [1, 20.0]})
    assert list(zip(levels, rows)) == [
        (0, ["Giant", None, None, None, 2, 900.0]), (1, [None, "Dock", None, None, 2, 900.0]), (2, [None, None, "A", "In stock", 2, 900.0]),
        (0, ["Sugar", None, None, None, 9, 177.0]), (1, [None, "Cold", None, None, 4, 7.0]), (2, [None, None, "A", "WIP", 4, 7.0]),
        (1, [None, "Dock", None, None, 5, 170.0]), (2, [None, None, "A", "In stock", 3, 100.0]), (2, [None, None, None, "WIP", 1, 20.0]),
        (2, [None, None, "B", "Hold", 1, 50.0])]


def test_the_columns_of_the_two_grouped_sections(admin):
    rep = report(admin)
    assert [c["label"] for c in section(rep, "feedstock")["columns"]] == ["Species", "Location", "Site", "Status", "Totes", "Weight (kg)"]
    assert [c["label"] for c in section(rep, "finishedGoods")["columns"]] == ["SKU", "Location", "Status", "Units", "Litres"]


# ---- a past day ----
@pytest.fixture(scope="module")
def past():
    """A server whose history begins on 1 March 2026: day 1 (10 March) is followed by changes entered on 15 March."""
    with Server() as s:
        a = s.admin_client()
        day1 = {}
        sql(s, "DELETE FROM tote_lots")                              # the totes a new database is seeded with
        ids = harvest_totes(a, 3, date="2026-02-01")
        item = next(c for c in a.get("/api/consumables").json["consumables"] if c["name"] == "Citric Acid")
        approve_suppliers(a, item["id"], ("Acme",))
        assert a.put("/api/consumables/%d" % item["id"], {"costPerUnit": 2.5}).ok
        run = finished_run(a, 1, pack=(("New 1,000 L IBC Tote", 4),))
        stamp(s, SETUP.isoformat() + "Z")
        day1.update(report(a, DAY1))
        # entered on 15 March
        assert a.post("/api/totes/hold", {"ids": ids[:1], "hold": True, "reason": "smell"}).ok
        assert a.post("/api/dispose", {"type": "tote", "itemIds": ids[1:2], "reason": "spoiled", "date": "2026-03-15"}).ok
        assert a.post("/api/consumables/%d/receive" % item["id"], {"supplier": "Acme", "receivedDate": "2026-03-15", "lines": [{"qty": 40, "supplierLot": "L1"}]}).ok
        assert a.put("/api/consumables/%d" % item["id"], {"costPerUnit": 4}).ok
        lot = lots_of(s, run)[0]["id"]
        sql(s, "UPDATE fg_lots SET qty=1 WHERE id=?", (lot,))
        stamp(s, "2026-03-15T20:00:00Z")
        yield s, a, day1


def test_what_is_entered_later_does_not_change_an_earlier_day(past):
    s, a, before = past
    again = report(a, DAY1)
    assert again["sections"] == before["sections"]
    assert {r["Status"]: r["Totes"] for r in rows(again, "feedstock")} == {"In stock": 3}
    assert total(again, "finishedGoods", "Units") == 4


def test_what_was_entered_by_the_day_counts_including_the_unit_cost(past):
    s, a, before = past
    rep = report(a, DAY2)
    assert {r["Status"]: r["Totes"] for r in rows(rep, "feedstock")} == {"In stock": 1, "Hold": 1}
    assert total(rep, "finishedGoods", "Units") == 1
    old, new = (next(r for r in rows(x, "reagents") if r["Item"] == "Citric Acid") for x in (before, rep))
    assert new["On hand"] - old["On hand"] == pytest.approx(40)
    assert (old["Unit cost"], new["Unit cost"]) == (2.5, 4)
    assert new["Total value"] == pytest.approx(new["On hand"] * 4) and old["Total value"] == pytest.approx(old["On hand"] * 2.5)
    assert [r["Date"] for r in rows(rep, "writeOffs")] == ["2026-03-15"] and rows(before, "writeOffs") == []


def test_a_change_late_in_the_evening_belongs_to_that_pacific_day(past):
    s, a, _ = past
    sql(s, "UPDATE balance_history SET at='2026-03-16T06:59:59Z' WHERE at='2026-03-15T20:00:00Z'")             # 23:59:59 on the 15th in daylight time: already the 16th in UTC
    assert total(report(a, "2026-03-15"), "feedstock", "Totes") == 2
    sql(s, "UPDATE balance_history SET at='2026-03-16T07:00:00Z' WHERE at='2026-03-16T06:59:59Z'")             # one second later is the 16th
    assert total(report(a, "2026-03-15"), "feedstock", "Totes") == 3 and total(report(a, "2026-03-16"), "feedstock", "Totes") == 2
    sql(s, "UPDATE balance_history SET at='2026-03-15T20:00:00Z' WHERE at='2026-03-16T07:00:00Z'")


def test_a_day_before_the_history_is_marked_as_an_estimate_everywhere(past):
    s, a, _ = past
    rep = report(a, "2026-02-27")
    for key, name in (("feedstock", "Feedstock (estimate)"), ("finishedGoods", "Finished goods (estimate)")):
        sec = section(rep, key)
        assert sec["title"] == name and sec["estimated"] and "exact balances start on 2026-03-01" in sec["notes"][0]
    assert all(t["sub"].startswith("estimate, ") for t in rep["tiles"] if t["label"] in ("Feedstock", "Finished goods"))
    assert "ESTIMATES" in rep["note"] and "ESTIMATES" not in report(a, DAY1)["note"]
    assert not any("estimate" in x["title"] for x in report(a, DAY1)["sections"])
    citric = next(r for r in rows(rep, "reagents") if r["Item"] == "Citric Acid")
    assert citric["Unit cost"] is not None and any("2026-03-01" in n for n in section(rep, "reagents")["notes"])
    book = zipfile.ZipFile(io.BytesIO(a.get(URL + "/xlsx?asOf=2026-02-27").body)).read("xl/worksheets/sheet2.xml").decode()
    for text in (a.get(URL + "/csv?asOf=2026-02-27").text, " ".join(pdf_words(a.get(URL + "/pdf?asOf=2026-02-27").body)).title().replace("Estimate", "estimate"), book):
        assert "Feedstock (estimate)" in text and "Finished Goods (estimate)" in text.replace("goods", "Goods")


# ---- the estimate for days before the history ----
@pytest.fixture(scope="module")
def older():
    """Records dated through 2026, in a database whose history only begins on 1 December 2026."""
    with Server() as s:
        a = s.admin_client()
        qm = s.make_user(role="user", isQualityManager=True, isProductionManager=True)[0]
        sql(s, "DELETE FROM tote_lots")
        ids = harvest_totes(a, 5, date="2026-03-01")
        for i, day in enumerate(("2026-03-05",) * 4 + ("2026-06-01",)):
            sql(s, "UPDATE tote_lots SET received_date=? WHERE id=?", (day, ids[i]))
        rid, f = finalize_run(a, ids[:2], pack=(("New 1,000 L IBC Tote", 10),))                # run date 2026-05-04
        assert f.ok, f.text
        at = lambda table, column, when, since: sql(s, "UPDATE %s SET %s=? WHERE id>?" % (table, column), (when, since))
        top = lambda table: sql(s, "SELECT COALESCE(MAX(id),0) FROM " + table)[0][0]
        at("tote_stability_log", "created_at", "2026-04-20T20:00:00Z", 0)                        # the totes were locked to the run on 20 April
        at("release_events", "created_at", "2026-05-04T22:00:00Z", 0)
        n = top("release_events")
        # released 10 May, 4 units moved 1 June, 3 shipped 10 July, 1 lost 1 August, the moved lot disposed 1 September
        sql(s, "UPDATE fg_lots SET status='on_hand' WHERE run_id=?", (rid,))
        sql(s, "UPDATE production_runs SET release_state='released' WHERE id=?", (rid,))
        sql(s, "INSERT INTO release_events (run_id, event_type, detail, created_at, entry_hash) VALUES (?, 'released', '{}', '2026-05-10T20:00:00Z', 'x')", (rid,))
        lot = lots_of(s, rid)[0]["id"]
        assert a.post("/api/locations", {"name": "Port Alberni"}).status in (200, 201, 409)
        assert a.post("/api/fg/%d/move" % lot, {"toLocation": "Port Alberni", "qty": 4, "date": "2026-06-01"}).ok
        cust = next(c for c in a.post("/api/customers", {"name": "Buyer"}).json["customers"] if c["name"] == "Buyer")["id"]
        r = a.post("/api/shipments", {"customerId": cust, "shipDate": "2026-07-10", "lines": [{"fgLotId": lot, "qty": 3}]})
        assert r.ok, r.text
        n = top("release_events")
        reason = next(x for x in a.get("/api/fg-adjust-reasons").json["reasons"] if x["key"] == "count")["id"]
        r = qm.put("/api/fg/%d" % lot, {"qty": 2, "reasonId": reason, "note": "count"})
        assert r.ok, r.text
        at("release_events", "created_at", "2026-08-01T20:00:00Z", n)
        child = [x for x in lots_of(s, rid) if x["id"] != lot][0]["id"]
        assert a.post("/api/dispose", {"type": "fg", "itemIds": [child], "reason": "leak", "date": "2026-09-01"}).ok
        # a tote: on hold from 1 July, moved on 1 August; another disposed on 1 October
        n = top("tote_stability_log")
        assert a.post("/api/totes/hold", {"ids": [ids[2]], "hold": True, "reason": "smell"}).ok
        at("tote_stability_log", "created_at", "2026-07-01T20:00:00Z", n)
        sql(s, "UPDATE tote_lots SET location='Port Alberni' WHERE id=?", (ids[2],))
        sql(s, "INSERT INTO location_moves (entity_type, entity_id, lot, from_location, to_location, moved_date, created_at) VALUES ('tote', ?, 'x', 'Cold', 'Port Alberni', '2026-08-01', '2026-08-01T20:00:00Z')", (ids[2],))
        assert a.post("/api/dispose", {"type": "tote", "itemIds": [ids[3]], "reason": "spoiled", "date": "2026-10-01"}).ok
        for table in ("location_moves", "shipments", "disposals"):
            sql(s, "UPDATE %s SET created_at='2026-11-01T00:00:00Z'" % table)
        # the history begins: keep only the picture of now
        sql(s, "DELETE FROM balance_history")
        s.restart()
        sql(s, "UPDATE balance_history SET at='2026-12-01T20:00:00Z'")
        yield s, s.admin_client()


def totes_on(a, day):
    out = {}
    for r in rows(report(a, day), "feedstock"):
        out[(r["Status"], r["Location"])] = out.get((r["Status"], r["Location"]), 0) + r["Totes"]
    return out


def fg_on(a, day):
    return {(r["Status"], r["Location"]): r["Units"] for r in rows(report(a, day), "finishedGoods")}


def test_the_estimate_puts_totes_back_by_their_dates(older):
    s, a = older
    assert totes_on(a, "2026-03-04") == {}                                                     # nothing received yet
    assert totes_on(a, "2026-03-05") == {("In stock", "Cold"): 4}
    assert totes_on(a, "2026-04-25") == {("WIP", "Cold"): 2, ("In stock", "Cold"): 2}           # locked to the run, not processed yet
    assert totes_on(a, "2026-05-04") == {("In stock", "Cold"): 2}                              # used on the run date
    assert totes_on(a, "2026-06-01") == {("In stock", "Cold"): 3}                              # the fifth tote arrives
    assert totes_on(a, "2026-07-15") == {("Hold", "Cold"): 1, ("In stock", "Cold"): 2}
    assert totes_on(a, "2026-08-01") == {("Hold", "Port Alberni"): 1, ("In stock", "Cold"): 2}
    assert totes_on(a, "2026-10-01") == {("Hold", "Port Alberni"): 1, ("In stock", "Cold"): 1}


def test_the_estimate_puts_finished_goods_back_by_their_dates(older):
    s, a = older
    home, away = "Port Edward Facility", "Port Alberni"
    assert fg_on(a, "2026-05-03") == {}
    assert fg_on(a, "2026-05-04") == {("Pending release", home): 10}
    assert fg_on(a, "2026-05-10") == {("On hand", home): 10}
    assert fg_on(a, "2026-06-01") == {("On hand", home): 6, ("On hand", away): 4}
    assert fg_on(a, "2026-07-10") == {("On hand", home): 3, ("On hand", away): 4}
    assert fg_on(a, "2026-08-01") == {("On hand", home): 2, ("On hand", away): 4}
    assert fg_on(a, "2026-09-01") == {("On hand", home): 2}


def test_the_estimate_meets_the_exact_balance_where_the_history_begins(older):
    s, a = older
    for look in (totes_on, fg_on):
        assert look(a, "2026-11-30") == look(a, "2026-12-01")
    assert not section(report(a, "2026-12-01"), "feedstock")["estimated"]


def test_a_status_whose_change_was_never_logged_stays_as_the_first_picture_shows_it(older):
    s, a = older
    run = sql(s, "SELECT MIN(run_id) FROM fg_lots")[0][0]
    lot = sql(s, "SELECT fg_lot_number FROM fg_lots WHERE run_id=? AND qty>0", (run,))[0][0]
    sql(s, "INSERT INTO release_events (run_id, event_type, detail, created_at, entry_hash) VALUES (?, 'fg_lot_edited', ?, '2026-10-05T20:00:00Z', 'y')",
        (run, '{"lot": "%s", "changes": {"status": {"from": "on_hand", "to": "hold"}}}' % lot))
    try:
        assert fg_on(a, "2026-10-10") == {("On hand", "Port Edward Facility"): 2}             # it is on hand when the history begins and no release from hold is logged
    finally:
        sql(s, "DELETE FROM release_events WHERE entry_hash='y'")


def test_a_used_tote_with_no_date_is_left_out_and_counted(older):
    s, a = older
    tote = sql(s, "SELECT id, run_id FROM tote_lots WHERE status='consumed' LIMIT 1")[0]
    sql(s, "UPDATE tote_lots SET run_id=NULL WHERE id=?", (tote[0],))
    try:
        rep = report(a, "2026-03-10")
        assert total(rep, "feedstock", "Totes") == 3 and any("1 used tote(s) have no production date" in n for n in section(rep, "feedstock")["notes"])
    finally:
        sql(s, "UPDATE tote_lots SET run_id=? WHERE id=?", (tote[1], tote[0]))


def test_the_status_of_a_lot_follows_its_release_events():
    f = K.release_status_at
    hold = ("fg_lot_edited", {"lot": "A", "changes": {"status": {"from": "on_hand", "to": "hold"}}})
    assert f([], False, "A") == "pending_release" and f([], True, "A") == "on_hand"
    assert (f([("released", {}), hold], False, "A"), f([("released", {}), hold], False, "B")) == ("hold", "on_hand")
    assert f([("released", {}), ("amendment_opened", {})], False, "A") == "hold"
    assert f([("released", {}), ("amendment_opened", {}), ("amendment_cancelled", {})], False, "A") == "on_hand"
    assert f([("released", {}), ("amendment_opened", {}), ("amendment_submitted", {})], False, "A") == "pending_release"
    assert f([("release_rejected", {})], False, "A") == "hold" and f([("release_rejected", {}), ("reopened", {})], False, "A") == "pending_release"


def test_write_offs_cover_the_year_to_date_only(past):
    s, a, _ = past
    sql(s, "INSERT INTO disposals (entity_type, ref, qty, unit, reason, disposed_by, disposed_date, created_at) VALUES ('consumable','Old acid',5,'kg','expired','NW','2025-12-31','2025-12-31T20:00:00Z')")
    sql(s, "INSERT INTO disposals (entity_type, ref, qty, unit, reason, disposed_by, disposed_date, created_at) VALUES ('consumable','New acid',6,'kg','expired','NW','2026-01-01','2026-01-01T20:00:00Z')")
    assert [r["Item"] for r in rows(report(a, DAY1), "writeOffs")] == ["New acid"]
    assert section(report(a, DAY1), "writeOffs")["title"] == "Write-offs, 2026-01-01 to 2026-03-10"
    assert [r["Item"] for r in rows(report(a, "2025-12-31"), "writeOffs")] == ["Old acid"]


# ---- cost and stock that is missing or odd ----
def test_no_cost_is_said_and_left_out_and_negative_stock_is_flagged(srv, admin):
    cid = sql(srv, "SELECT id FROM consumables WHERE name='Potassium Sorbate'")[0][0]
    assert admin.put("/api/consumables/%d" % cid, {"costPerUnit": None}).ok
    other = sql(srv, "SELECT id, on_hand FROM consumables WHERE name='Sodium Benzoate'")[0]
    assert admin.put("/api/consumables/%d" % other[0], {"costPerUnit": 2}).ok
    assert admin.post("/api/consumables/%d/adjust" % other[0], {"delta": -(other[1] + 10), "reason": "spill"}).ok
    sec = section(report(admin), "reagents")
    text = {t[1]: t for t in sec["text"]}
    assert text["Potassium Sorbate"][4:] == ["No cost", ""]
    assert text["Sodium Benzoate"][2] == "-10" and text["Sodium Benzoate"][5] == "> -$100"
    assert any("no unit cost" in n for n in sec["notes"]) and any("negative stock" in n for n in sec["notes"])
    assert sec["total"][-1] == pytest.approx(sum(r[5] for r in sec["rows"] if r[5] is not None))


def test_cip_agents_are_marked_and_packaging_is_apart(admin):
    rep = report(admin)
    names = [r["Item"] for r in rows(rep, "reagents")]
    cip = [n.endswith(" (CIP)") for n in names]
    assert "CIP Acid (CIP)" in names and cip == sorted(cip) and not cip[0]                     # the reagents come first, then the CIP agents
    js = open(os.path.join(K.PUBLIC_DIR, "app.js"), encoding="utf-8").read().split("async function pageConsumables")[1].split("\nasync function")[0]
    assert "(a.isCipAgent ? 1 : 0) - (b.isCipAgent ? 1 : 0)" in js                              # and so on Inventory Items
    assert "New 1,000 L IBC Tote" in [r["Item"] for r in rows(rep, "packaging")]


def test_the_text_of_a_value():
    assert [K.report_cell("cost", v) for v in (45, 0.0525, 1.5, None, 0)] == ["$45.00", "$0.0525", "$1.50", "No cost", "$0.00"]
    assert [K.report_cell("money", v) for v in (97384.32, 5400, 99.99, 0, None, -250, -20)] == ["$97,300", "$5,400", "<$100", "$0", "", "-$200", "> -$100"]
    assert [K.report_cell("hundred", v) for v in (297941.4, 19083, 100, 99.9, 0, 299.9999999)] == ["297,900", "19,000", "100", "<100", "0", "300"]
    assert K.report_cell("qty", 12.5) == "12.5" and K.report_cell("int", 1234) == "1,234"


def test_a_product_with_no_sku_yet_says_so():
    with Server() as s:
        a = s.admin_client()
        finished_run(a, 1, sku="SACC-LKE")
        assert [r["SKU"] for r in rows(report(a), "finishedGoods")] == ["Sugar Kelp Extract (no SKU yet)"]


# ---- the exports ----
def pdf_words(raw):
    assert raw[:5] == b"%PDF-"
    out = []
    for m in re.finditer(rb"/FlateDecode /Length (\d+)|/Length (\d+) /Filter /FlateDecode >>\nstream\n", raw):
        if m.group(2):
            import zlib
            body = zlib.decompress(raw[m.end():m.end() + int(m.group(2))]).decode("cp1252")
            out += [t.replace("\\(", "(").replace("\\)", ")") for t in re.findall(r"Td \((.*?)\) Tj", body)]
    return out


def test_pdf_excel_and_csv_hold_the_numbers_of_the_screen(past):
    s, a, _ = past
    rep = report(a, DAY2)
    table = list(csv.reader(io.StringIO(a.get(URL + "/csv?asOf=" + DAY2).body.decode("utf-8-sig"))))
    x = a.get(URL + "/xlsx?asOf=" + DAY2)
    z = zipfile.ZipFile(io.BytesIO(x.body))
    book = " ".join(z.read(n).decode("utf-8") for n in z.namelist() if n.startswith("xl/worksheets/"))
    pdf = " ".join(pdf_words(a.get(URL + "/pdf?asOf=" + DAY2).body))
    for sec in rep["sections"]:
        at = table.index([sec["title"]])
        body = table[at + 2:at + 2 + len(sec["rows"])]
        for got, raw, text in zip(body, sec["rows"], sec["text"]):
            shown = [K.report_value(c["kind"], v) for c, v in zip(sec["columns"], raw)]
            assert [float(g) if isinstance(v, (int, float)) else g for g, v in zip(got, shown)] == [t if v is None else v for v, t in zip(shown, text)]
        for raw, text in list(zip(sec["rows"], sec["text"])) + ([(sec["total"], sec["totalText"])] if sec["total"] else []):
            for c, v, t in zip(sec["columns"], raw, text):
                v = K.report_value(c["kind"], v)
                if isinstance(v, (int, float)):
                    assert "<v>%s</v>" % K._xlsx_numstr(v) in book
                    assert t in pdf
    assert len(z.namelist()) and len([n for n in z.namelist() if n.startswith("xl/worksheets/")]) == 5                   # the summary, feedstock + finished goods, packaging, reagents, write-offs
    assert "Page 1 of" in pdf and "CASCADIA SEAWEED" in pdf and "As of 2026-03-20" in pdf and "Generated" in pdf


def test_downloads_have_a_name_and_print_opens_the_same_pdf_in_the_browser(admin):
    inline, saved = admin.get(URL + "/pdf"), admin.get(URL + "/pdf?dl=1")
    assert inline.headers["Content-Disposition"].startswith("inline") and saved.headers["Content-Disposition"].startswith("attachment")
    assert b"/OpenAction" in admin.get(URL + "/pdf?print=1").body and b"/OpenAction" not in inline.body                # Print: the PDF asks for the print window itself
    for fmt, kind in (("csv", "text/csv"), ("xlsx", "spreadsheetml")):
        r = admin.get(URL + "/" + fmt)
        assert r.headers["Content-Disposition"].startswith("attachment") and "kelpworks-ending-balance-" in r.headers["Content-Disposition"] and kind in r.headers["Content-Type"]


def test_a_text_that_starts_like_a_formula_is_made_harmless_in_the_csv():
    rep = {"title": "T", "subtitle": "S", "generatedAt": "x", "generatedBy": "y", "note": "n", "sections": [
        {"title": "A", "columns": [{"label": "a", "kind": "text"}, {"label": "b", "kind": "qty"}], "rows": [["=1+1", -5]], "text": [["=1+1", "-5"]], "total": None, "notes": []}]}
    assert "'=1+1,-5" in K.report_csv(rep).decode("utf-8")


def test_a_long_report_repeats_the_headings_on_every_page():
    n = 120
    sec = {"title": "Reagents", "available": True, "columns": [{"label": "Item", "kind": "text", "width": 30}, {"label": "Heading X", "kind": "qty", "width": 10}],
           "rows": [["Item %d" % i, i] for i in range(n)], "text": [["Item %d" % i, str(i)] for i in range(n)], "totalText": ["Total", "7140"], "total": ["Total", 7140], "notes": []}
    raw = K.report_pdf({"title": "T", "subtitle": "S", "asOf": "2026-01-01", "generatedAt": "x", "generatedBy": "y", "note": "n", "tiles": [{"label": "a", "value": "1", "sub": ""}], "sections": [sec]})
    words = pdf_words(raw)
    pages = words.count("CASCADIA SEAWEED")
    assert pages > 1 and words.count("Heading X") == pages and "Page %d of %d" % (pages, pages) in words


def beside_report(left, right):
    def sec(title, n, beside):
        rows = [["%s %d" % (title, i), i] for i in range(n)]
        return {"title": title, "available": True, "beside": beside, "columns": [{"label": title + " name", "kind": "text", "width": 30}, {"label": "Qty", "kind": "int", "width": 10}],
                "rows": rows, "text": [[a, str(b)] for a, b in rows], "levels": [0] * n, "depth": 0, "total": ["Total", 7], "totalText": ["Total", "7"], "notes": ["note of " + title]}
    last = sec("After", 2, False)
    return {"title": "T", "subtitle": "S", "asOf": "2026-01-01", "generatedAt": "x", "generatedBy": "y", "note": "n", "tiles": [], "sections": [sec("Left", left, False), sec("Right", right, True), last]}


def pdf_places(raw):
    """[{word: (x, y)}] per page."""
    import zlib
    return [{t: (float(x), float(y)) for x, y, t in re.findall(r"([\d.]+) ([\d.]+) Td \((.*?)\) Tj", zlib.decompress(raw[m.end():m.end() + int(m.group(1))]).decode("cp1252"))}
            for m in re.finditer(rb"/Length (\d+) /Filter /FlateDecode >>\nstream\n", raw)]


@pytest.mark.parametrize("left,right", [(100, 5), (5, 100), (3, 3)], ids=["left-longer", "right-longer", "short"])
def test_the_pdf_draws_two_sections_side_by_side_and_each_runs_on_by_itself(left, right):
    K_tiles = beside_report(left, right)
    K_tiles["tiles"] = [{"label": "a", "value": "1", "sub": ""}]
    pages = pdf_places(K.report_pdf(K_tiles))
    (lx, ly), (rx, ry) = pages[0]["Left 0"], pages[0]["Right 0"]
    assert ly == ry and rx > lx + 40                                                           # they start at the same height
    assert len(pages) == (1 if left == right else len(pages)) and all("CASCADIA SEAWEED" in p for p in pages)
    words = {w for p in pages for w in p}
    assert {"Left %d" % i for i in range(left)} | {"Right %d" % i for i in range(right)} <= words
    long, n = ("Left", left) if left > right else ("Right", right)
    end = next(i for i, p in enumerate(pages) if "%s %d" % (long, n - 1) in p)
    after = next(i for i, p in enumerate(pages) if "After 0" in p)
    assert after > end or (after == end and pages[after]["After 0"][1] < pages[end]["%s %d" % (long, n - 1)][1])          # what follows starts below the longer one
    assert abs(pages[after]["After 0"][0] - lx) < 2                                                   # and has the full width again
    for p in pages[1:end + 1]:
        assert long + " name" in p                                                              # headings repeat


def test_excel_puts_the_two_tables_on_one_sheet_next_to_each_other():
    z = zipfile.ZipFile(io.BytesIO(K.report_xlsx(beside_report(2, 4))))
    assert 'name="Left + Right"' in z.read("xl/workbook.xml").decode()
    sheet = z.read("xl/worksheets/sheet2.xml").decode()
    at = dict((t, ref) for ref, t in re.findall(r'<c r="([A-Z]+\d+)"[^>]*><is><t[^>]*>([^<]*)</t>', sheet))
    assert (at["Left name"], at["Right name"], at["Left 0"], at["Right 0"], at["Right 3"]) == ("A3", "D3", "A4", "D4", "D7")
    assert at["Left: note of Left"] == "A9" and at["Right: note of Right"] == "A10"             # under both tables


def test_finished_goods_is_beside_feedstock(admin):
    rep = report(admin)
    assert [s["key"] for s in rep["sections"]] == ["feedstock", "finishedGoods", "packaging", "reagents", "writeOffs"]
    assert [s["key"] for s in rep["sections"] if s.get("beside")] == ["finishedGoods"]
    js = open(os.path.join(K.PUBLIC_DIR, "app.js"), encoding="utf-8").read()
    assert "class: 'report-beside'" in js


def test_running_and_exporting_changes_no_record(srv, admin):
    def everything():
        conn = sqlite3.connect(srv.db_path)
        try:
            return [l for l in conn.iterdump() if "app_flags" not in l]
        finally:
            conn.close()
    admin.download_token()
    before = everything()
    for path in (URL, URL + "/pdf", URL + "/xlsx", URL + "/csv"):
        assert admin.get(path).ok
    assert everything() == before


# ---- start-up, upgrade, clean start ----
def test_a_restart_adds_nothing_and_a_change_made_without_the_triggers_is_picked_up(admin):
    with Server() as s:
        a = s.admin_client()
        harvest_totes(a, 2)
        count = lambda: sql(s, "SELECT COUNT(*) FROM balance_history")[0][0]
        n, began = count(), sql(s, "SELECT at FROM balance_history WHERE kind='start'")
        s.restart()
        assert count() == n and sql(s, "SELECT at FROM balance_history WHERE kind='start'") == began
        s._stop_process()                                           # an older release runs for a while: it has no triggers
        tote = sql(s, "SELECT MAX(id) FROM tote_lots")[0][0]
        for t in sql(s, "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'bh_%'"):
            sql(s, "DROP TRIGGER " + t[0])
        sql(s, "UPDATE tote_lots SET status='hold' WHERE id=?", (tote,))
        sql(s, "DELETE FROM tote_lots WHERE id=?", (tote - 1,))
        s._launch()
        assert count() == n + 2
        same_as_live(s, s.admin_client())


def test_an_existing_database_starts_its_history_at_the_upgrade():
    with Server() as s:
        a = s.admin_client()
        harvest_totes(a, 2)
        s._stop_process()
        for t in sql(s, "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'bh_%'"):
            sql(s, "DROP TRIGGER " + t[0])
        sql(s, "DROP TABLE balance_history")
        s._launch()
        same_as_live(s, s.admin_client())


def test_the_clean_start_tool_leaves_no_history_and_the_next_start_begins_a_new_one(tmp_path):
    import make_clean_backup as M
    with Server() as s:
        harvest_totes(s.admin_client(), 2)
        s._stop_process()
        out = str(tmp_path / "clean.db")
        M.clean_database(s.db_path, out)
        conn = sqlite3.connect(out)
        assert conn.execute("SELECT COUNT(*) FROM balance_history").fetchone()[0] == 0
        conn.close()
    with Server(db_path=out) as c:
        rep = same_as_live(c, c.admin_client())
        assert total(rep, "feedstock", "Totes") == 0


# ---- the screen (source checks: there is no Node on the PC) ----
def test_the_old_report_is_gone_and_every_report_has_its_filters():
    js = open(os.path.join(K.PUBLIC_DIR, "app.js"), encoding="utf-8").read()
    for gone in ("renderReport", "printReport", "openLedger", "exportReportCsv", "downloadReportXlsx", "/ledger?"):
        assert gone not in js.split("async function pageYieldUsage")[0], gone
    block = js.split("const REPORT_FILTERS = {")[1].split("\n};")[0]
    assert all("'%s':" % key in block for key in K.REPORTS)
    assert all(x in js for x in ("['Print',", "['PDF',", "['Excel',", "['CSV',"))
    assert "Ending Balance Report: balances and total value" in js
