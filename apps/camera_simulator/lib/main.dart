import 'dart:async';

import 'package:camera/camera.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'frame_encoder.dart';
import 'receiver_client.dart';

/// ControlPark camera simulator.
///
/// An Android phone standing in for the gate camera this project does not own yet. It points the
/// rear camera at a car, encodes frames as JPEG and posts them to the laptop's ANPR receiver.
///
/// What it deliberately does not do: read plates, calculate fees, create parking sessions, sign
/// anything, hold a database, authenticate an operator, or talk to PostgreSQL. It is a camera. If
/// this phone were stolen the thief would have a phone, not a way into the parking system.
///
/// Replacing it with a real IP camera is a configuration change on the laptop — the receiver is
/// another `FrameSource` behind the same interface as an RTSP stream.
void main() {
  runApp(const CameraSimulatorApp());
}

class CameraSimulatorApp extends StatelessWidget {
  const CameraSimulatorApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'ControlPark Camera',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        useMaterial3: true,
        colorScheme: ColorScheme.fromSeed(
          seedColor: const Color(0xFF2F6FED),
          brightness: Brightness.dark,
        ),
        scaffoldBackgroundColor: const Color(0xFF0B0E13),
      ),
      home: const CameraPage(),
    );
  }
}

class CameraPage extends StatefulWidget {
  const CameraPage({super.key});

  @override
  State<CameraPage> createState() => _CameraPageState();
}

class _CameraPageState extends State<CameraPage> with WidgetsBindingObserver {
  static const _hostKey = 'laptop_host';
  static const _portKey = 'laptop_port';

  final _hostField = TextEditingController();
  final _portField = TextEditingController(text: '8081');
  final _receiver = ReceiverClient();

  CameraController? _camera;
  String? _cameraError;
  bool _streaming = false;

  /// True while a frame is being encoded or posted. Frames arriving meanwhile are skipped rather
  /// than queued: a backlog would show the attendant a car that has already driven away.
  bool _busy = false;
  DateTime _lastSentAt = DateTime.fromMillisecondsSinceEpoch(0);

