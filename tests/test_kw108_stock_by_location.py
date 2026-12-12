"""KW-108: stock of one inventory item held at more than one location.

Decision N. Wrana 2026-12-10 (Open Decisions): an on-hand balance per location on the item (`consumable_stock`; `consumables.on_hand` stays the
total = the sum), lots stay item-wide; production runs, CIP and pre-processing draw from ONE processing site (a flag on the location list, Port Edward
Facility to start) and emptied IBCs return there; the location list is kept by an administrator and every change is logged.

* Receive, used outside production, count and the bulk update name a location (default the item's home location); a transfer moves stock between two
  locations with two ledger lines (who, when, why) and leaves the total and the lots unchanged.
* A location may go negative (stock never blocks a run).
* At upgrade every item's existing stock is placed at its old location text (else the processing site) without changing a total.
"""
import pytest

from factories import finalize_run, finished_run, harvest_totes, lots_of, sql
from harness import Server

PE, PA = "Port Edward Facility", "Port Alberni"


@pytest.fixture(scope="module")
def srv():
    with Server() as s:
        yield s


@pytest.fixture(scope="module")
def admin(srv):
    a = srv.admin_client()
    r = a.post("/api/locations", {"name": PA})
    assert r.ok or r.status == 409, r.text
    return a


@pytest.fixture(scope="module")
def plain(srv):
    return srv.make_user(role="user")[0]


def item(client, name):
    return next(c for c in client.get("/api/consumables").json["consumables"] if c["name"] == name)


def at(client, name, loc):
    return {s["location"]: s["onHand"] for s in item(client, name)["stock"]}.get(loc, 0)


def balanced(srv):
    """Every item's total equals the sum of its locations."""
    return sql(srv, "SELECT c.name FROM consumables c LEFT JOIN consumable_stock s ON s.consumable_id=c.id GROUP BY c.id"
                    " HAVING ABS(c.on_hand - COALESCE(SUM(s.on_hand),0)) > 1e-6") == []


# ---- the location list ----
def test_a_new_database_has_port_edward_as_the_processing_site_and_every_total_is_placed(srv, admin):
    ref = admin.get("/api/refdata").json
    assert ref["processingLocation"] == PE
    assert [l["name"] for l in ref["stockLocations"] if l["processing"]] == [PE]
    assert balanced(srv)


def test_only_an_administrator_changes_the_list_and_every_change_is_logged(srv, admin, plain):
    assert plain.post("/api/locations", {"name": "Somewhere"}).status == 403
    assert plain.get("/api/locations").ok                                                      # everyone reads it
    assert admin.post("/api/locations", {"name": "port alberni"}).status == 409                # one name, ignoring case
    assert admin.post("/api/locations", {"name": "Spare yard"}).ok
    assert admin.put("/api/locations", {"name": PE, "active": False}).status == 409             # the processing site stays in use
    assert admin.put("/api/locations", {"name": PE, "processing": False}).status == 400         # there is always one
    assert admin.put("/api/locations", {"name": "Spare yard", "active": False}).ok
    c = item(admin, "Citric Acid")
    r = admin.post("/api/consumables/%d/adjust" % c["id"], {"delta": 1, "reason": "x", "location": "Spare yard"})
    assert r.status == 400 and "not an active location" in r.text                               # a location switched off cannot take stock
    log = admin.get("/api/locations/log").json["log"]
    assert ("Spare yard", "Added") in {(l["key"], l["field"]) for l in log}
    assert ("Spare yard", "In use", "yes", "no") in {(l["key"], l["field"], l["old"], l["new"]) for l in log}
    assert plain.get("/api/locations/log").status == 403


