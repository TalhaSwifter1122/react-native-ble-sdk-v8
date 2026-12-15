const historyKeys = Object.freeze({
    25: 'arrayTotalActivityData', 26: 'arrayDetailActivityData', 27: 'arrayDetailSleepData',
    28: 'arrayContinuousHR', 29: 'arraySingleHR', 30: 'arrayActivityModeData', 41: 'arrayHRVData',
    45: 'arrayAutomaticSpo2Data', 46: 'arrayManualSpo2Data', 48: 'arrayTemperatureData',
    81: 'arrayDetailSleepAndActivityData', 82: 'arrayPPIData',
});
export const historyTypes = Object.freeze(Object.keys(historyKeys).map(Number));

export function historyDate(date, android) {
    if (!(date instanceof Date)) return null;
    const iso = date.toISOString();
    if (!android) return iso;
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const groupedHistory = new Set([26, 27, 28, 30, 81, 82]);

const receiptFields = new Set([
    'packetTimestamp', 'packetTimestampMs', 'receivedAt', 'receivedAtMs', 'collectedAt',
    'collectedAtMs', 'collectedAtLocal', 'sensorTimestamp', 'sensorTimestampMs', 'timestampMs',
    'measurementDateValid', 'measurementDateError',
]);

function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().filter(key => !receiptFields.has(key))
        .map(key => [key, canonical(value[key])]));
}

function measurementDate(record) {
    if (record.measurementDateValid === false) return null;
    const source = record.measurementDateRaw ?? record.date ?? record.Date ?? record.startTime_SleepData ??
        record.startTime ?? record.StartTime ?? record.startDate ?? record.measurementTime ?? record.timestamp ??
        record.time ?? record.Time;
    if (typeof source !== 'string') return null;
    const match = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,9}))?)?)?$/.exec(source.trim());
    if (!match) return null;
    const [, year, month, day, hour = 0, minute = 0, second = 0, fraction = ''] = match;
    const date = new Date(+year, month - 1, +day, +hour, +minute, +second, +fraction.padEnd(3, '0').slice(0, 3));
    return date.getFullYear() === +year && date.getMonth() === month - 1 && date.getDate() === +day &&
        date.getHours() === +hour && date.getMinutes() === +minute && date.getSeconds() === +second ? date : null;
}

function filteredPacket(packet, key, records, indexes) {
    const data = { ...packet.data, [key]: records };
    const payload = { ...packet, data };
    // The existing upload body exposes both normalized and vendor fields.
    // Keep their record lists aligned when selecting a subset.
    const aliases = {
        30: ['arrayActivityMode'],
        41: ['arrayHrvData'],
        48: ['arrayAxillaryTemperatureData', 'arrayemperatureData'],
    };
    for (const alias of aliases[packet.dataType] ?? []) {
        if (Array.isArray(data[alias])) data[alias] = indexes.map(index => data[alias][index]);
    }
    if (!records.length && packet.dataType === 82) delete data.dicPPIData;
    for (const name of ['Data', 'dicData']) {
        if (Array.isArray(payload[name])) payload[name] = indexes.map(index => payload[name][index]);
    }
    if (packet.rawVendorPayload) {
        payload.rawVendorPayload = { ...packet.rawVendorPayload };
        for (const name of ['Data', 'dicData']) {
            const raw = packet.rawVendorPayload[name];
            if (Array.isArray(raw)) payload.rawVendorPayload[name] = indexes.map(index => raw[index]);
        }
    }
    return payload;
}

