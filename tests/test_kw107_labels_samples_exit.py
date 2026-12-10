"""KW-107: finished-good labels and Sample Point vessels leave inventory.

* No label item and no sample-container item exists in Inventory Items; nothing creates one, nothing deducts one (packaging, finalize, Assign SKU,
  Sample Point rows), and the item numbers LBL / SMP are no longer handed out.
* The Sample Point vessels are an admin-edited list (`sample_containers`, Admin > Sample containers, `/api/sample-containers`): name, what one holds,
  in use; every change goes to config_log; the defaults and the requisition volume read it.
* An existing database: every label item and every sample-container item is deleted ONCE with everything that hangs on it (decision N. Wrana 2026-12-10),
  each leaving a deleted_records row; a vessel a run's packaging uses stays as an ordinary packaging container.
* FG label PRINTING is untouched (client-side) and `fg_skus.uses_labels` still marks the KW-32 "no SKU yet" products.
"""
import json
import sqlite3

import pytest

import kelp_erp_server as K
from factories import finalize_run, finished_run, harvest_totes, sql
from harness import Server

STANDARD = {"sample_falcon_50ml": ("50 mL falcon tube", 50.0, "mL"), "sample_bag_100g": ("100 g sample bag", 100.0, "g"),
            "sample_bottle_1l": ("1 L bottle", 1000.0, "mL"), "sample_bottle_2l": ("2 L bottle", 2000.0, "mL")}


@pytest.fixture(scope="module")
def srv():
    with Server() as s:
        yield s


@pytest.fixture(scope="module")
def admin(srv):
    return srv.admin_client()


@pytest.fixture(scope="module")
def plain(srv):
    return srv.make_user(role="user")[0]


def containers(client):
    return client.get("/api/sample-containers").json["containers"]


# ---- a new database ----
def test_a_new_database_has_no_label_or_sample_container_items_and_no_lbl_or_smp_numbers(srv, admin):
    assert sql(srv, "SELECT COUNT(*) FROM consumables WHERE label_sku_code IS NOT NULL OR label_package IS NOT NULL OR COALESCE(is_sample_container,0)=1")[0][0] == 0
    items = admin.get("/api/consumables").json["consumables"]
    assert not [c for c in items if (c["itemNumber"] or "")[:3] in ("LBL", "SMP")]
    assert not [c for c in items if "labelSku" in c or "isSampleContainer" in c]
    assert not [c for c in admin.get("/api/refdata").json["containers"] if "isSampleContainer" in c]


def test_the_standard_sample_containers_are_on_the_list_with_what_they_hold(srv, admin):
    got = {c["key"]: (c["name"], c["amount"], c["unit"]) for c in containers(admin) if c["key"]}
    assert got == STANDARD
    assert all(c["active"] for c in containers(admin))
    assert [c["name"] for c in admin.get("/api/refdata").json["sampleContainers"]] == [c["name"] for c in containers(admin)]


def test_an_item_cannot_be_added_as_a_label_or_a_sample_container(srv, admin):
    assert admin.post("/api/consumables", {"labelSku": "KELPIVEX", "labelPackage": "New 1,000 L IBC Tote"}).status == 400
    r = admin.post("/api/consumables", {"name": "Vial 10 mL", "unit": "ea", "isContainer": True, "isSampleContainer": True})
    assert r.status == 400 and "Sample containers" in r.text


# ---- a production run moves no label or sample-container stock ----
def test_a_run_with_sample_points_and_packaging_moves_only_container_stock(srv, admin):
    rid, f = finalize_run(admin, harvest_totes(admin, 1), sku="KELPIVEX")
    assert f.ok, f.text
    lot = sql(srv, "SELECT processing_lot FROM production_runs WHERE id=?", (rid,))[0][0]
    reasons = [r[0] for r in sql(srv, "SELECT t.reason FROM consumable_txns t WHERE t.ref=?", (lot,))]
    assert reasons and not [r for r in reasons if r.startswith("Sample point") or r.startswith("FG labels")]
    pts = admin.get("/api/production/%d/sample-points" % rid).json["samplePoints"]
    assert "50 mL falcon tube" in {p["container"] for p in pts}                                   # the default samples still name their container
    assert sql(srv, "SELECT COUNT(*) FROM run_label_commits")[0][0] == 0