def test_a_switched_off_location_leaves_every_picker_and_an_unused_one_can_be_deleted(srv, admin, plain):
    assert admin.post("/api/locations", {"name": "Old dock"}).ok
    assert "Old dock" in admin.get("/api/refdata").json["locations"]                         # the tote / finished-goods pickers
    assert admin.put("/api/locations", {"name": "Old dock", "active": False}).ok
    assert "Old dock" not in admin.get("/api/refdata").json["locations"]                     # switched off: offered nowhere
    assert plain.post("/api/locations/delete", {"name": "Old dock"}).status == 403
    assert admin.post("/api/locations/delete", {"name": PE}).status == 409                     # the processing site
    assert admin.post("/api/locations/delete", {"name": "Old dock"}).ok                        # nothing names it
    assert "Old dock" not in [l["name"] for l in admin.get("/api/locations").json["locations"]]
    assert ("Old dock", "Deleted") in {(l["key"], l["field"]) for l in admin.get("/api/locations/log").json["log"]}
    # a location a record names is only switched off, never deleted
    assert admin.post("/api/locations", {"name": "Busy yard"}).ok
    c = item(admin, "Citric Acid")
    assert admin.post("/api/consumables/%d/adjust" % c["id"], {"delta": 1, "reason": "x", "location": "Busy yard"}).ok
    row = next(l for l in admin.get("/api/locations").json["locations"] if l["name"] == "Busy yard")
    assert row["records"] >= 2                                                                  # the stock balance and the ledger line
    r = admin.post("/api/locations/delete", {"name": "Busy yard"})
    assert r.status == 409 and r.json.get("code") == "location_in_use"
    assert admin.post("/api/locations/delete", {"name": "Nowhere"}).status == 404


# ---- QAQC Hold is not a location: Hold is a tote status only (decision N. Wrana 2026-12-10) ----
def test_qaqc_hold_is_not_a_location_anywhere(srv, admin):
    assert "QAQC Hold" not in [l["name"] for l in admin.get("/api/locations").json["locations"]]
    assert "QAQC Hold" not in admin.get("/api/refdata").json["locations"]
    assert admin.post("/api/locations", {"name": "qaqc hold"}).status == 400                    # cannot be added back
    c = item(admin, "Citric Acid")
    for path, body in (("adjust", {"delta": 1, "reason": "x"}), ("count", {"counted": 5, "reason": "Stocktake correction"}),
                       ("transfer", {"fromLocation": PE, "qty": 1, "reason": "test"})):
        key = "toLocation" if path == "transfer" else "location"
        r = admin.post("/api/consumables/%d/%s" % (c["id"], path), dict(body, **{key: "QAQC Hold"}))
        assert r.status == 400 and "no longer a location" in r.text, (path, r.text)
    r = admin.post("/api/harvest", {"site": "JAM", "species": "SL", "harvestDate": "2026-05-04", "toteCount": 1, "totalKg": 200, "location": "QAQC Hold"})
    assert r.status == 400


def test_hold_and_release_keep_the_tote_where_it_is(srv, admin, plain):
    a, b = harvest_totes(admin, 2)
    sql(srv, "UPDATE tote_lots SET location=? WHERE id IN (?,?)", (PA, a, b))
    assert plain.post("/api/totes/hold", {"ids": [a, b], "hold": True, "reason": ""}).status == 400            # a reason is required
    r = plain.post("/api/totes/hold", {"ids": [a, b], "hold": True, "reason": "odour out of spec"})              # anyone may
    assert r.status == 200 and r.json["changed"] == 2, r.text
    assert sql(srv, "SELECT status, location FROM tote_lots WHERE id IN (?,?) ORDER BY id", (a, b)) == [("hold", PA), ("hold", PA)]
    assert ("Status", "in_stock", "hold", "odour out of spec") in sql(srv, "SELECT field, old_value, new_value, note FROM tote_stability_log WHERE tote_lot_id=?", (a,))
    # a move changes the location, never the status
    assert admin.post("/api/totes/%d/move" % a, {"toLocation": PE}).ok
    assert sql(srv, "SELECT status, location FROM tote_lots WHERE id=?", (a,)) == [("hold", PE)]
    assert plain.post("/api/totes/hold", {"ids": [a], "hold": False, "reason": "re-tested"}).ok
    assert sql(srv, "SELECT status, location FROM tote_lots WHERE id=?", (a,)) == [("in_stock", PE)]
    assert admin.post("/api/totes/move-bulk", {"ids": [a, b], "toLocation": PA}).ok
    assert sql(srv, "SELECT status, location FROM tote_lots WHERE id IN (?,?) ORDER BY id", (a, b)) == [("in_stock", PA), ("hold", PA)]
    # the old name given as a destination = put on hold where it is
    assert admin.post("/api/totes/%d/move" % a, {"toLocation": "QAQC Hold"}).ok
    assert sql(srv, "SELECT status, location FROM tote_lots WHERE id=?", (a,)) == [("hold", PA)]
    # a tote in a run cannot be held or released here (all or nothing)
    sql(srv, "UPDATE tote_lots SET status='wip' WHERE id=?", (b,))
    assert admin.post("/api/totes/hold", {"ids": [a, b], "hold": False, "reason": "x y z"}).status == 400
    assert sql(srv, "SELECT status FROM tote_lots WHERE id=?", (a,)) == [("hold",)]


