"""KW-113: a tote's harvest year comes from its harvest date, is shown in front of its site, groups Feedstock Inventory and the feedstock section of the Ending Balance Report,
and never enters the signed production log. The screen parts are source checks (there is no Node on the PC); the behaviour is checked in the browser preview."""
import csv
import io
import pathlib
import sqlite3

import pytest

import kelp_erp_server as K
from factories import finalize_run, harvest_totes
from harness import Server

JS = " ".join((pathlib.Path(__file__).resolve().parent.parent / "public" / "app.js").read_text(encoding="utf-8").split())
URL = "/api/reports/ending-balance"


@pytest.fixture(scope="module")
def srv():
    with Server() as s:
        yield s


@pytest.fixture(scope="module")
def admin(srv):
    return srv.admin_client()


def sql(srv, q, args=()):
    conn = sqlite3.connect(srv.db_path, timeout=30)
    try:
        out = conn.execute(q, args).fetchall()
        conn.commit()
        return out
    finally:
        conn.close()


def feedstock(client, q=""):
    r = client.get(URL + q)
    assert r.ok, r.text
    return next(s for s in r.json["sections"] if s["key"] == "feedstock")


def leaves(sec):
    """The status rows, each with the names of the groups above it."""
    path, out = [None] * 4, []
    for level, r in zip(sec["levels"], sec["rows"]):
        path = [r[i] if r[i] is not None else path[i] for i in range(4)]
        if level == sec["depth"]:
            out.append(tuple(path) + tuple(r[4:]))
    return out


@pytest.mark.parametrize("date, year", [("2026-05-04", 2026), ("2025-12-31", 2025), ("2026-01-01T08:00:00Z", 2026), (None, None), ("", None), ("unknown", None), ("2026", None)])
def test_the_year_is_the_year_of_the_harvest_date_or_nothing(date, year):
    assert K.harvest_year_of(date) == year


def test_every_tote_has_the_year_of_its_harvest_date_whatever_was_stored(srv, admin):
    a, b = harvest_totes(admin, 2, date="2025-11-30")
    sql(srv, "UPDATE tote_lots SET harvest_year=1999 WHERE id=?", (a,))                       # a stored year that does not match the date is not believed
    sql(srv, "UPDATE tote_lots SET checkin_date=NULL WHERE id=?", (b,))                       # ... and a year without a date is not either
    totes = {t["id"]: t for t in admin.get("/api/totes").json["totes"]}
    assert totes[a]["harvestYear"] == 2025 and totes[b]["harvestYear"] is None
    assert all(t["harvestYear"] == (int(t["harvestDate"][:4]) if t["harvestDate"] else None) for t in totes.values())


def test_the_report_groups_by_year_species_farm_location_and_status(srv, admin):
    old = harvest_totes(admin, 3, date="2024-06-01")
    assert admin.post("/api/totes/hold", {"ids": old[:1], "hold": True, "reason": "smell"}).ok
    undated = harvest_totes(admin, 1, date="2024-06-02")[0]
    sql(srv, "UPDATE tote_lots SET checkin_date=NULL WHERE id=?", (undated,))
    sec = feedstock(admin)
    assert [c["label"] for c in sec["columns"]] == ["Harvest year", "Species", "Farm", "Location", "Status", "Totes", "Weight (kg)"]
    rows = leaves(sec)
    years = [r[0] for r, level in zip(sec["rows"], sec["levels"]) if level == 0]
    assert years[-1] == "Year not recorded" and years[:-1] == sorted(years[:-1], reverse=True) and {"2026", "2025", "2024"} <= set(years)
    assert all(r[2].startswith(r[0] + " ") for r in rows) and "2026 James Island" in {r[2] for r in rows}
    assert [r for r in rows if r[0] == "2024"] == [("2024", "Sugar Kelp", "2024 James Island", "Cold", "Hold", 1, 200.0), ("2024", "Sugar Kelp", "2024 James Island", "Cold", "In stock", 2, 400.0)]
    assert any(r[0] == "Year not recorded" and r[2] == "Year not recorded James Island" for r in rows)
    # subtotals: a heading for the year and one for the species, each the sum of its rows; none for the farm
    for level, r in zip(sec["levels"], sec["rows"]):
        if level == 0:
            year, inside = r[0], [x for x in rows if x[0] == r[0]]
        elif level == 1:
            inside = [x for x in rows if x[0] == year and x[1] == r[1]]
        else:
            continue
        assert (r[5], r[6]) == (sum(x[5] for x in inside), pytest.approx(sum(x[6] for x in inside)))
    assert set(sec["levels"]) == {0, 1, 2}
    # the totals are what the totes on file add up to: grouping them another way changes nothing
    n, kg = sql(srv, "SELECT COUNT(*), ROUND(SUM(COALESCE(avg_weight_kg,0)),1) FROM tote_lots WHERE status IN ('in_stock','wip','hold')")[0]
    assert sec["total"][5:] == [n, pytest.approx(kg)] and (sum(r[5] for r in rows), pytest.approx(sum(r[6] for r in rows))) == (n, kg)


