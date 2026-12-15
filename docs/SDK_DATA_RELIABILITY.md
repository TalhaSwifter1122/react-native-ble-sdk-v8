# SDK data reliability

## Install and use

Install the feature branch in the React Native host, run CocoaPods for iOS, and rebuild the app for each platform. Pin a commit in the host lockfile. An over-the-air JavaScript update cannot install the managed native bridge.

```sh
npm install 'git+https://github.com/TalhaSwifter1122/react-native-ble-sdk-v8.git#feat/sdk-data-reliability'
cd ios && pod install
```

`get…History(mode, startDate)` still sends one low-level command. Apps can continue to listen to `BleEvents.DATA`, `BleEvents.HISTORY_STATUS`, and `BleEvents.COMMAND_STATUS`. A legacy paginator remains responsible for its own mode-2 requests. Use one paginator on a connection.

```js
import { syncHistoryByType } from 'react-native-ble-sdk-v8';

const result = await syncHistoryByType(28, {
  // Backend-supplied, inclusive measurement date for this device and type.
  startDate: new Date(2026, 11, 14),
  deviceId: registeredDeviceId,
  bandId: connectedBand.uuid, // Optional native identity check.
  checkpointScope: accountId,
  checkpointStore, // Optional app persistence with async get(key) and set(key, isoDate).
  maxPages: 100,
  timeoutMs: 30000,
  retries: 1,
  upload: {
    baseUrl: configuredBaseUrl,
    endpoint: configuredUploadEndpoint,
    authToken: currentAuthorization,
    retryCount: 2,
    // Supply this when the current backend already returns a durable receipt.
    confirmAcknowledgement: event => confirmsExistingBackendReceipt(event.response),
  },
  onProgress: report => updateSyncStatus(report),
  onDiagnostic: diagnostic => recordHistoryDiagnostic(diagnostic),
});

if (result.overallStatus === 'COMPLETED') refreshHistory();
```

Omit `confirmAcknowledgement` when the integration uses HTTP 2xx as its acknowledgement boundary. Catch rejections and inspect `error.code` and `error.result`. On device or account change, call `cancelHistorySync()`. After a link interruption, wait for the same band to reconnect before restarting from mode 0 and the last confirmed date.

Choose one upload owner per managed call.

| Integration | Behaviour |
| --- | --- |
| `upload: { … }` | The SDK selects records, submits to the existing native endpoint, and waits for correlated acknowledgements. Existing DATA observers can continue to update the UI. |
| `upload: async packet => …` | The app can persist the selected packet and its `clientUploadId` in a durable outbox before delivery. Resolve only after backend acknowledgement. Use `uploadHistoryPacket(packet, config)` for an acknowledgement-aware native submission. |
| No `upload` and no native auto-upload | Existing app-managed DATA upload continues. The result reports `PENDING_UPLOAD` with `uploadStatus: 'EXTERNAL'`. The app tracks its own acknowledgements. |
| No `upload` and native auto-upload enabled | The bridge tags its packets with `historyUploadOwner: 'NATIVE'` and the SDK correlates native HTTP outcomes. Local date selection, persistent record acknowledgement, and checkpoint persistence belong to the SDK-owned or durable app integration. |

Packets selected for the SDK upload route carry `historyUploadOwner: 'SDK'` on the DATA event. Existing `uploadData` ignores both ownership tags. An app that uploads using its own HTTP client should check the owner before adding DATA events to its outbox. SDK-owned upload does not enable the realtime stream or native auto-upload.

## Page lifecycle

1. The managed reader reserves the history cursor for a device, type, and session. Native commands are queued and correlated by individual request ID. One request can produce multiple packets and one packet can contain multiple records.
2. Android binds a matching notification to the active command at receipt. The command waits for its outstanding history notifications to finish parsing and emitting. iOS processes notifications on the CoreBluetooth queue used by the bridge and binds callbacks to the active peripheral and command.
3. A terminal page status follows a valid terminal frame and the native write callback. Android writes without response may have a local write callback, which does not establish peripheral acknowledgement. Matching accepted packets and their separate upload events reach React Native.
4. An explicit non-terminal vendor flag with parsed records starts the 750 ms quiet interval. After write acknowledgement and a quiet, drained page, the bridge emits `MORE_DATA`. JavaScript issues mode 2 with no date. The timeout, the quiet interval, and the safety limit never generate a terminal flag.
5. A replayed page or two consecutive distinct pages without a new identified measurement can stop the session with `NO_PROGRESS`. Exact duplicates within a page or alongside new records allow the read to continue.
6. An unfinished submitted cursor is released by interrupting the link. The next run restarts in mode 0. Firmware supplies no request ID, so a same-opcode notification arriving after a later same-type write on the same link cannot always be distinguished. The quiet window and firmware page timing still need hardware validation.

