# JCVital Band Sync and Backend Load Handoff

Audience: React Native and backend teams

## Problem

When several bands sync together, history uploads create a large backlog. In
the reported case, five bands were syncing and backend requests and downstream
computations were still queued after two hours. The integration needs bounded,
resumable sync that shares backend capacity fairly across devices.

## What the wrapper currently does

- History requests are explicit RN calls. Mode `0` starts at the latest
  position (up to 50 records); mode `2` requests the next page when
  `dataEnd: false`.
- History APIs accept a `startDate`, but the wrapper's docs say it must match a
  date stored on the band. Treat it as a vendor start hint, not a guaranteed
  inclusive date range. Filter records by their measurement date as well.
- Native auto-upload posts every received packet after `startAutoUpload()`.
  On iOS it also sends each event to JS; on Android it invokes the native
  uploader for every normalized packet. Auto-upload does not filter by date or
  history type.
- Android's uploader has four workers and a 1,024-item pending limit per app
  instance. When its pending limit is full, it reports an error and drops that
  upload. It is not a durable queue and does not wait for server acceptance
  before accepting more BLE packets.
- The supplied RN provider starts every history type on each connection, on
  fixed 1.5-second intervals, without waiting for the previous transfer to
  finish. It also duplicates auto-upload and battery/version calls in the
  connected handler.
- The Android BLE module supports one active band connection per SDK instance.
  Five simultaneous bands therefore means five app/device instances (or
  another connection layer), not five Android connections from one module.
- iOS exposes a clear-all-history command. Android currently reports that
  operation as unsupported. Do not build a cross-platform sync strategy around
  clearing device history.
- Android's JCV parser does not expose PPI `groupCount` or `currentIndex` in the
  supplied payload. Do not infer these from `serial_number` without JCV
  confirmation.

## Recommended operating model

### React Native: sync coordinator

1. Keep one coordinator per connected band, keyed by a stable device identity.
2. Disable native auto-upload while doing controlled history backfill. The
   current implementation otherwise sends all received packets directly to the
   server, including data outside the requested range.
3. Use a queue of history types and run one history request at a time per band.
   Do not use fixed timers to launch overlapping history requests.
4. For each type, request from the last safely committed checkpoint (or the
   desired initial date), process each `BleEvents.DATA` page, and request mode
   `2` only when that type's response has `dataEnd: false`. Mark the type
   complete only on `dataEnd: true`.
5. Filter records by their sensor measurement date before upload. Packet receive
   timestamps describe when the phone received a packet; they are not a
   substitute for each record's date.
6. Persist progress per `(device, dataType)`. Advance a checkpoint only after
   the backend acknowledges all records in that page. On disconnect or app
   restart, resume from the last committed point with a small overlap and rely
   on backend idempotency to absorb repeats.
7. Keep real-time data on a separate, lower-volume path. Do not turn on
   `startAutoUpload()` for a history-only sync, since it also enables the
   real-time stream.
8. Remove duplicate connection-handler calls. The pasted provider calls
   `startAutoUpload`, `getBatteryLevel`, `getDeviceVersion`, and
   `setRealtimeData(true)` twice.

### Backend: ingest and compute separately

1. Accept ingestion quickly: validate, persist raw/idempotent records, and
   enqueue computation. Avoid doing expensive metric calculations in the
   request path.
2. Use a stable idempotency key, ideally supplied or agreed across teams, such
   as `(deviceId, dataType, sensorRecordId)`. If the band has no stable record
   ID, define a canonical hash from device, type, sensor timestamp/date, and
   record contents. For PPI groups, include the full group identity and readings
   in the key; do not use unverified `groupCount` semantics.
3. Return an acknowledgement containing accepted record IDs/count and a sync
   cursor or page token. RN should checkpoint only acknowledged records.
4. Apply per-device fairness and global concurrency limits to computation.
   Give live data priority over historical backfill and expose queue depth and
   oldest-job age.
5. Support bulk ingestion (many records per request) so the client can reduce
   request overhead while the server controls processing rate.
6. Return retryable status for overload (for example, `429`/`503` with
   `Retry-After`). RN should use bounded exponential backoff with jitter and
   retain unacknowledged pages locally.

## Current-month sync

The device request can use the first day of the month as a start hint, but the
client/backend must still filter by each record's measurement date. The SDK
does not currently promise a bounded `[start, end)` range. To keep only current
month data, discard records outside the month before upload (or have the
backend enforce the same rule). When the month changes, compute bounds in the
band's intended local timezone and document that timezone consistently.

## Decisions needed before rollout

- Confirm with JCV the exact `startDate` behavior and required date format for
  every history type and platform.
- Agree on stable idempotency keys for each data type, including PPI and HRV.
- Decide whether RN will persist a durable upload outbox or whether a backend
  cursor/ack protocol will drive replay. The current native uploader is not a
  durable outbox.
- Agree on per-band and global ingestion/computation limits, retry policy, and
  priority for live data.
- Confirm whether five bands means five independent phones/app instances. One
  Android SDK instance currently supports one active band at a time.
- Validate the same-record iOS/Android PPI output with JCV. The present Android
  vendor payload lacks grouping metadata; `serial_number` is not verified as
  `groupCount` or `currentIndex`.

## Acceptance checks

- A sync can be interrupted and resumed without losing acknowledged records.
- Replaying a page creates no duplicate backend records or computations.
- A band cannot start a second history type until the current type completes or
  fails with an explicit recoverable state.
- Backend queue depth remains bounded with five concurrent band syncs, and each
  band makes measurable progress.
- Historical records outside the requested month are not ingested for that
  month-only job.
- Upload failures are visible and retried; the client never silently treats a
  dropped packet as synced.
