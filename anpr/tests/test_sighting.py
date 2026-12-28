"""PlateSighted payloads validate against the JSON Schema exported from the shared Zod definition."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

from controlpark_anpr.sighting import to_plate_sighted_payload
from controlpark_anpr.tracking import Sighting

SCHEMA = json.loads((Path(__file__).resolve().parents[2] / "test-vectors" / "schemas" / "plate-sighted-payload.schema.json").read_text(encoding="utf-8"))
VALIDATOR = Draft202012Validator(SCHEMA, format_checker=Draft202012Validator.FORMAT_CHECKER)
GATE = "01920000-0000-7000-8000-00000000000d"


def sighting(**overrides: object) -> Sighting:
    values: dict[str, object] = dict(track_id=1, source_id="entry-1", first_sequence=1, last_sequence=5, first_seen_ms=0, decided_at_ms=1,
                                     frames_seen=5, vehicle_type="car", plate="MNA-1234", plate_raw="MNA 1234", confidence=0.93,
                                     votes=3, readings=4, reason="early-consensus")
    values.update(overrides)
    return Sighting(**values)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    "s",
    [
        sighting(),
        sighting(plate=None, plate_raw="", confidence=0.0),  # counted, unreadable
        sighting(vehicle_type="truck"),
        sighting(vehicle_type="unknown"),
        sighting(plate_raw="X" * 60, confidence=1.0000001),
    ],
)
def test_payload_matches_shared_schema(s: Sighting) -> None:
    payload = to_plate_sighted_payload(s, gate_id=GATE, camera_id="entry-1", direction="in", image_ref="crops/1.jpg")
    errors = sorted(VALIDATOR.iter_errors(payload), key=str)
    assert not errors, [e.message for e in errors]


def test_mapping_details() -> None:
    p = to_plate_sighted_payload(sighting(vehicle_type="bus", confidence=0.9376), gate_id=GATE, camera_id="entry-1", direction="out")
    assert p["vehicleType"] == "heavy" and p["confidence"] == 938 and "imageRef" not in p
    assert to_plate_sighted_payload(sighting(vehicle_type="unknown"), gate_id=GATE, camera_id="c", direction="in")["vehicleType"] is None


def test_schema_rejects_what_the_site_server_would_reject() -> None:
    bad = to_plate_sighted_payload(sighting(), gate_id=GATE, camera_id="entry-1", direction="in")
    for field, value in (("plate", "mna1234"), ("confidence", 0.5), ("vehicleType", "bus"), ("direction", "sideways")):
        assert list(VALIDATOR.iter_errors({**bad, field: value})), field


def test_invalid_gate_or_camera_raise() -> None:
    with pytest.raises(ValueError):
        to_plate_sighted_payload(sighting(), gate_id="gate-1", camera_id="entry-1", direction="in")
    with pytest.raises(ValueError):
        to_plate_sighted_payload(sighting(), gate_id=GATE, camera_id="", direction="in")
