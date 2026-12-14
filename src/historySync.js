export const historyTypes = Object.freeze([25, 26, 27, 28, 29, 30, 41, 45, 46, 48, 81, 82]);

export function historyDate(date, android) {
    if (!(date instanceof Date)) return null;
    const iso = date.toISOString();
    if (!android) return iso;
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function createHistorySync({ subscribe, native, android }) {
    let session;
    let sequence = 0;

    function error(code, dataType) {
        return Object.assign(new Error(`BLE history request failed (${code})`), { code, dataType });
    }

    function requestPage(current, dataType, mode, date, timeoutMs) {
        return new Promise((resolve, reject) => {
            const requestId = `history-${Date.now()}-${++sequence}`;
            let timer;
            const settle = (result, failure) => {
                clearTimeout(timer);
                status.remove();
                disconnected.remove();
                current.cancelPage = null;
                if (failure) reject(failure);
                else resolve(result);
            };
            const abort = code => {
                settle(null, error(code, dataType));
                try { native.cancelHistoryRequest(requestId); } catch { /* Bridge is unavailable. */ }
            };
            const status = subscribe('BleHistoryStatus', value => {
                if (value?.requestId !== requestId) return;
                if (value.status === 'FAILED') settle(null, error(value.reason || 'FAILED', dataType));
                else settle(value);
            });
            const disconnected = subscribe('BleDisconnected', () => abort('DISCONNECTED'));
            current.cancelPage = () => abort('CANCELLED');
            timer = setTimeout(() => abort('CLIENT_TIMEOUT'), timeoutMs);
            try {
                native.requestHistoryPage(dataType, mode, date, requestId);
            } catch {
                settle(null, error('BRIDGE_FAILURE', dataType));
            }
        });
    }

    async function readPage(current, dataType, mode, date, timeoutMs, retries) {
        for (let attempt = 0; ; attempt++) {
            if (current.cancelled) throw error('CANCELLED', dataType);
            try {
                return await requestPage(current, dataType, mode, date, timeoutMs);
            } catch (failure) {
                // The queue rejected this request before submission, so retrying
                // cannot advance the band's history cursor twice.
                if (failure.code !== 'COMMAND_QUEUE_FULL' || attempt >= retries) throw failure;
                native.recordHistoryRetry?.();
                await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
            }
        }
    }

    async function read(current, dataType, options) {
        if (!historyTypes.includes(dataType) || (android && dataType === 46)) {
            throw error('UNSUPPORTED', dataType);
        }
        const date = historyDate(options.startDate, android);
        const maxPages = options.maxPages ?? 25;
        const timeoutMs = options.timeoutMs ?? 20000;
        const retries = options.retries ?? 0;
        if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100 ||
            !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000 ||
            !Number.isInteger(retries) || retries < 0 || retries > 2) {
            throw error('INVALID_OPTIONS', dataType);
        }
        let records = 0;
        for (let page = 1; page <= maxPages; page++) {
            const result = await readPage(current, dataType, page === 1 ? 0 : 2, date, timeoutMs, retries);
            if (current.cancelled) throw error('CANCELLED', dataType);
            records += result.records || 0;
            if (result.status === 'COMPLETED' || result.status === 'EMPTY') {
                return { dataType, status: records > 0 ? 'COMPLETED' : result.status, pages: page, records };
            }
            if (result.status !== 'MORE_DATA') throw error('UNKNOWN_COMPLETION', dataType);
        }
        throw error('PAGE_LIMIT', dataType);
    }

    async function run(types, options) {
        if (session) throw error('SYNC_BUSY');
        if (typeof native.requestHistoryPage !== 'function' || typeof native.cancelHistoryRequest !== 'function') {
            throw error('NATIVE_UPDATE_REQUIRED');
        }
        const current = { cancelled: false, cancelPage: null };
        session = current;
        try {
            const results = [];
            for (const type of types) results.push(await read(current, type, options));
            return results;
        } finally {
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