def test_upgrade_moves_totes_off_qaqc_hold_to_where_they_were_and_keeps_them_on_hold():
    with Server() as s:
        a = s.admin_client()
        t1, t2, t3 = harvest_totes(a, 3)
        # an older database: QAQC Hold on the list, two totes sent there (one by a move, one by a rejection logged in the Stability log), one with no history
        sql(s, "INSERT OR IGNORE INTO locations (name) VALUES ('QAQC Hold')")
        sql(s, "INSERT INTO location_moves (entity_type,entity_id,lot,from_location,to_location,moved_date,created_at) VALUES ('tote',?,'x','Dock A','QAQC Hold','2026-06-01','2026-06-01')", (t1,))
        sql(s, "INSERT INTO tote_stability_log (tote_lot_id,user_name,field,old_value,new_value,created_at) VALUES (?,'NW','Location','Cold','QAQC Hold','2026-06-02')", (t2,))
        sql(s, "UPDATE tote_lots SET location='QAQC Hold', status='hold' WHERE id IN (?,?)", (t1, t2))
        sql(s, "UPDATE tote_lots SET location='QAQC Hold', status='in_stock' WHERE id=?", (t3,))
        sql(s, "DELETE FROM app_flags WHERE key='migrated_qaqc_hold_not_a_location_kw108'")
        s.restart()
        got = sql(s, "SELECT id, status, location FROM tote_lots WHERE id IN (?,?,?) ORDER BY id", (t1, t2, t3))
        site = sql(s, "SELECT name FROM locations WHERE is_processing=1")[0][0]
        assert got == [(t1, "hold", "Dock A"), (t2, "hold", "Cold"), (t3, "hold", site)]
        assert not sql(s, "SELECT 1 FROM locations WHERE name='QAQC Hold'")
        assert sql(s, "SELECT COUNT(*) FROM tote_stability_log WHERE field='Location' AND old_value='QAQC Hold' AND user_name='System'") == [(3,)]
        assert sql(s, "SELECT COUNT(*) FROM config_log WHERE key='kw108_hold'") == [(2,)]          # the first boot (nothing to move) and this one


# ---- PKG-003: 72 at Port Edward, 188 at Port Alberni ----
def test_one_item_shows_its_stock_at_each_location_and_the_total(srv, admin):
    c = item(admin, "Used 1,000 L IBC Tote")
    for loc, want in ((PE, 72), (PA, 188)):
        have = at(admin, c["name"], loc)
        if have != want:
            assert admin.post("/api/consumables/%d/count" % c["id"], {"counted": want, "reason": "Stocktake correction", "location": loc}).ok
    c = item(admin, "Used 1,000 L IBC Tote")
    assert {s["location"]: s["onHand"] for s in c["stock"]} == {PE: 72, PA: 188}
    assert c["onHand"] == 260
    lines = sql(srv, "SELECT location, reason FROM consumable_txns WHERE consumable_id=? AND reason LIKE 'Stocktake%%' ORDER BY id DESC LIMIT 2", (c["id"],))
    assert {l[0] for l in lines} == {PE, PA}                                                   # each count names its location


def test_a_count_is_judged_against_that_location_only(srv, admin):
    c = item(admin, "Citric Acid")
    assert admin.post("/api/consumables/%d/adjust" % c["id"], {"delta": 30, "reason": "found", "location": PA}).ok
    pe_before, total_before = at(admin, c["name"], PE), item(admin, c["name"])["onHand"]
    r = admin.post("/api/consumables/%d/count" % c["id"], {"counted": 25, "reason": "Stocktake correction", "location": PA}).json
    assert (r["previous"], r["delta"], r["location"]) == (30, -5, PA)
    assert at(admin, c["name"], PE) == pe_before and item(admin, c["name"])["onHand"] == round(total_before - 5, 6)


