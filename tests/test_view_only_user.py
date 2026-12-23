"""KW-115: a View only user (Admin > Users, role "View only") opens every page an ordinary user opens and prints or exports it, and the server refuses every change.
The addresses are read from public/app.js, so a change the app gains later is tried here without anyone adding it."""
import pathlib
import re
import sqlite3

import pytest

from factories import finalize_run, finished_run, harvest_totes
from harness import Server

ROOT = pathlib.Path(__file__).resolve().parent.parent
APP = (ROOT / "public" / "app.js").read_text(encoding="utf-8")
FLAGS = ("isProductionManager", "isQualityManager", "canAmendLog")
CHANGES = ("POST", "PUT", "DELETE")
EXCEPTIONS = {("POST", "/auth/login"), ("POST", "/auth/download-token"), ("POST", "/presence"), ("POST", "/activity"), ("POST", "/me/password"), ("PUT", "/me/theme")}
# sent with fetch(), not api(): the backup, archive and library routes, and the document reader
OTHER_CHANGES = [("POST", p) for p in ("/admin/restore", "/archive/backup", "/archive/confirm", "/archive/images/purge", "/library/scan", "/library/upload?kind=sop&path=a.pdf&sha256=0",
                                       "/consumables/1/read-document", "/a-route-nobody-has-written-yet")] + [("DELETE", "/totes/1"), ("PUT", "/a-route-nobody-has-written-yet")]


def first_argument(text, i):
    """The address expression that starts at text[i], up to the comma or bracket that ends it."""
    depth, quote, start = 0, None, i
    while i < len(text):
        c = text[i]
        if quote:
            if c == "\\":
                i += 1
            elif c == quote:
                quote = None
        elif c in "'\"`":
            quote = c
        elif c in "([{":
            depth += 1
        elif c in ")]}":
            if not depth:
                break
            depth -= 1
        elif c == "," and not depth:
            break
        i += 1
    return text[start:i]


def addresses(methods):
    """Every (method, address) the app calls with one of these methods; a value put into the address is 1."""
    out = set()
    for m in re.finditer(r"\bapi\(\s*'(%s)'\s*,\s*" % "|".join(methods), APP):
        expr = first_argument(APP, m.end())
        parts = re.split(r"('(?:[^'\\]|\\.)*')", expr)
        path = "".join(p[1:-1] if p.startswith("'") else ("1" if p.strip(" +") else "") for p in parts)
        if path.startswith("/"):
            out.add((m.group(1), path.replace(" ", "")))
    return sorted(out)


def contents(srv):
    """Every row of every table, except the clock the sign-ins move."""
    conn = sqlite3.connect(srv.db_path)
    try:
        tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
        return {t: sorted(map(repr, conn.execute('SELECT * FROM "%s"' % t))) for t in tables}
    finally:
        conn.close()


@pytest.fixture(scope="module")
def plant():
    """A server with one of most things, an ordinary user and a View only user."""
    with Server() as srv:
        admin = srv.admin_client()
        run = finished_run(admin)
        finalize_run(admin, harvest_totes(admin, 1, date="2026-05-05"), finalize=False)
        harvest_totes(admin, 2, date="2026-05-06")
        admin.post("/api/preproc", {}).raise_for_status()
        admin.post("/api/customers", {"name": "Test customer"}).raise_for_status()
        srv.run = run
        srv.ordinary, _ = srv.make_user()
        srv.viewer, srv.viewer_info = srv.make_user(role="viewer")
        yield srv


def test_the_app_addresses_are_found():
    assert len(addresses(CHANGES)) > 100 and len(addresses(["GET"])) > 50


def test_every_change_is_refused_and_nothing_is_saved(plant):
    before = contents(plant)
    tried = [a for a in addresses(CHANGES) if a not in EXCEPTIONS] + OTHER_CHANGES
    wrong = []
    for method, path in tried:
        r = plant.viewer.request(method, "/api" + path, {"name": "x", "qty": 1, "status": "hold", "reason": "because"})
        if r.status != 403 or "View only" not in r.text:
            wrong.append((method, path, r.status, r.text[:120]))
    assert not wrong
    assert contents(plant) == before


