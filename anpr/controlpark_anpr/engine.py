"""Per-frame ANPR: vehicles → plates → OCR, producing `VehicleObservation`s for the tracker.

Plate search strategies (a benchmark decides between them):
- "vehicle-crops": run the plate detector on each vehicle crop — more pixels per plate, one pass per vehicle.
- "full-frame": one plate-detector pass per frame; plates are assigned to the vehicle box containing them.
  A confident plate inside no detected vehicle ("orphan") becomes an observation of its own with vehicle type
  "unknown": COCO detectors have no rickshaw/qingqi class and miss close-up or partly visible vehicles, and a
  plate that is dropped is a vehicle that is not counted (leakage). Disable with `orphan_min_score=None`.

Plate crops are grown by `ocr_crop_pad` before OCR: measured on D1 (n=73, Phase 2 mission B), a symmetric 5%
margin reads 2 more plates than the tight detector box with both plate detectors, while 10% is neutral and 20%
is clearly worse. The value is tuned on the only Pakistani set we have, so it is a default, not a law.
Stage timings are recorded per frame so the worker and benchmarks can report per-stage latency.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Literal

from controlpark_anpr.ingest.frame import Image
from controlpark_anpr.stages import Box, Detection, PlateDetector, PlateReader, VehicleDetector, crop
from controlpark_anpr.tracking import VehicleObservation

PlateSearch = Literal["vehicle-crops", "full-frame"]


@dataclass(slots=True)
class FrameResult:
    observations: list[VehicleObservation]  # detected vehicles first, then orphan-plate stand-ins (type "unknown")
    vehicles: list[Detection]  # vehicle-detector output only
    plates: list[Detection]  # in full-frame coordinates
    timings_ms: dict[str, float] = field(default_factory=dict)


class AnprEngine:
    def __init__(
        self,
        vehicle_detector: VehicleDetector,
        plate_detector: PlateDetector,
        plate_reader: PlateReader,
        *,
        plate_search: PlateSearch = "vehicle-crops",
        vehicle_crop_pad: float = 0.05,
        min_plate_height_px: int = 8,
        orphan_min_score: float | None = 0.5,
        ocr_crop_pad: float = 0.05,
    ) -> None:
        self._vehicles = vehicle_detector
        self._plates = plate_detector
        self._reader = plate_reader
        self._search = plate_search
        self._pad = vehicle_crop_pad
        self._min_plate_height = min_plate_height_px
        self._orphan_min_score = orphan_min_score
        self._ocr_crop_pad = ocr_crop_pad  # detector boxes sit tight on the characters; a small margin reads better

    def locate_plates(self, image: Image, vehicles: list[Detection]) -> tuple[dict[int, Detection], list[Detection]]:
        """Finds plates for `vehicles` with the configured search. Returns ({vehicle index: its plate}, every plate
        found), all in full-frame coordinates. Each vehicle gets at most one plate (the highest-scoring)."""
        plate_for: dict[int, Detection] = {}
        if self._search == "vehicle-crops":
            height, width = image.shape[:2]
            for index, vehicle in enumerate(vehicles):
                dx, dy = vehicle.box.width * self._pad, vehicle.box.height * self._pad
                region = Box(vehicle.box.x1 - dx, vehicle.box.y1 - dy, vehicle.box.x2 + dx, vehicle.box.y2 + dy).clipped(width, height)
                found = self._plates.detect(crop(image, region))
                if found:
                    best = max(found, key=lambda d: d.score)
                    plate_for[index] = Detection(best.box.offset(int(region.x1), int(region.y1)), best.score, best.label)
            return plate_for, list(plate_for.values())
        all_plates = self._plates.detect(image)
        for plate in sorted(all_plates, key=lambda d: -d.score):
            cx, cy = (plate.box.x1 + plate.box.x2) / 2, (plate.box.y1 + plate.box.y2) / 2
            owners = [i for i, v in enumerate(vehicles) if i not in plate_for and v.box.x1 <= cx <= v.box.x2 and v.box.y1 <= cy <= v.box.y2]
            if owners:
                plate_for[min(owners, key=lambda i: vehicles[i].box.area)] = plate
        return plate_for, all_plates

    def orphans(self, plate_for: dict[int, Detection], all_plates: list[Detection]) -> list[Detection]:
        """Plates promoted to observations of their own (full-frame search only)."""
        if self._search != "full-frame" or self._orphan_min_score is None:
            return []
        assigned = {id(p) for p in plate_for.values()}
        return [p for p in all_plates if id(p) not in assigned and p.score >= self._orphan_min_score]

    @staticmethod
    def orphan_vehicle(plate: Detection, width: int, height: int) -> Detection:
        """A stand-in vehicle around an orphan plate: wide enough for frame-to-frame IoU tracking."""
        b = plate.box
        return Detection(Box(b.x1 - b.width, b.y1 - 2 * b.height, b.x2 + b.width, b.y2 + b.height).clipped(width, height), plate.score, "unknown")

    def process(self, image: Image) -> FrameResult:
        timings: dict[str, float] = {}
        t0 = time.perf_counter()
        detected = self._vehicles.detect(image)
        timings["vehicle_ms"] = (time.perf_counter() - t0) * 1000

        t1 = time.perf_counter()
        plate_for, all_plates = self.locate_plates(image, detected)
        vehicles = list(detected)
        for plate in self.orphans(plate_for, all_plates):  # stand-in vehicles after the detected ones, each owning its plate
            plate_for[len(vehicles)] = plate
            vehicles.append(self.orphan_vehicle(plate, image.shape[1], image.shape[0]))
        timings["plate_ms"] = (time.perf_counter() - t1) * 1000

        t2 = time.perf_counter()
        readable = [(i, p) for i, p in plate_for.items() if p.box.height >= self._min_plate_height]
        crops = [crop(image, p.box, pad=self._ocr_crop_pad) for _, p in readable]
        readings = self._reader.read(crops) if crops else []
        reading_for = {i: (r, c) for (i, _), r, c in zip(readable, readings, crops, strict=True)}
        timings["ocr_ms"] = (time.perf_counter() - t2) * 1000
        timings["total_ms"] = (time.perf_counter() - t0) * 1000

        observations = []
        for index, vehicle in enumerate(vehicles):
            reading = reading_for.get(index)
            located = plate_for.get(index)
            observations.append(
                VehicleObservation(
                    box=vehicle.box,
                    vehicle_type=vehicle.label,
                    vehicle_score=vehicle.score,
                    plate_text=reading[0].text if reading else None,
                    plate_confidence=reading[0].confidence if reading else 0.0,
                    plate_crop=reading[1] if reading else None,
                    plate_box=located.box if located else None,
                )
            )
        return FrameResult(observations=observations, vehicles=detected, plates=all_plates, timings_ms=timings)