# ---- transfers ----
def test_a_transfer_moves_stock_keeps_the_total_and_records_who_when_and_why(srv, admin):
    c = item(admin, "Used 1,000 L IBC Tote")
    before = c["onHand"]
    url = "/api/consumables/%d/transfer" % c["id"]
    assert admin.post(url, {"fromLocation": PA, "toLocation": PA, "qty": 1, "reason": "same"}).status == 400
    assert admin.post(url, {"fromLocation": PA, "toLocation": PE, "qty": 1, "reason": ""}).status == 400
    assert admin.post(url, {"fromLocation": PA, "toLocation": PE, "qty": 0, "reason": "trucked"}).status == 400
    assert admin.post(url, {"fromLocation": PA, "toLocation": PE, "qty": 1.5, "reason": "trucked"}).status == 400     # a container moves in whole units
    assert admin.post(url, {"fromLocation": PA, "toLocation": "Nowhere", "qty": 1, "reason": "trucked"}).status == 400
    r = admin.post(url, {"fromLocation": PA, "toLocation": PE, "qty": 20, "reason": "trucked to Port Edward"})
    assert r.ok, r.text
    assert r.json["onHand"] == before
    assert {s["location"]: s["onHand"] for s in r.json["stock"]} == {PE: 92, PA: 168}
    lines = sql(srv, "SELECT delta, location, reason, user_name FROM consumable_txns WHERE consumable_id=? ORDER BY id DESC LIMIT 2", (c["id"],))
    assert sorted((l[0], l[1]) for l in lines) == [(-20, PA), (20, PE)]
    assert all("trucked to Port Edward" in l[2] and l[3] for l in lines)
    hist = admin.get("/api/consumables/%d/history" % c["id"]).json["history"]
    assert {h["location"] for h in hist[:2]} == {PA, PE}


def test_a_transfer_leaves_the_lots_alone(srv, admin):
    c = item(admin, "Potassium Sorbate")
    lot = admin.post("/api/consumables/%d/receive" % c["id"], {"location": PA, "lines": [{"qty": 10, "supplierLot": "KS-108"}]})
    assert lot.ok, lot.text
    assert at(admin, c["name"], PA) == 10                                                     # received where it was put away
    lid = lot.json["lot"]["id"]
    uses = sql(srv, "SELECT COUNT(*) FROM lot_uses")[0][0]
    assert admin.post("/api/consumables/%d/transfer" % c["id"], {"fromLocation": PA, "toLocation": PE, "qty": 4, "reason": "for the next run"}).ok
    assert sql(srv, "SELECT qty_remaining FROM consumable_lots WHERE id=?", (lid,))[0][0] == 10
    assert sql(srv, "SELECT COUNT(*) FROM lot_uses")[0][0] == uses


# ---- production draws from the processing site ----
def test_a_run_and_cip_use_the_processing_site_and_a_location_may_go_negative(srv, admin):
    rid = finished_run(admin)
    lot = sql(srv, "SELECT processing_lot FROM production_runs WHERE id=?", (rid,))[0][0]
    locs = {r[0] for r in sql(srv, "SELECT location FROM consumable_txns WHERE ref=?", (lot,))}
    assert locs == {PE}                                                                        # reagents, packaging and the emptied IBCs
    cip = item(admin, "CIP Caustic")
    r = admin.post("/api/cip", {"startedAt": "2026-06-01T08:00", "equipment": "Tank 5A", "chemicals": [{"consumableId": cip["id"], "qty": 4}]})
    assert r.ok, r.text
    assert sql(srv, "SELECT location FROM consumable_txns WHERE consumable_id=? ORDER BY id DESC LIMIT 1", (cip["id"],))[0][0] == PE
    # move the processing site: the next run draws at Port Alberni, which goes negative without blocking anything
    assert admin.put("/api/locations", {"name": PA, "processing": True}).ok
    try:
        rid2 = finished_run(admin)
        lot2 = sql(srv, "SELECT processing_lot FROM production_runs WHERE id=?", (rid2,))[0][0]
        assert {r[0] for r in sql(srv, "SELECT location FROM consumable_txns WHERE ref=?", (lot2,))} == {PA}
        new_ibc = item(admin, "New 1,000 L IBC Tote")
        assert at(admin, new_ibc["name"], PA) < 0                                                # negative at a location: allowed
        assert item(admin, "New 1,000 L IBC Tote")["onHand"] == sum(s["onHand"] for s in new_ibc["stock"])
    finally:
        assert admin.put("/api/locations", {"name": PE, "processing": True}).ok
    assert balanced(srv)
    assert [i for i in admin.get("/api/integrity").json["issues"] if i["area"] == "Stock by location"] == []


