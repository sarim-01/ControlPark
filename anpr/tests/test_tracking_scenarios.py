"""Tracking scenarios that decide whether a vehicle is counted once (Phase 2, mission K).

Each scenario is a deterministic sequence of observations. What matters for ControlPark is the sighting count:
one vehicle must produce one ticket, two vehicles two, and a vehicle must not be lost because the detector
blinked or because it moved quickly between sampled frames.
"""

from __future__ import annotations

from controlpark_anpr.stages import Box
from controlpark_anpr.tracking import PlateTracker, TrackerPolicy, VehicleObservation, VotingPolicy

PATIENT = VotingPolicy(min_votes=99)  # never emit early: every sighting below is decided at track end


def car(x: float, y: float = 100, w: float = 200, h: float = 160, text: str | None = None, plate: Box | None = None,
        vtype: str = "car", conf: float = 0.9) -> VehicleObservation:
    return VehicleObservation(Box(x, y, x + w, y + h), vtype, 0.9, plate_text=text, plate_confidence=conf, plate_box=plate)


def run(frames: list[list[VehicleObservation]], *, tracker: TrackerPolicy | None = None, voting: VotingPolicy | None = None) -> list:  # type: ignore[type-arg]
    plate_tracker = PlateTracker("gate", tracker=tracker or TrackerPolicy(), voting=voting or PATIENT)
    out = []
    for sequence, observations in enumerate(frames, 1):
        out += plate_tracker.update(sequence, 1000 * sequence, observations)
    return out + plate_tracker.flush(999_000)


def test_vehicle_crossing_the_frame_is_one_sighting() -> None:
    assert len(run([[car(x)] for x in range(0, 600, 40)])) == 1


def test_fast_vehicle_with_no_box_overlap_is_still_one_sighting() -> None:
    """220 px per frame for a 200 px car: consecutive boxes do not overlap at all."""
    frames = [[car(x)] for x in range(0, 1400, 220)]
    assert frames[0][0].box.iou(frames[1][0].box) == 0.0
    assert len(run(frames)) == 1


def test_detector_blink_does_not_split_the_track() -> None:
    frames: list[list[VehicleObservation]] = [[car(x)] for x in range(0, 400, 40)]
    frames[3] = []  # one frame where the detector sees nothing
    frames[6] = []
    assert len(run(frames)) == 1


def test_long_disappearance_ends_the_track() -> None:
    frames = [[car(0)], [car(40)], *[[] for _ in range(8)], [car(400)], [car(440)]]
    assert len(run(frames)) == 2  # gone for longer than max_missed_frames: a different vehicle


def test_two_vehicles_side_by_side_stay_separate() -> None:
    frames = [[car(x), car(x + 300, y=140)] for x in range(0, 400, 40)]
    sightings = run(frames)
    assert len(sightings) == 2 and len({s.track_id for s in sightings}) == 2


def test_crossing_trajectories_do_not_swap_plates() -> None:
    """Two vehicles pass each other; each carries its own plate text in every frame."""
    frames = []
    for step in range(10):
        left = car(40 * step, y=100, text="LEA1234", plate=Box(40 * step + 60, 200, 40 * step + 140, 230))
        right = car(360 - 40 * step, y=110, text="MNA5678", plate=Box(420 - 40 * step, 210, 500 - 40 * step, 240))
        frames.append([left, right])
    sightings = run(frames, voting=VotingPolicy(min_votes=3, min_share=0.6))
    assert sorted(s.plate for s in sightings) == ["LEA-1234", "MNA-5678"]


def test_vehicle_seen_once_is_not_emitted() -> None:
    assert run([[car(0)], [], [], [], [], [], [], []]) == []


def test_plate_seen_without_a_vehicle_keeps_the_same_track() -> None:
    """Orphan-plate frames (no vehicle detection) must attach to the vehicle's existing track."""
    plate = Box(300, 300, 380, 330)
    with_vehicle = car(200, text="LEA1234", plate=plate)
    orphan_only = VehicleObservation(Box(220, 240, 460, 360), "unknown", 0.8, plate_text="LEA1234",
                                     plate_confidence=0.9, plate_box=plate.offset(3, 1))
    sightings = run([[with_vehicle], [orphan_only], [orphan_only], [with_vehicle]], voting=VotingPolicy(min_votes=99))
    assert len(sightings) == 1 and sightings[0].vehicle_type == "car"


def test_one_vehicle_never_produces_two_tickets_when_detection_flickers() -> None:
    """The Phase 1 regression: alternating box shapes for the same vehicle must not create a second track."""
    frames = []
    for step in range(12):
        wide = car(10 * step, w=220, h=170, text="LEA1234", plate=Box(10 * step + 60, 200, 10 * step + 140, 230))
        narrow = car(10 * step + 8, w=190, h=150, text="LEA1234", plate=Box(10 * step + 62, 202, 10 * step + 142, 232))
        frames.append([wide if step % 2 else narrow])
    sightings = run(frames, voting=VotingPolicy(min_votes=3, min_share=0.6))
    assert len(sightings) == 1 and sightings[0].plate == "LEA-1234"


def test_queue_of_vehicles_is_not_merged_by_the_proximity_fallback() -> None:
    """Two vehicles queueing nose-to-tail: if the detector misses the front one for a frame, the rear one must
    not inherit its track (that would under-count the queue)."""
    front = [car(300, y=100, w=180, h=150) for _ in range(6)]
    rear = [car(120, y=100, w=180, h=150) for _ in range(6)]
    frames: list[list[VehicleObservation]] = [[front[i], rear[i]] for i in range(6)]
    frames[3] = [rear[3]]  # the front vehicle is missed in one frame
    sightings = run(frames)
    assert len(sightings) == 2


def test_proximity_fallback_can_be_switched_off() -> None:
    fast = [[car(x)] for x in range(0, 1400, 220)]
    assert len(run(fast)) == 1
    assert run(fast, tracker=TrackerPolicy(proximity_gate=0.0)) == []  # no overlap, no fallback: nothing survives min_hits


def test_a_much_bigger_box_nearby_is_not_the_same_vehicle() -> None:
    """A motorcycle and a lorry at similar positions must not be associated by proximity alone."""
    frames = [[car(100, w=60, h=60, vtype="motorcycle")], [], [car(140, w=400, h=320, vtype="truck")],
              [car(150, w=400, h=320, vtype="truck")], [car(160, w=400, h=320, vtype="truck")]]
    sightings = run(frames)
    assert len(sightings) == 1 and sightings[0].vehicle_type == "truck"  # the motorcycle blip never reached min_hits
