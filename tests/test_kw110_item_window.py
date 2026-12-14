"""KW-110 (decisions N. Wrana 2026-12-14): the Add / Edit item windows are laid out in headed sections that depend on the kind of item (General, then Product identity for
reagents and CIP agents or Container properties for packaging, then Approved suppliers and History). The manufacturer product code is no longer shown or sent, so a stored code
stays; the IBC flag keeps its rule (administrator only, logged as "Counts as an IBC") with plain wording. Nothing stored, logged or counted changes (source checks: there is no Node
test runner; the API checks prove a save from the new window keeps what it does not send)."""
import os
import re

import pytest

from harness import Server

APP = open(os.path.join(os.path.dirname(__file__), "..", "public", "app.js"), encoding="utf-8").read()
CSS = open(os.path.join(os.path.dirname(__file__), "..", "public", "styles.css"), encoding="utf-8").read()


def fn(name):
    return re.search(r"\nfunction %s\([^)]*\) \{.*?\n\}\n" % name, APP, re.S).group(0)


@pytest.fixture(scope="module")
def srv():
    with Server() as s:
        yield s


@pytest.fixture(scope="module")
def admin(srv):
    return srv.admin_client()


# ---- the windows (source checks) ----

def test_no_window_shows_or_sends_the_manufacturer_product_code():
    assert "Manufacturer product code" not in APP
    for name in ("editC", "addConsumable", "addContainerType"):
        assert "manufacturerCode" not in fn(name), name


def test_a_reagent_shows_product_identity_and_a_container_shows_container_properties():
    edit = fn("editC")
    assert "itemSection('General'" in edit and "itemSection('Approved suppliers', supplierEditor(c))" in edit and "itemSection('History', prevNames)" in edit
    assert re.search(r"isPlainReagent \? itemSection\('Product identity',.*?: itemSection\('Container properties',", edit, re.S)   # one or the other, never both
    add_r, add_c = fn("addConsumable"), fn("addContainerType")
    assert "itemSection('General'" in add_r and "itemSection('Product identity'" in add_r and "Container properties" not in add_r
    assert "itemSection('General'" in add_c and "itemSection('Container properties'" in add_c and "Product identity" not in add_c
    assert ".item-section > h4" in CSS and "var(--accent-text)" in CSS.split(".item-section > h4")[1].split("}")[0]


def test_the_ibc_flag_says_what_it_does_and_stays_an_administrator_setting():
    assert "const IBC_FLAG_LABEL = 'Count in a run’s “New IBCs filled”';" in APP and "Counts as an IBC'" not in APP
    edit = fn("editC")
    assert "checkLine(ibcCb, IBC_FLAG_LABEL, IBC_FLAG_HELP)" in edit and "ibcCb.disabled = !isAdminUser || !!c.locked" in edit and "if (isAdminUser) payload.isIbc = ibcCb.checked;" in edit
    assert "checkLine(ibcCb, IBC_FLAG_LABEL" in fn("addContainerType")


# ---- what a save from the new window does to stored values ----

def test_a_save_without_the_product_code_keeps_the_stored_code(srv, admin):
    r = admin.post("/api/consumables", {"name": "K110 Sorbate", "unit": "kg", "onHand": 0, "chemical": "Potassium sorbate", "manufacturer": "Nutrition 21", "grade": "FCC",
                                       "manufacturerCode": "NT-25"})
    assert r.ok, r.text
    c = [x for x in admin.get("/api/consumables").json["consumables"] if x["name"] == "K110 Sorbate"][0]
    # what the new Edit window sends for a reagent: no manufacturerCode
    assert admin.put("/api/consumables/%d" % c["id"], {"reorderLevel": 5, "costPerUnit": None, "location": "", "itemNumber": c["itemNumber"], "reagentType": None, "organic": False,
                                                     "manufacturer": "Nutrition 21", "chemical": "Potassium sorbate", "grade": "FCC", "form": "", "identityReason": ""}).ok
    got = [x for x in admin.get("/api/consumables").json["consumables"] if x["id"] == c["id"]][0]
    assert got["manufacturerCode"] == "NT-25" and got["reorderLevel"] == 5


def test_every_containers_ibc_flag_is_unchanged_by_a_save_from_the_new_window(srv, admin):
    before = {x["id"]: x["isIbc"] for x in admin.get("/api/consumables").json["consumables"] if x["isContainer"]}
    assert any(before.values())                                                                   # the standard New IBC tote counts
    for x in admin.get("/api/consumables").json["consumables"]:
        if x["isContainer"] and not x.get("locked"):
            r = admin.put("/api/consumables/%d" % x["id"], {"reorderLevel": x["reorderLevel"], "costPerUnit": x["costPerUnit"], "location": x["location"] or "",
                                                          "itemNumber": x["itemNumber"], "litresEach": x["litresEach"], "isIbc": x["isIbc"], "manufacturer": x.get("manufacturer") or ""})
            assert r.ok, r.text
    after = {x["id"]: x["isIbc"] for x in admin.get("/api/consumables").json["consumables"] if x["isContainer"]}
    assert after == before
