"""ANPR stages: vehicle detection → plate detection → plate OCR, each behind a small protocol.

Model-specific pre/post-processing reuses the MIT-licensed library routines (open-image-models,
fast-plate-ocr) so results match the libraries exactly; only the inference backend is ours
(`runtime.open_session`), which makes ONNX Runtime vs OpenVINO a configuration choice. YOLOX decoding
follows the official Megvii ONNX demo (Apache-2.0). All boxes are pixel xyxy in the input image.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

import cv2
import numpy as np
import numpy.typing as npt

from controlpark_anpr.ingest.frame import Image
from controlpark_anpr.models import ModelSpec
from controlpark_anpr.runtime import Backend, open_session

VEHICLE_TYPES = ("car", "motorcycle", "bus", "truck")  # COCO vehicle classes; no van/rickshaw/qingqi in COCO


@dataclass(frozen=True, slots=True)
class Box:
    x1: float
    y1: float
    x2: float
    y2: float

    @property
    def width(self) -> float:
        return max(0.0, self.x2 - self.x1)

    @property
    def height(self) -> float:
        return max(0.0, self.y2 - self.y1)

    @property
    def area(self) -> float:
        return self.width * self.height

    def iou(self, other: Box) -> float:
        ix = max(0.0, min(self.x2, other.x2) - max(self.x1, other.x1))
        iy = max(0.0, min(self.y2, other.y2) - max(self.y1, other.y1))
        inter = ix * iy
        union = self.area + other.area - inter
        return inter / union if union > 0 else 0.0

    def overlap_of_smaller(self, other: Box) -> float:
        """Intersection ÷ area of the smaller box: catches one box nested inside another, which IoU misses."""
        ix = max(0.0, min(self.x2, other.x2) - max(self.x1, other.x1))
        iy = max(0.0, min(self.y2, other.y2) - max(self.y1, other.y1))
        smaller = min(self.area, other.area)
        return (ix * iy) / smaller if smaller > 0 else 0.0

    def clipped(self, width: int, height: int) -> Box:
        return Box(min(max(self.x1, 0), width), min(max(self.y1, 0), height), min(max(self.x2, 0), width), min(max(self.y2, 0), height))

    def offset(self, dx: float, dy: float) -> Box:
        return Box(self.x1 + dx, self.y1 + dy, self.x2 + dx, self.y2 + dy)

    @classmethod
    def from_xywh(cls, box: list[int] | tuple[int, int, int, int]) -> Box:
        x, y, w, h = box
        return cls(float(x), float(y), float(x + w), float(y + h))


@dataclass(frozen=True, slots=True)
class Detection:
    box: Box
    score: float
    label: str


@dataclass(frozen=True, slots=True)
class PlateReading:
    text: str  # raw model output (pad characters removed), not yet normalized
    confidence: float  # min per-character probability — a single weak character makes the read weak
    char_confidences: tuple[float, ...]


class VehicleDetector(Protocol):
    def detect(self, image: Image) -> list[Detection]: ...


class PlateDetector(Protocol):
    def detect(self, image: Image) -> list[Detection]: ...


class PlateReader(Protocol):
    def read(self, crops: list[Image]) -> list[PlateReading]: ...


# Only near-identical boxes are merged. Measured on D10 (200 images): at 0.6/0.8 recall fell 10-12 points because
# genuinely overlapping parked vehicles were suppressed; at 0.8/0.95 the duplicate-label case is still removed.
NMS_IOU, NMS_CONTAINMENT = 0.8, 0.95


def class_agnostic_nms(detections: list[Detection], *, iou_threshold: float = NMS_IOU, containment_threshold: float = NMS_CONTAINMENT) -> list[Detection]:
    """One physical vehicle must be counted once. Detectors run NMS per class, so the same car is often reported
    as both `car` and `bus`/`truck`; and a large box may simply contain a smaller one. Highest score wins."""
    kept: list[Detection] = []
    for detection in sorted(detections, key=lambda d: -d.score):
        if all(detection.box.iou(k.box) < iou_threshold and detection.box.overlap_of_smaller(k.box) < containment_threshold for k in kept):
            kept.append(detection)
    return kept


def crop(image: Image, box: Box, *, pad: float = 0.0) -> Image:
    """Crops `box` (optionally grown by `pad` × size on each side), clipped to the image."""
    height, width = image.shape[:2]
    dx, dy = box.width * pad, box.height * pad
    b = Box(box.x1 - dx, box.y1 - dy, box.x2 + dx, box.y2 + dy).clipped(width, height)
    return image[int(b.y1) : int(np.ceil(b.y2)), int(b.x1) : int(np.ceil(b.x2))]


# -- vehicle detectors --------------------------------------------------------------------------------

_YOLOX_COCO_VEHICLES = {2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}  # 80-class COCO indices


class YoloxVehicleDetector:
    """YOLOX COCO ONNX (official 0.1.1rc0 export): BGR input, top-left letterbox with 114 padding, no
    normalization; raw grid outputs decoded with strides 8/16/32, class-wise NMS."""

    def __init__(self, spec: ModelSpec, backend: Backend = "onnxruntime", *, score_threshold: float = 0.3,
                 nms_threshold: float = 0.45, threads: int | None = None) -> None:
        assert spec.input_size is not None
        self._session = open_session(spec.path, backend, threads=threads)
        self._input_name = self._session.inputs[0].name
        self._h, self._w = spec.input_size
        self._score_threshold = score_threshold
        self._nms_threshold = nms_threshold
        grids, strides = [], []
        for stride in (8, 16, 32):
            gh, gw = self._h // stride, self._w // stride
            yv, xv = np.meshgrid(np.arange(gh), np.arange(gw), indexing="ij")
            grids.append(np.stack((xv, yv), 2).reshape(-1, 2))
            strides.append(np.full((gh * gw, 1), stride))
        self._grid = np.concatenate(grids).astype(np.float32)
        self._stride = np.concatenate(strides).astype(np.float32)

    def detect(self, image: Image) -> list[Detection]:
        ratio = min(self._h / image.shape[0], self._w / image.shape[1])
        resized = cv2.resize(image, (int(image.shape[1] * ratio), int(image.shape[0] * ratio)), interpolation=cv2.INTER_LINEAR)
        padded = np.full((self._h, self._w, 3), 114, dtype=np.uint8)
        padded[: resized.shape[0], : resized.shape[1]] = resized
        blob = np.ascontiguousarray(padded.transpose(2, 0, 1)[None], dtype=np.float32)
        out = self._session.run({self._input_name: blob})[0][0]
        xy = (out[:, :2] + self._grid) * self._stride
        wh = np.exp(out[:, 2:4]) * self._stride
        boxes = np.concatenate([xy - wh / 2, xy + wh / 2], axis=1) / ratio
        scores = out[:, 4:5] * out[:, 5:]
        results: list[Detection] = []
        for class_id, label in _YOLOX_COCO_VEHICLES.items():
            class_scores = scores[:, class_id]
            keep = np.nonzero(class_scores >= self._score_threshold)[0]
            if keep.size == 0:
                continue
            xywh = [[float(b[0]), float(b[1]), float(b[2] - b[0]), float(b[3] - b[1])] for b in boxes[keep]]
            picked = cv2.dnn.NMSBoxes(xywh, class_scores[keep].tolist(), self._score_threshold, self._nms_threshold)
            for i in np.asarray(picked).reshape(-1):
                b = boxes[keep[i]]
                results.append(Detection(Box(float(b[0]), float(b[1]), float(b[2]), float(b[3])).clipped(image.shape[1], image.shape[0]),
                                         float(class_scores[keep[i]]), label))
        return class_agnostic_nms(results)


class RfDetrVehicleDetector:
    """RF-DETR-N COCO ONNX via open-image-models' pre/post-processing (ImageNet-normalized RGB, top-k)."""

    def __init__(self, spec: ModelSpec, backend: Backend = "onnxruntime", *, score_threshold: float = 0.3, threads: int | None = None) -> None:
        from open_image_models.detection.core.hub import DETECTION_MODELS

        assert spec.input_size is not None
        self._session = open_session(spec.path, backend, threads=threads)
        self._input_name = self._session.inputs[0].name
        self._size = spec.input_size
        self._score_threshold = score_threshold
        labels = DETECTION_MODELS["rf-detr-nano-384-coco"].class_labels
        self._labels = dict(labels) if isinstance(labels, dict) else dict(enumerate(labels))

    def detect(self, image: Image) -> list[Detection]:
        from open_image_models.detection.core.rf_detr.postprocess import convert_to_detection_result
        from open_image_models.detection.core.rf_detr.preprocess import preprocess

        boxes, logits = self._session.run({self._input_name: preprocess(image, self._size)})
        results = convert_to_detection_result(boxes, logits, self._labels, image.shape[:2], score_threshold=self._score_threshold)
        return class_agnostic_nms([
            Detection(Box(float(r.bounding_box.x1), float(r.bounding_box.y1), float(r.bounding_box.x2), float(r.bounding_box.y2)), float(r.confidence), r.label)
            for r in results
            if r.label in VEHICLE_TYPES
        ])