def test_the_csv_has_the_same_columns_and_years(admin):
    table = list(csv.reader(io.StringIO(admin.get(URL + "/csv").body.decode("utf-8-sig"))))
    at = table.index(["Harvest year", "Species", "Farm", "Location", "Status", "Totes", "Weight (kg)"])
    sec = feedstock(admin)
    assert [r[0] for r in table[at + 1:at + 1 + len(sec["rows"])]] == [t[0] for t in sec["text"]]
    assert "2026 James Island" in {r[2] for r in table[at + 1:at + 1 + len(sec["rows"])]}


def test_a_tote_deleted_later_keeps_its_year_in_the_report_of_an_earlier_day(srv, admin):
    tid = harvest_totes(admin, 1, date="2023-07-01")[0]
    assert "2023" in {r[0] for r in leaves(feedstock(admin))}
    assert admin.delete("/api/totes/%d" % tid).ok
    assert "2023" not in {r[0] for r in leaves(feedstock(admin))}
    conn = sqlite3.connect(srv.db_path)
    conn.row_factory = sqlite3.Row
    try:
        assert K.tote_harvest_years(conn)[tid] == "2023"
    finally:
        conn.close()


def test_the_signed_log_does_not_know_the_harvest_year(srv, admin):
    ids = harvest_totes(admin, 2, date="2026-05-04")
    rid, f = finalize_run(admin, ids)
    assert f.ok, f.text
    one = lambda: admin.get("/api/release/runs/%d" % rid).json
    before = one()
    assert before["run"]["harvestDates"] == {str(i): "2026-05-04" for i in ids}               # the feedstock cards read the year from here
    assert all("harvestYear" not in i and "harvestDate" not in i and i["site"] == "JAM" for i in before["run"]["inputs"])
    sql(srv, "UPDATE tote_lots SET checkin_date='2020-01-01' WHERE id=?", (ids[0],))
    after = one()
    assert after["run"]["harvestDates"][str(ids[0])] == "2020-01-01" and after["currentLogHash"] == before["currentLogHash"]


def test_the_site_is_shown_with_its_year_everywhere_a_tote_is_listed_but_not_on_labels():
    assert "const yearSite = t => harvestYear(t) + ' ' + siteName(t.site);" in JS
    for place in ("cell: t => yearSite(t) }", "['Harvest year', harvestYear(t)], ['Site', yearSite(t)]",                                 # Feedstock Inventory, tote details
                  "label: t.lot + (t.site ? ' · ' + yearSite(t) : '')", "harvestDate: (run.harvestDates || {})[inp.toteLotId]",          # a run's feedstock cards: in progress, finished
                  "t.lot), el('td', {}, yearSite(t)), el('td', { class: 'num' }, noWeight", "t.lot), el('td', {}, yearSite(t)), el('td', {}, speciesName(t.species))",      # the two pick lists
                  "yearSite(i) + ' · ' + speciesName(i.species)"):
        assert place in JS, place
    assert JS.count("mono(i.lot), yearSite(i), speciesName(i.species)") == 2                  # batch record and trace
    assert "['Species', speciesName(t.species)], ['Site', t.site], ['Avg wt'" in JS           # the printed tote label is unchanged


def test_feedstock_inventory_is_grouped_searchable_and_can_be_a_plain_list():
    assert "[harvestYear(t), speciesName(t.species), yearSite(t)][level]" in JS and "level === 0 ? newestYearFirst" in JS
    assert "const usualOpen = !!narrowedBy, open = usualOpen !== !!toggled[g.path];" in JS          # farms start closed, a search or filter opens what it leaves
    assert "sp.kids.forEach(g => host.append(farmCard(g)));" in JS and "const wrap = toteTable(rows, true, keepScroll);" in JS
    assert "filter(([k, f]) => k !== 'status' && f && f.length)" in JS                          # the Status filter never opens a card
    assert "some(c => c.open) ? 'Collapse all' : 'Expand all'" in JS and "year.kids.length > 1" not in JS         # every year names its species
    assert "const toteSelectable = t => mayChange() && (t.status === 'in_stock' || t.status === 'hold');" in JS                # one rule for every box: a tote, a card, select all
    assert "if (item.status === 'wip') return el('input', { type: 'checkbox', class: 'rowcheck', disabled: 'disabled'" in JS
    assert "[t.lot, yearSite(t), speciesName(t.species), t.location || ''].join(' ')" in JS and ".every(w => text.includes(w))" in JS
    # one rule for the kilograms above the table and on the headings, so the groups add up to the total
    assert "fmt(kgInStock(rows), 0)" in JS and "fmt(kgInStock(g.totes), 0)" in JS
    # kept through a save with the rest of the view, and a column choice saved before this column existed gets it once
    assert "search: '', toggled: {}, narrowToggled: {}, narrowedBy: '', cardScroll: {}" in JS and "if (!seen) { saved.push('harvestYear');" in JS
