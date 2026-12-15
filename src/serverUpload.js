/**
 * serverUpload.js
 *
 * Native-driven server upload control.
 *
 * The iOS and Android native SDK bridges own HTTP requests.
 */

import { NativeEventEmitter, NativeModules } from 'react-native';
import {
    enrichBlePayloadWithSleepContext,
    resetSleepContextState,
} from './healthInsights';

const UPLOAD_STATUS_EVENT = 'BleUploadStatus';

let _serverConfig = {
    baseUrl: 'http://167.172.132.179:5000',
    authToken: 'Bearer YOUR_TOKEN',
    deviceId: 'test-device-001',
    timeoutMs: 30000,
    retryCount: 0,
    endpoint: '/JC_band_data_dump',
    enableSleepContext: true,
};

let _onUploadSuccess = null;
let _onUploadError = null;
let _onUploadRequest = null;
let _uploadStatusSubscription = null;

function _nativeModule() {
    return NativeModules?.RNBleSdkV8;
}

function _ensureNativeSupport() {
    const native = _nativeModule();

    if (!native) {
        throw new Error('[BleSDK] RNBleSdkV8 native module is not linked');
    }

    return native;
}

function _handleUploadStatus(event) {
    const stage = event?.stage;
    const requestBody = event?.request?.body || null;
    if (stage === 'request') _onUploadRequest?.(event);
    if (stage === 'success') _onUploadSuccess?.(requestBody, event);
    if (stage === 'error') {
        const message = event?.message || event?.error || 'Upload failed';
        if (_onUploadError) _onUploadError(new Error(message), requestBody, event);
        else console.warn('[BleSDK] Upload failed:', message, '| dataType:', requestBody?.dataType);
    }
}

function _reportSubmissionError(payload) {
    const event = { stage: 'error', attempt: 0, retriesLeft: 0, message: 'Unable to submit native upload' };
    for (const key of ['clientUploadId', 'clientAttemptId', 'clientSyncId']) {
        const value = payload?.[key];
        if (typeof value === 'string' || typeof value === 'number') event[key] = value;
    }
    _handleUploadStatus(event);
}

function _ensureUploadStatusListener() {
    if (_uploadStatusSubscription) return;

    const native = _nativeModule();
    if (!native) return;

    const emitter = new NativeEventEmitter(native);

    _uploadStatusSubscription = emitter.addListener(UPLOAD_STATUS_EVENT, _handleUploadStatus);
}

function _toNativeConfig(config) {
    return {
        baseUrl: config.baseUrl,
        authToken: config.authToken,
        deviceId: config.deviceId,
        endpoint: config.endpoint,
        timeoutMs: config.timeoutMs,
        retryCount: config.retryCount,
    };
}

export function configureServer(config = {}) {
    const previous = _serverConfig;
    _serverConfig = { ...previous, ...config };
    if (previous.deviceId !== _serverConfig.deviceId || previous.authToken !== _serverConfig.authToken) {
        resetSleepContextState();
    }
    _onUploadRequest = config.onRequest || _onUploadRequest;
    _onUploadSuccess = config.onSuccess || _onUploadSuccess;
    _onUploadError = config.onError || _onUploadError;

    const native = _ensureNativeSupport();
    _ensureUploadStatusListener();

    native.configureServerUpload?.(_toNativeConfig(_serverConfig));
}

export function startAutoUpload(options = {}) {
    if (!_serverConfig.baseUrl) {
        throw new Error('[BleSDK] Call configureServer() before startAutoUpload()');
    }

    if (typeof options.enableSleepContext === 'boolean') {
        _serverConfig.enableSleepContext = options.enableSleepContext;
    }

    const native = _ensureNativeSupport();
    _ensureUploadStatusListener();

    // Ensure native side has the latest config before enabling auto-upload.
    native.configureServerUpload?.(_toNativeConfig(_serverConfig));

    // Keep existing behavior: ask wearable to stream realtime data while uploading.
    try {
        native.setRealtimeData?.(1);
    } catch (err) {
        console.warn('[BleSDK] Unable to enable realtime data stream:', err?.message || err);
    }

    native.startNativeAutoUpload?.({ enableSleepContext: _serverConfig.enableSleepContext });
}