# -- plate detector -----------------------------------------------------------------------------------


class YoloV9PlateDetector:
    """open-image-models YOLOv9 end-to-end plate detector (NMS inside the model). Internal evaluation only."""

    def __init__(self, spec: ModelSpec, backend: Backend = "onnxruntime", *, score_threshold: float = 0.25, threads: int | None = None) -> None:
        assert spec.input_size is not None
        self._session = open_session(spec.path, backend, threads=threads)
        self._input_name = self._session.inputs[0].name
        self._size = spec.input_size
        self._score_threshold = score_threshold

    def detect(self, image: Image) -> list[Detection]:
        from open_image_models.detection.core.yolo_v9.postprocess import convert_to_detection_result
        from open_image_models.detection.core.yolo_v9.preprocess import preprocess

        tensor, ratio, padding = preprocess(image, self._size)
        if tensor.ndim == 3:
            tensor = tensor[None]
        predictions = np.asarray(self._session.run({self._input_name: tensor})[0])
        if predictions.size == 0:
            return []
        results = convert_to_detection_result(predictions.reshape(-1, 7), {0: "plate"}, ratio, padding, score_threshold=self._score_threshold)
        h, w = image.shape[:2]
        return [
            Detection(Box(float(r.bounding_box.x1), float(r.bounding_box.y1), float(r.bounding_box.x2), float(r.bounding_box.y2)).clipped(w, h), float(r.confidence), "plate")
            for r in results
        ]


