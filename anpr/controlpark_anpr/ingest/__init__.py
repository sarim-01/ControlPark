"""ANPR input pipeline: source → acquisition → sampling → health/reconnect → frames.

Later stages consume `Frame` objects from `InputPipeline.frames()` and never see which source produced them.
"""

from controlpark_anpr.ingest.config import (
    SUPPORTED_SOURCE_TYPES,
    InputConfig,
    InputConfigError,
    RetryPolicy,
)
from controlpark_anpr.ingest.frame import Frame, Image
from controlpark_anpr.ingest.receiver import PushFrameSource, ReceiverHealth
from controlpark_anpr.ingest.pipeline import InputHealth, InputPipeline, InputState, StateChange
from controlpark_anpr.ingest.sources import (
    FrameSource,
    RawFrame,
    SourceEndedError,
    SourceError,
    SourceReadError,
    SourceUnavailableError,
    StreamSource,
    VideoFileSource,
    create_source,
    redact_url,
)

__all__ = [
    "SUPPORTED_SOURCE_TYPES",
    "Frame",
    "FrameSource",
    "Image",
    "InputConfig",
    "InputConfigError",
    "InputHealth",
    "InputPipeline",
    "InputState",
    "PushFrameSource",
    "RawFrame",
    "ReceiverHealth",
    "RetryPolicy",
    "SourceEndedError",
    "SourceError",
    "SourceReadError",
    "SourceUnavailableError",
    "StateChange",
    "StreamSource",
    "VideoFileSource",
    "create_source",
    "redact_url",
]
