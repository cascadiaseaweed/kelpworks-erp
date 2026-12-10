"""Sugar Kelp Extract and Macrocystis Kelp Extract: products available for production runs whose finished goods have no SKU yet (`uses_labels = 0`).
KW-107: finished-good label stock is no longer tracked for ANY product; `uses_labels` only marks the KW-32 "no SKU yet" products."""
import pytest

from factories import finalize_run, harvest_totes, sql
from harness import Server

NO_LABEL = ("SACC-LKE", "MACRO-LKE")


@pytest.fixture(scope="module")
def srv():
    with Server() as s:
        yield s


@pytest.fixture(scope="module")
def admin(srv):
    return srv.admin_client()


def skus(admin):
    return {s["code"]: s for s in admin.get("/api/refdata").json["skus"]}


def label_items(srv):
    return sql(srv, "SELECT name FROM consumables WHERE label_sku_code IS NOT NULL OR label_package IS NOT NULL")


def test_the_two_extracts_are_active_products_with_the_new_names(srv, admin):
    s = skus(admin)
    assert (s["MACRO-LKE"]["name"], s["MACRO-LKE"]["active"]) == ("Macrocystis Kelp Extract", True)
    assert (s["SACC-LKE"]["name"], s["SACC-LKE"]["active"]) == ("Sugar Kelp Extract", True)
    assert s["MACRO-LKE"]["species"] == ["MT"] and s["SACC-LKE"]["species"] == ["SL"]
    assert all(s[c]["tdsTarget"] and s[c]["phTarget"] for c in NO_LABEL)                    # a run needs its targets
    assert not [x for x in s.values() if "Liquid Kelp Extract" in x["name"]]


def test_no_product_has_label_items_and_uses_labels_still_marks_no_sku_yet(srv, admin):
    assert label_items(srv) == []
    for code in NO_LABEL:
        assert skus(admin)[code]["usesLabels"] is False
    assert skus(admin)["KELPIVEX"]["usesLabels"] is True


def test_a_label_item_cannot_be_added(srv, admin):
    r = admin.post("/api/consumables", {"labelSku": "KELPIVEX", "labelPackage": "New 1,000 L IBC Tote"})
    assert r.status == 400
    assert label_items(srv) == []


@pytest.mark.parametrize("code,species", [("MACRO-LKE", "MT"), ("SACC-LKE", "SL"), ("KELPIVEX", "SL")])
def test_a_run_finalizes_and_deducts_no_labels(srv, admin, code, species):
    rid, f = finalize_run(admin, harvest_totes(admin, species=species), sku=code)
    assert f.ok, f.text
    assert sql(srv, "SELECT sku_code FROM production_runs WHERE id=?", (rid,))[0][0] == code
    lot = sql(srv, "SELECT processing_lot FROM production_runs WHERE id=?", (rid,))[0][0]
    assert sql(srv, "SELECT COUNT(*) FROM consumable_txns WHERE ref=? AND reason LIKE 'FG labels%'", (lot,))[0][0] == 0
    assert sql(srv, "SELECT COUNT(*) FROM run_label_commits WHERE run_id=?", (rid,))[0][0] == 0


def test_an_older_database_gets_the_new_product_names_back(srv, admin):
    """As if the database were written before the rename: old name, inactive. The SKU list in migrate() is re-applied at every start."""
    sql(srv, "UPDATE fg_skus SET name='Macrocystis Liquid Kelp Extract', active=0, uses_labels=1 WHERE code='MACRO-LKE'")
    sql(srv, "UPDATE fg_skus SET active=0, uses_labels=1 WHERE code='SACC-LKE'")
    srv.restart()
    admin.base_url = srv.url
    s = skus(admin)
    assert s["MACRO-LKE"]["name"] == "Macrocystis Kelp Extract" and s["MACRO-LKE"]["active"] and s["SACC-LKE"]["active"]
    assert s["MACRO-LKE"]["usesLabels"] is False and s["SACC-LKE"]["usesLabels"] is False
    assert label_items(srv) == []
