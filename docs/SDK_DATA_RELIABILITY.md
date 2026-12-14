# SDK data reliability

This branch adds correlated BLE history requests, bounded packet processing on Android, read-only managed sync, and correlated native HTTP submission. MFC BandContext remains responsible for the persistent outbox, device and account identity, and backend acknowledgement.

## Install the feature branch

Run from the React Native app directory.

```sh
npm install 'git+https://github.com/TalhaSwifter1122/react-native-ble-sdk-v8.git#feat/sdk-data-reliability'
cd ios && pod install
```

Rebuild the host app on each platform. An over-the-air JavaScript update alone cannot install the new bridge methods. Use the lockfile commit SHA for reproducible app builds.

## History and compatibility

Existing history functions still accept `(mode, startDate)` and emit records through `BleEvents.DATA`. Each call sends one command. BandContext can still request mode `2` itself. The SDK serializes writes and holds subsequent writes while a history page is active. It queues up to 64 pending commands. It distinguishes submission, acknowledgement where available, and response reception. On Android, a GATT callback for a write without response is `WRITE_CALLBACK`. It does not imply peripheral acknowledgement.

Native status events use a request ID for each command. For history packets received during a matching active request, `BleEvents.DATA` carries the same ID. The ID is assigned by the bridge and is absent from the band protocol.

| Status | Meaning |
| --- | --- |
| `MORE_DATA` | The vendor parser returned a non-terminal flag. At the page level, the bridge emits this status after 750 ms of quiet following the last matching parsed response. The quiet period is a continuation heuristic. |
| `COMPLETED` | A terminal response was observed for the requested type. |
| `EMPTY` | A terminal response included an empty history list and the request produced zero records. Android also requires a trailing vendor end marker for an empty payload. This is evidence about the requested range or page. |
| `UNKNOWN` | The Android history packet had a missing, unrecognized, or ambiguous terminal flag. |
| `FAILED` | The page was interrupted or could not complete. `reason` can include `PACKET_QUEUE_OVERFLOW`, `PARSER_FAILURE`, `WRITE_FAILED`, `HISTORY_TIMEOUT`, or `DISCONNECTED`. |

On Android, a null `End` falls through to `dataEnd` and `DataEnd`. Missing or ambiguous history flags now yield `dataEnd: false` and `historyStatus: 'UNKNOWN'` instead of a false terminal indication. The bridge waits for stronger evidence until the native timeout. iOS retains the vendor's Boolean `dataEnd`. A command can fail after it has already emitted records. Keep accepted records and mark that history run incomplete.

The native write timeout is 6 seconds and the native history timeout is 15 seconds from submission. Android bounds outstanding notifications across parsing and bridge delivery with 512 slots. Overflow invalidates the connection's packet stream and uses the existing reconnect path. Parser exceptions interrupt the stream. Android reconnects using its existing backoff. For an iOS history interruption, wait for the disconnect event and reconnect the same band before replaying. Timeouts, overflow, and parser failure are failed retrievals. Recovery starts again in mode `0` with the original date boundary. Existing explicit erase APIs are separate from this path.

### BandContext integration

For an existing paginator, consume `DATA` as before. Use the correlated page status when available, with the existing Boolean path for older native builds. Apply the mode `2` continuation in exactly one place. When a page fails, close the matching run as incomplete and retry from the beginning after reconnecting to the same device. Replayed data can contain duplicates. Use stable record identity in the outbox or backend and use the measurement time when the source provides one.

```js
const historyStatus = BleSdk.addBleListener(BleSdk.BleEvents.HISTORY_STATUS, page => {
  if (page.requestId !== activePageId) return;
  if (page.status === 'FAILED') finishIncomplete(page.reason);
  if (page.status === 'MORE_DATA') requestNextPage();
  if (page.status === 'COMPLETED' || page.status === 'EMPTY') finishPageSequence();
});
```

Capture `activePageId` from the matching `COMMAND_STATUS` event at `QUEUED` when using low-level calls and issue one history request at a time. Remove subscriptions at the end of the owning context.

For managed sync, subscribe to `DATA` before starting. Feed packets into the same RN outbox. Disable BandContext's own mode `2` scheduling for that run. Managed calls resolve with counts and page outcomes.