def test_changing_a_sample_point_container_or_quantity_moves_no_stock(srv, admin):
    rid, _ = finalize_run(admin, harvest_totes(admin, 1), finalize=False)
    before = sql(srv, "SELECT COUNT(*) FROM consumable_txns")[0][0]
    added = admin.post("/api/production/%d/sample-points" % rid, {"stage": "packaging"}).json["samplePoints"][-1]
    url = "/api/production/%d/sample-points/%d" % (rid, added["id"])
    assert admin.put(url, {"qty": 5, "container": "1 L bottle"}).ok
    assert admin.put(url, {"type": "Solid"}).json["samplePoints"][-1]["container"] == "100 g sample bag"     # the default still applies
    assert admin.delete(url).ok
    assert sql(srv, "SELECT COUNT(*) FROM consumable_txns")[0][0] == before


# ---- the Admin list ----
def test_only_an_administrator_changes_the_list_and_every_change_is_logged(srv, admin, plain):
    assert containers(plain)                                                                          # everyone reads it (the production log needs it)
    assert plain.post("/api/sample-containers", {"name": "Vial 20 mL"}).status == 403
    r = admin.post("/api/sample-containers", {"name": "Vial 20 mL", "amount": 20, "unit": "mL"})
    assert r.status == 200, r.text
    new = [c for c in r.json["containers"] if c["name"] == "Vial 20 mL"][0]
    assert (new["amount"], new["unit"], new["active"], new["key"]) == (20, "mL", True, None)
    assert plain.put("/api/sample-containers/%d" % new["id"], {"active": False}).status == 403
    assert admin.post("/api/sample-containers", {"name": "vial 20 ML"}).status == 409               # names are unique, case ignored
    assert admin.post("/api/sample-containers", {"name": "Odd", "amount": 5, "unit": "oz"}).status == 400
    assert admin.post("/api/sample-containers", {"name": "Odd", "amount": -1, "unit": "mL"}).status == 400
    assert admin.post("/api/sample-containers", {"name": "  "}).status == 400
    assert admin.put("/api/sample-containers/%d" % new["id"], {"name": "Vial, 20 mL", "active": False}).ok
    log = admin.get("/api/sample-containers/%d/log" % new["id"]).json["log"]
    fields = [(x["field"], x["old"], x["new"]) for x in log]
    assert fields[0][0] == "Container added: Vial 20 mL"
    assert ("Name", "Vial 20 mL", "Vial, 20 mL") in fields and ("Active", "yes", "no") in fields
    assert plain.get("/api/sample-containers/%d/log" % new["id"]).status == 403


def test_the_requisition_volume_comes_from_the_list(srv, admin):
    falcon = [c for c in containers(admin) if c["key"] == "sample_falcon_50ml"][0]
    assert admin.put("/api/sample-containers/%d" % falcon["id"], {"amount": 45}).ok
    conn = sqlite3.connect(srv.db_path)
    conn.row_factory = sqlite3.Row
    try:
        assert K.sample_container_volume(conn, "50 mL falcon tube") == (45.0, "mL")                    # the list wins over the name
        assert K.sample_container_volume(conn, "250 mL jar") == (250.0, "mL")                         # not on the list: the amount in the name
        assert K.sample_container_volume(conn, "Mystery pot") is None
    finally:
        conn.close()
    assert admin.put("/api/sample-containers/%d" % falcon["id"], {"amount": 50}).ok


