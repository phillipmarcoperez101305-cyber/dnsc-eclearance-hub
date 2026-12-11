"""DNSC's public program catalog and the Registrar codes used by the Hub."""
import json
from pathlib import Path

CATALOG = json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8"))

REGISTRAR_PROGRAMS = {
    code: name
    for group in CATALOG["groups"]
    for code, _, name in group["programs"]
}
# The issued IT312 roster and signed Library export both use this historical code.
REGISTRAR_PROGRAMS["AGRI"] = "Bachelor of Science in Agriculture"

LIBRARY_PROGRAMS = {
    abbreviation.upper(): code
    for group in CATALOG["groups"]
    for code, abbreviation, _ in group["programs"]
}
LIBRARY_PROGRAMS.update({"BSA": "AGRI", "BSED-MATH": "EDMATH"})
