"""KW-117: heavy metals approved once per site + species + harvest year (a "source").

The metals category of the release gate is met by the run's OWN passing results, or by an approved, passing, in-date site metals record for EVERY source in its accepted feedstock.
A failed or withdrawn record stops the source at once and holds its unsold released product; an overdue one only stops new releases. Each test uses its own source (a record is
about a source, not about a run), so the tests do not touch each other.
"""
import base64
import datetime
import itertools

import pytest

from factories import METALS, MICROBIAL, finalize_run, harvest_totes, lab_report, lots_of, sql
from harness import Server

TODAY = datetime.datetime.now(datetime.timezone.utc).date()
PDF = base64.b64encode(b"%PDF-1.4 site metals report").decode()
IBC = "New 1,000 L IBC Tote"


def ago(days):
    return (TODAY - datetime.timedelta(days=days)).isoformat()


@pytest.fixture(scope="module")
def srv():
    with Server() as s:
        sql(s, "UPDATE settings SET value=1000 WHERE key='coa_application_rate_kg_ha'")
        yield s


@pytest.fixture(scope="module")
def people(srv):
    pm, a = srv.make_user(role="user", isProductionManager=True)
    qm, b = srv.make_user(role="user", isQualityManager=True)
    plain, c = srv.make_user(role="user")
    return {"pm": pm, "qm": qm, "plain": plain, "admin": srv.admin_client(), "pm_pw": a["password"], "qm_pw": b["password"], "plain_pw": c["password"]}


def record(people, site, species, report, metals=None, who="qm", drop=(), date=None, **extra):
    """POST /api/site-metals with a typed report: eleven passing metals unless `metals` / `drop` say otherwise."""
    values = {k: v for k, v in dict(METALS, **(metals or {})).items() if k not in drop}
    body = {"site": site, "species": species, "harvestYear": 2026, "labName": "Test Lab", "reportNumber": report, "reportDate": date or ago(10), "filename": "site.pdf", "dataB64": PDF,
            "password": people[{"admin": "qm"}.get(who, who) + "_pw"], "results": [{"specCode": k, "value": v, "unit": "ppm"} for k, v in values.items()]}
    body.update(extra)
    return people[who].post("/api/site-metals", body)


def approve(people, site, species, report, **kw):
    r = record(people, site, species, report, **kw)
    assert r.status in (200, 201) and r.json["state"] == "approved", r.text
    return r.json["record"]["id"]


_n = itertools.count(1)


def covered(people, site, species):
    """The id of an approved record for this source, made now if there is none (so a test never depends on an earlier one)."""
    s = source(people, site, species)
    return s["record"]["id"] if s["ok"] else approve(people, site, species, "C-%d" % next(_n), date=ago(1), comment="Retested")


def withdraw(people, rec_id, reason="Lab recalled the report", who="qm"):
    return people[who].post("/api/site-metals/%d/withdraw" % rec_id, {"reason": reason, "password": people[who + "_pw"]})


def add_results(people, rid, values, report="R-1", **extra):
    att = lab_report(people["qm"], rid, "%s.pdf" % report)
    return people["qm"].post("/api/production/%d/lab-results" % rid, dict({"labName": "Test Lab", "reportNumber": report, "attachmentId": att,
                                                                         "results": [{"specCode": k, "value": v} for k, v in values.items()]}, **extra))


def reviewed_run(srv, people, *sources, totes=None, packs=2, micro=True):
    """A finalized, reviewed run on one tote of each (site, species[, harvest date]), TDS and microbial fine, no heavy metals of its own."""
    ids = list(totes or [])
    for src in sources:
        ids += harvest_totes(people["admin"], 1, *src)
    rid, f = finalize_run(people["admin"], ids, pack=((IBC, packs),))
    assert f.ok, f.text
    sql(srv, "UPDATE production_runs SET packaging_tds_pct=1.5 WHERE id=?", (rid,))
    people["pm"].post("/api/release/runs/%d/review" % rid, {"decision": "approve", "password": people["pm_pw"]}).raise_for_status()
    if micro:
        add_results(people, rid, MICROBIAL, "M-%d" % rid).raise_for_status()
    return rid


