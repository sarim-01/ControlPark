"""Tracking + best-of-N voting on synthetic observation sequences (no models)."""

from __future__ import annotations

from controlpark_anpr.stages import Box
from controlpark_anpr.tracking import PlateTracker, TrackerPolicy, VehicleObservation, VotingPolicy


def obs(x: float, text: str | None = None, conf: float = 0.9, vtype: str = "car") -> VehicleObservation:
    return VehicleObservation(box=Box(x, 100, x + 200, 300), vehicle_type=vtype, vehicle_score=0.9, plate_text=text, plate_confidence=conf)


def run(frames: list[list[VehicleObservation]], **kw: object) -> list:  # type: ignore[type-arg]
    tracker = PlateTracker("gate-1", **kw)  # type: ignore[arg-type]
    out = []
    for seq, observations in enumerate(frames, 1):
        out += tracker.update(seq, 1_000 * seq, observations)
    return out + tracker.flush(99_000)


def test_early_consensus_emits_once_while_vehicle_in_view() -> None:
    frames = [[obs(10 * i, "MNA1234")] for i in range(8)]
    sightings = run(frames)
    assert len(sightings) == 1
    s = sightings[0]
    assert (s.plate, s.reason, s.votes) == ("MNA-1234", "early-consensus", 3)
    assert s.decided_at_ms == 3_000  # decided on the 3rd agreeing frame, not when the car leaves
    assert 0.8 < s.confidence <= 0.9


def test_ocr_confusions_are_normalized_before_voting() -> None:
    frames = [[obs(0, "MN8 1234")], [obs(5, "MNB-1234")], [obs(10, "MNB1234")]]
    assert run(frames)[0].plate == "MNB-1234"


def test_majority_beats_noise() -> None:
    texts = ["LEA1234", "LEA1284", "LEA1234", "LEA1234", "LEA1284", "LEA1234"]
    s = run([[obs(i, t, 0.8)] for i, t in enumerate(texts)], voting=VotingPolicy(min_votes=10))
    assert (s[0].plate, s[0].reason) == ("LEA-1234", "stream-ended")
    assert s[0].readings == 6 and s[0].votes == 4


def test_unreadable_vehicle_is_still_counted_without_invented_plate() -> None:
    frames = [[obs(0, None)], [obs(5, "???")], [obs(10, "X", 0.9)], [obs(15, None)]]
    s = run(frames)
    assert len(s) == 1
    assert s[0].plate is None and s[0].confidence == 0.0 and s[0].frames_seen == 4


def test_low_confidence_winner_is_rejected_at_track_end() -> None:
    frames = [[obs(i, "ABC123", 0.3)] for i in range(2)]
    s = run(frames, voting=VotingPolicy(min_votes=5, min_confidence=0.5))
    assert s[0].plate is None and s[0].plate_raw == "ABC123"


def test_track_ends_after_missed_frames_and_new_vehicle_gets_new_track() -> None:
    frames = [[obs(0, "AB123", 0.5)], [obs(2, "AB123", 0.5)], [], [], [obs(1000, "XY999", 0.5)], [obs(1002, "XY999", 0.5)]]
    s = run(frames, tracker=TrackerPolicy(max_missed_frames=1), voting=VotingPolicy(min_votes=9, min_confidence=0.4))
    assert [x.plate for x in s] == ["AB-123", "XY-999"]
    assert s[0].reason == "track-ended" and s[1].reason == "stream-ended"
    assert s[0].track_id != s[1].track_id


def test_two_vehicles_in_same_frame_are_tracked_separately() -> None:
    frames = [[obs(0, "AAA111"), obs(600, "BBB222")] for _ in range(4)]
    plates = sorted(s.plate for s in run(frames))
    assert plates == ["AAA-111", "BBB-222"]


def test_single_frame_blip_is_not_emitted() -> None:
    assert run([[obs(0, "AAA111")]]) == []  # min_hits=2 by default


def test_vehicle_type_is_majority_over_track() -> None:
    frames = [[obs(0, vtype="truck")], [obs(1, vtype="car")], [obs(2, vtype="truck")]]
    assert run(frames)[0].vehicle_type == "truck"


def test_vehicle_and_its_orphan_plate_stand_in_stay_one_track() -> None:
    # far away the vehicle is detected; close up only its plate is (an orphan stand-in with a different box)
    plate = Box(300, 300, 380, 330)
    seen_whole = VehicleObservation(Box(100, 100, 600, 450), "car", 0.9, plate_text="LEA1234", plate_confidence=0.9, plate_box=plate)
    seen_plate = VehicleObservation(Box(220, 240, 460, 360), "unknown", 0.8, plate_text="LEA1234", plate_confidence=0.9, plate_box=plate.offset(4, 2))
    assert seen_whole.box.iou(seen_plate.box) < 0.3  # vehicle boxes alone would split the track
    sightings = run([[seen_whole], [seen_plate], [seen_plate], [seen_plate]], voting=VotingPolicy(min_votes=10))
    assert len(sightings) == 1
    assert (sightings[0].plate, sightings[0].vehicle_type, sightings[0].frames_seen) == ("LEA-1234", "car", 4)