# ---- an existing database is cleaned once ----
def test_an_older_database_loses_its_label_and_sample_items_once_with_a_record_of_each():
    with Server() as s:
        a = s.admin_client()
        rid = finished_run(a)
        # as a database from before KW-107: label items (one with stock history), sample-vessel items (one received as a lot), and a vessel a run packaged into
        sql(s, "INSERT INTO consumables (name,unit,on_hand,reorder_level,label_sku_code,label_package,item_number) VALUES "
               "('FG Label - Kelpivex - New 1,000 L IBC Tote','ea',40,0,'KELPIVEX','New 1,000 L IBC Tote','LBL-001'),"
               "('FG Label - Kelpivex - 55 gallon drum','ea',0,0,'KELPIVEX','55 gallon drum','LBL-002')")
        sql(s, "INSERT INTO consumables (name,unit,on_hand,reorder_level,is_container,litres_each,is_sample_container,item_number) VALUES "
               "('Old 50 mL tube','ea',12,0,1,0.05,1,'SMP-001'), ('Old 250 mL jar','ea',3,0,1,0.25,1,'SMP-002'), ('Old 5 L pail','ea',8,0,1,5,1,'SMP-003')")
        ids = dict(sql(s, "SELECT name, id FROM consumables WHERE item_number LIKE 'LBL-%' OR item_number LIKE 'SMP-%'"))
        assert a.post("/api/consumables/%d/receive" % ids["Old 50 mL tube"], {"qty": 20, "supplierLot": "T-1"}).ok
        assert a.post("/api/consumables/%d/adjust" % ids["Old 50 mL tube"], {"delta": -2, "reason": "used"}).ok
        assert a.post("/api/consumables/%d/adjust" % ids["FG Label - Kelpivex - New 1,000 L IBC Tote"], {"delta": -1, "reason": "spoiled"}).ok
        sql(s, "INSERT INTO run_label_commits (run_id, consumable_id, committed_qty) VALUES (?, ?, 1)", (rid, ids["FG Label - Kelpivex - New 1,000 L IBC Tote"]))
        sql(s, "UPDATE run_packaging_entries SET container_unit='Old 5 L pail' WHERE id=(SELECT MIN(id) FROM run_packaging_entries WHERE run_id=?)", (rid,))
        sql(s, "DELETE FROM sample_containers")
        sql(s, "DELETE FROM app_flags WHERE key='migrated_labels_samples_exit_kw107'")
        s.restart()

        left = dict(sql(s, "SELECT name, COALESCE(is_sample_container,0) FROM consumables WHERE id IN (%s)" % ",".join(str(i) for i in ids.values())))
        assert left == {"Old 5 L pail": 0}                                                            # used by a run's packaging: kept, as an ordinary container
        gone = [i for n, i in ids.items() if n != "Old 5 L pail"]
        ph = ",".join(str(i) for i in gone)
        for t in ("consumable_txns", "consumable_lots", "consumable_name_history", "consumable_suppliers", "run_label_commits"):
            assert sql(s, "SELECT COUNT(*) FROM %s WHERE consumable_id IN (%s)" % (t, ph))[0][0] == 0, t
        assert sql(s, "SELECT COUNT(*) FROM lot_uses WHERE lot_id NOT IN (SELECT id FROM consumable_lots)")[0][0] == 0
        assert sql(s, "PRAGMA foreign_key_check") == []
        recs = {r[0]: json.loads(r[1]) for r in sql(s, "SELECT ref, snapshot FROM deleted_records WHERE entity_type='inventory_item' AND deleted_by='System (KW-107)'")}
        assert set(recs) == {"LBL-001", "LBL-002", "SMP-001", "SMP-002"}
        assert recs["SMP-001"]["name"] == "Old 50 mL tube" and recs["SMP-001"]["rowsRemovedWithIt"].get("consumable_txns", 0) >= 2
        log = sql(s, "SELECT new_value FROM config_log WHERE area='inventory_item' AND key='kw107_exit'")
        assert len(log) == 1 and "4 item(s) deleted" in log[0][0] and "Old 5 L pail" in log[0][0]
        names = {c["name"]: c for c in s.admin_client().get("/api/sample-containers").json["containers"]}
        assert names["Old 50 mL tube"]["amount"] == 50 and names["Old 250 mL jar"]["unit"] == "mL"     # the vessels became the list ...
        assert {"50 mL falcon tube", "100 g sample bag", "1 L bottle", "2 L bottle"} <= set(names)      # ... with the standard ones added
        assert "Old 5 L pail" in names                                                                # a kept vessel is offered too
        assert sql(s, "SELECT fg_lot_number FROM fg_lots WHERE run_id=?", (rid,))                     # the run keeps its finished goods

        n_recs = sql(s, "SELECT COUNT(*) FROM deleted_records")[0][0]
        s.restart()                                                                                   # once only
        assert sql(s, "SELECT COUNT(*) FROM deleted_records")[0][0] == n_recs
        assert len(sql(s, "SELECT 1 FROM config_log WHERE key='kw107_exit'")) == 1