def release(people, rid):
    return people["qm"].post("/api/release/runs/%d/release" % rid, {"decision": "release", "password": people["qm_pw"], "comment": "pH is not set to specification in test data"})


def detail(people, rid):
    return people["qm"].get("/api/release/runs/%d" % rid).json


def events(people, rid, kind):
    return [e for e in detail(people, rid)["events"] if e["type"] == kind]


def source(people, site, species, year=2026):
    return people["qm"].get("/api/site-metals/source?site=%s&species=%s&year=%d" % (site, species, year)).json


def statuses(srv, rid):
    return {x["status"] for x in lots_of(srv, rid)}


def ship(srv, people, rid, qty=1):
    name = "Site customer %d" % rid
    people["admin"].post("/api/customers", {"name": name}).raise_for_status()
    cid = [c["id"] for c in people["admin"].get("/api/customers").json["customers"] if c["name"] == name][0]
    people["admin"].post("/api/shipments", {"customerId": cid, "lines": [{"fgLotId": lots_of(srv, rid)[0]["id"], "qty": qty}]}).raise_for_status()
    return name


# ---- (a) (d) (i) (j): one approved source, a run that was already waiting, the record kept with the release, the certificate ----

def test_an_approved_source_releases_a_waiting_run_and_the_release_keeps_the_record(srv, people):
    rid = reviewed_run(srv, people, ("JAM", "SL"))                              # waiting BEFORE any record exists
    r = release(people, rid)
    assert r.status == 409 and r.json["code"] == "release_gate" and "James Island, Sugar Kelp has no approved site metals record" in r.json["error"], r.text
    first = approve(people, "JAM", "SL", "S-100")
    d = detail(people, rid)
    metals = [g for g in d["gate"] if g["group"] == "metals"]
    assert metals and all(g["ok"] and g["via"] == "site" for g in metals)
    assert all(x["resultText"] is None and x["status"] is None and x["viaSite"].startswith("Site analysis") for x in d["coaRows"] if x["group"] == "metals"), "a site analysis is never shown as this lot's result"
    assert release(people, rid).status == 200
    assert statuses(srv, rid) == {"on_hand"}
    used = events(people, rid, "released")[0]["detail"]["siteMetals"]
    assert [(u["recordId"], u["reportNumber"], u["site"], u["species"]) for u in used] == [(first, "S-100", "JAM", "SL")] and len(used[0]["recordHash"]) == 64
    second = approve(people, "JAM", "SL", "S-101", date=ago(1))                      # replaced: history and the release keep the first one
    d = detail(people, rid)
    assert [u["recordId"] for u in d["siteMetals"]["used"]] == [first] and d["siteMetals"]["sources"][0]["record"]["id"] == second
    assert [h["reportNumber"] for h in source(people, "JAM", "SL")["history"]] == ["S-101", "S-100"]
    assert statuses(srv, rid) == {"on_hand"}, "replacing a record holds nothing"
    from kelp_erp_server import pdf_text_lines
    coa = people["qm"].get("/api/production/%d/coa.pdf" % rid)
    text = " ".join(" ".join(str(w) for w in line) if isinstance(line, (list, tuple)) else str(line) for line in pdf_text_lines(coa.body))
    assert "site analysis" in text.lower() and "S-100" in text and "James Island" in text and "S-101" not in text


# ---- (b) (c): several sources ----

def test_two_sources_need_a_record_each_and_the_message_names_the_missing_one(srv, people):
    approve(people, "KOD", "SL", "S-200")
    rid = reviewed_run(srv, people, ("KOD", "SL"), ("KOD", "MT"))
    r = release(people, rid)
    assert r.status == 409 and "Kodiak, Giant Kelp has no approved" in r.json["error"] and "Kodiak, Sugar Kelp" not in r.json["error"], r.text
    approve(people, "KOD", "MT", "S-201")
    assert release(people, rid).status == 200
    assert len(events(people, rid, "released")[0]["detail"]["siteMetals"]) == 2


