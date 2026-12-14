"""KW-109 (decisions N. Wrana 2026-12-12): the Receive window serves the operator. It keeps the supplier (approved list), the received date, where it is put away, the PO /
reference, shipping documents (file or camera), notes, the condition on arrival (a Problem needs a description; pictures) and the lots, now with Shipped and Accepted: less accepted
than shipped needs Condition = Problem, a lot refused in full is kept as a zero lot, refused units never enter stock. 'Supplier lot' reads 'Manufacturer lot'. Lots, stock and recall
tracing are unchanged; deliveries received before still open with their details; a delivery received the new way is archived under a stable folder name."""
import base64
import datetime
import os
import re

import pytest

from factories import approve_suppliers, sql
from harness import Server

TODAY = datetime.date.today().isoformat()
JPG = base64.b64encode(b"\xff\xd8\xff\xe0 test picture").decode()
PDF = base64.b64encode(b"%PDF-1.4 test bol").decode()
APP = open(os.path.join(os.path.dirname(__file__), "..", "public", "app.js"), encoding="utf-8").read()


@pytest.fixture(scope="module")
def srv():
    with Server() as s:
        yield s


@pytest.fixture(scope="module")
def admin(srv):
    return srv.admin_client()


def new_item(admin, name, unit="kg", **kw):
    r = admin.post("/api/consumables", dict({"name": name, "unit": unit, "onHand": 0, "manufacturer": "Test Maker", "grade": "Food"}, **kw))
    assert r.ok, r.text
    cid = [c["id"] for c in admin.get("/api/consumables").json["consumables"] if c["name"] == name][0]
    approve_suppliers(admin, cid)
    return cid


def on_hand(admin, cid):
    return [c for c in admin.get("/api/consumables").json["consumables"] if c["id"] == cid][0]["onHand"]


def ledger(srv, cid):
    return sql(srv, "SELECT delta, reason FROM consumable_txns WHERE consumable_id=? ORDER BY id", (cid,))


# ---- the operator's receive: no supplier / invoice needed, a PO number ties it to the order ----

def test_a_receive_with_only_the_operators_fields_makes_lots_and_stock_as_before(srv, admin):
    cid = new_item(admin, "K109 Citric")
    r = admin.post("/api/consumables/%d/receive" % cid, {"receivedDate": TODAY, "poNumber": "PO-5521", "arrivalCondition": "ok", "notes": "two pails",
                                                       "lines": [{"qty": 25, "supplierLot": "MFR-77", "expiryDate": "2028-01-01"}]})
    assert r.status == 200, r.text
    lot = r.json["lot"]
    assert re.fullmatch(r"RGT-\d{3}-%s-01" % TODAY.replace("-", ""), lot["lotCode"]) and lot["supplierLot"] == "MFR-77" and lot["qtyReceived"] == 25
    assert lot["qtyShipped"] == 25 and lot["qtyRefused"] == 0 and lot["refusedAtReceipt"] is False and lot["poNumber"] == "PO-5521"
    assert on_hand(admin, cid) == 25 and ledger(srv, cid)[-1] == (25.0, "Received (lot %s, manufacturer lot MFR-77)" % lot["lotCode"])
    rec = admin.get("/api/receipts/%d" % r.json["receiptId"]).json
    assert rec["supplier"] is None and rec["invoiceNo"] is None and rec["poNumber"] == "PO-5521" and rec["arrivalCondition"] == "ok"
    r2 = admin.post("/api/consumables/%d/receive" % cid, {"poNumber": "PO-5521", "lines": [{"qty": 1, "supplierLot": "MFR-78"}]})
    assert r2.json["receiptId"] != r.json["receiptId"]                       # no supplier + invoice: each Receive is its own delivery


def test_a_reagent_still_needs_its_manufacturer_lot_and_packaging_uses_the_po_number(srv, admin):
    cid = new_item(admin, "K109 Sorbate")
    r = admin.post("/api/consumables/%d/receive" % cid, {"poNumber": "PO-1", "lines": [{"qty": 2}]})
    assert r.status == 400 and "manufacturer's lot number" in r.json["error"]
    ibc = [c["id"] for c in admin.get("/api/consumables").json["consumables"] if c["name"] == "New 1,000 L IBC Tote"][0]
    approve_suppliers(admin, ibc)
    assert admin.post("/api/consumables/%d/receive" % ibc, {"poNumber": "4410", "lines": [{"qty": 6}]}).json["lot"]["supplierLot"] == "PO 4410"
    assert admin.post("/api/consumables/%d/receive" % ibc, {"lines": [{"qty": 1}]}).json["lot"]["supplierLot"] == "(none)"


