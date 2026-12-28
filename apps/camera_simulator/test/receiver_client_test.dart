import 'dart:async';
import 'dart:typed_data';

import 'package:camera_simulator/receiver_client.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// What the phone does when the laptop is there, and — more usefully — when it is not.
///
/// The failure messages are tested as carefully as the success path. A phone in a booth showing
/// "SocketException: OS Error: Connection refused, errno = 111" tells the person holding it
/// nothing; "is the ANPR receiver running?" tells them exactly what to check next.
void main() {
  Uint8List frame() => Uint8List.fromList(List<int>.filled(4096, 0x42));

  test('a successful post counts the frame and its bytes', () async {
    final client = ReceiverClient(
      client: MockClient((request) async {
        expect(request.url.path, '/frame');
        expect(request.headers['Content-Type'], 'image/jpeg');
        expect(request.bodyBytes.length, 4096);
        return http.Response('{"ok":true}', 202);
      }),
    );

    expect(await client.send(frame(), '192.168.1.10', 8081), isTrue);
    expect(client.framesSent, 1);
    expect(client.framesFailed, 0);
    expect(client.bytesSent, 4096);
    expect(client.state, LinkState.streaming);
    expect(client.lastError, isNull);
  });

  test('a refused frame is a failure but not a disconnection', () async {
    // The receiver answered, so the link is fine — it simply did not like this frame. Treating
    // that as a lost connection would make the phone back off for no reason.
    final client = ReceiverClient(
      client: MockClient((_) async => http.Response('{"ok":false}', 400)),
    );

    expect(await client.send(frame(), '192.168.1.10', 8081), isFalse);
    expect(client.framesFailed, 1);
    expect(client.state, isNot(LinkState.reconnecting));
    expect(client.backoff, Duration.zero);
  });

  test('repeated transport failures move the link to reconnecting and back off', () async {
    final client = ReceiverClient(
      client: MockClient((_) async => throw const SocketishException('Connection refused')),
    );

    await client.send(frame(), '192.168.1.10', 8081);
    expect(client.backoff, const Duration(milliseconds: 250));
    await client.send(frame(), '192.168.1.10', 8081);
    expect(client.backoff, const Duration(milliseconds: 500));
    await client.send(frame(), '192.168.1.10', 8081);

    expect(client.state, LinkState.reconnecting);
    expect(client.framesFailed, 3);
    expect(client.lastError, contains('is the ANPR receiver running?'));
  });

  test('backoff is capped so a phone keeps trying rather than giving up', () async {
    final client = ReceiverClient(
      client: MockClient((_) async => throw const SocketishException('Connection refused')),
    );
    for (var attempt = 0; attempt < 12; attempt++) {
      await client.send(frame(), '192.168.1.10', 8081);
    }
    expect(client.backoff.inMilliseconds, lessThanOrEqualTo(5000));
    expect(client.backoff.inMilliseconds, greaterThan(0));
  });

  test('one success clears the backoff immediately', () async {
    var fail = true;
    final client = ReceiverClient(
      client: MockClient((_) async {
        if (fail) throw const SocketishException('Connection refused');
        return http.Response('{"ok":true}', 202);
      }),
    );

    await client.send(frame(), '192.168.1.10', 8081);
    await client.send(frame(), '192.168.1.10', 8081);
    expect(client.backoff, greaterThan(Duration.zero));

    fail = false;
    expect(await client.send(frame(), '192.168.1.10', 8081), isTrue);
    expect(client.backoff, Duration.zero);
    expect(client.state, LinkState.streaming);
  });

  test('probe reports a wrong address in words the person holding the phone can act on', () async {
    final unreachable = ReceiverClient(
      client: MockClient((_) async => throw const SocketishException('Network is unreachable')),
    );
    expect(
      await unreachable.probe('192.168.9.9', 8081),
      contains('same Wi-Fi'),
    );
    expect(unreachable.state, LinkState.idle);

    final timedOut = ReceiverClient(
      client: MockClient((_) async => throw TimeoutException('too slow')),
    );
    expect(await timedOut.probe('192.168.9.9', 8081), contains('no answer'));

    final wrongService = ReceiverClient(
      client: MockClient((_) async => http.Response('not me', 404)),
    );
    expect(await wrongService.probe('192.168.1.10', 8081), contains('404'));
  });

  test('probe succeeding puts the link straight into streaming', () async {
    final client = ReceiverClient(
      client: MockClient((request) async {
        expect(request.url.path, '/status');
        return http.Response('{"status":"ok"}', 200);
      }),
    );
    expect(await client.probe('192.168.1.10', 8081), isNull);
    expect(client.state, LinkState.streaming);
  });

  test('reset returns the client to a clean idle state', () async {
    final client = ReceiverClient(
      client: MockClient((_) async => throw const SocketishException('Connection refused')),
    );
    await client.send(frame(), '192.168.1.10', 8081);
    client.reset();

    expect(client.state, LinkState.idle);
    expect(client.backoff, Duration.zero);
    expect(client.lastError, isNull);
  });
}

/// Stands in for `SocketException` without importing `dart:io`, so these tests also run on web.
class SocketishException implements Exception {
  const SocketishException(this.message);
  final String message;
  @override
  String toString() => 'SocketException: $message';
}
