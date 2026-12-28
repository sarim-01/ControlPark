import 'dart:typed_data';

import 'package:camera/camera.dart';
import 'package:image/image.dart' as img;

/// Turning a camera frame into a JPEG the receiver can decode.
///
/// Android's camera delivers YUV planes, not JPEG. The conversion has to happen somewhere, and on
/// the phone is the right place: the laptop then receives an ordinary JPEG that OpenCV decodes in
/// one call, and the wire carries roughly a tenth of the bytes that raw planes would.
///
/// This runs on a background isolate (see `compute` in the capture loop). On the UI isolate it
/// would stutter the preview at any useful frame rate, and a camera app whose preview freezes is
/// one nobody can aim.
class FramePayload {
  const FramePayload({
    required this.width,
    required this.height,
    required this.planes,
    required this.bytesPerRow,
    required this.bytesPerPixel,
    required this.format,
    required this.quality,
  });

  final int width;
  final int height;
  final List<Uint8List> planes;
  final List<int> bytesPerRow;
  final List<int?> bytesPerPixel;
  final String format;
  final int quality;

  /// Copies what the encoder needs out of a [CameraImage].
  ///
  /// The plane buffers are copied rather than referenced: the camera plugin reuses them for the
  /// next frame, and an isolate reading one after it has been recycled sees a torn image.
  factory FramePayload.from(CameraImage image, {required int quality}) {
    return FramePayload(
      width: image.width,
      height: image.height,
      planes: image.planes.map((plane) => Uint8List.fromList(plane.bytes)).toList(),
      bytesPerRow: image.planes.map((plane) => plane.bytesPerRow).toList(),
      bytesPerPixel: image.planes.map((plane) => plane.bytesPerPixel).toList(),
      format: image.format.group.name,
      quality: quality,
    );
  }
}

/// Encodes one camera frame as JPEG. Entry point for `compute`, so it must be a top-level function.
Uint8List encodeFrame(FramePayload payload) {
  final image = switch (payload.format) {
    'nv21' => _fromNv21(payload),
    'yuv420' => _fromYuv420(payload),
    'bgra8888' => _fromBgra(payload),
    _ => _fromYuv420(payload),
  };
  return img.encodeJpg(image, quality: payload.quality);
}

/// NV21: a full-resolution luma plane followed by interleaved VU at half resolution.
img.Image _fromNv21(FramePayload payload) {
  final width = payload.width;
  final height = payload.height;
  final data = payload.planes.first;
  final out = img.Image(width: width, height: height);
  final uvStart = width * height;

  for (var y = 0; y < height; y++) {
    final uvRow = uvStart + (y >> 1) * width;
    for (var x = 0; x < width; x++) {
      final yValue = data[y * width + x];
      final uvIndex = uvRow + (x & ~1);
      final v = data[uvIndex];
      final u = data[uvIndex + 1];
      _setPixel(out, x, y, yValue, u, v);
    }
  }
  return out;
}

/// YUV420 with separate planes. `bytesPerRow` and `bytesPerPixel` matter: Android pads rows, and
/// assuming they are tight produces a sheared image on some devices.
img.Image _fromYuv420(FramePayload payload) {
  final width = payload.width;
  final height = payload.height;
  final yPlane = payload.planes[0];
  final uPlane = payload.planes.length > 1 ? payload.planes[1] : Uint8List(0);
  final vPlane = payload.planes.length > 2 ? payload.planes[2] : Uint8List(0);
  final yStride = payload.bytesPerRow[0];
  final uvStride = payload.bytesPerRow.length > 1 ? payload.bytesPerRow[1] : width;
  final uvPixelStride =
      payload.bytesPerPixel.length > 1 ? (payload.bytesPerPixel[1] ?? 1) : 1;

  final out = img.Image(width: width, height: height);
  for (var y = 0; y < height; y++) {
    final uvRow = (y >> 1) * uvStride;
    for (var x = 0; x < width; x++) {
      final yIndex = y * yStride + x;
      final uvIndex = uvRow + (x >> 1) * uvPixelStride;
      final yValue = yIndex < yPlane.length ? yPlane[yIndex] : 0;
      final u = uvIndex < uPlane.length ? uPlane[uvIndex] : 128;
      final v = uvIndex < vPlane.length ? vPlane[uvIndex] : 128;
      _setPixel(out, x, y, yValue, u, v);
    }
  }
  return out;
}

img.Image _fromBgra(FramePayload payload) {
  return img.Image.fromBytes(
    width: payload.width,
    height: payload.height,
    bytes: payload.planes.first.buffer,
    order: img.ChannelOrder.bgra,
  );
}

void _setPixel(img.Image out, int x, int y, int yValue, int u, int v) {
  // BT.601 full-range, integer form: the conversion every Android camera pipeline assumes.
  final uu = u - 128;
  final vv = v - 128;
  final r = (yValue + 1.402 * vv).round().clamp(0, 255);
  final g = (yValue - 0.344136 * uu - 0.714136 * vv).round().clamp(0, 255);
  final b = (yValue + 1.772 * uu).round().clamp(0, 255);
  out.setPixelRgb(x, y, r, g, b);
}