`syncAllHistory(options)` reads one supported type at a time and rejects on the first failure. `maxPages` defaults to 25 and accepts 1–100. The managed per-request timeout defaults to 20 seconds and accepts 1–120000 ms. The standalone native command timeout is 15 seconds and the native write timeout is 6 seconds. `retries` accepts 0–2 and applies to a full queue before submission. Resubmitting a continuation after an uncertain write could skip data.

Each result preserves `dataType`, `status`, `pages`, and `records` and adds the device and session identifiers, start date, request and submission counts, packet and unique-record counts, upload acknowledgements, and separate BLE, upload, and overall statuses. `PAGE_LIMIT`, `NO_PROGRESS`, `TIMEOUT`, `DISCONNECTED`, `CANCELLED`, and malformed responses carry a partial result on the rejection. A BLE-complete read can still reject with `UPLOAD_FAILED`. `onDiagnostic` reports correlated event names, counts, flags, and error codes, without measurement contents or authentication headers. Raw BLE capture and upload callbacks carry application data and should be handled separately.

## Vendor protocol findings

The bundled iOS V8 header and the X3 demo specify mode 0 for the initial read and mode 2 for the next page. Android JAR builders encode the same mode byte. The iOS header describes an exact-match date cursor. Android encodes local wall-clock components, with day precision for total activity and no date field for activity mode. iOS receives the ISO instant and the vendor builder converts it to local calendar components. These builder capabilities do not establish that firmware applies a selected date on all types.

| Type | Android opcode | iOS opcode | Record bytes used to validate terminal framing |
| --- | --- | --- | --- |
| 25 Total activity | `51` | `51` | Android 26 or 27, iOS 27 |
| 26 Detail activity | `52` | `52` | 25 |
| 27 Detail sleep | `53` | `53` | 34 or 130 |
| 28 Continuous HR | `54` | `54` | 24 |
| 29 Single HR | `55` | `55` | 10 |
| 30 Activity mode | `5c` | `5c` | Android 25, iOS 25 or 26 |
| 41 HRV | `56` | `56` | 15 |
| 45 Automatic SpO₂ | `66` | `66` | 10 |
| 46 Manual SpO₂ | Shared legacy read | `60` | iOS 10 |
| 48 Temperature | `62` | `62` | 11 |
| 81 Sleep and activity | `6b` | `6b` | 130 |
| 82 PPI/RR | `63` | `63` | Android variable-length data, iOS 123. A complete 123-byte group with a two-byte terminal trailer is supported on both. |

The Android PPI resolver returns an empty list when it sees trailing FF. The bridge decodes the complete group separately when that marker follows the validated 123-byte layout. The Android JAR can return `dataEnd=true` for undersized payloads. The iOS binary can do so for misaligned lengths even without a terminal marker. The bridge accepts standalone opcode-plus-FF markers and valid vendor-flagged data with a record-aligned trailer. Android resolvers that use trailing FF also support a single FF at the expected record boundary. Keep `vendorDataEnd` and the normalized `dataEnd` for diagnosis. The iOS binary emits `arrayHrvData` and `arrayemperatureData`; the bridge now makes them available under their canonical keys while retaining the vendor keys.

Synthetic parser probes establish accepted formats and reject several false completion cases. Any alternate terminal layouts emitted by target firmware need captured packets. The QA aggregate of 1,139 uploads and the 25 Detail Activity packets under one request ID cannot establish either the page count or which terminal layouts the band sent.

Android type 46 remains unsupported as a separate managed stream. The public legacy manual SpO₂ wrapper retains its shared automatic command. Type 27 and type 81 are separate vendor histories. Type 81 includes activity epochs alongside sleep epochs. Overlapping nights are expected and cross-type deduplication would risk losing activity information. The existing stage and duration transformations remain in use.

## Date selection, recovery, and delivery

For SDK-owned uploads, start at the latest position and filter using the measurement date. This bypasses ambiguous firmware date seeks. Use the requested local calendar day inclusively. Keep one additional day for grouped records that may span midnight. Exclude records with missing, invalid, or future measurement dates from SDK-owned uploads. The original DATA event still carries them for diagnostics. The report counts them in `invalidDateRecords` and withholds checkpoint advancement. A valid terminal packet is still uploaded when its measurements are filtered out. History traversal continues through older records until a terminal or incomplete outcome. The app-controlled legacy route still supplies the vendor date on mode 0.

