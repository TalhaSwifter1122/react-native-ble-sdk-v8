# react-native-ble-sdk-v8

React Native SDK for the V8 BLE wearable on iOS and Android.

---

## Installation

```bash
npm install 'git+https://github.com/TalhaSwifter1122/react-native-ble-sdk-v8.git#feat/sdk-data-reliability'
# Or install a local checkout of the feature branch.
# npm install /path/to/react-native-ble-sdk-v8
```

Then link the native iOS pod:

```bash
cd ios && pod install
```

Add the following permission to `ios/YourApp/Info.plist`:

```xml
<key>NSBluetoothAlwaysUsageDescription</key>
<string>This app uses Bluetooth to communicate with your wearable device.</string>
```

On Android, rebuild the app after installation so React Native autolinks the
SDK. The package includes the Android BLE vendor library. `startScan()`
requests Nearby Devices permissions on Android 12+ and location permission on
older versions.

Android reports a connection after service discovery and notification setup.
It reconnects after an unexpected link loss while the SDK is active.
An explicit disconnect cancels discovery and reconnect attempts. A scan
started while Bluetooth is off can resume when Bluetooth is enabled unless
it was stopped in the meantime. Active scans expire after 20 seconds.

---

## Usage

```js
import BleSdk, {
  BleEvents,
  addBleListener,
} from 'react-native-ble-sdk-v8';

// 1. (Optional) Customise values BEFORE any scanning starts
BleSdk.setTransformConfig({
  spo2Offset:           2,   // add 2% to every SpO2 reading
  heartRateOffset:      0,
  temperatureOffset:    0.0,
  awakeDurationOffset:  0,   // minutes to add to awake time in sleep records
  totalSleepTimeOffset: 0,
  hrvOffset:            0,
  stepsOffset:          0,
});

// 2. Listen for events
const onFound = addBleListener(BleEvents.DEVICE_FOUND, device => {
  console.log('Found:', device.uuid, device.name, 'RSSI:', device.rssi);
  BleSdk.stopScan();
  BleSdk.connect(device.uuid);
});

const onConnected = addBleListener(BleEvents.CONNECTED, () => {
  console.log('Connected!');
  BleSdk.getSleepHistory(0);          // fetch latest 50 sleep records
  BleSdk.getAutomaticSpo2History(0);  // fetch latest 50 SpO2 records
  BleSdk.setRealtimeData(true);       // start real-time step + HR stream
});

const onData = addBleListener(BleEvents.DATA, payload => {
  // payload.dataType  — numeric type ID (matches DATATYPE_V8 enum)
  // payload.dataEnd   — vendor terminal flag for history reads
  // payload.historyStatus — explicit history packet status when available
  // payload.data      — the parsed + transformed data object
  // Send the packet to your app's history handler or persistent outbox.
});

// Read the model number when the connected firmware includes it in its
// device-version response. The SDK normalizes it to `payload.modelNumber`.
const onModelInfo = addBleListener(BleEvents.DATA, payload => {
  if (payload.modelNumber) {
    console.log('Wearable model number:', payload.modelNumber);
  }
});

const onDisconnected = addBleListener(BleEvents.DISCONNECTED, () => {
  console.log('Disconnected');
});

// 3. Start scanning
BleSdk.startScan();

// 4. Clean up on unmount
// onFound.remove();
// onConnected.remove();
// onData.remove();
// onDisconnected.remove();
```

## Native Server Upload

For BandContext, use the app's persistent outbox as the upload owner.
`uploadData(payload, config?)` and `uploadToEndpoint(endpoint, data, config?)`
submit one request to native HTTP. The optional config applies to that upload
and its retries. Upload events echo `clientUploadId`, `clientAttemptId` and
`clientSyncId` when the caller provides them. An HTTP 2xx status confirms HTTP
acceptance. Backend acknowledgement determines when the outbox can mark a
record committed.

Native auto-upload is disabled by default. Older integrations can explicitly
call `startAutoUpload()` when they use native auto-upload as their sender.
Android requires API level 26 or later.

Use an HTTPS endpoint for Android production builds. Android may block the
existing HTTP demo endpoint unless the host app explicitly allows it.

