"""KW-115: no screen offers a change to a View only user (source checks: there is no Node on the PC; the clicks are checked in the browser preview).

The server refuses every change anyway (tests/test_view_only_user.py). These checks keep the SCREENS honest: a button that would only answer "you cannot make changes" must not be
there. Every function of app.js that sends a change is a "change function"; every place that opens one must ask first (mayChange(), or a rule a View only user never meets, such as
isAdmin) on the same line. A new button that forgets it fails here with its line number."""
import pathlib
import re

APP = (pathlib.Path(__file__).resolve().parent.parent / "public" / "app.js").read_text(encoding="utf-8").replace("\r\n", "\n")
LINES = re.sub(r"^[ \t]*/\*.*?\*/", lambda m: "\n" * m.group(0).count("\n"), APP, flags=re.S | re.M).split("\n")
CHANGE = re.compile(r"""\bapi\(\s*['"](?:POST|PUT|DELETE|PATCH)['"]""")
GATE = re.compile(r"mayChange\(\)|viewOnly|canAmendLog\(\)|canIntegrity\(\)|canMaintainSuppliers\(\)|\bisAdmin(?:User)?\b|\bisQM\b|\bisMgr\b|\bcanEdit\b|\bcanReview\b|\bcanDest\b|\bcan \?|\bmay\b ?(?:\?|&&|\))"
                  r"|me\.can\w+|role === 'admin'|isQualityManager|isProductionManager")
# These may send what they send as a View only user: signing in and out, their own password and theme, and background calls that store no record.
ALLOWED = {"api", "reSignIn", "refreshDlToken", "idlePing", "toggleTheme", "changePasswordModal", "presenceBeat", "presenceLeave", "boot", "logout", "show"}
# Drawn only on the Admin tab, which only an administrator has.
ADMIN_ONLY = re.compile(r"^(pageAdmin|drawAdmin\w*|admin\w+|drawSopSpotsTable|libraryReviewCard|reviewLibraryItem|photoArchiveCard)$")
# Functions a View only user DOES open and that also hold change calls: how many there are, each one looked at. A new one changes the number: decide what a View only user sees, then
# update it here.
MIXED = {"pageCIP": 1, "pageQC": 1, "pageCalculations": 1, "pagePreproc": 1, "openProcessLog": 5, "openRun": 12, "openPreprocBatch": 11, "openAttachments": 1, "openLabResults": 1,
         "openSampleLabels": 2, "amendBanner": 1, "openReleaseRun": 3, "openLossReport": 2, "editShipment": 1, "openSupplierPanel": 8, "drawSampleCart": 5, "openSampleDetails": 3,
         "sampleBulkBar": 1, "openDelivery": 2, "preprocDraftCard": 1, "custForm": 2, "openCipModal": 2, "editC": 1}
# Only opens change windows itself, so its own callers are checked.
WRAPPERS = {"adjustC"}
# The three production windows: a View only user gets them with every control locked and no Save, so what is inside needs no question of its own.
LOCKED = {"openRun": "viewable: true", "openProcessLog": "if (!editable) lockLogBody(body)", "openPreprocBatch": "viewable: true"}
# The question is asked once around a block, not on the line itself: {(function, what it opens): the text that asks}.
AROUND = {
    ("amendBanner", "openSubmitAmendment"): "canAmendLog() ? el('div'",
    ("openAttachments", "uploadAtt"): "mayChange() && el('div', { style: 'margin-top:16px' }",
    ("openReleaseRun", "newShipment"): "settingValue('conditional_release_enabled', 0) && me.canRelease",
    ("openDelivery", "uploadReceiptDocs"): "mayChange() && el('div', { class: 'form-row' }, field('Type', kind)",
    ("openLotTrace", "holdLot"): "if (canEdit) {",
    ("openLotTrace", "editLot"): "if (canEdit) {",
    ("openLotTrace", "correctReceipt"): "if (canEdit) {",
    ("openLotTrace", "putBackInLot"): "if (canEdit) {",
    ("editC", "supplierEditor"): "viewable: true",
    ("sampleBulkBar", "setSampleLocationModal"): "if (!mayChange()) return;",
    ("sampleBulkBar", "removeSamplesModal"): "if (!mayChange()) return;",
    ("openSampleDetails", "removeSamplesModal"): "mayChange() && actions",
    ("pageDocuments", "editSdsItems"): "if (isAdmin && unlinked.length)",
    ("sopTable", "editSopKey"): "...(admin ? [['Key",
    ("sopTable", "editSopSpots"): "...(admin ? [['Key",
    ("sopTable", "replaceSop"): "...(admin ? [['Key",
    ("sopTable", "retireSop"): "...(admin ? [['Key",
}
# What the browser lets a View only user send; tests/test_view_only_user.py sends each of these to the server and it accepts them.
ALLOWED_CALLS = {"/auth/login", "/auth/download-token", "/presence", "/activity", "/me/password", "/me/theme"}


