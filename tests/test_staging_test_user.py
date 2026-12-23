"""KW-116: "Test User (staging)", an ordinary account with every permission off, exists on a staging server and never on any other."""
import sqlite3

import pytest

from harness import Server

PASSWORD = "staging-pass-9"
STAGING_ENV = {"KELP_ERP_ENV": "staging", "KELP_ERP_ALLOW_RESTORE": "1", "KELP_ERP_STAGING_PASSWORD": PASSWORD}
EMAIL = "testuser@kelp.local"
FLAGS = ("isProductionManager", "isQualityManager", "canAmendLog")


@pytest.fixture
def staging():
    with Server(env=STAGING_ENV) as srv:
        yield srv


def find(admin):
    return [u for u in admin.get("/api/users").json["users"] if u["email"] == EMAIL]


def sign_in(server):
    c = server.client()
    r = c.login(EMAIL, PASSWORD)
    assert r.status == 200, r.text
    return c


def assert_no_permissions(users):
    assert len(users) == 1
    u = users[0]
    assert u["name"] == "Test User (staging)" and u["role"] == "user" and u["active"] and not u["mustChange"]
    assert [u[f] for f in FLAGS] == [False] * 3


def test_staging_has_the_test_user_with_every_permission_off(staging):
    assert_no_permissions(find(staging.admin_client()))
    c = sign_in(staging)
    assert c.get("/api/totes").status == 200                       # an ordinary user ...
    assert c.get("/api/users").status == 403                       # ... and not an administrator


def test_permissions_can_be_switched_and_survive_a_restart(staging):
    admin = staging.admin_client()
    uid = find(admin)[0]["id"]
    tester = sign_in(staging)
    for flag in FLAGS:
        for value in (True, False, True):
            admin.put("/api/users/%d" % uid, {flag: value}).raise_for_status()
            assert tester.get("/api/me").json[flag] is value       # in effect at once
    admin.put("/api/users/%d" % uid, {"role": "admin"}).raise_for_status()
    assert tester.get("/api/users").status == 200
    staging.restart()
    users = find(staging.admin_client())
    assert len(users) == 1 and users[0]["role"] == "admin" and all(users[0][f] for f in FLAGS)


def test_a_restore_from_live_creates_it_again(server, admin, staging):
    assert find(admin) == []                                       # the live copy does not hold it
    backup = admin.get("/api/admin/backup?full=1").body
    r = staging.admin_client().post_bytes("/api/admin/restore", backup)
    assert r.status == 200, r.text
    fresh = staging.client()
    assert fresh.login("admin@test.local", PASSWORD).status == 200
    assert_no_permissions(find(fresh))
    sign_in(staging)


def test_a_restore_switches_its_permissions_off_again(staging):
    admin = staging.admin_client()
    uid = find(admin)[0]["id"]
    admin.put("/api/users/%d" % uid, dict({f: True for f in FLAGS}, role="admin")).raise_for_status()
    backup = admin.get("/api/admin/backup?full=1").body            # a backup that already holds the account, with everything on
    r = admin.post_bytes("/api/admin/restore", backup)
    assert r.status == 200, r.text
    fresh = staging.client()
    assert fresh.login("admin@test.local", PASSWORD).status == 200
    assert_no_permissions(find(fresh))


def test_a_view_only_test_user_is_an_ordinary_user_again_after_a_restore(staging):
    """KW-115: View only is a role like the others: it can be tried on staging, and a restore puts the account back."""
    admin = staging.admin_client()
    admin.put("/api/users/%d" % find(admin)[0]["id"], {"role": "viewer"}).raise_for_status()
    assert sign_in(staging).post("/api/customers", {"name": "No"}).status == 403
    r = admin.post_bytes("/api/admin/restore", admin.get("/api/admin/backup?full=1").body)
    assert r.status == 200, r.text
    fresh = staging.client()
    assert fresh.login("admin@test.local", PASSWORD).status == 200
    assert_no_permissions(find(fresh))


@pytest.mark.parametrize("env", [{}, {"KELP_ERP_ENV": "production"}, {"KELP_ERP_ENV": "development"}], ids=["default", "production", "development"])
def test_other_servers_never_create_it(env):
    """On a new database and on an existing one, even if the staging password was set there by mistake."""
    with Server(env=dict({"KELP_ERP_STAGING_PASSWORD": PASSWORD}, **env)) as srv:
        srv.restart()
        conn = sqlite3.connect(srv.db_path)
        try:
            assert conn.execute("SELECT COUNT(*) FROM users WHERE email=?", (EMAIL,)).fetchone()[0] == 0
        finally:
            conn.close()
        assert srv.client().login(EMAIL, PASSWORD).status == 401


def test_staging_without_a_password_does_not_create_it():
    with Server(env=dict(STAGING_ENV, KELP_ERP_STAGING_PASSWORD="")) as srv:
        assert find(srv.admin_client()) == []