```js
const report = await BleSdk.syncHistoryByType(28, {
  startDate: monthStart,
  maxPages: 25,
  retries: 1,
});
// report = { dataType: 28, status: 'COMPLETED', pages: 2, records: 76 }
```

`syncAllHistory(options)` runs the supported bridge types in sequence and stops on the first failure. Android skips the distinct manual SpO₂ stream. Managed reads use only modes `0` and `2` and require a rebuilt native app. Options include `maxPages` from 1 to 100, `timeoutMs` per page up to 120000 with a 20000 default, and `retries` from 0 to 2 with a zero default. The managed retry policy covers rejection from a full command queue before the write was submitted. A failed submitted read requires caller-controlled recovery. `cancelHistorySync()` returns whether a managed run was active and rejects that run with `CANCELLED`. If native work was already submitted, cancellation closes the link to discard outstanding responses. Stop a run on device or account switch and avoid starting separate history reads or enabling realtime measurements during the managed run.

## Upload contract

`uploadData(payload, config?)` and `uploadToEndpoint(endpoint, data, config?)` submit one native HTTP job. Both accept overrides for `baseUrl`, `authToken`, `deviceId`, `timeoutMs`, and `retryCount`. `uploadData` also uses `endpoint`. The job captures the configuration and request body when submitted. Automatic HTTP retries reuse that snapshot, including the authorization and device identity, after global configuration changes. For queued uploads from another identity, BandContext should submit only after it can supply the corresponding authenticated config.

```js
await BleSdk.uploadData({
  ...outboxItem.payload,
  clientUploadId: outboxItem.id,
  clientAttemptId: attemptId,
  clientSyncId: syncId,
}, {
  baseUrl: serverBaseUrl,
  authToken: activeAccountAuthorization,
  deviceId: outboxItem.deviceId,
  retryCount: 0,
});
```

The JS promise covers bridge submission. `BleUploadStatus` reports request and terminal HTTP stages. The configured `onRequest`, `onSuccess`, and `onError` callbacks receive the original IDs at the event top level, including overflow and serialization failures. A synchronous bridge submission error emits an error callback and rejects the JS promise. Handle both using `clientAttemptId` to avoid processing the same failure twice. The request event keeps the existing body for callback consumers and omits the authorization header. Treat upload status as application data because it can include health records.

The native queue has 1024 outstanding jobs and four active workers or requests. Optional native retries are capped at three, with backoffs of 500 ms, 1 second, and 2 seconds. Transport failures, HTTP 408, 429, and 5xx may be retried. Permanent HTTP failures and redirects end the attempt. A timeout can occur after the server receives a body. Keep retry policy and record idempotency in BandContext or the backend. `stage: 'success'` and `deliveryStatus: 'HTTP_ACCEPTED'` represent HTTP 2xx acceptance. Database commitment requires an application-level acknowledgement.

Native auto-upload remains an explicit legacy opt-in. BandContext's outbox path uses explicit submission. Neither managed sync nor individual history calls enable uploads or alter firmware monitoring.

## Capabilities, monitoring, and diagnostics

`getSdkVersion()` returns the installed package version. `getDeviceCapabilities()` returns bundled SDK history support and the observed firmware version after a `getDeviceVersion()` response. The firmware support field remains `UNVERIFIED` because a command builder can exist for a feature the connected firmware does not implement.

`getMonitoringConfiguration('heartRate' | 'spo2' | 'temperature' | 'hrv')` reads one configuration. It returns `DISABLED` when the vendor reports mode zero, `AVAILABLE` with vendor settings when a mode is available, `UNAVAILABLE` when the bridge or reported mode is unavailable, `UNSUPPORTED` for unsupported sensor names, and `FAILED` on retrieval failure. Vendor-specific interval and schedule fields are preserved. A disabled monitor may still have earlier history. An empty read does not establish monitoring state or firmware support.

```js
const subscription = BleSdk.addBleListener(BleSdk.BleEvents.SDK_DIAGNOSTIC, event => {
  recordSyncCounters(event.platform, event.reason, event.counters);
});
const counters = await BleSdk.getSyncDiagnostics();
```

Counters include raw, parsed, unparsed and dropped packets, parser errors, extracted records, page outcomes, timeouts, explicit history queue retries, and scheduled Android reconnects when observed. Zero-valued counters may be absent until first use. `resetSyncDiagnostics()` clears process-local counters. Diagnostic events exclude authorization, raw health payloads, and device identifiers. `RAW_PACKET`, `DATA`, and upload callbacks are separate app data paths.