class RtDetrV2PlateDetector:
    """RT-DETRv2 single-class plate detector (Apache-2.0 weights, Apache-2.0 base model, trained on Open Images
    "Vehicle registration plate" boxes).

    Pre-processing follows the transformers `RTDetrImageProcessor` defaults used to export the graph: RGB, resize
    to the fixed graph size without keeping the aspect ratio, rescale to 0-1, **no** mean/std normalization.
    The model is NMS-free (300 queries); overlapping duplicates are merged here so its output is comparable with
    the end-to-end YOLO detector."""

    def __init__(self, spec: ModelSpec, backend: Backend = "onnxruntime", *, score_threshold: float = 0.25, threads: int | None = None) -> None:
        assert spec.input_size is not None
        self._session = open_session(spec.path, backend, threads=threads)
        self._input_name = self._session.inputs[0].name
        self._h, self._w = spec.input_size
        self._score_threshold = score_threshold
        self._outputs = {info.name: index for index, info in enumerate(self._session.outputs)}

    def detect(self, image: Image) -> list[Detection]:
        rgb = cv2.cvtColor(cv2.resize(image, (self._w, self._h), interpolation=cv2.INTER_LINEAR), cv2.COLOR_BGR2RGB)
        blob = np.ascontiguousarray(rgb.transpose(2, 0, 1)[None], dtype=np.float32) / 255.0
        outputs = self._session.run({self._input_name: blob})
        logits = np.asarray(outputs[self._outputs.get("logits", 0)])[0]
        boxes = np.asarray(outputs[self._outputs.get("pred_boxes", 1)])[0]
        scores = 1.0 / (1.0 + np.exp(-logits.max(axis=1)))  # sigmoid; a single class here
        height, width = image.shape[:2]
        found: list[Detection] = []
        for index in np.nonzero(scores >= self._score_threshold)[0]:
            cx, cy, bw, bh = boxes[index]  # normalized cxcywh
            found.append(Detection(
                Box((cx - bw / 2) * width, (cy - bh / 2) * height, (cx + bw / 2) * width, (cy + bh / 2) * height).clipped(width, height),
                float(scores[index]), "plate"))
        return class_agnostic_nms(found, iou_threshold=0.6, containment_threshold=0.9)


