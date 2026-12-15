import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createHistorySync, historyDate } from '../src/historySync.js';
import { buildSleepWindows } from '../src/healthInsights.js';

function fixture(android = true, managed = false) {
    const emitter = new EventEmitter();
    const requests = [];
    const cancelled = [];
    const sync = createHistorySync({
        android,
        native: {
            requestHistoryPage: (...args) => requests.push(args),
            cancelHistoryRequest: id => cancelled.push(id),
            ...(managed ? {
                requestManagedHistoryPage: (...args) => requests.push(args),
                releaseHistorySession: () => {},
            } : {}),
        },
        subscribe(event, listener) {
            emitter.on(event, listener);
            return { remove: () => emitter.off(event, listener) };
        },
    });
    const reply = (status, records = 0, reason, requestId = requests.at(-1)?.[3]) =>
        emitter.emit('BleHistoryStatus', { requestId, status, records, reason });
    return { ...sync, emitter, requests, cancelled, reply };
}

test('paginates only an explicitly managed read and sums records across pages', async () => {
    const band = fixture();
    const pending = band.syncHistoryByType(28);
    assert.deepEqual(band.requests[0].slice(0, 3), [28, 0, null]);
    band.reply('MORE_DATA', 50);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(band.requests[1][1], 2);
    band.reply('EMPTY');
    const { dataType, status, pages, records, overallStatus } = await pending;
    assert.deepEqual({ dataType, status, pages, records, overallStatus }, {
        dataType: 28, status: 'COMPLETED', pages: 2, records: 50, overallStatus: 'PENDING_UPLOAD',
    });
});

test('ignores a delayed result for a cancelled request', async () => {
    const band = fixture();
    const cancelled = band.syncHistoryByType(28);
    const firstId = band.requests[0][3];
    assert.equal(band.cancelHistorySync(), true);
    await assert.rejects(cancelled, { code: 'CANCELLED' });
    assert.deepEqual(band.cancelled, [firstId]);
    const next = band.syncHistoryByType(28);
    band.reply('COMPLETED', 99, undefined, firstId);
    band.reply('EMPTY');
    assert.equal((await next).status, 'EMPTY');
});

test('missing response times out and cancels its native request', async () => {
    const band = fixture();
    await assert.rejects(band.syncHistoryByType(41, { timeoutMs: 10 }), { code: 'CLIENT_TIMEOUT' });
    assert.deepEqual(band.cancelled, [band.requests[0][3]]);
    assert.equal(band.emitter.listenerCount('BleHistoryStatus'), 0);
});

test('unknown completion and page limit do not report success', async () => {
    const band = fixture();
    const unknown = band.syncHistoryByType(45);
    band.reply('UNKNOWN');
    await assert.rejects(unknown, { code: 'UNKNOWN_COMPLETION' });
    const limited = band.syncHistoryByType(45, { maxPages: 1 });
    band.reply('MORE_DATA');
    await assert.rejects(limited, { code: 'PAGE_LIMIT' });
    assert.equal(band.requests.length, 2);
});

for (const reason of ['PACKET_QUEUE_OVERFLOW', 'PARSER_FAILURE', 'WRITE_FAILED', 'HISTORY_TIMEOUT']) {
    test(`propagates ${reason} and stops pagination`, async () => {
        const band = fixture();
        const pending = band.syncHistoryByType(41);
        band.reply('FAILED', 0, reason);
        await assert.rejects(pending, { code: reason });
        assert.equal(band.requests.length, 1);
    });
}

test('rejects concurrent managed sessions and distinct manual SpO2 on Android', async () => {
    const band = fixture();
    await assert.rejects(band.syncHistoryByType(46), { code: 'UNSUPPORTED' });
    const pending = band.syncHistoryByType(45);
    await assert.rejects(band.syncAllHistory(), { code: 'SYNC_BUSY' });
    band.reply('COMPLETED', 1);
    await pending;
});

test('uses device-local command dates on Android and lossless ISO on iOS', () => {
    const previous = process.env.TZ;
    try {
        const instant = new Date('2024-03-01T00:30:00.123Z');
        process.env.TZ = 'America/Los_Angeles';
        assert.equal(historyDate(instant, true), '2024-02-29 16:30:00');
        process.env.TZ = 'Asia/Karachi';
        assert.equal(historyDate(instant, true), '2024-03-01 05:30:00');
        assert.equal(historyDate(instant, false), '2024-03-01T00:30:00.123Z');
    } finally {
        if (previous == null) delete process.env.TZ;
        else process.env.TZ = previous;
    }
});