def test_a_blend_is_judged_on_every_tote_that_went_into_it(srv, people):
    admin = people["admin"]
    ids = harvest_totes(admin, 1, "DIP", "SL") + harvest_totes(admin, 1, "DIP", "MT")
    bid = admin.post("/api/preproc", {}).json["id"]
    assert admin.post("/api/preproc/%d/inputs" % bid, {"toteIds": ids}).status == 200
    admin.put("/api/preproc/%d" % bid, {"batchDate": "2026-10-10", "operators": "QA", "location": "Cold", "measuredPh": 3.7, "targetPh": 3.7, "citricKg": 0}).raise_for_status()
    admin.put("/api/preproc/%d/packaging" % bid, {"rows": [{"container": IBC, "qty": 1, "litresEach": 500}]}).raise_for_status()
    admin.post("/api/preproc/%d/complete" % bid, {}).raise_for_status()
    blend = sql(srv, "SELECT id FROM tote_lots WHERE preproc_batch_id=?", (bid,))[0][0]
    sql(srv, "UPDATE tote_lots SET avg_weight_kg=200 WHERE id=?", (blend,))
    approve(people, "DIP", "SL", "S-300")
    check = people["plain"].get("/api/site-metals/check?toteIds=%d" % blend).json
    assert not check["covered"] and {s["species"]: s["ok"] for s in check["sources"]} == {"SL": True, "MT": False}
    rid = reviewed_run(srv, people, totes=[blend])
    assert "Diplock Island, Giant Kelp" in release(people, rid).json["error"]
    approve(people, "DIP", "MT", "S-301")
    assert release(people, rid).status == 200


# ---- every harvest year needs its own report ----

def test_each_harvest_year_needs_its_own_record(srv, people):
    new, old = ("KOD", "SL", "2025-05-04"), ("KOD", "SL", "2024-05-04")
    approve(people, "KOD", "SL", "Y-25", harvestYear=2025)
    mixed, old_only = reviewed_run(srv, people, new, old), reviewed_run(srv, people, old)
    for rid in (mixed, old_only):
        r = release(people, rid)
        assert r.status == 409 and "2024 Kodiak, Sugar Kelp has no approved" in r.json["error"] and "2025 Kodiak" not in r.json["error"], r.text
    assert [s["year"] for s in detail(people, mixed)["siteMetals"]["sources"]] == [2024, 2025]
    assert source(people, "KOD", "SL", 2024)["history"] == [] and len(source(people, "KOD", "SL", 2025)["history"]) == 1
    y24 = approve(people, "KOD", "SL", "Y-24", harvestYear=2024)
    new_only = reviewed_run(srv, people, new)
    for rid in (mixed, old_only, new_only):
        assert release(people, rid).status == 200
    assert sorted(u["harvestYear"] for u in events(people, mixed, "released")[0]["detail"]["siteMetals"]) == [2024, 2025]
    withdraw(people, y24).raise_for_status()                                          # stops the 2024 harvest only
    assert (statuses(srv, mixed), statuses(srv, old_only), statuses(srv, new_only)) == ({"hold"}, {"hold"}, {"on_hand"})
    assert source(people, "KOD", "SL", 2025)["state"] == "approved"
    rows = [s["year"] for s in people["plain"].get("/api/site-metals").json["sources"] if (s["site"], s["species"]) == ("KOD", "SL")]
    assert rows == sorted(rows, reverse=True) and rows[-2:] == [2025, 2024], "newest harvest year first"


def test_the_harvest_year_is_required_and_the_report_cannot_be_older(people):
    for bad in ("", None, "26", "last year", 1999):
        r = record(people, "KOD", "MT", "Y-1", harvestYear=bad)
        assert r.status == 400 and "harvest year" in r.json["error"], (bad, r.text)
    r = record(people, "KOD", "MT", "Y-1", harvestYear=TODAY.year + 1)
    assert r.status == 400 and "before the" in r.json["error"]


# ---- (e): overdue ----

def test_an_overdue_record_blocks_new_releases_but_holds_nothing(srv, people):
    rec = approve(people, "SGR", "SL", "S-400")
    done, waiting = reviewed_run(srv, people, ("SGR", "SL")), reviewed_run(srv, people, ("SGR", "SL"))
    assert release(people, done).status == 200
    sql(srv, "UPDATE site_metals_records SET review_date=? WHERE id=?", (ago(1), rec))         # time passes
    r = release(people, waiting)
    assert r.status == 409 and "past its review date" in r.json["error"]
    assert source(people, "SGR", "SL")["state"] == "overdue"
    add_results(people, done, {"apc": "<5"}, "M-again").raise_for_status()             # any later lab entry re-checks the released run
    assert statuses(srv, done) == {"on_hand"}
    sql(srv, "UPDATE site_metals_records SET review_date=? WHERE id=?", ((TODAY + datetime.timedelta(days=355)).isoformat(), rec))


