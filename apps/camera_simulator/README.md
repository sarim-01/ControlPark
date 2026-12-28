# Camera simulator

A Flutter Android app that turns a phone into a gate camera for ControlPark. It captures frames, encodes them as JPEG and posts them to the ANPR receiver on a laptop. It only acts as a camera: it reads no plates, holds no keys and knows nothing about parking.

- `lib/main.dart`: camera preview, start and stop, remembered receiver address
- `lib/frame_encoder.dart`: converts YUV camera frames to JPEG on the phone
- `lib/receiver_client.dart`: posts frames to the receiver over HTTP
- `test/`: unit tests for the receiver client

```sh
flutter pub get
flutter test
flutter run
```
