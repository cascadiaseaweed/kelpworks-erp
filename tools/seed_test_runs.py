#!/usr/bin/env python3
"""Fill a STAGING (or local development) KelpWorks with test production runs, so a new change request can be tried on realistic data.

Standard library only. Everything goes through the same HTTP API the browser uses (harvest check-in, the production-log drafts, finalize, review,
lab results, release), so every rule, log line and stock movement is exactly what a person would cause. The tool REFUSES a server whose
GET /api/env does not say "staging" or "development": it can never write to live.

    py tools/seed_test_runs.py --target https://kelpworks-erp-staging.onrender.com --email you@... --drafts 2 --finalized 2 --reviewed 1 --released 3
    py tools/seed_test_runs.py --target http://localhost:8002 --email admin@kelp.local --released 5 --dry-run

What each kind of run is:
    --drafts N      in progress: totes committed, the log filled up to a random section (the progress chips show partly done runs)
    --finalized N   every required field filled, finalized: "Awaiting production-log review", finished goods Pending Release
    --reviewed N    finalized + reviewed by a Production Manager: "Awaiting Quality release"
    --released N    reviewed + lab report + passing lab results + released by a Quality Manager: finished goods On hand

Review needs a Production Manager and release a Quality Manager (Admin > Users). The signing account is --email unless --reviewer-email /
--releaser-email name another one; each password is asked once (or taken from KELP_SEED_PASSWORD for --email). Release also needs the setting
coa_application_rate_kg_ha above 0 (Calculations page), or heavy metals cannot be judged: the tool says so and stops those runs at "reviewed".

Every run, tote and note the tool creates says "TEST DATA (seed_test_runs)". The values are random but plausible (--seed makes them repeatable),
spread over the last --days days, and the run date is the only date in the past: the processing lot number is always today's (the server sets it).
"""
import argparse
import base64
import datetime
import getpass
import http.client
import json
import math
import os
import random
import struct
import sys
import urllib.error
import urllib.request
import zlib

ALLOWED_ENVS = ("staging", "development")
TAG = "TEST DATA (seed_test_runs)"
STAGES = ("homogenization", "extraction", "separation", "pasteurization", "dilution", "packaging")
KINDS = ("drafts", "finalized", "reviewed", "released")
MICROBIAL_PASS = {"apc": "<10", "yeast": "<10", "mold": "<10", "fecal": "<1", "salm": "Negative"}
METALS = ("as", "cd", "cr", "co", "cu", "pb", "hg", "mo", "ni", "se", "zn")


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #
class ApiFailure(Exception):
    def __init__(self, status, message, method="", path=""):
        super().__init__("%s %s -> %s: %s" % (method, path, status, message))
        self.status, self.message = status, message