# ---- (f): failed / withdrawn ----

def test_a_failed_record_holds_unsold_lots_lists_shipped_units_and_a_retest_lifts_the_block(srv, people):
    approve(people, "COR", "SL", "S-500")
    held, own, legacy = (reviewed_run(srv, people, ("COR", "SL")) for _ in range(3))
    add_results(people, own, METALS, "OWN-1").raise_for_status()
    assert release(people, held).status == 200 and release(people, own).status == 200
    sql(srv, "UPDATE production_runs SET release_state='legacy' WHERE id=?", (legacy,))
    sql(srv, "UPDATE fg_lots SET status='on_hand' WHERE run_id=?", (legacy,))
    customer = ship(srv, people, held)
    waiting = reviewed_run(srv, people, ("COR", "SL"))
    r = record(people, "COR", "SL", "S-501", metals={"as": "900000"}, date=ago(2))
    assert r.json["state"] == "failed", r.text
    assert (statuses(srv, held), statuses(srv, legacy), statuses(srv, own)) == ({"hold"}, {"hold"}, {"on_hand"})
    shipped = [x for a in r.json["affected"] for x in a["shipped"]]
    assert [(x["customer"], x["qty"]) for x in shipped] == [(customer, 1)]
    hold = events(people, held, "lab_result_hold")[0]["detail"]
    assert hold["alreadyShippedLots"] and hold["siteMetals"][0]["reportNumber"] == "S-501"
    assert "FAILED" in [x for x in detail(people, held)["lots"] if x["status"] == "hold"][0]["holdInfo"]["summary"]
    # nothing goes back on sale by any route while the source is stopped
    lots = [x["id"] for x in lots_of(srv, held)]
    assert people["qm"].post("/api/release/runs/%d/release-from-hold" % held, {"lotIds": lots, "reason": "try it"}).status == 409
    for rid in (held, legacy):
        assert people["qm"].post("/api/fg/hold", {"ids": [x["id"] for x in lots_of(srv, rid)], "hold": False, "reason": "try it"}).status == 409
    assert "FAILED" in release(people, waiting).json["error"]
    # the same report cannot be used again, and a retest needs a comment; then a Quality Manager lifts the holds
    assert record(people, "COR", "SL", "S-501", comment="typed wrong").json["code"] == "report_used"
    assert record(people, "COR", "SL", "S-502", date=ago(1)).status == 400
    approve(people, "COR", "SL", "S-502", date=ago(1), comment="Retested a retained sample")
    assert statuses(srv, held) == {"hold"}, "a retest never releases by itself"
    assert people["qm"].post("/api/release/runs/%d/release-from-hold" % held, {"lotIds": lots, "reason": "Retest passed"}).status == 200
    assert people["qm"].post("/api/fg/hold", {"ids": [x["id"] for x in lots_of(srv, legacy)], "hold": False, "reason": "Retest passed"}).status == 200
    assert release(people, waiting).status == 200


def test_a_withdrawn_record_stops_the_source_too(srv, people):
    rec = approve(people, "COR", "MT", "S-550")
    rid = reviewed_run(srv, people, ("COR", "MT"))
    assert release(people, rid).status == 200
    assert withdraw(people, rec, reason="").status == 400
    r = withdraw(people, rec)
    assert r.status == 200 and r.json["state"] == "withdrawn" and statuses(srv, rid) == {"hold"}
    assert withdraw(people, rec).status == 409
    assert record(people, "COR", "MT", "S-550", comment="use it again").json["code"] == "report_used"


# ---- (g): own results come first ----