# ---- partial acceptance ----

def test_shipped_10_accepted_9_puts_9_in_stock_and_needs_a_problem_description(srv, admin):
    cid = new_item(admin, "K109 Benzoate")
    line = {"shipped": 10, "qty": 9, "supplierLot": "B-9"}
    r = admin.post("/api/consumables/%d/receive" % cid, {"arrivalCondition": "ok", "lines": [line]})
    assert r.status == 400 and r.json["code"] == "refusal_needs_problem"
    assert admin.post("/api/consumables/%d/receive" % cid, {"arrivalCondition": "issue", "lines": [line]}).status == 400            # a Problem needs a description
    assert on_hand(admin, cid) == 0 and not sql(srv, "SELECT 1 FROM consumable_lots WHERE consumable_id=?", (cid,))                 # nothing was saved
    r = admin.post("/api/consumables/%d/receive" % cid, {"arrivalCondition": "issue", "conditionNote": "1 bag torn, returned to the carrier", "lines": [line]})
    assert r.status == 200, r.text
    lot = r.json["lot"]
    assert (lot["qtyShipped"], lot["qtyReceived"], lot["qtyRemaining"], lot["qtyRefused"]) == (10, 9, 9, 1)
    assert on_hand(admin, cid) == 9 and [d for d, _ in ledger(srv, cid)] == [9.0]
    log = sql(srv, "SELECT detail FROM consumable_lot_log WHERE lot_id=?", (lot["id"],))[0][0]
    assert "shipped 10, 1 refused at receipt" in log
    assert admin.post("/api/consumables/%d/receive" % cid, {"lines": [{"shipped": 3, "qty": 4, "supplierLot": "B-X"}]}).status == 400      # more accepted than shipped


def test_a_lot_refused_in_full_is_kept_and_moves_no_stock(srv, admin):
    cid = new_item(admin, "K109 Caustic")
    r = admin.post("/api/consumables/%d/receive" % cid, {"arrivalCondition": "issue", "conditionNote": "pallet crushed, all refused",
                                                       "lines": [{"shipped": 4, "qty": 0, "supplierLot": "C-0"}, {"qty": 2, "supplierLot": "C-1"}]})
    assert r.status == 200, r.text
    zero, ok = r.json["lots"]
    assert zero["qtyReceived"] == 0 and zero["qtyShipped"] == 4 and zero["refusedAtReceipt"] is True and ok["refusedAtReceipt"] is False
    assert on_hand(admin, cid) == 2 and [d for d, _ in ledger(srv, cid)] == [2.0]
    assert admin.post("/api/consumables/%d/receive" % cid, {"lines": [{"qty": 0, "supplierLot": "C-2"}]}).status == 400            # 0 with nothing shipped is not a receipt


def test_packs_shipped_and_accepted_are_converted_to_the_stock_unit(srv, admin):
    cid = new_item(admin, "K109 Pack Item")
    r = admin.post("/api/consumables/%d/receive" % cid, {"arrivalCondition": "issue", "conditionNote": "2 boxes wet",
                                                       "lines": [{"packs": 8, "shipped": 10, "newPack": {"name": "Box, 25 kg", "qtyPerPack": 25}, "supplierLot": "P-1"}]})
    assert r.status == 200, r.text
    assert (r.json["lot"]["qtyShipped"], r.json["lot"]["qtyReceived"], r.json["lot"]["qtyRefused"]) == (250, 200, 50) and on_hand(admin, cid) == 200


# ---- arrival-problem pictures and the archive ----