class Api:
    def __init__(self, base_url, timeout=120):
        self.base, self.token, self.timeout = base_url.rstrip("/"), None, timeout

    def call(self, method, path, body=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(self.base + path, data=data, method=method)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        if self.token:
            req.add_header("Authorization", "Bearer " + self.token)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                raw = r.read()
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                msg = json.loads(raw.decode("utf-8")).get("error") or raw.decode("utf-8", "replace")
            except ValueError:
                msg = raw.decode("utf-8", "replace")[:300]
            raise ApiFailure(e.code, msg, method, path)
        except urllib.error.URLError as e:
            raise ApiFailure(0, "cannot reach the server: %s" % e.reason, method, path)
        return json.loads(raw.decode("utf-8")) if raw else {}

    def get(self, path):
        return self.call("GET", path)

    def post(self, path, body=None):
        return self.call("POST", path, body if body is not None else {})

    def put(self, path, body):
        return self.call("PUT", path, body)

    def login(self, email, password):
        r = self.post("/api/auth/login", {"email": email, "password": password})
        self.token = r.get("token")
        return r.get("user") or {}


def tiny_png(rgb):
    """A valid 8 x 8 one-colour PNG (standard library only), used as the feedstock photos."""
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    raw = b"".join(b"\x00" + bytes(rgb) * 8 for _ in range(8))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 8, 8, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


# --------------------------------------------------------------------------- #
# Plausible values (pure: the same rng gives the same run)
# --------------------------------------------------------------------------- #
def r1(rng, lo, hi, nd=1):
    return round(rng.uniform(lo, hi), nd)


def plan_run(rng, refdata, run_date, n_totes):
    """Choose the SKU, species, site and every log value of one run. Returns a dict; nothing is sent."""
    skus = [s for s in refdata.get("skus", []) if s.get("active")]
    if not skus:
        raise SystemExit("The server has no active SKU.")
    sku = rng.choice(skus)
    species_codes = [s["code"] for s in refdata.get("species", []) if s["code"] != "MIX"]
    allowed = [c for c in (sku.get("species") or []) if c in species_codes] or species_codes
    sites = [s["code"] for s in refdata.get("sites", []) if s.get("active")]
    if not allowed or not sites:
        raise SystemExit("The server has no species or no active site to harvest from.")
    species, site = rng.choice(allowed), rng.choice(sites)
    harvest = run_date - datetime.timedelta(days=rng.randint(21, 150))
    d = run_date.isoformat()
    at = lambda hh: "%sT%s" % (d, hh)

    tanks = rng.choice(["2A", "2A", "2B", "2AB"])
    target_solids = r1(rng, 8, 12)
    homog = {"startedAt": at("08:00"), "rinsingWaterL": r1(rng, 40, 150, 0), "tanks": tanks, "targetPctWetSolids": target_solids}
    for t in ("2a", "2b"):
        if t.upper() in tanks or tanks == "2AB":
            slurry = r1(rng, 1500, 2800, 0)
            water = r1(rng, 150, 700, 0)
            homog.update({"slurryL" + t: slurry, "wetSolidsWtG" + t: r1(rng, 35, 60), "liquidWtG" + t: r1(rng, 300, 450),
                          "dilutionWaterL" + t: water, "postDilutionTankL" + t: slurry + water})
    h_tds = r1(rng, 1.8, 3.2, 2)
    homog.update({"qcPh": r1(rng, 4.2, 5.2, 2), "tdsPct": h_tds, "brixPct": r1(rng, h_tds, h_tds + 0.6, 2), "mannitolPct": r1(rng, 0.4, 1.4, 2),
                  "tsLiquidPct": r1(rng, h_tds, h_tds + 0.4, 2), "rhoLiquidGMl": r1(rng, 1.005, 1.02, 3), "orpMv": r1(rng, 40, 260, 0),
                  "tsSlurryPct": r1(rng, 6, 11, 2), "rhoSlurryGMl": r1(rng, 1.02, 1.06, 3), "tsSolidsPct": r1(rng, 75, 90, 1),
                  "solidsLoadingPct": r1(rng, target_solids - 1, target_solids + 1, 1)})

    e_tds = round(h_tds * rng.uniform(1.05, 1.4), 2)
    extr = {"startedAt": at("10:00"), "amplitudePct": r1(rng, 60, 100, 0), "flowrateLpm": r1(rng, 10, 30), "pressurePsi": r1(rng, 20, 60, 0),
            "startingPowerW": r1(rng, 1000, 3000, 0), "qcPh": r1(rng, 4.2, 5.2, 2), "tdsPct": e_tds, "brixPct": r1(rng, e_tds, e_tds + 0.6, 2),
            "mannitolPct": r1(rng, 0.5, 1.6, 2)}

    liquid_kg = r1(rng, 2200, 4500, 0)
    sep = {"startedAt": at("12:00"), "flowrateLpm": r1(rng, 10, 30), "meshMicron": rng.choice([50, 100, 150, 200]), "wetSolidsWtKg": r1(rng, 120, 400, 0),
           "pctMoisture": r1(rng, 75, 90), "pctMoistureScrew": r1(rng, 60, 80), "liquidWeightKg": liquid_kg,
           "liquidQcPh": r1(rng, 4.2, 5.2, 2), "liquidTdsPct": e_tds, "liquidBrixPct": r1(rng, e_tds, e_tds + 0.6, 2),
           "liquidMannitolPct": r1(rng, 0.5, 1.6, 2), "liquidTsLiquidPct": r1(rng, e_tds, e_tds + 0.4, 2), "liquidRhoLiquidGMl": r1(rng, 1.008, 1.025, 3)}

    receiving = rng.choice(["6A", "6B", "6AB"])
    t5a, t5b = r1(rng, 800, 2000, 0), r1(rng, 0, 1500, 0)
    past = {"startedAt": at("14:00"), "productSetpointC": r1(rng, 75, 85, 0), "boilerSetpointC": r1(rng, 85, 95, 0),
            "tank5aL": t5a, "tank5bL": t5b, "receivingTanks": receiving}
    use = [t for t in ("6a", "6b") if receiving == "6AB" or receiving.lower() == t]
    for t in use:
        past["tank%sStartL" % t] = r1(rng, 0, 80, 0)

    target_tds = sku.get("tdsTarget") or 2.0
    transfer = round((t5a + t5b) * rng.uniform(0.85, 1.0))
    water = round(transfer * max(0.0, e_tds / target_tds - 1)) if target_tds else 0
    final = transfer + water
    ks_on, nb_on = bool(sku.get("ksorbateTarget")), bool(sku.get("nabenzoateTarget"))
    dil = {"measuredPh": r1(rng, 3.7, 4.2, 2), "citricKg": r1(rng, 1, 5), "ksorbateStockPct": 25, "nabenzoateStockPct": 25,
           "productTransferredL": transfer, "waterAddedL": water, "fillLevelTank6abL": final}
    ks_total = nb_total = 0.0
    for i, t in enumerate(use):
        share = final / len(use)
        ks = r1(rng, 2, 6) if ks_on else 0
        nb = r1(rng, 2, 6) if nb_on else 0
        ks_total += ks
        nb_total += nb
        dil.update({"tank%sFinalL" % t: round(share), "ksorbateAddedL" + t: ks, "nabenzoateAddedL" + t: nb})
    dil.update({"ksorbateAddedL": round(ks_total, 1), "nabenzoateAddedL": round(nb_total, 1)})

    min_tds = refdata.get("_tdsMin")
    p_tds = round(max(target_tds * rng.uniform(0.98, 1.05), (min_tds or 0) + 0.05), 2)
    pack = {"qcPh": r1(rng, 3.8, 4.2, 2), "tdsPct": p_tds, "brixPct": r1(rng, p_tds, p_tds + 0.5, 2), "mannitolPct": r1(rng, 0.3, 1.0, 2),
            "tsLiquidPct": r1(rng, p_tds, p_tds + 0.3, 2), "rhoLiquidGMl": r1(rng, 1.003, 1.015, 3), "orpMv": r1(rng, 150, 350, 0),
            "sampleCollectedAt": at("16:00"), "packagedAt": at("17:00")}

    totes = []
    for _ in range(n_totes):
        totes.append({"loadedAt": at("07:30"), "ph": r1(rng, 3.4, 4.2, 2), "orp": r1(rng, 50, 300, 0), "weightKg": r1(rng, 450, 750, 0),
                      "volumeL": 1000, "odour": "", "odourIntensity": "", "decision": "accepted"})
    return {"sku": sku["code"], "skuName": sku.get("name"), "species": species, "site": site, "harvestDate": harvest.isoformat(),
            "receivedDate": min(harvest + datetime.timedelta(days=rng.randint(0, 3)), run_date).isoformat(), "runDate": d,
            "harvestKgEach": r1(rng, 450, 700, 0), "totes": totes, "fillL": final,
            "stages": {"homogenization": homog, "extraction": extr, "separation": sep, "pasteurization": past, "dilution": dil, "packaging": pack}}


def ibc_container(refdata):
    """The container the finished product goes into: the standard new IBC (a container flagged as an IBC that is not the empty-IBC pool)."""
    conts = refdata.get("containers") or []
    for c in conts:
        if c.get("isIbc") and "used" not in (c.get("name") or "").lower():
            return c
    for c in conts:
        if c.get("litresEach"):
            return c
    raise SystemExit("The server has no packaging container to fill.")


# --------------------------------------------------------------------------- #
# Creating one run
# --------------------------------------------------------------------------- #
class Seeder:
    def __init__(self, api, refdata, location, rng, out=print):
        self.api, self.ref, self.location, self.rng, self.out = api, refdata, location, rng, out
        self.container = ibc_container(refdata)

    def harvest(self, plan):
        r = self.api.post("/api/harvest", {"site": plan["site"], "species": plan["species"], "harvestDate": plan["harvestDate"],
                                           "receivedDate": plan["receivedDate"], "toteCount": len(plan["totes"]),
                                           "totalKg": plan["harvestKgEach"] * len(plan["totes"]), "location": self.location,
                                           "ph": plan["totes"][0]["ph"], "orp": plan["totes"][0]["orp"], "notes": TAG})
        wanted = set(r["created"])
        ids = [t["id"] for t in self.api.get("/api/totes").get("totes", []) if t.get("lot") in wanted]
        if len(ids) != len(wanted):
            raise SystemExit("Harvested %s but could not find the totes again." % ", ".join(sorted(wanted)))
        return ids

    def draft(self, plan, tote_ids):
        body = {"sku": plan["sku"], "toteIds": tote_ids, "runDate": plan["runDate"], "operators": "Test Operator",
                "location": self.location, "notes": TAG, "feedstockDetails": {}}
        run = self.api.post("/api/production/drafts", body)["run"]
        rid = run["id"]
        plan["lot"] = run.get("processingLot") or "run %d" % rid
        details = {}
        for i, (tid, fd) in enumerate(zip(tote_ids, plan["totes"])):
            fd = dict(fd)
            for slot, colour in (("surface", (40, 90 + 10 * i, 40)), ("striation", (120, 100, 60))):
                up = self.api.post("/api/production/%d/feedstock-photo" % rid, {"slot": slot, "filename": "test-%s-%d.png" % (slot, i + 1),
                                                                                "contentType": "image/png", "dataB64": base64.b64encode(tiny_png(colour)).decode()})
                fd[slot + "PhotoId"] = up["attachmentId"]
            details[str(tid)] = fd
        body["feedstockDetails"] = details
        return rid, body

    def fill(self, rid, plan, upto=len(STAGES)):
        for stage in STAGES[:upto]:
            self.api.put("/api/production/%d/stages/%s" % (rid, stage), plan["stages"][stage])
        if upto >= len(STAGES):
            each = self.container.get("litresEach") or 1000
            qty = max(1, int(math.ceil(plan["fillL"] / each)))
            self.api.post("/api/production/%d/packaging-entries" % rid, {"containerUnit": self.container["name"], "qty": qty})

    def finalize(self, rid, body):
        self.api.post("/api/production/drafts/%d/finalize" % rid, body)

    def save_draft(self, rid, body):
        """Save & close: commits the totes to the run (WIP) with their characterization, like the button."""
        self.api.put("/api/production/drafts/%d" % rid, body)


def release_results(api, run_id, specs):
    """A lab report document plus a passing result for every microbial and heavy-metal test on the server's specification list."""
    pdf = b"%PDF-1.4\n% " + TAG.encode() + b"\n"
    att = api.post("/api/production/%d/attachments" % run_id, {"filename": "test-lab-report.pdf", "contentType": "application/pdf",
                                                              "dataB64": base64.b64encode(pdf).decode()})
    att_id = max(a["id"] for a in att["attachments"])
    codes = {s["code"] for s in specs}
    results = [{"specCode": c, "value": v} for c, v in MICROBIAL_PASS.items() if c in codes]
    results += [{"specCode": c, "value": "1"} for c in METALS if c in codes]
    api.post("/api/production/%d/lab-results" % run_id, {"labName": "Test Lab", "reportNumber": "TEST-%d" % run_id, "attachmentId": att_id, "results": results})


# --------------------------------------------------------------------------- #
# Command line
# --------------------------------------------------------------------------- #
def parse(argv):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--target", required=True, help="the server's address, e.g. https://kelpworks-erp-staging.onrender.com")
    ap.add_argument("--email", required=True, help="the account that creates the runs")
    ap.add_argument("--reviewer-email", help="a Production Manager to review (default --email)")
    ap.add_argument("--releaser-email", help="a Quality Manager to release (default --email)")
    for k in KINDS:
        ap.add_argument("--" + k, type=int, default=0, metavar="N")
    ap.add_argument("--totes", type=int, default=2, help="totes per run (1-6, default 2)")
    ap.add_argument("--days", type=int, default=60, help="spread the run dates over the last N days (default 60)")
    ap.add_argument("--seed", type=int, help="random seed, for repeatable values")
    ap.add_argument("--dry-run", action="store_true", help="check the server and print the plan; create nothing")
    ap.add_argument("--yes", action="store_true", help="do not ask for confirmation")
    a = ap.parse_args(argv)
    if not 1 <= a.totes <= 6:
        ap.error("--totes must be 1-6")
    if not sum(getattr(a, k) for k in KINDS):
        ap.error("ask for at least one run: --drafts / --finalized / --reviewed / --released N")
    return a


def password_for(email, first):
    if first and os.environ.get("KELP_SEED_PASSWORD"):
        return os.environ["KELP_SEED_PASSWORD"]
    return getpass.getpass("Password for %s: " % email)


def sign_in(api, email, password, out):
    try:
        api.login(email, password)
        return True
    except ApiFailure as e:
        out("ERROR: could not sign in as %s: %s" % (email, e.message))
        out("       Use the password of the server you are filling (on staging, the staging password). Nothing was created.")
        return False


def server_env(api):
    """(environment name, None), or (None, a plain explanation) when the address does not answer as a KelpWorks server."""
    try:
        return api.get("/api/env")["env"], None
    except ApiFailure as e:
        if e.status == 0:
            return None, e.message
        if e.status == 404:
            return None, "there is no KelpWorks server at this address (404 Not Found)"
        return None, "the server answered with an error (%s). If it is restarting, wait a minute and try again" % e.status
    except OSError as e:                                  # a timeout or a dropped connection while reading
        return None, "cannot reach the server: %s" % e
    except (ValueError, KeyError, TypeError, http.client.HTTPException):   # not a web address, or a page that is not KelpWorks
        return None, "this does not look like a KelpWorks server (the address must start with https:// or http://)"


def main(argv=None, out=print, ask=input):
    a = parse(argv if argv is not None else sys.argv[1:])
    api = Api(a.target)
    env, problem = server_env(api)
    if problem:
        out("ERROR: %s: %s." % (a.target, problem))
        out("       Check --target: copy the address from the browser while staging is open, without anything after .com. Nothing was created.")
        return 2
    if env not in ALLOWED_ENVS:
        out("REFUSED: %s says it is '%s'. This tool only writes to a staging or development server." % (a.target, env))
        return 2
    pw = password_for(a.email, True)
    if not sign_in(api, a.email, pw, out):
        return 2
    ref = api.get("/api/refdata")
    specs_payload = api.get("/api/coa-specs")
    specs = specs_payload.get("specs", [])
    tds = next((s for s in specs if s["code"] == "tds"), None)
    ref["_tdsMin"] = tds and tds.get("minVal")
    location = ref.get("processingLocation") or (ref.get("locations") or [None])[0]

    accounts = {a.email: (api, pw)}                      # one sign-in per distinct account
    signers = {}
    for role, email in (("review", a.reviewer_email or a.email), ("release", a.releaser_email or a.email)):
        if email not in accounts:
            other, p = Api(a.target), password_for(email, False)
            if not sign_in(other, email, p, out):
                return 2
            accounts[email] = (other, p)
        signers[role] = accounts[email]

    rate = float(specs_payload.get("applicationRate") or 0)
    released_n = a.released
    if a.released and rate <= 0:
        out("NOTE: coa_application_rate_kg_ha is 0 on this server (Calculations page), so heavy metals cannot be judged and nothing can be released.")
        out("      The %d run(s) asked as --released will stop at reviewed. Set the rate and run again to release." % a.released)
        released_n = 0

    rng = random.Random(a.seed)
    today = datetime.date.today()
    jobs = [k for k in KINDS for _ in range(getattr(a, k))]
    jobs = [("reviewed" if (k == "released" and not released_n) else k) for k in jobs]
    dates = sorted(today - datetime.timedelta(days=rng.randint(0, max(0, a.days))) for _ in jobs)
    rng.shuffle(jobs)
    plans = [(k, plan_run(rng, ref, dt, a.totes)) for k, dt in zip(jobs, dates)]

    out("Server: %s (%s). Location: %s. Container: %s." % (a.target, env, location, ibc_container(ref)["name"]))
    for k, p in plans:
        out("  %-10s %s  %-12s %s-%s  %d tote(s)  ~%d L" % (k, p["runDate"], p["sku"], p["site"], p["species"], len(p["totes"]), p["fillL"]))
    if a.dry_run:
        out("Dry run: nothing created.")
        return 0
    if not a.yes and ask("Create these %d run(s) on %s? Type SEED to go on: " % (len(plans), env)).strip() != "SEED":
        out("Stopped: nothing created.")
        return 1

    seeder = Seeder(api, ref, location, rng, out)
    made, failed = [], 0
    for k, p in plans:
        try:
            ids = seeder.harvest(p)
            rid, body = seeder.draft(p, ids)
            if k == "drafts":
                seeder.save_draft(rid, body)
                seeder.fill(rid, p, upto=rng.randint(0, len(STAGES) - 1))
            else:
                seeder.fill(rid, p)
                seeder.finalize(rid, body)
                if k in ("reviewed", "released"):
                    sapi, spw = signers["review"]
                    sapi.post("/api/release/runs/%d/review" % rid, {"decision": "approve", "password": spw})
                if k == "released":
                    qapi, qpw = signers["release"]
                    release_results(qapi, rid, specs)
                    qapi.post("/api/release/runs/%d/release" % rid, {"decision": "release", "password": qpw, "comment": TAG})
            made.append((k, p["lot"]))
            out("  made %-10s %s (%s)" % (k, p["lot"], p["runDate"]))
        except ApiFailure as e:
            failed += 1
            out("  FAILED %s run of %s: %s" % (k, p["runDate"], e))
    out("Done: %d run(s) created, %d failed." % (len(made), failed))
    return 0 if not failed else 3


if __name__ == "__main__":
    sys.exit(main())