## Vendor findings and limits

- **SpO₂.** The bundled Android JAR's `BleSDK.Oxygen_data` writes opcode `0x66`. The same opcode dispatches to `ResolveUtil.GetAutomaticSpo2Monitoring` and returns Android type 68, normalized to type 45. The JAR contains a separate `getBloodoxygen` resolver for raw type 55, but the inspected parser dispatch and public builders did not establish a distinct Android manual read. The old Android manual API still sends the shared request. The iOS header and binary expose distinct commands and response types 45 and 46. Verify both against the target firmware.
- **Sleep.** Type 27 is detail sleep and exposes `arraySleepQuality` and `sleepUnitLength`. The Android resolver emits units of 1 or 5 minutes depending on the record layout. Type 81 carries `Sleep_level` and separate `ActivityData`; the existing Android bridge uses one-minute combined epochs. The bridge's stage remapping and duration logic are still the existing behavior. JavaScript sleep context now rejects invalid dates and skips missing stages. A 2× difference cannot be attributed to stage mapping or epoch length without paired raw sessions from the same firmware. Keep the reported total, stage-count times unit, session boundaries, awake durations, and activity cadence available for comparison.
- **Dates and sensor values.** Measurement dates remain vendor wall-clock strings. Packet receipt timestamps remain in the existing `2.0-native` schema and are separate from the record's time. Android captures the receipt timezone before asynchronous parsing. iOS accepts the fractional ISO dates produced by JavaScript. Where the band emits no offset, the actual historical timezone cannot be recovered. Existing opt-in transforms still apply. Missing raw sensor values remain missing and zero remains a value.
- **Correlation and replay.** The firmware sends no SDK request ID. The bridge fences old connections and Android notifications timestamped before write submission. Late same-type notifications received after a later write on the same link can still be ambiguous. The page quiet period needs firmware validation. The SDK does not promise exactly-once delivery or backend deduplication.
- **Separate validation work.** Per-firmware capability negotiation, a proven distinct Android manual SpO₂ read, verified sleep epoch mappings, and backend commit acknowledgement remain outside this implementation.

## Verification

- `npm test` passed 14 tests covering managed history, timeout, delayed results, failure propagation, pagination, month and timezone boundaries, and upload bridge behavior. Use Node 22.15 or later.
- `tests/run-android-host.sh` passed four regression groups covering the packet window, real bundled vendor parser dispatch and malformed input, history flags, normalization, and native Android uploader with an in-process HTTP interceptor. Set `V8_HOST_CLASSPATH` to OkHttp 4.12.0, Okio JVM, Kotlin stdlib, and an org.json JAR and run with JDK 17 or later.
- Android bridge sources compiled with JDK 17 against Android API 35 and cached React Android 0.88.2 dependencies. Full Gradle assembly was blocked by sandbox restrictions on Gradle's file-lock socket.
- iOS bridge sources compiled as arm64 objects against the Xcode 26.2 iPhoneOS SDK and cached React Native headers. The demo's full build failed in Interface Builder with “iOS 26.2 Platform Not Installed.” The host React Native app was unavailable for linking and runtime tests.

Before rollout, test on physical JCV8 devices with the app's supported Android and iOS versions.

1. Record firmware version and read HR, HRV, SpO₂, temperature, sleep, and PPI from a known range. Compare packet and record counts against the band and backend.
2. Verify known-empty ranges, explicit end markers, multi-page reads, delayed notifications, and absent responses. Confirm that a timeout is reported as failure.
3. Exercise link loss, cancellation, notification overload, and device switching while reading. Reconnect and replay with mode `0` and the original date. Verify that outbox deduplication absorbs the replay.
4. Compare paired Type 27 and 81 sleep from the same nights. Check epoch units, stage values, awake time, activity samples, and total duration across midnight and month boundaries.
5. Verify automatic and manual SpO₂ with distinguishable measurements. Read the monitoring configuration for all four sensors and compare it with known enabled and disabled settings.
6. Switch devices and accounts while a retry is pending. Confirm request correlation, snapshot identity, backend acknowledgement, and outbox isolation. Keep automatic upload disabled in that integration.