def test_problem_pictures_are_delivery_documents_and_a_new_delivery_is_archived_under_a_stable_folder(srv, admin):
    cid = new_item(admin, "K109 Archive Item")
    rid = admin.post("/api/consumables/%d/receive" % cid, {"receivedDate": "2026-11-03", "poNumber": "PO 77/12", "arrivalCondition": "issue", "conditionNote": "dented drum",
                                                         "lines": [{"qty": 1, "supplierLot": "A-1"}]}).json["receiptId"]
    admin.post("/api/receipts/%d/attachments" % rid, {"filename": "dent.jpg", "dataB64": JPG, "kind": "condition"}).raise_for_status()
    admin.post("/api/receipts/%d/attachments" % rid, {"filename": "bol.pdf", "dataB64": PDF, "kind": "delivery"}).raise_for_status()
    rec = admin.get("/api/receipts/%d" % rid).json
    assert [a["kind"] for a in rec["attachments"]] == ["condition", "delivery"] and rec["conditionNote"] == "dented drum"
    files = [f["path"] for f in admin.get("/api/archive/manifest").json["files"] if f["path"].startswith("06_Receiving/2026/2026-11/")]
    folder = "06_Receiving/2026/2026-11/2026-11-03_PO-PO-77-12/"
    assert sorted(files) == [folder + "PO-PO-77-12_Arrival-Problem_dent.jpg", folder + "PO-PO-77-12_Delivery-Doc_bol.pdf"], files
    rid2 = admin.post("/api/consumables/%d/receive" % cid, {"receivedDate": "2026-11-04", "lines": [{"qty": 1, "supplierLot": "A-2"}]}).json["receiptId"]     # no PO either
    admin.post("/api/receipts/%d/attachments" % rid2, {"filename": "slip.pdf", "dataB64": PDF, "kind": "delivery"}).raise_for_status()
    files = [f["path"] for f in admin.get("/api/archive/manifest").json["files"] if f["path"].startswith("06_Receiving/2026/2026-11/2026-11-04")]
    assert files == ["06_Receiving/2026/2026-11/2026-11-04_RCPT-%d/RCPT-%d_Delivery-Doc_slip.pdf" % (rid2, rid2)]


def test_a_delivery_received_before_keeps_its_details_and_its_archive_folder(srv, admin):
    cid = new_item(admin, "K109 Old Delivery")
    rid = admin.post("/api/consumables/%d/receive" % cid, {"qty": 3, "supplierLot": "O-1", "supplier": "Acme", "invoiceNo": "INV-9", "carrier": "Purolator", "receivedDate": "2026-10-01",
                                                         "currency": "CAD", "freight": 12}).json["receiptId"]
    sql(srv, "INSERT INTO archive_receipts (receipt_id, folder, file_key, created_at) VALUES (?, '06_Receiving/2026/2026-10/2026-10-01_Acme_INV-9', 'INV-9', '2026-10-02')", (rid,))
    admin.post("/api/receipts/%d/attachments" % rid, {"filename": "inv.pdf", "dataB64": PDF, "kind": "invoice"}).raise_for_status()
    rec = admin.get("/api/receipts/%d" % rid).json
    assert (rec["supplier"], rec["invoiceNo"], rec["carrier"], rec["currency"], rec["freight"]) == ("Acme", "INV-9", "Purolator", "CAD", 12)
    assert rec["lots"][0]["qtyRefused"] == 0
    sql(srv, "UPDATE consumable_lots SET qty_shipped=NULL WHERE receipt_id=?", (rid,))                               # a lot from before KW-109
    lot = admin.get("/api/receipts/%d" % rid).json["lots"][0]
    assert lot["qtyShipped"] is None and lot["qtyRefused"] == 0 and lot["refusedAtReceipt"] is False
    files = [f["path"] for f in admin.get("/api/archive/manifest").json["files"] if "INV-9" in f["path"]]
    assert files == ["06_Receiving/2026/2026-10/2026-10-01_Acme_INV-9/INV-9_Invoice_inv.pdf"]


# ---- the window and the rename (source checks: there is no Node test runner) ----

def test_the_receive_window_asks_only_for_the_operators_fields():
    fn = re.search(r"async function receiveStock\(c\) \{.*?\n\}\n", APP, re.S).group(0)
    for kept in ("supplierPicker(", "'Put away at'", "PO / reference number", "Shipping documents", "'Notes'", "Condition on arrival", "'Shipped'", "'Accepted *'",
                 "Manufacturer lot", "Take photo"):
        assert kept in fn or kept in APP.split("async function receiveStock")[0][-3000:], kept
    for gone in ("Invoice number", "Invoice date", "Supplier order number", "Delivery document no.", "'Carrier'", "'Ship date'", "'Currency'", "'Freight'", "Invoice total",
                 "Fill from a document", "/read-document", "Supplier product code", "Supplier lot"):
        assert gone not in fn, gone


def test_supplier_lot_reads_manufacturer_lot_on_every_screen():
    assert not re.search(r"(?i)supplier.?s? lot", APP)
    assert "'Manufacturer lot'" in APP and "['condition', 'Arrival problem picture']" in APP