def test_the_bulk_update_sets_one_location_when_the_file_names_it(srv, admin):
    c = item(admin, "Sodium Benzoate")
    pe = at(admin, c["name"], PE)
    r = admin.post("/api/consumables/bulk", {"csvText": "name,onHand,location\nSodium Benzoate,7,%s\n" % PA})
    assert r.ok, r.text
    assert at(admin, c["name"], PA) == 7 and at(admin, c["name"], PE) == pe
    assert admin.post("/api/consumables/bulk", {"csvText": "name,onHand,location\nSodium Benzoate,7,Nowhere\n"}).status == 400


def test_the_integrity_check_reports_a_total_that_the_locations_do_not_hold(srv, admin):
    c = item(admin, "CIP Acid")
    sql(srv, "UPDATE consumables SET on_hand=on_hand+3 WHERE id=?", (c["id"],))
    try:
        issues = [i for i in admin.get("/api/integrity").json["issues"] if i["area"] == "Stock by location"]
        assert len(issues) == 1 and "CIP Acid" in issues[0]["message"]
    finally:
        sql(srv, "UPDATE consumables SET on_hand=on_hand-3 WHERE id=?", (c["id"],))


# ---- an existing database ----
def test_an_older_database_gets_its_stock_placed_once_without_changing_a_total():
    with Server() as s:
        a = s.admin_client()
        assert a.post("/api/consumables/%d/adjust" % item(a, "Citric Acid")["id"], {"delta": 12.5, "reason": "x"}).ok
        # as a database from before KW-108: no balances, no location on the ledger, one item with an old location text
        sql(s, "DELETE FROM consumable_stock")
        sql(s, "UPDATE consumable_txns SET location=NULL")
        sql(s, "UPDATE locations SET is_processing=0")
        sql(s, "UPDATE consumables SET location='Port Alberni' WHERE name='Citric Acid'")
        sql(s, "DELETE FROM app_flags WHERE key='migrated_stock_by_location_kw108'")
        totals = dict(sql(s, "SELECT name, on_hand FROM consumables"))
        sql(s, "DELETE FROM config_log WHERE key='kw108_stock'")                                  # the line the new database wrote at its first start
        s.restart()
        assert dict(sql(s, "SELECT name, on_hand FROM consumables")) == totals                     # no total moves
        assert balanced(s)
        a = s.admin_client()
        assert {x["location"]: x["onHand"] for x in item(a, "Citric Acid")["stock"]} == {"Port Alberni": totals["Citric Acid"]}
        held_elsewhere = [n for n, q in totals.items() if q and n != "Citric Acid"]
        assert held_elsewhere and all(at(a, n, PE) == totals[n] for n in held_elsewhere)          # no location text: the processing site
        log = sql(s, "SELECT new_value FROM config_log WHERE area='location' AND key='kw108_stock'")
        assert len(log) == 1 and "Citric Acid" in log[0][0]
        s.restart()                                                                            # once only
        assert len(sql(s, "SELECT 1 FROM config_log WHERE key='kw108_stock'")) == 1
        assert dict(sql(s, "SELECT name, on_hand FROM consumables")) == totals