export function createHistorySync({ subscribe, native, android, submitUpload, snapshotUploadConfig }) {
    let session;
    let sequence = 0;
    const acknowledged = new Map();

    function error(code, dataType) {
        return Object.assign(new Error(`BLE history request failed (${code})`), { code, dataType });
    }

    function notify(callback, value) {
        try { callback?.(value); } catch { /* Observers must not interrupt synchronization. */ }
    }

    function trace(options, report, event, fields = {}) {
        notify(options.onDiagnostic, {
            event, sessionId: report.sessionId, deviceId: report.deviceId, dataType: report.dataType,
            page: report.pages + 1, elapsedMs: Date.now() - report.startedAt, ...fields,
        });
    }

    function requestPage(current, report, options, accept, mode, date, timeoutMs) {
        return new Promise((resolve, reject) => {
            const { dataType, sessionId } = report;
            const requestId = `history-${sessionId}-${++sequence}`;
            let timer;
            let settled = false;
            const settle = (result, failure) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                for (const subscription of subscriptions) subscription.remove();
                current.cancelPage = null;
                if (failure) reject(failure);
                else resolve(result);
            };
            const abort = code => {
                if (settled) return;
                settle(null, error(code, dataType));
                try { native.cancelHistoryRequest(requestId); } catch { /* Bridge is unavailable. */ }
            };
            const subscriptions = [
                subscribe('BleHistoryStatus', value => {
                    if (value?.requestId !== requestId || settled) return;
                    trace(options, report, 'HISTORY_PAGE_STATUS', {
                        requestId, status: value.status, records: value.records, packets: value.packets, reason: value.reason,
                    });
                    if (value.status === 'FAILED') settle(null, error(value.reason || 'FAILED', dataType));
                    else settle(value);
                }),
                subscribe('BleDisconnected', () => abort('DISCONNECTED')),
                subscribe('BleData', packet => {
                    if (packet?.requestId !== requestId || settled) return;
                    trace(options, report, 'HISTORY_PACKET_RECEIVED', { requestId, mode });
                    trace(options, report, 'HISTORY_VENDOR_DATA_END', { requestId, dataEnd: packet.vendorDataEnd });
                    trace(options, report, 'HISTORY_NORMALIZED_DATA_END', { requestId, dataEnd: packet.dataEnd });
                    if (packet.historyRejectionReason) {
                        trace(options, report, 'HISTORY_TERMINAL_REJECTED', {
                            requestId, reason: packet.historyRejectionReason,
                        });
                    }
                    try { accept(packet); } catch (failure) { abort(failure.code || 'PACKET_DELIVERY_FAILED'); }
                }),
                subscribe('BleCommandStatus', command => {
                    if (command?.requestId !== requestId || settled) return;
                    if (command.status === 'WRITE_SUBMITTED') {
                        report.submittedRequests++;
                        trace(options, report, 'HISTORY_COMMAND_SENT', { requestId, mode });
                    }
                    if (command.status === 'WRITE_ACKNOWLEDGED' || command.status === 'WRITE_CALLBACK') {
                        trace(options, report, 'HISTORY_WRITE_ACK', { requestId, mode, status: command.status });
                    }
                }),
            ];
            current.cancelPage = () => abort('CANCELLED');
            timer = setTimeout(() => abort('CLIENT_TIMEOUT'), timeoutMs);
            report.requests++;
            try {
                if (native.requestManagedHistoryPage) {
                    native.requestManagedHistoryPage(dataType, mode, date, requestId, sessionId, timeoutMs, Boolean(options.upload));
                } else {
                    native.requestHistoryPage(dataType, mode, date, requestId);
                }
            } catch {
                settle(null, error('BRIDGE_FAILURE', dataType));
            }
        });
    }

    async function readPage(current, report, options, accept, mode, date, timeoutMs, retries) {
        for (let attempt = 0; ; attempt++) {
            if (current.cancelled) throw error('CANCELLED', report.dataType);
            if (current.disconnected) throw error('DISCONNECTED', report.dataType);
            try {
                return await requestPage(current, report, options, accept, mode, date, timeoutMs);
            } catch (failure) {
                // Rejected before submission. A submitted continuation is never automatically replayed.
                if (failure.code !== 'COMMAND_QUEUE_FULL' || attempt >= retries) throw failure;
                native.recordHistoryRetry?.();
                await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
            }
        }
    }

    async function read(current, dataType, options) {
        const report = {
            deviceId: options.deviceId ?? null, bandId: options.bandId ?? null, dataType, sessionId: current.id,
            startDate: null, startedAt: Date.now(), pages: 0, requests: 0, submittedRequests: 0, packets: 0, records: 0,
            uniqueRecords: 0, invalidDateRecords: 0, uploadAcknowledgements: 0, bleStatus: 'STARTED', uploadStatus: 'EXTERNAL',
            overallStatus: 'STARTED', errorCode: null, reason: null,
        };
        const key = historyKeys[dataType];
        const seen = new Set();
        const pageFingerprints = new Set();
        let pageRecords = [];
        let previousUniqueCount = 0;
        let noProgress = 0;
        let packetsSeen = 0;
        let uploadFailed = false;
        let externalPackets = 0;
        let nativeUploadCount = 0;
        let pendingUploads = Promise.resolve();
        let queueTerminalUpload;
        let latestMeasurement = null;
        let cutoff;
        let checkpointKey;
        let checkpoint;
        let startDate;
        let unverifiedDates = false;
        let nativeSubscription;
        const nativeAcks = new Map();
        const nativeIds = new Set();
        let finishNativeUploads;
        let nativeUploadTimer;

        function diagnostic(event, fields) { trace(options, report, event, fields); }
        function progress() { notify(options.onProgress, { ...report }); }
        function device(packet) {
            if (packet.uuid && options.bandId && packet.uuid !== options.bandId) throw error('DEVICE_CHANGED', dataType);
            if (packet.uuid && current.uuid && packet.uuid !== current.uuid) throw error('DEVICE_CHANGED', dataType);
            if (packet.uuid) current.uuid = packet.uuid;
            report.deviceId ??= current.uuid ?? null;
            report.bandId = current.uuid ?? options.bandId ?? null;
        }

        function collect(packet) {
            if (packet.dataType !== dataType) throw error('UNEXPECTED_HISTORY_TYPE', dataType);
            device(packet);
            packetsSeen++;
            report.packets++;
            const records = packet.data?.[key];
            if (packet.historyStatus === 'UNKNOWN') {
                throw error(packet.historyRejectionReason || 'UNKNOWN_COMPLETION', dataType);
            }
            if (!Array.isArray(records)) throw error('INVALID_HISTORY_RECORDS', dataType);
            report.records += records.length;
            const uploadId = packet.clientUploadId;
            if (packet.historyUploadOwner === 'NATIVE' && uploadId) {
                nativeIds.add(uploadId);
                nativeUploadCount++;
            } else if (!options.upload) {
                externalPackets++;
            }
            const selected = [];
            const indexes = [];
            const identities = [];
            records.forEach((record, index) => {
                if (!record || typeof record !== 'object' || Array.isArray(record)) throw error('INVALID_HISTORY_RECORDS', dataType);
                const parsedDate = measurementDate(record);
                const receivedAt = packet.receivedAtMs ?? packet.packetTimestampMs;
                const future = parsedDate && Number.isFinite(receivedAt) && +parsedDate > receivedAt + 86400000;
                const measuredAt = future ? null : parsedDate;
                if (!measuredAt) {
                    unverifiedDates = true;
                    report.invalidDateRecords++;
                }
                const recordId = measuredAt ? JSON.stringify([checkpointKey, measuredAt.toISOString(), canonical(record)]) : null;
                pageRecords.push(recordId ?? JSON.stringify(canonical(record)));
                const duplicate = recordId && seen.has(recordId);
                if (!duplicate) report.uniqueRecords++;
                if (recordId) seen.add(recordId);
                if (measuredAt && (!latestMeasurement || measuredAt > latestMeasurement)) latestMeasurement = measuredAt;
                if (!measuredAt) {
                    if (options.upload) {
                        diagnostic('HISTORY_RECORD_FILTERED', {
                            requestId: packet.requestId,
                            reason: future ? 'FUTURE_MEASUREMENT_DATE' : record.measurementDateError || 'INVALID_MEASUREMENT_DATE',
                        });
                    }
                    return;
                }
                if (cutoff && measuredAt < cutoff) {
                    diagnostic('HISTORY_RECORD_FILTERED', { requestId: packet.requestId });
                    return;
                }
                if (duplicate) {
                    diagnostic('HISTORY_DUPLICATE', { requestId: packet.requestId });
                    return;
                }
                selected.push(record);
                indexes.push(index);
                identities.push(recordId);
            });
            if (!options.upload || (!selected.length && !packet.dataEnd)) return;
            if (packet.historyUploadOwner !== 'SDK') throw error('UPLOAD_OWNERSHIP_UNAVAILABLE', dataType);
            const clientUploadId = packet.requestId + ':' + packetsSeen;
            const queue = () => queueUpload(packet, clientUploadId, selected, indexes, identities);
            if (packet.dataEnd) queueTerminalUpload = queue;
            else queue();
        }

        function queueUpload(packet, clientUploadId, selected, indexes, identities) {
            diagnostic('UPLOAD_QUEUED', { requestId: packet.requestId, records: selected.length });
            pendingUploads = pendingUploads.then(async () => {
                // Completion follows measurement acknowledgement on the SDK-owned route.
                if (packet.dataEnd && uploadFailed) return;
                const durable = options.checkpointStore;
                const remaining = [];
                for (let index = 0; index < selected.length; index++) {
                    const identity = identities[index];
                    if (identity && (acknowledged.has(identity) || await durable?.hasAcknowledgedRecord?.(identity))) {
                        diagnostic('HISTORY_DUPLICATE', { requestId: packet.requestId });
                    } else {
                        remaining.push(index);
                    }
                }
                if (!remaining.length && !packet.dataEnd) return;
                const payload = {
                    ...filteredPacket(packet, key, remaining.map(index => selected[index]), remaining.map(index => indexes[index])),
                    clientUploadId, clientSyncId: report.sessionId,
                };
                delete payload.historyUploadOwner;
                diagnostic('UPLOAD_STARTED', { requestId: packet.requestId });
                const delivery = typeof options.upload === 'function'
                    ? options.upload(payload)
                    : submitUpload(payload, { ...options.upload, deviceId: options.deviceId });
                let timer;
                try {
                    await Promise.race([delivery, new Promise((_, reject) => {
                        timer = setTimeout(() => reject(error('UPLOAD_TIMEOUT', dataType)), options.uploadTimeoutMs ?? 180000);
                    })]);
                } finally {
                    clearTimeout(timer);
                }
                report.uploadAcknowledgements++;
                for (const index of remaining) {
                    const identity = identities[index];
                    if (!identity) continue;
                    await durable?.acknowledgeRecord?.(identity);
                    acknowledged.set(identity, true);
                    if (acknowledged.size > 10000) acknowledged.delete(acknowledged.keys().next().value);
                }
                diagnostic('UPLOAD_SUCCESS', { requestId: packet.requestId, records: remaining.length });
                progress();
            }).catch(() => {
                uploadFailed = true;
                report.uploadStatus = 'UPLOAD_FAILED';
                diagnostic('UPLOAD_FAILED', { requestId: packet.requestId });
                progress();
            });
        }

        let failure;
        try {
            if (!historyTypes.includes(dataType) || (android && dataType === 46)) throw error('UNSUPPORTED', dataType);
            const maxPages = options.maxPages ?? 25;
            const timeoutMs = options.timeoutMs ?? 20000;
            const retries = options.retries ?? 0;
            const uploadTimeoutMs = options.uploadTimeoutMs ?? 180000;
            if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100 ||
                !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
                !Number.isInteger(retries) || retries < 0 || retries > 2 ||
                !Number.isFinite(uploadTimeoutMs) || uploadTimeoutMs < 1 || uploadTimeoutMs > 600000 ||
                (options.startDate != null && (!(options.startDate instanceof Date) || !Number.isFinite(+options.startDate)))) {
                throw error('INVALID_OPTIONS', dataType);
            }
            if (options.upload && (!native.requestManagedHistoryPage ||
                (!submitUpload && typeof options.upload !== 'function') || !options.deviceId)) {
                throw error('UPLOAD_CONFIGURATION_REQUIRED', dataType);
            }
            if (options.checkpointStore && (!options.deviceId || !options.upload)) {
                throw error('CHECKPOINT_CONFIGURATION_REQUIRED', dataType);
            }
            checkpointKey = JSON.stringify([
                options.checkpointScope ?? options.upload?.baseUrl ?? null, options.deviceId ?? null, options.bandId ?? null, dataType,
            ]);
            if (options.checkpointStore) checkpoint = await options.checkpointStore.get(checkpointKey);
            startDate = options.startDate ?? (checkpoint ? new Date(checkpoint) : null);
            if (startDate && !Number.isFinite(+startDate)) throw error('INVALID_CHECKPOINT', dataType);
            report.startDate = startDate?.toISOString() ?? null;
            cutoff = startDate && new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
            if (cutoff && groupedHistory.has(dataType)) cutoff.setDate(cutoff.getDate() - 1);
            report.uploadStatus = options.upload ? 'PENDING' : 'EXTERNAL';
            if (!options.upload) {
                nativeSubscription = subscribe('BleUploadStatus', event => {
                    if (typeof event?.clientUploadId !== 'string' ||
                        !event.clientUploadId.startsWith(`history-${report.sessionId}-`)) return;
                    if (event.stage === 'success' || event.stage === 'error') {
                        nativeAcks.set(event.clientUploadId, event.stage);
                        finishNativeUploads?.();
                    }
                });
            }
            diagnostic('HISTORY_START');
            progress();
            // Start from the vendor's latest position. A firmware date seek is
            // exact-match and its cursor direction varies with firmware.
            // Filter the inclusive measurement day locally on SDK-owned uploads.
            for (let page = 1; page <= maxPages; page++) {
                packetsSeen = 0;
                pageRecords = [];
                const mode = page === 1 ? 0 : 2;
                if (mode === 2) diagnostic('HISTORY_CONTINUE', { mode });
                const date = mode === 0 && !options.upload ? historyDate(startDate, android) : null;
                const result = await readPage(current, report, options, collect, mode, date, timeoutMs, retries);
                device(result);
                if (current.cancelled) throw error('CANCELLED', dataType);
                if (packetsSeen === 0) report.records += result.records || 0;
                report.packets += Math.max(0, (result.packets || 0) - packetsSeen);
                if (result.status === 'COMPLETED' || result.status === 'EMPTY') {
                    report.pages++;
                    if (options.upload && !queueTerminalUpload) throw error('HISTORY_TERMINAL_MISSING', dataType);
                    report.bleStatus = report.records ? 'COMPLETED' : result.status;
                    queueTerminalUpload?.();
                    break;
                }
                if (result.status !== 'MORE_DATA') throw error('UNKNOWN_COMPLETION', dataType);
                report.pages++;
                diagnostic('HISTORY_IDLE_TIMER', { status: result.status });
                if (pageRecords.length) {
                    const fingerprint = JSON.stringify(pageRecords.slice().sort());
                    noProgress = report.uniqueRecords === previousUniqueCount ? noProgress + 1 : 0;
                    if (pageFingerprints.has(fingerprint) || noProgress >= 2) throw error('NO_PROGRESS', dataType);
                    pageFingerprints.add(fingerprint);
                    previousUniqueCount = report.uniqueRecords;
                }
                if (page === maxPages) throw error('PAGE_LIMIT', dataType);
                progress();
            }
        } catch (cause) {
            failure = cause;
            report.bleStatus = ['CLIENT_TIMEOUT', 'HISTORY_TIMEOUT', 'WRITE_TIMEOUT'].includes(cause.code)
                ? 'TIMEOUT' : cause.code || 'FAILED';
            report.errorCode = cause.code || 'FAILED';
            report.reason = cause.message;
        } finally {
            try { native.releaseHistorySession?.(report.sessionId); } catch { /* Bridge was torn down. */ }
        }

        await pendingUploads;
        if (nativeUploadCount) {
            await new Promise(resolve => {
                finishNativeUploads = () => {
                    if ([...nativeIds].every(id => nativeAcks.has(id))) resolve();
                };
                nativeUploadTimer = setTimeout(resolve, options.uploadTimeoutMs ?? 180000);
                finishNativeUploads();
            });
            report.uploadAcknowledgements = [...nativeIds].filter(id => nativeAcks.get(id) === 'success').length;
            uploadFailed = report.uploadAcknowledgements !== nativeUploadCount;
        }
        clearTimeout(nativeUploadTimer);
        nativeSubscription?.remove();
        if (uploadFailed) report.uploadStatus = 'UPLOAD_FAILED';
        else if (options.upload || (nativeUploadCount && !externalPackets)) report.uploadStatus = 'ACKNOWLEDGED';

        if (!failure && current.cancelled) failure = error('CANCELLED', dataType);
        if (!failure && uploadFailed) failure = error('UPLOAD_FAILED', dataType);
        if (!failure && report.uploadStatus === 'ACKNOWLEDGED') {
            try {
                // Store only after every required upload has acknowledged. An
                // inclusive replay day covers cumulative updates and overlapping windows.
                if (options.checkpointStore && !unverifiedDates && latestMeasurement && latestMeasurement > (startDate ?? 0) &&
                    (!checkpoint || (latestMeasurement > new Date(checkpoint) && startDate <= new Date(checkpoint)))) {
                    await options.checkpointStore.set(checkpointKey, latestMeasurement.toISOString());
                }
                report.overallStatus = 'COMPLETED';
            } catch {
                failure = error('CHECKPOINT_WRITE_FAILED', dataType);
            }
        }
        if (failure) {
            report.errorCode = failure.code || 'FAILED';
            report.reason = failure.message;
            report.overallStatus = report.errorCode === 'CANCELLED' ? 'CANCELLED' : 'INCOMPLETE';
            diagnostic(`HISTORY_${report.bleStatus}`, { reason: report.errorCode });
            diagnostic('HISTORY_INCOMPLETE', { reason: report.errorCode });
        } else {
            report.overallStatus = report.uploadStatus === 'EXTERNAL' ? 'PENDING_UPLOAD' : report.overallStatus;
            diagnostic(report.bleStatus === 'EMPTY' ? 'HISTORY_EMPTY' : 'HISTORY_COMPLETE');
        }
        diagnostic('SYNC_SESSION_FINISHED', { status: report.overallStatus, reason: report.errorCode });
        const result = { ...report, status: report.bleStatus };
        notify(options.onProgress, result);
        if (failure) throw Object.assign(error(report.errorCode, dataType), { result });
        return result;
    }

    async function run(types, options) {
        if (session) throw error('SYNC_BUSY');
        if (typeof native.requestHistoryPage !== 'function' || typeof native.cancelHistoryRequest !== 'function') {
            throw error('NATIVE_UPDATE_REQUIRED');
        }
        options = {
            ...options,
            upload: options.upload && typeof options.upload === 'object'
                ? (snapshotUploadConfig?.(options.upload) ?? { ...options.upload }) : options.upload,
        };
        const current = { id: `${Date.now()}-${++sequence}`, cancelled: false, cancelPage: null };
        session = current;
        const disconnected = subscribe('BleDisconnected', () => { current.disconnected = true; });
        try {
            const results = [];
            for (const type of types) results.push(await read(current, type, options));
            return results;
        } finally {
            disconnected.remove();
            session = null;
        }
    }

    return {
        async syncHistoryByType(type, options = {}) {
            const [result] = await run([type], options);
            return result;
        },
        syncAllHistory(options = {}) {
            return run(historyTypes.filter(type => !android || type !== 46), options);
        },
        cancelHistorySync() {
            if (!session || session.cancelled) return false;
            session.cancelled = true;
            session.cancelPage?.();
            return true;
        },
    };
}
