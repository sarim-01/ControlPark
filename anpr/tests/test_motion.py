"""Motion gate: still scenes are skipped, movement (even slow) is processed, idle refresh and restarts."""

from __future__ import annotations

import numpy as np
import pytest

from controlpark_anpr.motion import MotionGate, MotionPolicy

ON = MotionPolicy(enabled=True, max_idle_s=2.0)


def scene(car_x: int | None = None, noise_seed: int | None = None) -> np.ndarray:
    image = np.full((360, 640, 3), 100, np.uint8)
    if noise_seed is not None:  # sensor noise: ±6 grey levels
        rng = np.random.default_rng(noise_seed)
        image = np.clip(image.astype(np.int16) + rng.integers(-6, 7, image.shape), 0, 255).astype(np.uint8)
    if car_x is not None:
        image[180:300, car_x : car_x + 160] = 30
    return image


def test_disabled_gate_processes_everything() -> None:
    gate = MotionGate(MotionPolicy())
    assert all(gate.should_process(scene(), t * 0.1) for t in range(5))


def test_still_scene_is_skipped_until_idle_refresh() -> None:
    gate = MotionGate(ON)
    decisions = [gate.should_process(scene(noise_seed=i), i * 0.1) for i in range(25)]  # 2.4 s of noisy still frames
    assert decisions[0] is True and decisions[20] is True  # first frame; then the 2 s idle refresh
    assert sum(decisions) == 2


def test_moving_vehicle_is_processed() -> None:
    gate = MotionGate(ON)
    gate.should_process(scene(), 0.0)
    assert gate.should_process(scene(car_x=100), 0.1)
    assert gate.should_process(scene(car_x=140), 0.2)


def test_slow_motion_accumulates_against_the_last_processed_frame() -> None:
    gate = MotionGate(MotionPolicy(enabled=True, min_changed_fraction=0.01, max_idle_s=60))
    gate.should_process(scene(car_x=100), 0.0)
    # 1 px per frame changes too few pixels per step, but the difference to the reference keeps growing
    decisions = [gate.should_process(scene(car_x=100 + step), step * 0.1) for step in range(1, 40)]
    assert not decisions[0] and any(decisions)


def test_timeline_restart_and_resolution_change_force_processing() -> None:
    gate = MotionGate(ON)
    gate.should_process(scene(), 5.0)
    assert gate.should_process(scene(), 0.0)  # reconnect restarts the source timeline
    assert gate.should_process(np.full((720, 1280, 3), 100, np.uint8), 0.1)


def test_invalid_policy_is_rejected() -> None:
    with pytest.raises(ValueError):
        MotionPolicy(enabled=True, pixel_threshold=0)
