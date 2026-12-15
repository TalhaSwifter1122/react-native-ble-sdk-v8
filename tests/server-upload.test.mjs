import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import test from 'node:test';

const emitter = new EventEmitter();
const submissions = [];
globalThis.__v8UploadTestNative = {
    configureServerUpload() {},
    uploadDataWithConfig(payload, config) { submissions.push({ payload, config }); },
    uploadToEndpointWithConfig(endpoint, payload, config) { submissions.push({ endpoint, payload, config }); },
};
globalThis.__v8UploadTestEmitter = class {
    addListener(event, callback) {
        emitter.on(event, callback);
        return { remove: () => emitter.off(event, callback) };
    }
};
const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === 'react-native') {
            return {
                shortCircuit: true,
                url: 'data:text/javascript,' + encodeURIComponent(
                    'export const NativeModules = { RNBleSdkV8: globalThis.__v8UploadTestNative };' +
                    'export const NativeEventEmitter = globalThis.__v8UploadTestEmitter;'
                ),
            };
        }
        if (specifier === './healthInsights') return nextResolve('./healthInsights.js', context);
        return nextResolve(specifier, context);
    },
});
const { configureServer, uploadData, uploadToEndpoint } = await import('../src/serverUpload.js');
hooks.deregister();

test('snapshots upload configuration and preserves correlation across account switches', async () => {
    const events = [];
    configureServer({
        authToken: 'fixture-a', deviceId: 'device-a', enableSleepContext: false,
        onSuccess: (_, event) => events.push(event),
        onError: (_, __, event) => events.push(event),
    });
    const ids = { clientUploadId: 'upload-1', clientAttemptId: 'attempt-1', clientSyncId: 'sync-1' };
    await uploadData(ids);
    configureServer({ authToken: 'fixture-b', deviceId: 'device-b' });
    await uploadToEndpoint('/fixture', ids);
    await uploadData(ids, { authToken: 'fixture-a', deviceId: 'device-a' });
    assert.deepEqual(submissions.map(({ config }) => [config.authToken, config.deviceId]), [
        ['fixture-a', 'device-a'], ['fixture-b', 'device-b'], ['fixture-a', 'device-a'],
    ]);
    for (const submission of submissions) assert.deepEqual(submission.payload, ids);
    emitter.emit('BleUploadStatus', { ...ids, stage: 'error', attempt: 0, message: 'Native upload queue is full' });
    emitter.emit('BleUploadStatus', { ...ids, stage: 'success', attempt: 2, response: { status: 200 } });
    assert.deepEqual(events.map(event => event.clientAttemptId), ['attempt-1', 'attempt-1']);
});

test('synchronous bridge submission errors report the original IDs', async () => {
    const errors = [];
    configureServer({ onError: (_, __, event) => errors.push(event) });
    const native = globalThis.__v8UploadTestNative;
    const upload = native.uploadDataWithConfig;
    native.uploadDataWithConfig = () => { throw new Error('fixture bridge failure'); };
    try {
        await assert.rejects(uploadData({
            clientUploadId: 'outbox-1', clientAttemptId: 'try-1', clientSyncId: 'cycle-1',
        }), /fixture bridge failure/);
    } finally {
        native.uploadDataWithConfig = upload;
    }
    assert.deepEqual(errors[0], {
        stage: 'error', attempt: 0, retriesLeft: 0, message: 'Unable to submit native upload',
        clientUploadId: 'outbox-1', clientAttemptId: 'try-1', clientSyncId: 'cycle-1',
    });
});

test('manual listener skips a history packet that another upload route owns', async () => {
    const count = submissions.length;
    await uploadData({ dataType: 82, dataEnd: true, historyUploadOwner: 'NATIVE' });
    await uploadData({ dataType: 82, dataEnd: true, historyUploadOwner: 'SDK' });
    assert.equal(submissions.length, count);
});

test('SDK history submission waits for the matching acknowledgement and validates it', async () => {
    const { submitHistoryUpload } = await import('../src/serverUpload.js');
    const id = 'owned-history-fixture';
    const config = { deviceId: 'fixture', confirmAcknowledgement: event => event.response.body.committed };
    const pending = submitHistoryUpload({ clientUploadId: id, dataEnd: true, data: { arrayPPIData: [] } }, config);
    emitter.emit('BleUploadStatus', { clientUploadId: 'stale', stage: 'error' });
    emitter.emit('BleUploadStatus', { clientUploadId: id, stage: 'success', response: { body: { committed: true } } });
    assert.equal((await pending).clientUploadId, id);
    assert.equal(submissions.at(-1).config.retryCount, 1);
    const rejected = submitHistoryUpload({ clientUploadId: id, dataEnd: true }, config);
    emitter.emit('BleUploadStatus', { clientUploadId: id, stage: 'success', response: { body: { committed: false } } });
    await assert.rejects(rejected, /Backend acknowledgement was not confirmed/);
});