def test_a_runs_own_failed_metal_blocks_it_and_warns_on_the_record(srv, people):
    approve(people, "CDV", "SL", "S-600")
    rid = reviewed_run(srv, people, ("CDV", "SL"))
    add_results(people, rid, {"cd": "900000"}, "OWN-F").raise_for_status()
    r = release(people, rid)
    assert r.status == 409 and "Cadmium" in r.json["error"], r.text
    s = source(people, "CDV", "SL")
    assert s["state"] == "approved" and len(s["warnings"]) == 1 and "FAILED its own heavy metals" in s["warnings"][0]        # a person decides, nothing is suspended by itself
    other = reviewed_run(srv, people, ("CDV", "SL"))
    assert release(people, other).status == 200


# ---- (h): who may sign, and the audit trail ----

def test_only_a_quality_manager_signs_and_every_action_is_in_the_audit_trail(srv, people):
    for who in ("plain", "pm", "admin"):
        assert record(people, "CDV", "MT", "S-700", who=who).status == 403, who
    assert record(people, "CDV", "MT", "S-700", password="wrong").status in (400, 401, 403)
    assert source(people, "CDV", "MT")["history"] == []
    rec = approve(people, "CDV", "MT", "S-700")
    assert withdraw(people, rec, who="plain").status == 403
    withdraw(people, rec).raise_for_status()
    record(people, "CDV", "MT", "S-701", metals={"hg": "900000"}).raise_for_status()
    kinds = [x[0] for x in sql(srv, "SELECT event_type FROM release_events WHERE run_id=0 AND detail LIKE '%\"CDV\"%' AND detail LIKE '%\"MT\"%' ORDER BY id")]
    assert kinds == ["site_metals_approved", "site_metals_withdrawn", "site_metals_failed"]
    assert people["qm"].get("/api/release/verify").json["ok"]
    for method in ("put", "delete"):
        assert getattr(people["qm"], method)("/api/site-metals/%d" % rec).status == 404, "a record is never edited or deleted"


def test_a_record_changed_by_hand_is_reported(srv, people):
    covered(people, "JAM", "SL")
    area = lambda: [i for i in people["admin"].get("/api/integrity").json["issues"] if i["area"] == "Site metals"]
    assert area() == []
    row = sql(srv, "SELECT id, value_num FROM site_metals_results ORDER BY id LIMIT 1")[0]
    sql(srv, "UPDATE site_metals_results SET value_num=0.001 WHERE id=?", (row[0],))
    assert len(area()) == 1
    sql(srv, "UPDATE site_metals_results SET value_num=? WHERE id=?", (row[1], row[0]))
    assert area() == []


# ---- (k): nothing is filled in ----

def test_missing_or_unjudgeable_results_are_refused_never_defaulted(srv, people):
    r = record(people, "SGR", "MT", "S-800", drop=("zn", "hg"))
    assert r.status == 400 and "Missing" in r.json["error"] and "Zinc" in r.json["error"] and "Mercury" in r.json["error"]
    assert record(people, "SGR", "MT", "S-800", drop=METALS).status == 400
    assert record(people, "SGR", "MT", "S-800", metals={"as": ""}).status == 400
    assert record(people, "SGR", "MT", "S-800", dataB64="").status == 400
    assert record(people, "SGR", "MT", "", ).status == 400
    sql(srv, "UPDATE settings SET value=0 WHERE key='coa_application_rate_kg_ha'")
    try:
        assert record(people, "SGR", "MT", "S-800").status == 400, "with no application rate nothing can be judged"
    finally:
        sql(srv, "UPDATE settings SET value=1000 WHERE key='coa_application_rate_kg_ha'")
    assert source(people, "SGR", "MT")["history"] == []


def test_the_review_date_counts_from_the_report_date(srv, people):
    later = (TODAY + datetime.timedelta(days=364)).isoformat()
    assert record(people, "SGR", "MT", "S-810", reviewDate=later).status == 400          # later than report date + 12 months
    assert record(people, "SGR", "MT", "S-810", date=ago(400)).status == 400               # too old to approve
    assert record(people, "SGR", "MT", "S-810", date=(TODAY + datetime.timedelta(days=3)).isoformat()).status == 400
    soon = (TODAY + datetime.timedelta(days=20)).isoformat()
    approve(people, "SGR", "MT", "S-810", reviewDate=soon)
    s = source(people, "SGR", "MT")
    assert s["record"]["reviewDate"] == soon and s["dueSoon"]
    r = record(people, "SGR", "MT", "S-811", date=ago(30))
    assert r.status == 409 and r.json["code"] == "older_report"