# ---- a production run's location (its finished-goods lots take it) ----
def test_a_run_location_must_be_on_the_list_and_its_finished_goods_take_it(srv, admin):
    """One place, one spelling: the historical import once wrote "Port Edward" next to "Port Edward Facility" on finished-goods lots."""
    base = {"sku": "KELPIVEX", "toteIds": [], "feedstockDetails": {}, "runDate": "2026-05-04", "operators": "NW"}
    for bad in ("Port Edward", "QAQC Hold"):
        r = admin.post("/api/production/drafts", dict(base, location=bad))
        assert r.status == 400 and r.json.get("code") == "unknown_location", r.text
    rid = admin.post("/api/production/drafts", dict(base, location="")).json["run"]["id"]
    assert sql(srv, "SELECT location FROM production_runs WHERE id=?", (rid,)) == [(PE,)]              # blank = the processing site
    r = admin.put("/api/production/drafts/%d/autosave" % rid, {"location": "port alberni"})
    assert r.ok and sql(srv, "SELECT location FROM production_runs WHERE id=?", (rid,)) == [(PA,)]     # spelled as the list spells it
    assert admin.put("/api/production/drafts/%d/autosave" % rid, {"location": "Nowhere"}).status == 400
    # an older run whose text is not on the list keeps it when the same value is saved again, and cannot be changed to another unknown text
    sql(srv, "UPDATE production_runs SET location='Port Edward' WHERE id=?", (rid,))
    assert admin.put("/api/production/drafts/%d/autosave" % rid, {"location": "Port Edward"}).ok
    assert admin.put("/api/production/drafts/%d" % rid, dict(base, location="Port Edward")).ok
    assert admin.put("/api/production/drafts/%d" % rid, dict(base, location="Port Edwards")).status == 400
    # finalize: every finished-goods lot of the run takes the run's location
    totes = harvest_totes(admin, 1)
    rid2, _ = finalize_run(admin, totes, finalize=False)
    body = {"sku": "KELPIVEX", "toteIds": totes, "runDate": "2026-05-04", "operators": "NW", "location": "Port Edward"}
    r = admin.post("/api/production/drafts/%d/finalize" % rid2, body)
    assert r.status == 400 and r.json.get("code") == "unknown_location"
    rid3 = finished_run(admin)
    assert {r[0] for r in sql(srv, "SELECT location FROM fg_lots WHERE run_id=?", (rid3,))} == {PE}
    assert lots_of(srv, rid3)


def test_glenwood_warehouse_leaves_the_list_and_what_is_there_goes_to_port_alberni():
    """Decision N. Wrana 2026-12-12: Glenwood Warehouse is removed everywhere; its records move to Port Alberni (logged), history keeps its text."""
    with Server() as s:
        a = s.admin_client()
        assert "Glenwood Warehouse" not in [l["name"] for l in a.get("/api/locations").json["locations"]]      # a new database never has it (seed)
        assert a.post("/api/locations", {"name": "Glenwood Warehouse"}).ok                                       # as an older database
        t, bay = harvest_totes(a, 2)
        assert a.post("/api/totes/%d/move" % t, {"toLocation": "Glenwood Warehouse"}).ok
        sql(s, "UPDATE tote_lots SET location='Glenwood Warehouse - Bay 2' WHERE id=?", (bay,))                     # a typed variant of the same place
        cid = item(a, "Citric Acid")["id"]
        assert a.post("/api/consumables/%d/adjust" % cid, {"delta": 4, "reason": "x", "location": "Glenwood Warehouse"}).ok
        sql(s, "UPDATE consumables SET location='Glenwood Warehouse' WHERE id=?", (cid,))
        before_pa, total = at(a, "Citric Acid", PA), item(a, "Citric Acid")["onHand"]
        sql(s, "DELETE FROM app_flags WHERE key='migrated_glenwood_to_port_alberni_kw108'")
        s.restart()
        a = s.admin_client()
        assert "Glenwood Warehouse" not in [l["name"] for l in a.get("/api/locations").json["locations"]]
        assert sql(s, "SELECT location FROM tote_lots WHERE id IN (?,?)", (t, bay)) == [(PA,), (PA,)]
        assert sql(s, "SELECT old_value, new_value FROM tote_stability_log WHERE tote_lot_id=? AND field='Location' AND user_name='System'", (t,)) == [("Glenwood Warehouse", PA)]
        assert sql(s, "SELECT COUNT(*) FROM location_moves WHERE entity_id=? AND from_location='Glenwood Warehouse' AND to_location=?", (t, PA)) == [(1,)]
        assert at(a, "Citric Acid", PA) == before_pa + 4 and item(a, "Citric Acid")["onHand"] == total and balanced(s)    # no total moves
        assert item(a, "Citric Acid")["location"] == PA
        assert sql(s, "SELECT COUNT(*) FROM consumable_txns WHERE location='Glenwood Warehouse'") == [(1,)]             # history keeps its text
        assert len(sql(s, "SELECT 1 FROM config_log WHERE key='kw108_glenwood'")) == 2
        s.restart()                                                                                                   # once only
        assert len(sql(s, "SELECT 1 FROM config_log WHERE key='kw108_glenwood'")) == 2


