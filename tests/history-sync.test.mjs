import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createHistorySync, historyDate } from '../src/historySync.js';
import { buildSleepWindows } from '../src/healthInsights.js';

function fixture(android = true) {
    const emitter = new EventEmitter();
    const requests = [];
    const cancelled = [];
    const sync = createHistorySync({
        android,
        native: {
            requestHistoryPage: (...args) => requests.push(args),
            cancelHistoryRequest: id => cancelled.push(id),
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
    assert.deepEqual(await pending, { dataType: 28, status: 'COMPLETED', pages: 2, records: 50 });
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