Checkpoints are keyed by account scope, registered device, optional band ID, and type. The optional store advances only after valid BLE completion and every required upload acknowledgement. When there is an existing checkpoint, a run with a later manually selected start date does not advance it. Reuse the confirmed date for overlap on restart. Exact record identity includes the device/type scope, timestamp, and measurement content, including PPI/RR arrays and activity totals. Records with uncertain identity are kept. A bounded process-local cache remembers acknowledged records. Apps can implement optional async `hasAcknowledgedRecord(identity)` and `acknowledgeRecord(identity)` hooks for durable deduplication. Treat record identities as health data and keep them out of logs.

Native upload configuration and request content are captured when a job is queued. Native retries reuse the original body and `clientUploadId`, with up to three retries for transport failures, HTTP 408, 429, or 5xx. JS SDK-owned delivery sends a completion packet after preceding measurement uploads acknowledge, including when selection leaves its record array empty. Rejected or timed-out uploads produce a partial result. Use a durable outbox for pending packets that must survive process termination or band retention limits. With the built-in in-memory route, replay from the last confirmed date; the SDK cannot reconstruct a packet after the process is gone and the band has overwritten the data.

`uploadData(payload, config?)` and `uploadToEndpoint(endpoint, data, config?)` still acknowledge bridge submission. `BleUploadStatus` retains correlation fields, `request`, `success`, and final `error` stages. HTTP 2xx means transport acceptance. Use existing application-level receipt validation when database commitment is required.

No endpoint or required request field changed. For durable end-to-end guarantees, the backend should deduplicate by device, type, measurement time, and content. If it supports request idempotency, reuse the outbox packet ID on ambiguous retry and return the original durable outcome. A backend checkpoint should advance only after the complete run is confirmed and all applicable writes are durable. This is a proposed backend contract, separate from the current upload endpoint.

## Capability and monitoring APIs

`getSdkVersion()` returns the installed version. `getDeviceCapabilities()` reports the bundled bridge capabilities and the observed firmware version after `getDeviceVersion()`. Vendor command availability alone leaves firmware support `UNVERIFIED`.

`getMonitoringConfiguration('heartRate' | 'spo2' | 'temperature' | 'hrv')` reports `DISABLED`, `AVAILABLE`, `UNAVAILABLE`, `UNSUPPORTED`, or `FAILED`. A disabled monitor can have stored measurements. An empty history alone cannot establish a monitoring configuration.

Subscribe to `BleEvents.SDK_DIAGNOSTIC` or call `getSyncDiagnostics()` for native packet, parser, queue, history, timeout, and reconnect counters. `resetSyncDiagnostics()` clears the process-local counters. The history-specific `onDiagnostic` callback adds the session and request context.

## Verification and manual QA

- `npm test` passed 27 tests. Use Node 22.15 or later.
- Run `sh tests/run-android-host.sh` with JDK 17+ and `V8_HOST_CLASSPATH` pointing to OkHttp 4.12, Okio JVM, Kotlin stdlib, and org.json. Six host test groups passed. The harness exercises real Android JAR parser framing, packet admission, write acknowledgement ordering, and HTTP retry correlation.
- Android SDK bridge sources compiled with JDK 17 against Android API 35 and React Android 0.88.2. iOS bridge sources compiled and archived with the vendor library for arm64 against the iPhoneOS 26.2 SDK and installed React Native headers. Full host-app assembly, physical-band sync, and live backend acknowledgement remain unverified.

Before rollout, use JCV8B E2D73C on Android and a V8 band on iOS.

1. Record the firmware version and account/device identifiers. Fetch all supported types with verbose diagnostics and an authenticated QA backend. Compare actual request counts, page counts, packet counts, and measurements under each request ID.
2. Exercise a known empty history, a one-page history, and histories large enough to require at least two pages, including PPI. Confirm mode ordering, any trailer layout differences, a terminal DATA event and upload, and completion only after acknowledgement.
3. Disconnect before write acknowledgement and during a response burst. Cancel with a continuation pending. Force a timeout and a small page limit. Confirm the partial status, cursor release, unchanged checkpoint, and safe mode-0 replay.
4. Submit from a confirmed date near midnight. Verify older records and grouped overlap, valid empty terminal uploads, both sleep types, same-time PPI groups with different intervals, and changed activity totals at an existing timestamp.
5. Fail the backend before and during terminal upload. Verify bounded retries, stable IDs, preserved checkpoints, and duplicate protection after acknowledgement loss and app restart with a durable outbox. Repeat using the native auto-upload and external app-managed routes separately.
6. Capture consented raw diagnostic frames if any history stops without a valid marker. Compare terminal bytes, packet spacing, vendor flags, and native statuses. Check Android automatic SpO₂ and iOS automatic and manual SpO₂ as distinct capability cases.