test('sleep context honors date validity, zero stages and vendor unit lengths', () => {
    const stages = [2, 0, null, 1];
    const records = [
        { startTime_SleepData: '2024.02.29 23:59:00', arraySleepQuality: stages, sleepUnitLength: 2 },
        { date: '2024-02-30 00:00:00', arraySleepQuality: [2], sleepUnitLength: 1 },
        { date: '2024-03-01', measurementDateValid: false, arraySleepQuality: [2] },
    ];
    const windows = buildSleepWindows({ data: { arrayDetailSleepData: records } });
    assert.deepEqual(windows.map(window => window.durationMinutes), [2, 2]);
    assert.equal(windows[0].end.getDate(), 1);
    assert.deepEqual(records[0].arraySleepQuality, stages);
});

test('retries a pre-submission rejection at most the requested number of times', async () => {
    const band = fixture();
    const result = band.syncHistoryByType(25, { retries: 1 });
    band.reply('FAILED', 0, 'COMMAND_QUEUE_FULL');
    await new Promise(resolve => setTimeout(resolve, 275));
    assert.deepEqual(band.requests.map(request => request[1]), [0, 0]);
    band.reply('FAILED', 0, 'COMMAND_QUEUE_FULL');
    await assert.rejects(result, { code: 'COMMAND_QUEUE_FULL' });
});

const nextTick = () => new Promise(resolve => setImmediate(resolve));
const ppi = (date, values) => ({ date, arrayPPIData: values });

function packet(band, records, { end = false, owner = 'SDK', type = 82, key = 'arrayPPIData', ...overrides } = {}) {
    const requestId = band.requests.at(-1)[3];
    band.emitter.emit('BleData', {
        requestId, uuid: 'fixture-band', dataType: type, dataEnd: end, vendorDataEnd: end,
        historyStatus: end ? 'COMPLETED' : 'MORE_DATA', historyUploadOwner: owner,
        data: { [key]: records }, ...overrides,
    });
}

for (const android of [true, false]) {
    test(`correlates multi-packet pages, ACK events and terminal data on ${android ? 'Android' : 'iOS'}`, async () => {
        const band = fixture(android, true);
        const uploads = [];
        const diagnostic = [];
        const result = band.syncHistoryByType(82, {
            deviceId: 'fixture', upload: async payload => { uploads.push(payload); },
            onDiagnostic: value => diagnostic.push(value),
        });
        const firstId = band.requests[0][3];
        const date = '2026-12-15 08:00:00';
        packet(band, [ppi(date, [800])]);
        band.emitter.emit('BleCommandStatus', { requestId: firstId, status: 'WRITE_ACKNOWLEDGED' });
        packet(band, [ppi(date, [800]), ppi(date, [810])]);
        band.reply('MORE_DATA', 3);
        await nextTick();
        assert.deepEqual(band.requests.map(request => request[1]), [0, 2]);
        assert.equal(band.requests[1][2], null);
        packet(band, [ppi(date, [999])], { requestId: firstId });
        packet(band, [ppi(date, [820])], { end: true });
        band.reply('COMPLETED', 1);
        const report = await result;
        assert.equal(report.pages, 2);
        assert.equal(report.packets, 3);
        assert.equal(report.requests, 2);
        assert.equal(report.records, 4);
        assert.equal(report.uniqueRecords, 3);
        assert.equal(report.uploadAcknowledgements, 3);
        assert.equal(report.overallStatus, 'COMPLETED');
        assert.deepEqual(uploads.flatMap(payload => payload.data.arrayPPIData.map(row => row.arrayPPIData)), [[800], [810], [820]]);
        assert.equal(uploads.at(-1).dataEnd, true);
        assert.ok(diagnostic.some(event => event.event === 'HISTORY_WRITE_ACK'));
        assert.ok(diagnostic.every(event => !JSON.stringify(event).includes('arrayPPIData')));
    });
}