def test_real_changes_that_an_ordinary_user_can_make_are_refused(plant):
    tote = next(t for t in plant.viewer.get("/api/totes").json["totes"] if t["status"] == "in_stock")
    before = contents(plant)
    r = plant.viewer.post("/api/totes/%d/ph" % tote["id"], {"ph": 3.9, "date": "2026-05-07"})
    assert (r.status, r.json["code"]) == (403, "view_only")
    assert r.json["error"] == "Your account is View only: you can look at records and print reports, but you cannot make changes."
    assert plant.viewer.post("/api/harvest", {"site": "JAM", "species": "SL", "harvestDate": "2026-05-04", "toteCount": 1, "totalKg": 200, "location": "Cold"}).status == 403
    assert contents(plant) == before


def test_a_view_only_user_reads_what_an_ordinary_user_reads(plant):
    before, different = contents(plant), []
    for _method, path in addresses(["GET"]):
        mine, theirs = plant.viewer.get("/api" + path), plant.ordinary.get("/api" + path)
        if mine.status != theirs.status or mine.status >= 500:
            different.append((path, mine.status, theirs.status, mine.text[:120]))
    assert not different
    assert contents(plant) == before                                # and reading stores nothing
    assert plant.viewer.get("/api/users").status == 403              # the administrator's pages stay closed


@pytest.mark.parametrize("path", ["/api/production", "/api/totes", "/api/fg", "/api/shipments", "/api/consumables", "/api/samples?retention=0", "/api/release", "/api/losses",
                                  "/api/cip", "/api/suppliers", "/api/documents", "/api/qc-charts", "/api/dashboard", "/api/refdata", "/api/reports", "/api/cart", "/api/preproc"])
def test_the_pages_open(plant, path):
    assert plant.viewer.get(path).status == 200


def test_reports_certificates_and_documents_download(plant):
    token = plant.viewer.download_token()
    files = ["/api/production/%d/summary.pdf" % plant.run, "/api/production/%d/coa.pdf" % plant.run, "/api/yield-usage/xlsx"]
    for key in [r["key"] for r in plant.viewer.get("/api/reports").json["reports"]]:
        files += ["/api/reports/%s/%s" % (key, f) for f in ("pdf", "xlsx", "csv")]
    for path in files:
        for r in (plant.viewer.get(path), plant.viewer.get(path + "?token=" + token, token="")):
            assert r.status == 200 and r.body, path
    assert plant.viewer.get("/api/admin/backup").status == 403


def test_their_own_password_theme_and_presence_still_work(plant):
    c, info = plant.make_user(role="viewer")
    assert c.put("/api/me/theme", {"theme": "dark"}).status == 200 and c.get("/api/me").json["theme"] == "dark"
    assert c.post("/api/presence", {"tab": "abcdefgh", "open": []}).status == 200
    assert c.post("/api/activity").status == 200
    r = c.post("/api/me/password", {"current": info["password"], "new": "another-pass-77", "currentPassword": info["password"], "newPassword": "another-pass-77"})
    assert r.status == 200, r.text
    assert plant.client().login(info["email"], "another-pass-77").status == 200


def test_a_first_password_can_be_set(plant):
    admin = plant.admin_client()
    admin.post("/api/users", {"name": "New reader", "email": "reader@test.local", "password": "first-pass-123", "role": "viewer", "mustChange": True}).raise_for_status()
    c = plant.client()
    c.login("reader@test.local", "first-pass-123").raise_for_status()
    assert c.get("/api/totes").status == 403
    r = c.post("/api/me/password", {"current": "first-pass-123", "new": "second-pass-123", "currentPassword": "first-pass-123", "newPassword": "second-pass-123"})
    assert r.status == 200, r.text
    c.token = r.json["token"]
    assert c.get("/api/totes").status == 200


