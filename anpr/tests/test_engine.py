"""AnprEngine wiring with fake stages (no models): crop geometry, plate assignment, OCR hand-off."""

from __future__ import annotations

import numpy as np
import pytest

from controlpark_anpr.engine import AnprEngine
from controlpark_anpr.stages import Box, Detection, PlateReading


class FakeVehicles:
    def __init__(self, boxes: list[Box]) -> None:
        self.boxes = boxes

    def detect(self, image: np.ndarray) -> list[Detection]:
        return [Detection(b, 0.9, "car") for b in self.boxes]


class FakePlates:
    """Returns a plate at a fixed full-frame location, expressed in the coordinates of whatever it is given."""

    def __init__(self, frame_box: Box) -> None:
        self.frame_box = frame_box
        self.calls: list[tuple[int, int]] = []
        self.origin = (0, 0)

    def detect(self, image: np.ndarray) -> list[Detection]:
        self.calls.append(image.shape[:2])
        return [Detection(self.frame_box.offset(-self.origin[0], -self.origin[1]), 0.8, "plate")]


class FakeReader:
    def __init__(self) -> None:
        self.shapes: list[tuple[int, int]] = []

    def read(self, crops: list[np.ndarray]) -> list[PlateReading]:
        self.shapes += [c.shape[:2] for c in crops]
        return [PlateReading("MNA1234", 0.95, (0.95,) * 7) for _ in crops]


IMAGE = np.zeros((480, 640, 3), np.uint8)


def test_full_frame_search_assigns_plate_to_containing_vehicle() -> None:
    plates, reader = FakePlates(Box(250, 300, 330, 330)), FakeReader()
    engine = AnprEngine(FakeVehicles([Box(0, 0, 100, 100), Box(200, 200, 400, 400)]), plates, reader, plate_search="full-frame")
    result = engine.process(IMAGE)
    assert [o.plate_text for o in result.observations] == [None, "MNA1234"]
    assert [o.plate_box for o in result.observations] == [None, Box(250, 300, 330, 330)]
    assert reader.shapes == [(34, 88)]  # the 80x30 plate grown by the 5% OCR margin
    assert set(result.timings_ms) == {"vehicle_ms", "plate_ms", "ocr_ms", "total_ms"}


def test_vehicle_crop_search_maps_plate_back_to_frame_coordinates() -> None:
    vehicle = Box(200, 200, 400, 400)
    plates = FakePlates(Box(250, 300, 330, 330))
    pad = 0.05
    plates.origin = (int(200 - 200 * pad), int(200 - 200 * pad))  # the fake answers in crop coordinates
    engine = AnprEngine(FakeVehicles([vehicle]), plates, FakeReader(), plate_search="vehicle-crops", vehicle_crop_pad=pad)
    result = engine.process(IMAGE)
    assert plates.calls == [(220, 220)]  # detector saw the padded vehicle crop, not the frame
    assert result.plates[0].box == Box(250, 300, 330, 330)
    assert result.observations[0].plate_text == "MNA1234"


def test_tiny_plates_are_not_sent_to_ocr() -> None:
    reader = FakeReader()
    engine = AnprEngine(FakeVehicles([Box(0, 0, 300, 300)]), FakePlates(Box(10, 10, 40, 15)), reader, plate_search="full-frame", min_plate_height_px=8)
    result = engine.process(IMAGE)
    assert reader.shapes == [] and result.observations[0].plate_text is None
    assert result.observations[0].plate_box == Box(10, 10, 40, 15)  # located, just too small to read


def test_no_vehicles_means_no_observations() -> None:
    engine = AnprEngine(FakeVehicles([]), FakePlates(Box(0, 0, 50, 20)), FakeReader(), plate_search="vehicle-crops")
    assert engine.process(IMAGE).observations == []


@pytest.mark.parametrize("search", ["vehicle-crops", "full-frame"])
def test_each_vehicle_gets_at_most_one_plate(search: str) -> None:
    engine = AnprEngine(FakeVehicles([Box(0, 0, 640, 480)]), FakePlates(Box(100, 100, 180, 130)), FakeReader(), plate_search=search)  # type: ignore[arg-type]
    result = engine.process(IMAGE)
    assert len(result.observations) == 1


def test_full_frame_promotes_confident_orphan_plates() -> None:
    # a plate with no detected vehicle around it (e.g. a rickshaw, which COCO has no class for)
    engine = AnprEngine(FakeVehicles([Box(0, 0, 100, 100)]), FakePlates(Box(400, 300, 480, 330)), FakeReader(), plate_search="full-frame")
    result = engine.process(IMAGE)
    assert len(result.vehicles) == 1 and len(result.observations) == 2
    orphan = result.observations[1]
    assert (orphan.vehicle_type, orphan.plate_text, orphan.plate_box) == ("unknown", "MNA1234", Box(400, 300, 480, 330))
    assert orphan.box.x1 < 400 and orphan.box.x2 > 480 and orphan.box.y1 < 300  # stand-in box surrounds the plate


def test_orphans_need_confidence_and_can_be_disabled() -> None:
    weak = FakePlates(Box(400, 300, 480, 330))
    weak.detect = lambda image: [Detection(Box(400, 300, 480, 330), 0.3, "plate")]  # type: ignore[method-assign]
    assert AnprEngine(FakeVehicles([]), weak, FakeReader(), plate_search="full-frame").process(IMAGE).observations == []
    off = AnprEngine(FakeVehicles([]), FakePlates(Box(400, 300, 480, 330)), FakeReader(), plate_search="full-frame", orphan_min_score=None)
    assert off.process(IMAGE).observations == []
    crops = AnprEngine(FakeVehicles([]), FakePlates(Box(400, 300, 480, 330)), FakeReader(), plate_search="vehicle-crops")
    assert crops.process(IMAGE).observations == []  # vehicle-crop search never sees plates outside vehicles


def test_ocr_crop_padding_is_configurable() -> None:
    plate = Box(250, 300, 330, 330)  # 80 x 30
    tight = FakeReader()
    AnprEngine(FakeVehicles([Box(200, 200, 400, 400)]), FakePlates(plate), tight, plate_search="full-frame", ocr_crop_pad=0.0).process(IMAGE)
    generous = FakeReader()
    AnprEngine(FakeVehicles([Box(200, 200, 400, 400)]), FakePlates(plate), generous, plate_search="full-frame", ocr_crop_pad=0.25).process(IMAGE)
    assert tight.shapes == [(30, 80)] and generous.shapes == [(46, 120)]
