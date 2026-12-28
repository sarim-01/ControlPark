import 'dart:async';
import 'dart:typed_data';

import 'package:http/http.dart' as http;

/// Connection state, as the operator needs to understand it.
enum LinkState {
  /// Not trying.
  idle,

  /// Trying, but the laptop has not answered yet.
  connecting,

  /// Frames are being accepted.
  streaming,

  /// The laptop was reachable and is not now. The app keeps trying.
  reconnecting,
}

/// Posts JPEG frames to the ControlPark camera receiver on the laptop.
///
/// One HTTP POST per frame over a kept-alive connection. That is deliberately the dullest transport
/// available: each frame is independent, so a dropped Wi-Fi packet costs one frame rather than a
/// stream, and reconnection needs no protocol at all — the next POST either works or it does not.
///
/// This class sends bytes and counts what happened to them. It holds no keys, signs nothing and
/// knows nothing about parking; if the laptop stopped answering forever, nothing of value would be
/// lost here, because nothing of value is kept here.
class ReceiverClient {
  ReceiverClient({http.Client? client}) : _client = client ?? http.Client();

  final http.Client _client;

  LinkState state = LinkState.idle;
  int framesSent = 0;
  int framesFailed = 0;
  int bytesSent = 0;
  String? lastError;
  DateTime? lastSuccessAt;

  /// Consecutive failures. Drives the backoff so a laptop that is off does not get hammered.
  int _consecutiveFailures = 0;

  Uri _frameUri(String host, int port) => Uri.parse('http://$host:$port/frame');
  Uri _statusUri(String host, int port) => Uri.parse('http://$host:$port/status');

  /// Checks the laptop is there before streaming, so a wrong IP is reported immediately rather
  /// than as a wall of failed frames.
  Future<String?> probe(String host, int port) async {
    state = LinkState.connecting;
    try {
      final response = await _client
          .get(_statusUri(host, port))
          .timeout(const Duration(seconds: 5));
      if (response.statusCode != 200) {
        state = LinkState.idle;
        return 'receiver answered ${response.statusCode}';
      }
      state = LinkState.streaming;
      _consecutiveFailures = 0;
      lastError = null;
      return null;
    } on TimeoutException {
      state = LinkState.idle;
      return 'no answer from $host:$port — check the laptop IP, the Wi-Fi network and the firewall';
    } catch (error) {
      state = LinkState.idle;
      return _describe(error, host, port);
    }
  }

  /// Sends one frame. Returns true when the receiver took it.
  Future<bool> send(Uint8List jpeg, String host, int port) async {
    try {
      final response = await _client
          .post(
            _frameUri(host, port),
            headers: const {'Content-Type': 'image/jpeg'},
            body: jpeg,
          )
          .timeout(const Duration(seconds: 4));

      if (response.statusCode == 202) {
        framesSent += 1;
        bytesSent += jpeg.length;
        lastSuccessAt = DateTime.now();
        lastError = null;
        _consecutiveFailures = 0;
        state = LinkState.streaming;
        return true;
      }
      // A 4xx means the receiver is alive and did not like the frame — a real connection, a bad
      // frame. Counted as a failure, but not treated as a disconnection.
      framesFailed += 1;
      lastError = 'receiver refused the frame (${response.statusCode})';
      return false;
    } catch (error) {
      framesFailed += 1;
      _consecutiveFailures += 1;
      lastError = _describe(error, host, port);
      if (_consecutiveFailures >= 3) state = LinkState.reconnecting;
      return false;
    }
  }

  /// How long to wait before the next attempt after a failure: 0, 0.25 s, 0.5 s, 1 s … up to 5 s.
  Duration get backoff {
    if (_consecutiveFailures == 0) return Duration.zero;
    final ms = 250 * (1 << (_consecutiveFailures - 1).clamp(0, 5));
    return Duration(milliseconds: ms.clamp(0, 5000));
  }

  void reset() {
    state = LinkState.idle;
    _consecutiveFailures = 0;
    lastError = null;
  }

  void dispose() => _client.close();

  String _describe(Object error, String host, int port) {
    final text = error.toString();
    if (text.contains('Connection refused')) {
      return 'connection refused by $host:$port — is the ANPR receiver running?';
    }
    if (text.contains('Network is unreachable') || text.contains('No route to host')) {
      return 'cannot reach $host — is the phone on the same Wi-Fi as the laptop?';
    }
    if (error is TimeoutException) return 'timed out talking to $host:$port';
    return text.split('\n').first;
  }
}