def test_move_windows_offer_only_list_locations_and_finished_goods_edit_is_units_only():
    """KW-108 (decision N. Wrana 2026-12-12), source check: every Move window chooses from the location list (no free text, so no QAQC Hold or a second
    spelling); Finished Goods has Put on hold / Release from hold (Quality Manager) and an Edit that changes the units only, for a listed reason."""
    import os, re
    src = open(os.path.join(os.path.dirname(__file__), "..", "public", "app.js"), encoding="utf-8").read()
    for fn in ("bulkMoveTotes", "moveTote", "moveFG", "bulkMoveFG"):
        body = re.search(r"function %s\(.*?\n}\n" % fn, src, re.S).group(0)
        assert "locationPicker(" in body and "editableSelect(" not in body, fn
    assert "qaqc hold" not in src.lower().split("function locationpicker")[0].split("function bulkmovetotes")[1][:3000]
    edit = re.search(r"function editFG\(.*?\n}\n", src, re.S).group(0)
    assert "f_status" not in edit and "f_loc" not in edit and "reasonId" in edit and "lossReportNo" in edit
    assert "['Edit', () => editFG" not in src and "['Edit units', () => editFG(f)]" in src
    assert "['Put on hold', () => holdFG([f], true)]" in src and "['Release from hold', () => holdFG([f], false)]" in src
    assert "api('POST', '/fg/hold'" in src and "drawAdminFgReasons(v)" in src


def test_a_partial_move_numbers_the_moved_units_like_every_other_split(srv, admin):
    """KW-108 (N. Wrana 2026-12-12): moving part of a finished-goods lot gives the moved units <original lot>-n, counted on the original lot (the number on the
    containers); the destination is a column, never part of the number (it used to be appended: "-PORTAL"). More units to the same place join that row."""
    admin.post("/api/locations", {"name": "Kodiak Yard"})
    rid = finished_run(admin, pack=(("New 1,000 L IBC Tote", 5),))
    lot = lots_of(srv, rid)[0]
    assert lot["qty"] == 5
    assert admin.post("/api/fg/%d/move" % lot["id"], {"toLocation": "Port Alberni", "qty": 2}).ok
    assert admin.post("/api/fg/%d/move" % lot["id"], {"toLocation": "Port Alberni", "qty": 1}).ok         # joins the row already there
    assert admin.post("/api/fg/%d/move" % lot["id"], {"toLocation": "Kodiak Yard", "qty": 1}).ok
    rows = {r[0]: r[1:] for r in sql(srv, "SELECT fg_lot_number, qty, location, parent_lot_id FROM fg_lots WHERE run_id=?", (rid,))}
    n = lot["number"]
    assert rows == {n: (1.0, "Port Edward Facility", None), n + "-1": (3.0, "Port Alberni", lot["id"]), n + "-2": (1.0, "Kodiak Yard", lot["id"])}
    child = sql(srv, "SELECT id FROM fg_lots WHERE fg_lot_number=?", (n + "-1",))[0][0]
    assert admin.post("/api/fg/%d/move" % child, {"toLocation": "Kodiak Yard", "qty": 1}).ok              # part of a split row: still counted on the original
    assert admin.post("/api/fg/%d/move" % child, {"toLocation": "Port Edward Facility", "qty": 1}).ok
    numbers = [r[0] for r in sql(srv, "SELECT fg_lot_number FROM fg_lots WHERE run_id=? ORDER BY id", (rid,))]
    assert numbers == [n, n + "-1", n + "-2"] and not any(x.upper().endswith(("PORTAL", "KODIAK", "PORTED")) for x in numbers)