# ---- a record from a run, the sample, the notice, the two warnings ----

def test_a_record_can_be_made_from_a_run_of_one_source_only(srv, people):
    with Server() as s2:                                                           # its own server: these runs must have a source nobody else approved
        sql(s2, "UPDATE settings SET value=1000 WHERE key='coa_application_rate_kg_ha'")
        qm, q = s2.make_user(role="user", isQualityManager=True)
        pm, p = s2.make_user(role="user", isProductionManager=True)
        who = {"qm": qm, "pm": pm, "admin": s2.admin_client(), "qm_pw": q["password"], "pm_pw": p["password"]}
        one, two, old = reviewed_run(s2, who, ("JAM", "SL")), reviewed_run(s2, who, ("JAM", "SL"), ("KOD", "SL")), reviewed_run(s2, who, ("JAM", "SL"))
        for rid in (one, two):
            add_results(who, rid, METALS, "RUN-%d" % rid, reportDate="2026-06-01").raise_for_status()
        # a report dated before the run: a warning that needs a recorded reason, and it can never become a site record
        r = add_results(who, old, METALS, "OLD-1", reportDate="2026-04-01", sampleRef="Lot 4-5")
        assert r.status == 409 and r.json["code"] == "lab_report_warning" and len(r.json["warnings"]) == 2, r.text
        assert sql(s2, "SELECT COUNT(*) FROM lab_results WHERE run_id=? AND report_number='OLD-1'", (old,))[0][0] == 0
        add_results(who, old, METALS, "OLD-1", reportDate="2026-04-01", sampleRef="Lot 4-5", warningReason="Pilot sample of the same batch").raise_for_status()
        ev = [e for e in detail(who, old)["events"] if e["type"] == "lab_results_added"][-1]
        assert len(ev["detail"]["warnings"]) == 2 and "Pilot sample" in ev["comment"]
        # the run's own sample ID gives no warning
        lot = sql(s2, "SELECT processing_lot FROM production_runs WHERE id=?", (one,))[0][0]
        add_results(who, one, {"apc": "<5"}, "MICRO-2", reportDate="2026-06-02", sampleRef="LOT " + str(int(lot[-3:]))).raise_for_status()
        years = reviewed_run(s2, who, ("JAM", "SL"), ("JAM", "SL", "2025-05-04"))
        add_results(who, years, METALS, "RUN-Y", reportDate="2026-06-01").raise_for_status()
        many = "more than one site, species or harvest year"
        for rid, why in ((two, many), (years, many), (old, "before the run was made")):
            r = qm.post("/api/site-metals", {"fromRunId": rid, "password": q["password"]})
            assert r.status == 409 and r.json["code"] == "not_usable" and why in r.json["error"], r.text
        r = qm.post("/api/site-metals", {"fromRunId": one, "password": q["password"]})
        assert r.json["state"] == "approved" and r.json["record"]["reviewDate"] == "2027-06-01" and r.json["history"][0]["sourceRun"] == lot
        assert release(who, old).status == 200                                       # its own results pass, whatever the site says
        # a result the record was copied from is voided later: a red warning, no automatic stop
        x = [y for y in qm.get("/api/production/%d/lab-results" % one).json["results"] if y["specCode"] == "zn"][0]
        qm.post("/api/production/%d/lab-results/%d/void" % (one, x["id"]), {"reason": "Wrong sample"}).raise_for_status()
        s = source(who, "JAM", "SL")
        assert s["state"] == "approved" and any("voided" in w for w in s["warnings"])