test('preserves an empty terminal after filtering by measurement date and advances only after acknowledgement', async () => {
    const band = fixture(true, true);
    const uploads = [];
    const checkpoints = new Map();
    const checkpointStore = { get: key => checkpoints.get(key), set: (key, value) => checkpoints.set(key, value) };
    let finish;
    const ack = new Promise(resolve => { finish = resolve; });
    const result = band.syncHistoryByType(82, {
        deviceId: 'fixture', startDate: new Date(2026, 11, 14), checkpointStore,
        upload: async payload => { uploads.push(payload); await ack; },
    });
    await nextTick();
    packet(band, [ppi('2026-12-01 08:00:00', [800]), ppi('2026-12-15 08:00:00', [801])]);
    packet(band, [], { end: true });
    band.reply('COMPLETED', 2);
    await nextTick();
    assert.equal(checkpoints.size, 0);
    assert.equal(uploads.length, 1);
    assert.deepEqual(uploads[0].data.arrayPPIData.map(row => row.arrayPPIData), [[801]]);
    finish();
    assert.equal((await result).uploadStatus, 'ACKNOWLEDGED');
    assert.equal(uploads.at(-1).dataEnd, true);
    assert.deepEqual(uploads.at(-1).data.arrayPPIData, []);
    assert.equal(checkpoints.size, 1);
    assert.equal(new Date(checkpoints.values().next().value).getDate(), 15);
});

test('reports failed upload with BLE complete and replays unacknowledged data without replaying acknowledged records', async () => {
    const band = fixture(true, true);
    const measurements = [];
    let offline = true;
    const options = {
        deviceId: 'fixture', upload: async payload => {
            const values = payload.data.arrayPPIData.flatMap(row => row.arrayPPIData);
            if (offline && values.includes(810)) throw new Error('backend unavailable');
            measurements.push(values);
        },
    };
    const replay = () => {
        const pending = band.syncHistoryByType(82, options);
        packet(band, [ppi('2026-12-15 08:00:00', [800])]);
        packet(band, [ppi('2026-12-15 08:00:00', [810])]);
        packet(band, [], { end: true });
        band.reply('COMPLETED', 2);
        return pending;
    };
    await assert.rejects(replay(), failure => {
        assert.equal(failure.code, 'UPLOAD_FAILED');
        assert.equal(failure.result.bleStatus, 'COMPLETED');
        assert.equal(failure.result.uploadStatus, 'UPLOAD_FAILED');
        assert.equal(failure.result.overallStatus, 'INCOMPLETE');
        return true;
    });
    offline = false;
    assert.equal((await replay()).overallStatus, 'COMPLETED');
    assert.deepEqual(measurements, [[800], [810], []]);
});

test('duplicate records in a progressing page are tolerated and a replayed page reports NO_PROGRESS', async () => {
    const band = fixture(true, true);
    const result = band.syncHistoryByType(82);
    const first = ppi('2026-12-15 08:00:00', [800]);
    const second = ppi('2026-12-15 08:00:00', [810]);
    packet(band, [first]);
    band.reply('MORE_DATA', 1);
    await nextTick();
    packet(band, [first, second]);
    band.reply('MORE_DATA', 2);
    await nextTick();
    packet(band, [second, first]);
    band.reply('MORE_DATA', 2);
    await assert.rejects(result, failure => {
        assert.equal(failure.code, 'NO_PROGRESS');
        assert.equal(failure.result.pages, 3);
        assert.equal(failure.result.uniqueRecords, 2);
        assert.equal(failure.result.overallStatus, 'INCOMPLETE');
        return true;
    });
});

test('rejects a malformed terminal and disconnects safely during a request', async () => {
    const band = fixture(true, true);
    const invalid = band.syncHistoryByType(82);
    packet(band, [], { historyStatus: 'UNKNOWN', historyRejectionReason: 'INVALID_TERMINAL_FRAME', vendorDataEnd: true });
    await assert.rejects(invalid, { code: 'INVALID_TERMINAL_FRAME' });
    const disconnected = band.syncHistoryByType(82);
    band.emitter.emit('BleDisconnected');
    await assert.rejects(disconnected, { code: 'DISCONNECTED' });
    assert.equal(band.emitter.listenerCount('BleDisconnected'), 0);
});