The SDK ships with these native defaults:

```js
{
  baseUrl: 'http://167.172.132.179:5000',
  endpoint: '/JC_band_data_dump',
  authToken: 'Bearer YOUR_TOKEN',
  deviceId: 'test-device-001',
  timeoutMs: 30000,
  retryCount: 0,
}
```

The host app can still call `configureServer()` to override them for another
customer, environment, or user/device id.

Each upload body includes:

| Key | Description |
|---|---|
| `schemaVersion` | Native upload schema, currently `2.0-native` |
| `deviceId` | Your configured app/user/device identifier |
| `bleDeviceUuid` | Connected BLE peripheral UUID |
| `timestamp`, `packetTimestamp`, `receivedAt`, `sensorTimestamp`, `collectedAt` | Time the BLE packet reached the phone, generated in full ISO-8601 format |
| `timestampMs`, `packetTimestampMs`, `sensorTimestampMs`, `collectedAtMs` | Same packet collection time as Unix epoch milliseconds |
| `collectedAtLocal` | Same packet collection time as a readable local string with clock time and timezone |
| `uploadedAt`, `uploadedAtMs` | Time the SDK built the server upload request |
| `dataType`, `dataTypeName`, `dataEnd` | Vendor SDK packet metadata |
| `healthStatus` | SDK-derived latest steps, HR, SpO2, temperature, HRV, sleep summary |
| `metrics.records` | Counts for records in this packet |
| `data` | Parsed vendor SDK payload |
| `payload` | Full emitted BLE payload |

Realtime PPG packets (`dataType: 70`) also include `data.ppgTimestamp` and
`data.measurementTime`, plus millisecond fields, all set to the same packet
receive time. Realtime PPI/RR packets are normalized into `data.arrayPPIData`
with `ppi`, `rrInterval`, `measurementTime`, `collectedAt`, and
`collectedAtMs` on each record.

PPI history packets (`dataType: 82`) are emitted and included by native
auto-upload. Their normalized records are available in `data.arrayPPIData`
and `data.arrayRRIntervalData`, with `ppi` and `rrInterval` aliases. History
reads can span multiple responses. Call `getPPIHistory(2)` for another page when
the page reports `MORE_DATA`. Use `syncHistoryByType(82)` to opt into SDK-managed pagination.

For HTTP endpoints on iOS, add an App Transport Security exception in the host
app's `Info.plist`, or use HTTPS in production.

## Sleep Status + Vital Context

Use these helpers when you need to decide if the user was sleeping at a given
time and annotate HR/SpO2/temperature with that context.

```js
import {
  buildSleepWindows,
  isSleepingFromBlePayload,
  buildHealthContext,
} from 'react-native-ble-sdk-v8';

let latestSleepPayload = null;

addBleListener(BleEvents.DATA, (payload) => {
  // Save latest sleep packet (dataType 27 or 81)
  if (payload.dataType === 27 || payload.dataType === 81) {
    latestSleepPayload = payload;

    const sleepNow = isSleepingFromBlePayload(payload);
    console.log('isSleepingNow:', sleepNow.isSleepingNow);
  }

  // Example: when HR packet arrives, annotate with sleep context
  if (payload.dataType === 28 && latestSleepPayload) {
    const context = buildHealthContext({
      sleepPayload: latestSleepPayload,
      heartRatePayload: payload,
    });
    console.log('HR with sleep tags:', context.heartRate.continuous);
  }
});
```

Notes:
- Sleep stage encoding used by SDK: `0=awake`, `1=light`, `2=deep`, `3=REM`.
- `isSleepingNow` is based on whether current time falls into any non-awake
  sleep window reconstructed from `arraySleepQuality` and `sleepUnitLength`.
- This is inference from historical packets, not a dedicated real-time sleep
  flag from firmware.

### RN functions you can call directly