  int _targetFps = 8;
  int _quality = 70;
  int _skipped = 0;
  double _measuredFps = 0;
  final List<DateTime> _recentSends = [];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_restoreSettings());
    unawaited(_startCamera());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _streaming = false;
    _camera?.dispose();
    _receiver.dispose();
    _hostField.dispose();
    _portField.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // Android takes the camera away when the app backgrounds. Holding a dead controller and
    // carrying on would report frames that never existed.
    if (state == AppLifecycleState.inactive || state == AppLifecycleState.paused) {
      unawaited(_stopStreaming());
      _camera?.dispose();
      _camera = null;
      if (mounted) setState(() {});
    } else if (state == AppLifecycleState.resumed && _camera == null) {
      unawaited(_startCamera());
    }
  }

  Future<void> _restoreSettings() async {
    final prefs = await SharedPreferences.getInstance();
    if (!mounted) return;
    setState(() {
      _hostField.text = prefs.getString(_hostKey) ?? '';
      _portField.text = (prefs.getInt(_portKey) ?? 8081).toString();
    });
  }

  Future<void> _saveSettings() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_hostKey, _hostField.text.trim());
    await prefs.setInt(_portKey, int.tryParse(_portField.text.trim()) ?? 8081);
  }

  Future<void> _startCamera() async {
    try {
      final cameras = await availableCameras();
      if (cameras.isEmpty) {
        if (mounted) setState(() => _cameraError = 'this device reports no cameras');
        return;
      }
      final rear = cameras.firstWhere(
        (camera) => camera.lensDirection == CameraLensDirection.back,
        orElse: () => cameras.first,
      );
      // Medium is the useful trade: large enough that a plate survives JPEG, small enough that a
      // phone CPU can encode it at a usable rate.
      final controller = CameraController(
        rear,
        ResolutionPreset.medium,
        enableAudio: false,
        imageFormatGroup: ImageFormatGroup.nv21,
      );
      await controller.initialize();
      if (!mounted) {
        await controller.dispose();
        return;
      }
      setState(() {
        _camera = controller;
        _cameraError = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() => _cameraError = error.toString().split('\n').first);
    }
  }

  String get _host => _hostField.text.trim();
  int get _port => int.tryParse(_portField.text.trim()) ?? 8081;

  Future<void> _connect() async {
    if (_host.isEmpty) {
      _toast('Enter the laptop IP address first');
      return;
    }
    await _saveSettings();
    if (mounted) setState(() {});
    // Probe before streaming, so a wrong IP is one clear message instead of a wall of failures.
    final failure = await _receiver.probe(_host, _port);
    if (!mounted) return;
    setState(() {});
    if (failure != null) {
      _toast(failure);
      return;
    }
    await _startStreaming();
  }

  Future<void> _startStreaming() async {
    final camera = _camera;
    if (camera == null || !camera.value.isInitialized || _streaming) return;
    _skipped = 0;
    _recentSends.clear();
    _streaming = true;
    await camera.startImageStream(_onFrame);
    // Keep the screen awake: a phone that sleeps mid-demo stops being a camera.
    await SystemChrome.setEnabledSystemUIMode(SystemUiMode.immersiveSticky);
    if (mounted) setState(() {});
  }

  Future<void> _stopStreaming() async {
    final camera = _camera;
    _streaming = false;
    if (camera != null && camera.value.isStreamingImages) {
      await camera.stopImageStream();
    }
    await SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    _receiver.reset();
    if (mounted) setState(() {});
  }

  void _onFrame(CameraImage image) {
    if (!_streaming || _busy) {
      _skipped += 1;
      return;
    }
    // Pace to the target rate rather than sending everything the sensor produces: a phone happily
    // generates 30 fps that neither the encoder nor the Wi-Fi can keep up with. The backoff is
    // added in so a laptop that is switched off is not hammered.
    final minimumGap = Duration(milliseconds: (1000 / _targetFps).round());
    if (DateTime.now().difference(_lastSentAt) < minimumGap + _receiver.backoff) {
      _skipped += 1;
      return;
    }
    _busy = true;
    _lastSentAt = DateTime.now();
    unawaited(_sendFrame(image));
  }

  Future<void> _sendFrame(CameraImage image) async {
    try {
      final payload = FramePayload.from(image, quality: _quality);
      // Encoding on the UI isolate would stutter the preview, and a camera you cannot aim is
      // useless at a gate.
      final Uint8List jpeg = await compute(encodeFrame, payload);
      final sent = await _receiver.send(jpeg, _host, _port);
      if (sent) _recordRate();
    } catch (error) {
      _receiver.lastError = error.toString().split('\n').first;
    } finally {
      _busy = false;
      if (mounted) setState(() {});
    }
  }

  void _recordRate() {
    final now = DateTime.now();
    _recentSends.add(now);
    _recentSends.removeWhere((at) => now.difference(at) > const Duration(seconds: 3));
    _measuredFps = _recentSends.length / 3.0;
  }

  void _toast(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message), behavior: SnackBarBehavior.floating),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: SafeArea(
        child: Column(
          children: [
            Expanded(child: _preview()),
            _statusBar(),
            _controls(),
          ],
        ),
      ),
    );
  }

  Widget _preview() {
    final camera = _camera;
    if (_cameraError != null) {
      return _message(
        Icons.videocam_off,
        'Camera unavailable',
        '$_cameraError\n\nGrant the camera permission and reopen the app.',
      );
    }
    if (camera == null || !camera.value.isInitialized) {
      return _message(Icons.camera_alt, 'Starting the camera…', '');
    }
    return Stack(
      fit: StackFit.expand,
      children: [
        FittedBox(
          fit: BoxFit.cover,
          child: SizedBox(
            width: camera.value.previewSize?.height ?? 480,
            height: camera.value.previewSize?.width ?? 640,
            child: CameraPreview(camera),
          ),
        ),
        if (_streaming)
          Positioned(
            top: 12,
            right: 12,
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
              decoration: BoxDecoration(
                color: Colors.black.withValues(alpha: 0.6),
                borderRadius: BorderRadius.circular(4),
              ),
              child: Text(
                'LIVE  ${_measuredFps.toStringAsFixed(1)} fps',
                style: const TextStyle(
                  color: Color(0xFF35C07A),
                  fontWeight: FontWeight.bold,
                  letterSpacing: 1.2,
                ),
              ),
            ),
          ),
      ],
    );
  }

  Widget _message(IconData icon, String title, String detail) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Icon(icon, size: 48, color: Colors.white38),
            const SizedBox(height: 12),
            Text(title, style: const TextStyle(fontSize: 18, color: Colors.white70)),
            if (detail.isNotEmpty) ...[
              const SizedBox(height: 8),
              Text(
                detail,
                textAlign: TextAlign.center,
                style: const TextStyle(color: Colors.white38, fontSize: 13),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _statusBar() {
    final (label, colour) = switch (_receiver.state) {
      LinkState.idle => ('NOT CONNECTED', Colors.white38),
      LinkState.connecting => ('CONNECTING', const Color(0xFFEAA521)),
      LinkState.streaming => ('STREAMING', const Color(0xFF35C07A)),
      LinkState.reconnecting => ('RECONNECTING', const Color(0xFFE05656)),
    };

    return Container(
      width: double.infinity,
      color: const Color(0xFF11151D),
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.circle, size: 10, color: colour),
              const SizedBox(width: 8),
              Text(
                label,
                style: TextStyle(color: colour, fontWeight: FontWeight.bold, letterSpacing: 1.1),
              ),
              const Spacer(),
              Text(
                '${_measuredFps.toStringAsFixed(1)} fps',
                style: const TextStyle(color: Colors.white70),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              _counter('sent', '${_receiver.framesSent}'),
              _counter('failed', '${_receiver.framesFailed}'),
              _counter('skipped', '$_skipped'),
              _counter('data', '${(_receiver.bytesSent / 1048576).toStringAsFixed(1)} MB'),
            ],
          ),
          if (_receiver.lastError != null) ...[
            const SizedBox(height: 6),
            Text(
              _receiver.lastError!,
              style: const TextStyle(color: Color(0xFFE05656), fontSize: 12),
            ),
          ],
        ],
      ),
    );
  }

  Widget _counter(String label, String value) {
    return Expanded(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(label, style: const TextStyle(color: Colors.white38, fontSize: 11)),
          Text(value, style: const TextStyle(color: Colors.white, fontSize: 15)),
        ],
      ),
    );
  }

  Widget _controls() {
    return Container(
      color: const Color(0xFF161B25),
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
      child: Column(
        children: [
          Row(
            children: [
              Expanded(
                flex: 3,
                child: TextField(
                  controller: _hostField,
                  enabled: !_streaming,
                  keyboardType: TextInputType.url,
                  decoration: const InputDecoration(
                    labelText: 'Laptop IP',
                    hintText: '192.168.1.10',
                    isDense: true,
                    border: OutlineInputBorder(),
                  ),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: TextField(
                  controller: _portField,
                  enabled: !_streaming,
                  keyboardType: TextInputType.number,
                  decoration: const InputDecoration(
                    labelText: 'Port',
                    isDense: true,
                    border: OutlineInputBorder(),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          _slider('Target', '$_targetFps fps', _targetFps.toDouble(), 1, 15, 14,
              (value) => setState(() => _targetFps = value.round())),
          _slider('Quality', '$_quality', _quality.toDouble(), 40, 95, 11,
              (value) => setState(() => _quality = value.round())),
          const SizedBox(height: 6),
          SizedBox(
            width: double.infinity,
            height: 52,
            child: FilledButton(
              onPressed: _camera == null
                  ? null
                  : _streaming
                      ? () => unawaited(_stopStreaming())
                      : () => unawaited(_connect()),
              style: FilledButton.styleFrom(
                backgroundColor: _streaming ? const Color(0xFFC23B3B) : const Color(0xFF2F6FED),
              ),
              child: Text(
                _streaming ? 'DISCONNECT' : 'CONNECT',
                style: const TextStyle(fontSize: 16, letterSpacing: 1.2),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _slider(
    String label,
    String value,
    double current,
    double min,
    double max,
    int divisions,
    ValueChanged<double> onChanged,
  ) {
    return Row(
      children: [
        SizedBox(width: 60, child: Text(label, style: const TextStyle(color: Colors.white54))),
        Expanded(
          child: Slider(
            value: current,
            min: min,
            max: max,
            divisions: divisions,
            label: value,
            onChanged: onChanged,
          ),
        ),
        SizedBox(
          width: 56,
          child: Text(value, style: const TextStyle(color: Colors.white70), textAlign: TextAlign.end),
        ),
      ],
    );
  }
}
