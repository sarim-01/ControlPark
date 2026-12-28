"""Maps a `Sighting` to the `PlateSighted` event payload defined in packages/shared (events.ts).

The site server (Phase 3) wraps this payload in a signed, hash-chained event; the ANPR worker only
produces the payload. Its JSON Schema is exported from the Zod source to
test-vectors/schemas/plate-sighted-payload.schema.json and every payload is validated against it in tests.
"""

from __future__ import annotations

import re
from typing import Any, Literal

from controlpark_anpr.tracking import Sighting

Direction = Literal["in", "out"]

# Detector labels → shared VehicleType enum (car, motorcycle, rickshaw, van, heavy). COCO has no van or
# rickshaw classes; bus and truck map to "heavy". Unknown stays null — never guessed.
_VEHICLE_TYPE = {"car": "car", "motorcycle": "motorcycle", "rickshaw": "rickshaw", "qingqi": "rickshaw", "van": "van", "bus": "heavy", "truck": "heavy"}
_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$")


def to_plate_sighted_payload(
    sighting: Sighting, *, gate_id: str, camera_id: str, direction: Direction, image_ref: str | None = None
) -> dict[str, Any]:
    if not _UUID.match(gate_id):
        raise ValueError("gate_id must be a UUID")
    if not 1 <= len(camera_id) <= 64:
        raise ValueError("camera_id must be 1-64 characters")
    payload: dict[str, Any] = {
        "gateId": gate_id,
        "cameraId": camera_id,
        "direction": direction,
        "plate": sighting.plate,
        "plateRaw": sighting.plate_raw[:32],
        "confidence": max(0, min(1000, round(sighting.confidence * 1000))),
        "vehicleType": _VEHICLE_TYPE.get(sighting.vehicle_type),
    }
    if image_ref is not None:
        payload["imageRef"] = image_ref[:200]
    return payload