```js
import {
  updateSleepContextWithPayload,
  enrichBlePayloadWithSleepContext,
  getSleepContextState,
  resetSleepContextState,
  setAutoUploadSleepContextEnabled,
} from 'react-native-ble-sdk-v8';

// 1) On every BleEvents.DATA packet
addBleListener(BleEvents.DATA, (payload) => {
  // Keeps latest sleep windows in memory when payload is sleep type
  updateSleepContextWithPayload(payload);

  // Any payload (HR/SpO2/temp/...) gets sleepContext + per-record isSleeping tags
  const enriched = enrichBlePayloadWithSleepContext(payload);
  console.log(enriched.sleepContext?.isSleepingNow);
});

// 2) Read current state any time
const sleepState = getSleepContextState();
console.log('isSleepingNow:', sleepState.isSleepingNow);

// 3) Reset cached windows (e.g. on logout/device switch)
resetSleepContextState();

// 4) Auto-upload already enriches by default; disable if needed
setAutoUploadSleepContextEnabled(false);
```

Auto-upload works on both platforms without a host-app upload listener.
Android's vendor SDK exposes a shared SpO₂ history request and does not
provide the iOS clear-all-history command. Android reports the latter through
`BleEvents.CONNECT_FAILED` with an unsupported-command message.

Mental wellness note:
- Enriched payloads now include `mentalWellness` with `stressScore`, `stressLevel`, `anxietyScore`, and `anxietyLevel`.
- Mental wellness fields are produced by the JS helper layer. Native auto-upload
  sends raw vitals and SDK-derived `healthStatus`.

---

## Event reference

| Event constant | Payload keys | Description |
|---|---|---|
| `BleEvents.DEVICE_FOUND` | `uuid`, `name`, `rssi` | A peripheral found during scan |
| `BleEvents.CONNECTED` | `connected: true` | Device connected and ready |
| `BleEvents.DISCONNECTED` | `connected: false`, `error?` | Device disconnected |
| `BleEvents.CONNECT_FAILED` | `error` | Connection attempt failed |
| `BleEvents.DATA` | `dataType`, `dataEnd`, `data`, `historyStatus?`, `requestId?` | Parsed device data |
| `BleEvents.COMMAND_STATUS` | `requestId`, `dataType`, `status` | Command queue, write and response stages |
| `BleEvents.HISTORY_STATUS` | `requestId`, `dataType`, `status`, `reason`, `records` | Page outcome or interruption |
| `BleEvents.SDK_DIAGNOSTIC` | `platform`, `reason`, `counters` | SDK reliability counters |
| `BleEvents.RAW_PACKET` | `uuid`, `receivedAt`, `rawHex` | Opt-in BLE notification capture for diagnostics |
| `BleEvents.BLE_STATE_CHANGED` | `state` | Bluetooth power state |

To retrieve device version and any model number reported by the firmware, call
`getDeviceVersion()` after connecting. Its response arrives as a regular
`BleEvents.DATA` event. When a model value is present in the native payload, the
JS bridge exposes it as the top-level string `payload.modelNumber`; the vendor
firmware must provide that value for it to be available.

History records expose `measurementDateRaw`, `measurementDateValid`, and
`measurementDateError`. The wrapper preserves the vendor date string and does
not guess a replacement year. Dates are flagged when they cannot be parsed as a
calendar date or when they are more than 24 hours after the packet receive
time. A flagged sleep date is reported as `healthStatus.lastSleepStart: null`;
the source record remains available in `data` for diagnosis. Do not use the
packet receive timestamp as a substitute measurement time.

For vendor diagnostics, call `setRawPacketLoggingEnabled(true)` and subscribe
to `BleEvents.RAW_PACKET`; each event contains the received notification bytes
as `rawHex`, plus its receipt time and device UUID. Turn capture off after
collecting the needed example. Raw bytes are not added to data packets or
native backend uploads. A notification may be a fragment or may not correspond
one-to-one to a parsed history record, so use vendor tooling to decode captures.

---

## `setTransformConfig` — value customisation

Because we cannot modify the vendor SDK binary, all value adjustments are
applied in the native bridge layer **before** the data reaches JavaScript.

