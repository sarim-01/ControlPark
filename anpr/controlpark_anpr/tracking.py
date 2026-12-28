"""Vehicle tracking and best-of-N plate voting → one `Sighting` per vehicle.

Every tracked vehicle produces exactly one sighting — with a plate when the evidence is strong enough,
otherwise with `plate=None` (the vehicle is still counted: leakage control needs presence even when the
plate is unreadable, and inventing text is worse than admitting failure).

Association: a track matches an observation by IoU against its last box, against a constant-velocity prediction
of where it should be now, or against its last plate box. The prediction matters when a vehicle moves far between
sampled frames (measured on motorway video: without it the vehicle count depended on the sampling rate).

Voting: each frame's OCR text is normalized with the Pakistani plate parser; readings that do not parse
are ignored. Candidates are scored by summed confidence. A sighting is emitted early, while the vehicle is
still in view, once one candidate has `min_votes` readings and a winning share ≥ `min_share` (keeps gate
latency low); otherwise it is emitted when the track ends, if the winner clears `min_confidence`.
"""

from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass, field

from controlpark_anpr.ingest.frame import Image
from controlpark_anpr.plates import parse_plate
from controlpark_anpr.stages import Box


@dataclass(frozen=True, slots=True)
class VehicleObservation:
    """One vehicle in one frame, with its plate reading if a plate was detected and read."""

    box: Box
    vehicle_type: str
    vehicle_score: float
    plate_text: str | None = None
    plate_confidence: float = 0.0
    plate_crop: Image | None = None
    plate_box: Box | None = None  # the detected plate (full-frame coordinates), even when too small to read


@dataclass(frozen=True, slots=True)
class VotingPolicy:
    min_votes: int = 3  # early emission needs at least this many agreeing readings
    min_share: float = 0.6  # ... and this share of the total vote weight
    min_confidence: float = 0.5  # final emission: winner's mean confidence must reach this
    min_reading_confidence: float = 0.2  # readings below this are ignored as noise


@dataclass(frozen=True, slots=True)
class TrackerPolicy:
    iou_threshold: float = 0.3
    max_missed_frames: int = 5  # a track ends after this many consecutive frames without a match
    min_hits: int = 2  # tracks seen fewer times are treated as noise and not emitted
    proximity_gate: float = 1.5  # fallback: centre distance in units of box size, used only when no IoU match exists
    proximity_size_ratio: float = 2.0  # ... and only between boxes of comparable size (0 disables the fallback)


@dataclass(frozen=True, slots=True)
class Sighting:
    track_id: int
    source_id: str
    first_sequence: int
    last_sequence: int
    first_seen_ms: int
    decided_at_ms: int
    frames_seen: int
    vehicle_type: str
    plate: str | None  # normalized, e.g. MNA-1234; None = vehicle counted, plate unread
    plate_raw: str  # best raw reading ("" if none)
    confidence: float  # 0..1: winner's share of vote weight x its mean confidence (0 when no plate)
    votes: int
    readings: int
    reason: str  # "early-consensus" | "track-ended" | "stream-ended"
    best_crop: Image | None = field(default=None, repr=False, compare=False)


@dataclass
class _Candidate:
    weight: float = 0.0
    count: int = 0
    raws: Counter[str] = field(default_factory=Counter)
    best_confidence: float = 0.0
    best_crop: Image | None = None