test('native auto-upload acknowledgements can arrive before the associated data event', async () => {
    const band = fixture(true, true);
    const pending = band.syncHistoryByType(82);
    const clientUploadId = band.requests[0][3] + ':1';
    band.emitter.emit('BleUploadStatus', { clientUploadId, stage: 'success' });
    packet(band, [], { end: true, owner: 'NATIVE', clientUploadId });
    band.reply('EMPTY');
    const result = await pending;
    assert.equal(result.status, 'EMPTY');
    assert.equal(result.overallStatus, 'COMPLETED');
    assert.equal(result.uploadAcknowledgements, 1);
});

test('uses a separate confirmed date for each history type', async () => {
    const band = fixture(true, true);
    const checkpoints = new Map();
    const options = {
        deviceId: 'fixture', upload: async () => {},
        checkpointStore: { get: key => checkpoints.get(key), set: (key, date) => checkpoints.set(key, date) },
    };
    const hrv = band.syncHistoryByType(41, options);
    await nextTick();
    packet(band, [{ date: '2026-12-15 08:00:00', hrv: 55 }], { type: 41, key: 'arrayHRVData', end: true });
    band.reply('COMPLETED', 1);
    await hrv;
    const ppiResult = band.syncHistoryByType(82, options);
    await nextTick();
    packet(band, [], { end: true });
    band.reply('EMPTY');
    assert.equal((await ppiResult).startDate, null);
    assert.equal(checkpoints.size, 1);
});

test('SDK-owned upload requires a matching terminal packet even if a status arrives', async () => {
    const band = fixture(true, true);
    const pending = band.syncHistoryByType(82, { deviceId: 'fixture', upload: async () => {} });
    band.reply('EMPTY');
    await assert.rejects(pending, { code: 'HISTORY_TERMINAL_MISSING' });
});

test('does not upload the terminal ahead of a delayed measurement acknowledgement', async () => {
    const band = fixture(true, true);
    const order = [];
    let acknowledge;
    const measurementAck = new Promise(resolve => { acknowledge = resolve; });
    const pending = band.syncHistoryByType(82, {
        deviceId: 'fixture',
        upload: async payload => {
            order.push(payload.dataEnd);
            if (!payload.dataEnd) await measurementAck;
        },
    });
    packet(band, [ppi('2026-12-15 08:00:00', [800])]);
    packet(band, [], { end: true });
    band.reply('COMPLETED', 1);
    await nextTick();
    assert.deepEqual(order, [false]);
    acknowledge();
    await pending;
    assert.deepEqual(order, [false, true]);
});

test('filters invalid and future HRV dates from normalized and raw upload data', async () => {
    const band = fixture(true, true);
    const uploads = [];
    const checkpoints = new Map();
    const checkpointStore = { get: key => checkpoints.get(key), set: (key, value) => checkpoints.set(key, value) };
    const pending = band.syncHistoryByType(41, {
        deviceId: 'fixture', checkpointStore, upload: async payload => { uploads.push(payload); },
    });
    await nextTick();
    const valid = { date: '2026-12-15 08:00:00', hrv: 55 };
    const invalid = { date: '2000.01.00 00:03:30', measurementDateValid: false };
    const future = { date: '2036.02.06 06:03:30', measurementDateValid: false, measurementDateError: 'FUTURE_MEASUREMENT_DATE' };
    const malformed = { date: '2026-02-30' };
    const rows = [invalid, valid, future, malformed, {date: '2036.02.06 06:03:30'}];
    packet(band, rows, {
        type: 41, key: 'arrayHRVData', Data: rows, rawVendorPayload: { dicData: rows },
        packetTimestampMs: Date.parse('2026-12-16T08:00:00Z'),
    });
    packet(band, [future], {
        type: 41, key: 'arrayHRVData', end: true,
        data: { arrayHRVData: [future], arrayHrvData: [future] },
    });
    band.reply('COMPLETED', 6);
    const report = await pending;
    assert.equal(report.invalidDateRecords, 5);
    assert.equal(report.uploadAcknowledgements, 2);
    assert.equal(checkpoints.size, 0);
    assert.deepEqual(uploads[0].data.arrayHRVData, [valid]);
    assert.deepEqual(uploads[0].Data, [valid]);
    assert.deepEqual(uploads[0].rawVendorPayload.dicData, [valid]);
    assert.equal(uploads[1].dataEnd, true);
    assert.deepEqual(uploads[1].data.arrayHRVData, []);
    assert.deepEqual(uploads[1].data.arrayHrvData, []);
});