export function stopAutoUpload() {
    const native = _nativeModule();
    native?.stopNativeAutoUpload?.();
}

export function setAutoUploadSleepContextEnabled(enabled) {
    _serverConfig.enableSleepContext = !!enabled;
}

export function resetAutoUploadSleepContext() {
    resetSleepContextState();
}

// The caller owns persistence and replay. Optional config belongs to this submission only.
export async function uploadData(blePayload, config = {}) {
    if (blePayload?.historyUploadOwner === 'SDK' || blePayload?.historyUploadOwner === 'NATIVE') return;
    const native = _ensureNativeSupport();
    _ensureUploadStatusListener();

    const snapshot = { ..._serverConfig, ...config };
    try {
        const useLiveContext = snapshot.deviceId === _serverConfig.deviceId && snapshot.authToken === _serverConfig.authToken;
        const payload = snapshot.enableSleepContext && useLiveContext
            ? enrichBlePayloadWithSleepContext(blePayload)
            : blePayload;
        const nativeConfig = _toNativeConfig(snapshot);
        if (native.uploadDataWithConfig) {
            native.uploadDataWithConfig(payload || {}, nativeConfig);
        } else {
            native.configureServerUpload?.(nativeConfig);
            try {
                if (!native.uploadDataNative) throw new Error('Native upload unavailable');
                native.uploadDataNative(payload || {});
            } finally {
                native.configureServerUpload?.(_toNativeConfig(_serverConfig));
            }
        }
    } catch (error) {
        _reportSubmissionError(blePayload);
        throw error;
    }
}

export function snapshotHistoryUploadConfig(config) {
    return { ..._serverConfig, retryCount: 1, ...config };
}

// Submit one SDK-owned history packet and wait for the native transport's
// final acknowledgement. The native uploader retries the same body and ID.
export function submitHistoryUpload(payload, config = {}) {
    const native = _ensureNativeSupport();
    const snapshot = snapshotHistoryUploadConfig(config);
    const emitter = new NativeEventEmitter(native);
    return new Promise((resolve, reject) => {
        let timer;
        const finish = (failure, event) => {
            clearTimeout(timer);
            subscription.remove();
            if (failure) reject(failure);
            else resolve(event);
        };
        const subscription = emitter.addListener(UPLOAD_STATUS_EVENT, event => {
            if (event?.clientUploadId !== payload.clientUploadId) return;
            if (event.stage === 'error') finish(new Error(event.message || 'Native upload failed'));
            if (event.stage === 'success') finish(null, event);
        });
        const timeout = Math.min(120000, Math.max(1000, Number(snapshot.timeoutMs) || 30000));
        const attempts = 1 + Math.min(3, Math.max(0, Number(snapshot.retryCount) || 0));
        timer = setTimeout(() => finish(new Error('Native upload acknowledgement timed out')), timeout * attempts + 15000);
        try {
            native.uploadDataWithConfig(payload, _toNativeConfig(snapshot));
        } catch (failure) {
            finish(failure);
        }
    }).then(async event => {
        if (config.confirmAcknowledgement && !(await config.confirmAcknowledgement(event))) {
            throw new Error('Backend acknowledgement was not confirmed');
        }
        return event;
    });
}

export async function uploadToEndpoint(endpoint, data, config = {}) {
    const native = _ensureNativeSupport();
    _ensureUploadStatusListener();

    const snapshot = _toNativeConfig({ ..._serverConfig, ...config });
    try {
        if (native.uploadToEndpointWithConfig) {
            native.uploadToEndpointWithConfig(endpoint, data || {}, snapshot);
        } else {
            native.configureServerUpload?.(snapshot);
            try {
                if (!native.uploadToEndpointNative) throw new Error('Native upload unavailable');
                native.uploadToEndpointNative(endpoint, data || {});
            } finally {
                native.configureServerUpload?.(_toNativeConfig(_serverConfig));
            }
        }
    } catch (error) {
        _reportSubmissionError(data);
        throw error;
    }
}