@dataclass
class _Track:
    track_id: int
    box: Box
    first_sequence: int
    first_seen_ms: int
    last_sequence: int
    hits: int = 1
    missed: int = 0
    emitted: bool = False
    types: Counter[str] = field(default_factory=Counter)
    candidates: dict[str, _Candidate] = field(default_factory=lambda: defaultdict(_Candidate))
    readings: int = 0
    plate_box: Box | None = None  # last located plate: links a vehicle box and an orphan-plate stand-in of the same vehicle
    velocity: tuple[float, float] = (0.0, 0.0)  # pixels per frame, smoothed

    def predicted(self, sequence: int) -> Box:
        """Where the vehicle should be now. Without this a vehicle that moves more than its own width between
        two sampled frames has no overlap with itself and becomes a second track — and a second ticket."""
        steps = max(1, sequence - self.last_sequence)
        return self.box.offset(self.velocity[0] * steps, self.velocity[1] * steps)

    def observe(self, obs: VehicleObservation, sequence: int) -> None:
        steps = max(1, sequence - self.last_sequence)
        dx = ((obs.box.x1 + obs.box.x2) - (self.box.x1 + self.box.x2)) / 2 / steps
        dy = ((obs.box.y1 + obs.box.y2) - (self.box.y1 + self.box.y2)) / 2 / steps
        weight = 0.5 if self.hits > 1 else 1.0  # first step sets the velocity, later ones smooth it
        self.velocity = (self.velocity[0] * (1 - weight) + dx * weight, self.velocity[1] * (1 - weight) + dy * weight)
        self.box, self.last_sequence = obs.box, sequence
        self.plate_box = obs.plate_box or self.plate_box

    def centre(self) -> tuple[float, float]:
        return (self.box.x1 + self.box.x2) / 2, (self.box.y1 + self.box.y2) / 2

    def distance_to(self, obs: VehicleObservation, sequence: int) -> float:
        px, py = self.predicted(sequence).x1, self.predicted(sequence).y1
        ax, ay = px + self.box.width / 2, py + self.box.height / 2
        bx, by = (obs.box.x1 + obs.box.x2) / 2, (obs.box.y1 + obs.box.y2) / 2
        return float(((ax - bx) ** 2 + (ay - by) ** 2) ** 0.5)

    def overlap(self, obs: VehicleObservation, sequence: int) -> float:
        by_plate = self.plate_box.iou(obs.plate_box) if self.plate_box is not None and obs.plate_box is not None else 0.0
        return max(self.box.iou(obs.box), self.predicted(sequence).iou(obs.box), by_plate)

    def add_reading(self, obs: VehicleObservation, policy: VotingPolicy) -> None:
        if obs.plate_text is None or obs.plate_confidence < policy.min_reading_confidence:
            return
        parsed = parse_plate(obs.plate_text)
        if parsed is None:
            return
        self.readings += 1
        candidate = self.candidates[parsed.normalized]
        candidate.weight += obs.plate_confidence
        candidate.count += 1
        candidate.raws[obs.plate_text] += 1
        if obs.plate_confidence >= candidate.best_confidence:
            candidate.best_confidence = obs.plate_confidence
            candidate.best_crop = obs.plate_crop

    def winner(self) -> tuple[str, _Candidate, float] | None:
        if not self.candidates:
            return None
        total = sum(c.weight for c in self.candidates.values())
        plate, candidate = max(self.candidates.items(), key=lambda kv: (kv[1].weight, kv[1].count, kv[0]))
        return plate, candidate, candidate.weight / total if total > 0 else 0.0