# ---- setting it in Admin > Users


def user_id(admin, info):
    return next(u["id"] for u in admin.get("/api/users").json["users"] if u["email"] == info["email"])


def log_of(srv, uid):
    conn = sqlite3.connect(srv.db_path)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in conn.execute("SELECT * FROM user_permission_log ORDER BY id") if uid in dict(r).values()]
    finally:
        conn.close()


def test_switching_a_person_is_logged_and_signs_them_out(plant):
    admin = plant.admin_client()
    c, info = plant.make_user()
    uid = user_id(admin, info)
    admin.put("/api/users/%d" % uid, {"role": "viewer"}).raise_for_status()
    assert c.get("/api/totes").status == 401                          # what they had open cannot keep the old rights
    assert "View only" in repr(log_of(plant, uid))
    n = len(log_of(plant, uid))
    admin.put("/api/users/%d" % uid, {"role": "viewer", "name": "Renamed"}).raise_for_status()
    assert len(log_of(plant, uid)) == n                               # nothing changed about the role: no line
    c.login(info["email"], info["password"]).raise_for_status()
    assert c.get("/api/me").json["role"] == "viewer" and c.post("/api/customers", {"name": "No"}).status == 403
    admin.put("/api/users/%d" % uid, {"role": "user"}).raise_for_status()
    assert len(log_of(plant, uid)) == n + 1
    c.login(info["email"], info["password"]).raise_for_status()
    assert c.post("/api/customers", {"name": "Yes"}).status == 200


@pytest.mark.parametrize("flag", FLAGS)
def test_it_cannot_be_combined_with_a_permission(plant, flag):
    admin = plant.admin_client()
    r = admin.post("/api/users", {"name": "Both", "email": "both-%s@test.local" % flag.lower(), "password": "both-pass-123", "role": "viewer", flag: True})
    assert r.status == 400 and "View only" in r.text
    _, info = plant.make_user(role="viewer")
    uid = user_id(admin, info)
    assert admin.put("/api/users/%d" % uid, {flag: True}).status == 400                    # given to a View only user
    _, info = plant.make_user(**{flag: True})
    uid = user_id(admin, info)
    assert admin.put("/api/users/%d" % uid, {"role": "viewer"}).status == 400              # or the other way round
    admin.put("/api/users/%d" % uid, {"role": "viewer", flag: False}).raise_for_status()   # both in one save is fine
    u = next(x for x in admin.get("/api/users").json["users"] if x["id"] == uid)
    assert u["role"] == "viewer" and not any(u[f] for f in FLAGS)


def test_the_last_administrator_cannot_become_view_only(plant):
    admin = plant.admin_client()
    me = admin.get("/api/me").json["id"]
    assert not admin.put("/api/users/%d" % me, {"role": "viewer"}).ok
    assert admin.get("/api/users").status == 200


def test_an_unknown_role_is_not_accepted_as_a_new_right(plant):
    admin = plant.admin_client()
    admin.post("/api/users", {"name": "Odd", "email": "odd@test.local", "password": "odd-pass-1234", "role": "superuser"})
    assert all(u["role"] in ("user", "admin", "viewer") for u in admin.get("/api/users").json["users"])


def test_existing_people_keep_their_role_after_a_restart(fresh_server):
    admin = fresh_server.admin_client()
    fresh_server.make_user()
    fresh_server.make_user(isQualityManager=True)
    fresh_server.make_user(role="viewer")
    keep = lambda c: [(u["id"], u["role"]) + tuple(u[f] for f in FLAGS) for u in c.get("/api/users").json["users"]]
    before = keep(admin)
    fresh_server.restart()
    assert keep(fresh_server.admin_client()) == before
    assert sum(1 for x in before if x[1] == "viewer") == 1             # only the one that was chosen
