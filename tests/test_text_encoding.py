"""Source files must be clean UTF-8: no byte-order mark and no double-encoded text.

A file read as cp1252 and written back as UTF-8 turns every non-ASCII character into
two or three ("▸" -> "â–¸"): the accordion arrows of the production log showed as
"â–¸" after one such save (KW-108). This test fails on that damage.
"""
import pathlib

import pytest

ROOT = pathlib.Path(__file__).resolve().parent.parent
FILES = sorted(
    [p for p in (ROOT / "public").glob("*") if p.suffix in (".js", ".css", ".html")]
    + list(ROOT.glob("*.py")) + list((ROOT / "tools").glob("*.py")) + list((ROOT / "tests").glob("*.py"))
    + [ROOT / "CLAUDE.md"]
)
# What common characters (dashes, quotes, arrows, bullets, accents) look like after a cp1252 round trip.
MOJIBAKE = ("â€", "â–", "â†", "Ã©", "Â·", "Â°")


@pytest.mark.parametrize("path", FILES, ids=[str(p.relative_to(ROOT)) for p in FILES])
def test_clean_utf8(path):
    data = path.read_bytes()
    assert not data.startswith(b"\xef\xbb\xbf"), "%s starts with a byte-order mark" % path.name
    text = data.decode("utf-8")
    if path.name == "test_text_encoding.py":
        return
    for bad in MOJIBAKE:
        assert bad not in text, "%s holds double-encoded text (%r)" % (path.name, bad)