| Key | Type | Default | Effect |
|---|---|---|---|
| `spo2Offset` | integer | 0 | Added to every SpO2 % reading |
| `heartRateOffset` | integer | 0 | Added to every heart-rate bpm |
| `temperatureOffset` | float | 0.0 | Added to every temperature value |
| `awakeDurationOffset` | integer | 0 | Minutes added to computed awake time |
| `totalSleepTimeOffset` | integer | 0 | Minutes added to total sleep time |
| `hrvOffset` | integer | 0 | Added to every HRV value |
| `stepsOffset` | integer | 0 | Added to step counts |

> Values are clamped to `0` so they never go negative.

---

## Available commands

| Method | Description |
|---|---|
| `startScan()` | Scan for V8 peripherals |
| `stopScan()` | Stop scanning |
| `connect(uuid)` | Connect to a peripheral UUID |
| `disconnect()` | Disconnect current device |
| `getDeviceTime()` | Read device clock |
| `getPersonalInfo()` | Read personal info (age, height, weight…) |
| `getBatteryLevel()` | Read battery % |
| `getDeviceVersion()` | Read firmware version |
| `setRawPacketLoggingEnabled(enabled)` | Opt in to `BleEvents.RAW_PACKET` for protocol diagnostics |
| `getStepGoal()` | Read daily step goal |
| `getSleepHistory(mode, date?)` | Fetch sleep records |
| `getSleepAndActivityHistory(mode, date?)` | Fetch combined sleep+activity |
| `getContinuousHRHistory(mode, date?)` | Fetch continuous heart rate log |
| `getSingleHRHistory(mode, date?)` | Fetch spot heart-rate log |
| `getAutomaticSpo2History(mode, date?)` | Fetch auto SpO2 log |
| `getManualSpo2History(mode, date?)` | Fetch manual SpO₂ on iOS. Android uses the legacy automatic SpO₂ alias. |
| `getTemperatureHistory(mode, date?)` | Fetch temperature log |
| `getHRVHistory(mode, date?)` | Fetch HRV log |
| `getPPIHistory(mode, date?)` | Fetch PPI log |
| `getTotalActivityData(mode, date?)` | Fetch total activity summary |
| `getDetailActivityData(mode, date?)` | Fetch detailed activity records |
| `setRealtimeData(enabled)` | Toggle real-time step/HR streaming |
| `ppgControl(mode, status?)` | Start / stop PPG measurement |
| `clearAllHistoryData()` | Erase all stored records on device |
| `getSdkVersion()` | Installed JS package version |
| `getSyncDiagnostics()`, `resetSyncDiagnostics()` | Read and reset native counters |
| `getDeviceCapabilities()` | Bundled SDK capabilities and the last observed firmware version |
| `getMonitoringConfiguration(sensor)` | Read one automatic monitoring configuration |
| `syncHistoryByType(type, options?)`, `syncAllHistory(options?)` | Opt into managed, read-only pagination |
| `cancelHistorySync()` | Cancel the active managed sync |
| `configureServer(config)` | Configure native HTTP defaults and callbacks |
| `startAutoUpload()` | Start native auto-upload of every received BLE packet |
| `stopAutoUpload()` | Stop native auto-upload |
| `uploadData(payload)` | Manually upload a payload through the native SDK bridge |

History synchronization uses mode `0` for the initial read and mode `2` for
continuation. Mode `0x99` is an explicit legacy erase operation.

See the [SDK data reliability guide](docs/SDK_DATA_RELIABILITY.md) for the
history contract, BandContext examples, and device verification checklist.

---

## Data type IDs (payload.dataType)

The `dataType` number in each `BleEvents.DATA` event maps to the
`DATATYPE_V8` enum defined in `BleSDK_Header_V8.h`.  Key values:

| Value | Meaning |
|---|---|
| 27 | `DetailSleepData_V8` — sleep history |
| 28 | `DynamicHR_V8` — continuous HR |
| 29 | `StaticHR_V8` — single HR |
| 41 | `HRVData_V8` |
| 45 | `AutomaticSpo2Data_V8` |
| 46 | `ManualSpo2Data_V8` |
| 48 | `TemperatureData_V8` |
| 81 | `DetailSleepAndActivityData_V8` |
| 24 | `RealTimeStep_V8` — live step/HR |