def test_the_metals_sample_is_optional_only_while_every_source_is_approved(srv, people):
    admin = people["admin"]

    def draft(site, species):
        ids = harvest_totes(admin, 1, site, species)
        rid, _ = finalize_run(admin, ids, finalize=False)
        pts = admin.get("/api/production/drafts/%d" % rid).json["run"]["samplePoints"]
        return rid, ids, [p for p in pts if p["description"] == "Metals & Nutrients" and p.get("required")]
    rec = covered(people, "SGR", "MT")
    rid, ids, pts = draft("SGR", "MT")
    assert pts
    for p in pts:
        assert admin.delete("/api/production/%d/sample-points/%d" % (rid, p["id"])).status == 200
    from factories import feedstock_detail
    body = {"sku": "KELPIVEX", "toteIds": ids, "feedstockDetails": {str(t): feedstock_detail() for t in ids}, "runDate": "2026-05-04", "operators": "NW", "location": "Port Edward Facility"}
    review = sql(srv, "SELECT review_date FROM site_metals_records WHERE id=?", (rec,))[0][0]
    sql(srv, "UPDATE site_metals_records SET review_date=? WHERE id=?", (ago(1), rec))
    r = admin.post("/api/production/drafts/%d/finalize" % rid, body)
    assert r.status == 400 and "Metals & Nutrients" in r.json["error"], r.text                # the approval lapsed while the run was being logged
    sql(srv, "UPDATE site_metals_records SET review_date=? WHERE id=?", (review, rec))
    assert admin.post("/api/production/drafts/%d/finalize" % rid, body).ok
    withdraw(people, rec).raise_for_status()
    rid, ids, pts = draft("SGR", "MT")
    assert admin.delete("/api/production/%d/sample-points/%d" % (rid, pts[0]["id"])).status == 409


def test_the_release_window_says_when_the_metals_sample_is_at_the_lab(srv, people):
    covered(people, "CDV", "SL")
    rid = reviewed_run(srv, people, ("CDV", "SL"))
    assert detail(people, rid)["metalsNotice"] is None
    q = "INSERT INTO lab_requisitions (req_number, run_id, lab_name, created_at) VALUES ('REQ-T-1', ?, 'SGS Canada', '2026-12-01T10:00:00Z')"
    sql(srv, q, (rid,))
    sql(srv, "UPDATE samples SET status='submitted', requisition_id=(SELECT MAX(id) FROM lab_requisitions) WHERE run_id=? AND description='Metals & Nutrients'", (rid,))
    note = detail(people, rid)["metalsNotice"]
    assert "results not received" in note and "REQ-T-1" in note
    assert release(people, rid).status == 200, "the notice informs, it does not block"


def test_a_stopped_source_cannot_ship_before_its_metals_results(srv, people):
    withdraw(people, covered(people, "SGR", "MT")).raise_for_status()
    sql(srv, "UPDATE settings SET value=1 WHERE key='conditional_release_enabled'")
    people["admin"].post("/api/destinations", {"name": "Washington", "requiresMetals": False}).raise_for_status()
    dest = [d["id"] for d in people["admin"].get("/api/destinations").json["destinations"] if d["name"] == "Washington"][0]
    people["admin"].post("/api/customers", {"name": "WA customer"}).raise_for_status()
    cid = [c["id"] for c in people["admin"].get("/api/customers").json["customers"] if c["name"] == "WA customer"][0]
    people["qm"].put("/api/customers/%d" % cid, {"destinationId": dest}).raise_for_status()
    rid = reviewed_run(srv, people, ("SGR", "MT"))
    r = people["qm"].post("/api/shipments", {"customerId": cid, "comment": "metals due", "password": people["qm_pw"], "lines": [{"fgLotId": lots_of(srv, rid)[0]["id"], "qty": 1}]})
    assert r.status == 409 and "WITHDRAWN" in r.json["error"], r.text


def test_the_list_the_report_file_and_the_archive(srv, people):
    covered(people, "JAM", "MT")
    r = people["plain"].get("/api/site-metals").json
    assert not r["canSign"] and len(r["specs"]) == 11 and r["reviewMonths"] == 12
    jam = [s for s in r["sources"] if (s["site"], s["species"]) == ("JAM", "MT")][0]
    rec = jam["record"]["id"]
    f = people["plain"].get("/api/site-metals/%d/attachments/%d/download" % (rec, rec))
    assert f.status == 200 and f.body == b"%PDF-1.4 site metals report"
    files = [x for x in people["admin"].get("/api/archive/manifest").json["files"] if x["path"].startswith("07_Site-Metals/")]
    assert any(x["path"].startswith("07_Site-Metals/JAM-MT/2026/JAM-MT-2026_Site-Metals_") and jam["record"]["reportNumber"] in x["path"] for x in files), [x["path"] for x in files]