# -- plate OCR ------------------------------------------------------------------------------------------


class FastPlateOcrReader:
    """fast-plate-ocr CCT model (fixed 10 slots). Inputs are BGR crops; converted to the model's colour mode."""

    def __init__(self, spec: ModelSpec, backend: Backend = "onnxruntime", *, threads: int | None = None) -> None:
        from fast_plate_ocr.inference.config import PlateConfig

        assert spec.config_path is not None
        self._config = PlateConfig.from_yaml(spec.config_path)
        self._session = open_session(spec.path, backend, threads=threads)
        self._input_name = self._session.inputs[0].name
        self._plate_output = next((i for i, o in enumerate(self._session.outputs) if o.name == "plate"), 0)

    def read(self, crops: list[Image]) -> list[PlateReading]:
        from fast_plate_ocr.core.process import postprocess_output, resize_image

        if not crops:
            return []
        cfg = self._config
        batch: list[npt.NDArray[np.uint8]] = []
        for bgr in crops:
            source = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB) if cfg.image_color_mode == "rgb" else cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
            batch.append(resize_image(source, cfg.img_height, cfg.img_width, image_color_mode=cfg.image_color_mode,
                                      keep_aspect_ratio=cfg.keep_aspect_ratio, interpolation_method=cfg.interpolation,
                                      padding_color=cfg.padding_color))
        outputs = self._session.run({self._input_name: np.stack(batch).astype(np.uint8)})
        predictions = postprocess_output(outputs[self._plate_output], cfg.max_plate_slots, cfg.alphabet, pad_char=cfg.pad_char,
                                         remove_pad_char=True, return_confidence=True)
        readings = []
        for prediction in predictions:
            probs = tuple(float(p) for p in np.asarray(prediction.char_probs).reshape(-1)[: len(prediction.plate)]) if prediction.char_probs is not None else ()
            readings.append(PlateReading(text=prediction.plate, confidence=min(probs) if probs else 0.0, char_confidences=probs))
        return readings


# -- construction by registry family --------------------------------------------------------------------


class UnsupportedModelError(ValueError):
    """The registry entry's stage or family has no implementation here."""


def build_vehicle_detector(spec: ModelSpec, backend: Backend = "onnxruntime", *, score_threshold: float = 0.3,
                           threads: int | None = None) -> VehicleDetector:
    if spec.stage != "vehicle":
        raise UnsupportedModelError(f"model {spec.id} is a {spec.stage} model, not a vehicle detector")
    if spec.family == "yolox":
        return YoloxVehicleDetector(spec, backend, score_threshold=score_threshold, threads=threads)
    if spec.family == "rf-detr":
        return RfDetrVehicleDetector(spec, backend, score_threshold=score_threshold, threads=threads)
    raise UnsupportedModelError(f"unsupported vehicle model family {spec.family}")


def build_plate_detector(spec: ModelSpec, backend: Backend = "onnxruntime", *, score_threshold: float = 0.25,
                         threads: int | None = None) -> PlateDetector:
    if spec.stage != "plate":
        raise UnsupportedModelError(f"model {spec.id} is a {spec.stage} model, not a plate detector")
    if spec.family == "yolo-v9-end2end":
        return YoloV9PlateDetector(spec, backend, score_threshold=score_threshold, threads=threads)
    if spec.family == "rt-detr-v2":
        return RtDetrV2PlateDetector(spec, backend, score_threshold=score_threshold, threads=threads)
    raise UnsupportedModelError(f"unsupported plate model family {spec.family}")


def build_plate_reader(spec: ModelSpec, backend: Backend = "onnxruntime", *, threads: int | None = None) -> PlateReader:
    if spec.stage != "ocr":
        raise UnsupportedModelError(f"model {spec.id} is a {spec.stage} model, not a plate reader")
    if spec.family == "fast-plate-ocr":
        return FastPlateOcrReader(spec, backend, threads=threads)
    raise UnsupportedModelError(f"unsupported OCR model family {spec.family} (PP-OCR runs in anpr/envs/ppocr)")