def functions():
    """{name: (first line, last line)} of the top-level functions (0-based, last exclusive)."""
    starts = []
    for i, line in enumerate(LINES):
        m = re.match(r"(?:async )?function (\w+)\(", line) or re.match(r"const (\w+) = (?:async )?(?:\([^)]*\)|\w+) =>", line)
        if m:
            starts.append((m.group(1), i))
    return {name: (i, starts[n + 1][1] if n + 1 < len(starts) else len(LINES)) for n, (name, i) in enumerate(starts)}


FUNCS = functions()


def code(i):
    return re.sub(r"(^|\s)//.*$", "", LINES[i])


def owner(i):
    return next((name for name, (a, b) in FUNCS.items() if a <= i < b), None)


def change_functions():
    out = {}
    for name, (a, b) in FUNCS.items():
        n = sum(len(CHANGE.findall(code(i))) for i in range(a, b))
        if n and name not in ALLOWED:
            out[name] = n
    return out


def test_every_place_that_opens_a_change_asks_first():
    windows = {n for n in change_functions() if n not in MIXED} | WRAPPERS
    problems = []
    call = re.compile(r"\b(" + "|".join(sorted(windows)) + r")\b(?!\s*[:=])")
    for i in range(len(LINES)):
        where = owner(i)
        if where in windows or where in LOCKED or (where and ADMIN_ONLY.match(where)):
            continue
        text = code(i)
        found = {m.group(1) for m in call.finditer(text) if (where, m.group(1)) not in AROUND}
        if found and not GATE.search(text):
            problems.append("app.js:%d (in %s) opens %s: %s" % (i + 1, where, ", ".join(sorted(found)), text.strip()[:110]))
    assert not problems, "%d place(s) offer a change without asking mayChange():\n%s" % (len(problems), "\n".join(problems))


def test_the_windows_a_reader_opens_were_each_looked_at():
    changes = change_functions()
    opened = {n: c for n, c in changes.items() if (n.startswith("page") or n in MIXED) and not ADMIN_ONLY.match(n)}
    assert opened == MIXED, "A page or window a View only user opens gained or lost a change call: decide what they see, then update MIXED"
    for name in MIXED:
        a, b = FUNCS[name]
        assert any(GATE.search(code(i)) or "viewable: true" in code(i) for i in range(a, b)), name + " never asks whether the person may change things"


def test_the_questions_asked_around_a_block_are_still_there():
    for name, text in LOCKED.items():
        a, b = FUNCS[name]
        assert text in "\n".join(LINES[a:b]), name + " is no longer locked for a View only user"
    for (name, _opens), text in AROUND.items():
        a, b = FUNCS[name]
        assert text in "\n".join(LINES[a:b]), "%s no longer asks: %s" % (name, text)


def test_the_browser_sends_only_the_allowed_calls():
    line = next(x for x in LINES if x.startswith("const VIEW_ONLY_CALLS"))
    assert set(re.findall(r"'(/[^']+)'", line)) == ALLOWED_CALLS


def test_a_view_window_is_locked_by_the_dialog_itself():
    a, b = FUNCS["modal"]
    text = "\n".join(LINES[a:b])
    assert "if (opts.viewable && !mayChange())" in text and "lockLogBody(body)" in text and "submitLabel = 'Close'" in text