class PlateTracker:
    """Greedy IoU tracker for one camera. Feed it each sampled frame's observations in sequence order."""

    def __init__(self, source_id: str, *, tracker: TrackerPolicy | None = None, voting: VotingPolicy | None = None) -> None:
        self._source_id = source_id
        self._tracker = tracker or TrackerPolicy()
        self._voting = voting or VotingPolicy()
        self._tracks: list[_Track] = []
        self._next_id = 1

    @property
    def active_tracks(self) -> int:
        return len(self._tracks)

    def update(self, sequence: int, captured_at_ms: int, observations: list[VehicleObservation]) -> list[Sighting]:
        """Associates observations with tracks; returns sightings decided in this frame."""
        pairs = sorted(((t.overlap(o, sequence), ti, oi) for ti, t in enumerate(self._tracks) for oi, o in enumerate(observations)), reverse=True)
        matched_tracks: set[int] = set()
        matched_obs: set[int] = set()
        for iou, ti, oi in pairs:
            if iou < self._tracker.iou_threshold:
                break
            if ti in matched_tracks or oi in matched_obs:
                continue
            matched_tracks.add(ti)
            matched_obs.add(oi)
            track, obs = self._tracks[ti], observations[oi]
            track.observe(obs, sequence)
            track.hits += 1
            track.missed = 0
            track.types[obs.vehicle_type] += 1
            track.add_reading(obs, self._voting)
        # Second pass: a vehicle can move further than its own size between sampled frames (measured on motorway
        # video), which leaves no overlap at all. Match what is left by proximity, but only between boxes of
        # comparable size, so a queue of vehicles cannot be merged.
        gate, ratio = self._tracker.proximity_gate, self._tracker.proximity_size_ratio
        if gate > 0:
            candidates = []
            for ti, track in enumerate(self._tracks):
                if ti in matched_tracks:
                    continue
                for oi, obs in enumerate(observations):
                    if oi in matched_obs or obs.box.area <= 0 or track.box.area <= 0:
                        continue
                    size = (track.box.width + track.box.height) / 2
                    scale = max(obs.box.area / track.box.area, track.box.area / obs.box.area)
                    distance = track.distance_to(obs, sequence)
                    if distance <= gate * size and scale <= ratio:
                        candidates.append((distance, ti, oi))
            for _, ti, oi in sorted(candidates):
                if ti in matched_tracks or oi in matched_obs:
                    continue
                matched_tracks.add(ti)
                matched_obs.add(oi)
                track, obs = self._tracks[ti], observations[oi]
                track.observe(obs, sequence)
                track.hits += 1
                track.missed = 0
                track.types[obs.vehicle_type] += 1
                track.add_reading(obs, self._voting)

        for ti, track in enumerate(self._tracks):
            if ti not in matched_tracks:
                track.missed += 1
        for oi, obs in enumerate(observations):
            if oi in matched_obs:
                continue
            track = _Track(self._next_id, obs.box, sequence, captured_at_ms, sequence, plate_box=obs.plate_box)
            self._next_id += 1
            track.types[obs.vehicle_type] += 1
            track.add_reading(obs, self._voting)
            self._tracks.append(track)

        decided: list[Sighting] = []
        for track in self._tracks:
            if not track.emitted and self._early_consensus(track):
                decided.append(self._emit(track, captured_at_ms, "early-consensus"))
        ended = [t for t in self._tracks if t.missed > self._tracker.max_missed_frames]
        self._tracks = [t for t in self._tracks if t.missed <= self._tracker.max_missed_frames]
        for track in ended:
            if not track.emitted and track.hits >= self._tracker.min_hits:
                decided.append(self._emit(track, captured_at_ms, "track-ended"))
        return decided

    def flush(self, captured_at_ms: int) -> list[Sighting]:
        """Stream ended: decide every remaining track."""
        decided = [self._emit(t, captured_at_ms, "stream-ended") for t in self._tracks if not t.emitted and t.hits >= self._tracker.min_hits]
        self._tracks = []
        return decided

    def _early_consensus(self, track: _Track) -> bool:
        win = track.winner()
        if win is None:
            return False
        _, candidate, share = win
        return candidate.count >= self._voting.min_votes and share >= self._voting.min_share

    def _emit(self, track: _Track, now_ms: int, reason: str) -> Sighting:
        track.emitted = True
        known = Counter({t: n for t, n in track.types.items() if t != "unknown"})  # an orphan-plate frame says nothing about type
        vehicle_type = (known or track.types).most_common(1)[0][0] if track.types else "unknown"
        win = track.winner()
        plate, plate_raw, confidence, votes, crop = None, "", 0.0, 0, None
        if win is not None:
            normalized, candidate, share = win
            mean_confidence = candidate.weight / candidate.count
            accepted = reason == "early-consensus" or (mean_confidence >= self._voting.min_confidence and share >= self._voting.min_share)
            if accepted:
                plate, confidence, votes, crop = normalized, share * mean_confidence, candidate.count, candidate.best_crop
            plate_raw = candidate.raws.most_common(1)[0][0]
        return Sighting(
            track_id=track.track_id,
            source_id=self._source_id,
            first_sequence=track.first_sequence,
            last_sequence=track.last_sequence,
            first_seen_ms=track.first_seen_ms,
            decided_at_ms=now_ms,
            frames_seen=track.hits,
            vehicle_type=vehicle_type,
            plate=plate,
            plate_raw=plate_raw[:32],
            confidence=confidence,
            votes=votes,
            readings=track.readings,
            reason=reason,
            best_crop=crop,
        )
