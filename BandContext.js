import React, {createContext, useContext, useEffect, useState, useCallback, useRef, useMemo} from 'react';

import {
  BleEvents,
  addBleListener,
  connect,
  disconnect,
  setRealtimeData,
  setRawPacketLoggingEnabled,
  configureServer,
  uploadData,
  getBatteryLevel,
  getDeviceVersion,
  getMacAddress,
  syncHistoryByType,
  cancelHistorySync,
  stopAutoUpload,
} from 'react-native-ble-sdk-v8';

import {removeBandDetails, setBandDetails} from '../redux/features/band/bandSlice';

import {useDispatch, useSelector} from 'react-redux';
import {Platform} from 'react-native';

const CONNECTION_TIMEOUT = 20000;
const DISCONNECTION_TIMEOUT = 5000;
const HISTORY_START_DELAY_MS = 1000;
const HISTORY_MAX_PAGES = 100;
const MAX_ACCEPTED_RECORD_KEYS = 20000;
const UPLOAD_ACK_TIMEOUT_MS = 90000;
const REALTIME_KEEPALIVE_MS = 30000;
const REALTIME_UI_FLUSH_MS = 250;
const MAC_ADDRESS_RETRY_DELAY_MS = 400;
const BASELINE_HR = 65;

// Read the distinct manual SpO₂ stream only where the SDK exposes it.
const HISTORY_TYPES = [41, 27, 81, 82, 25, 26, 30, 28, 29, 45, 46, 48]
  .filter(type => type !== 46 || Platform.OS !== 'android');
const HISTORY_ARRAY_KEYS = [
  'arrayTotalActivityData',
  'arrayDetailActivityData',
  'arrayDetailSleepData',
  'arrayContinuousHR',
  'arraySingleHR',
  'arrayActivityModeData',
  'arrayHRVData',
  'arrayManualSpo2Data',
  'arrayAutomaticSpo2Data',
  'arrayTemperatureData',
  'arrayDetailSleepAndActivityData',
  'arrayPPIData',
  'arrayRRIntervalData',
];

function isRecordInMonth(record, monthStart) {
  if (!record || record.measurementDateValid === false) return false;
  const rawDate =
    record.measurementDateRaw ??
    record.date ??
    record.Date ??
    record.startTime ??
    record.StartTime ??
    record.startDate ??
    record.startTime_SleepData ??
    record.measurementTime ??
    record.timestamp ??
    record.time ??
    record.Time;
  if (typeof rawDate !== 'string') return false;

  const match = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})/.exec(rawDate.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(year, month - 1, day);
  if (parsed.getFullYear() !== year || parsed.getMonth() !== month - 1 || parsed.getDate() !== day) return false;
  return year === monthStart.getFullYear() && month - 1 === monthStart.getMonth();
}

function recordKey(type, record, deviceId) {
  const {
    measurementDateValid, measurementDateError, packetTimestamp, packetTimestampMs,
    receivedAt, collectedAtMs, collectedAtLocal, ...measurement
  } = record;
  const canonical = value => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    }
    return value;
  };
  return JSON.stringify([deviceId, type, canonical(measurement)]);
}

function filterPayloadToMonth(payload, monthStart, acceptedKeys, deviceId) {
  if (!payload?.data || typeof payload.data !== 'object') return null;
  const data = {...payload.data};
  const recordKeys = new Set();
  const isPpi = Number(payload.dataType) === 82;
  const primaryPpi = Array.isArray(data.arrayPPIData) && data.arrayPPIData.length
    ? 'arrayPPIData' : 'arrayRRIntervalData';

  for (const key of HISTORY_ARRAY_KEYS) {
    if (!Array.isArray(data[key])) continue;
    data[key] = data[key].filter(record => {
      if (!isRecordInMonth(record, monthStart)) return false;
      const identity = recordKey(payload.dataType, record, deviceId);
      if (acceptedKeys.has(identity)) return false;
      // Keep existing PPI aliases in the payload and deduplicate their primary list.
      if (isPpi && key !== primaryPpi && (key === 'arrayPPIData' || key === 'arrayRRIntervalData')) {
        return true;
      }
      if (recordKeys.has(identity)) return false;
      recordKeys.add(identity);
      return true;
    });
  }
  if (!recordKeys.size) return null;

  // These Android fields can still contain unfiltered copies of vendor history.
  const {rawVendorPayload, rawHex, Data, dicData, ...metadata} = payload;
  return {payload: {...metadata, data}, recordKeys};
}

function normalizeBackendConfig(config, fallbackDeviceId) {
  const inputUrl = config?.url || config?.baseUrl;
  if (!inputUrl) return null;

  // Accept either a base URL plus endpoint, or the complete endpoint URL.
  let baseUrl = inputUrl;
  let endpoint = config.endpoint;
  try {
    const parsed = new URL(inputUrl);
    if (!endpoint && parsed.pathname && parsed.pathname !== '/') {
      baseUrl = parsed.origin;
      endpoint = `${parsed.pathname}${parsed.search}`;
    }
  } catch (_) {
    return null;
  }

  return {
    ...config,
    baseUrl,
    endpoint: endpoint || '/JC_band_data_dump',
    // Empty string explicitly clears the SDK's default placeholder token.
    authToken: config.authToken || '',
    deviceId: config.deviceId || fallbackDeviceId,
  };
}

const BandContext = createContext(null);

const callSdkFunction = async (callback, label) => {
  try {
    const result = await callback();
    return {ok: true, result};
  } catch (error) {
    console.warn(`[BLE] ${label} failed:`, error);
    return {ok: false, error};
  }
};

const extractMacFromValue = value => {
  if (!value) {
    return null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  if (typeof value === 'object') {
    const candidate = value.macAddress ?? value.mac_address ?? value.mac ?? value.MacAddress ?? value.MACAddress ?? value.MAC ?? value.deviceId ?? value.device_id ?? null;

    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  return null;
};

// Computes a 0-100 stress score from HR elevation relative to baseline while accounting for step movement.
const calculateStressScore = ({heartRate, spO2, tempData, stepDelta = 0, directStress}) => {
  if (typeof directStress === 'number' && !Number.isNaN(directStress)) {
    const clamped = Math.max(0, Math.min(100, Math.round(directStress)));
    return {
      stress: clamped,
      stressLevel: clamped >= 70 ? 'High' : clamped >= 40 ? 'Moderate' : 'Low',
    };
  }

  if (!heartRate || heartRate <= 0) {
    return {stress: 0, stressLevel: 'Low'};
  }

  const hrAboveBaseline = Math.max(0, heartRate - BASELINE_HR);
  // Movement dampens stress score so workouts aren't labeled high stress.
  const movementFactor = stepDelta > 15 ? 0.45 : stepDelta > 3 ? 0.75 : 1;

  let rawScore = hrAboveBaseline * 2.2 * movementFactor;

  if (typeof spO2 === 'number' && spO2 > 0 && spO2 < 95) {
    rawScore += (95 - spO2) * 4;
  }

  const numericTemp = typeof tempData === 'number' ? tempData : Number(tempData?.temperature ?? tempData?.temp ?? NaN);
  if (!Number.isNaN(numericTemp) && numericTemp > 37.3) {
    rawScore += (numericTemp - 37.3) * 12;
  }

  const stress = Math.max(0, Math.min(100, Math.round(rawScore)));
  const stressLevel = stress >= 70 ? 'High' : stress >= 40 ? 'Moderate' : 'Low';

  return {stress, stressLevel};
};

// Pass the host app's existing authenticated backend settings as backendConfig:
// { baseUrl, authToken, deviceId, endpoint?, timeoutMs?, retryCount? }.
export const BandProvider = ({children, backendConfig}) => {
  const dispatch = useDispatch();
  const savedBandDetails = useSelector(state => state.band?.bandDetails);
  const backendConfigRef = useRef(backendConfig);
  backendConfigRef.current = backendConfig;

  const [connectionState, setConnectionState] = useState('disconnected');
  const [connectionError, setConnectionError] = useState(null);
  const [connectedDevice, setConnectedDevice] = useState(null);

  const [liveMetrics, setLiveMetrics] = useState({
    step: 0,
    heartRate: 0,
    calories: 0,
    distanceKm: 0,
    spO2: 0,
    stress: 0,
    stressLevel: 'Low',
    battery: null,
    tempData: null,
  });

  const connectionStateRef = useRef('disconnected');
  const connectionTimeoutRef = useRef(null);
  const disconnectionTimeoutRef = useRef(null);
  const lastConnectedAddressRef = useRef(null);
  const historySessionRef = useRef(null);
  const uploadAckRef = useRef(null);
  const acceptedHistoryRef = useRef({scope: null, keys: new Set()});
  const connectionGenerationRef = useRef(0);
  const uploadSequenceRef = useRef(0);
  const deferredHistoryRef = useRef({scope: null, types: new Set()});
  const macAddressWaitRef = useRef(null);
  const bandIdentityRef = useRef(null);
  const realtimeKeepAliveRef = useRef(null);
  const realtimeFlushIntervalRef = useRef(null);
  const pendingMetricsRef = useRef(null);
  const prevStepRef = useRef(0);

  // Optional async verifier hook registered by ConnectBand (or other screens):
  // receives ({ device, macAddress }) and resolves { allowed: boolean, error?: string, deviceId?: string }
  const connectionVerifierRef = useRef(null);
  const isUploadingEnabledRef = useRef(false);
  const activeMacAddressRef = useRef(null);

  const setConnectionVerifier = useCallback(verifierFn => {
    connectionVerifierRef.current = typeof verifierFn === 'function' ? verifierFn : null;
  }, []);

  const updateConnectionState = useCallback(nextState => {
    connectionStateRef.current = nextState;
    setConnectionState(nextState);
  }, []);

  const clearConnectionTimeout = useCallback(() => {
    if (connectionTimeoutRef.current !== null) {
      clearTimeout(connectionTimeoutRef.current);
      connectionTimeoutRef.current = null;
    }
  }, []);

  const clearDisconnectionTimeout = useCallback(() => {
    if (disconnectionTimeoutRef.current !== null) {
      clearTimeout(disconnectionTimeoutRef.current);
      disconnectionTimeoutRef.current = null;
    }
  }, []);

  const enableRealtimeStreaming = useCallback(async () => {
    if (!isUploadingEnabledRef.current || historySessionRef.current || connectionStateRef.current !== 'connected') {
      return;
    }
    await callSdkFunction(() => setRealtimeData(true), 'Enable realtime data');
  }, []);

  const stopRealtimeKeepAlive = useCallback(() => {
    if (realtimeKeepAliveRef.current !== null) {
      clearInterval(realtimeKeepAliveRef.current);
      realtimeKeepAliveRef.current = null;
    }
  }, []);

  const startRealtimeKeepAlive = useCallback(() => {
    stopRealtimeKeepAlive();
    if (!isUploadingEnabledRef.current) {
      return;
    }

    enableRealtimeStreaming();

    realtimeKeepAliveRef.current = setInterval(() => {
      if (isUploadingEnabledRef.current && connectionStateRef.current === 'connected') {
        enableRealtimeStreaming();
      }
    }, REALTIME_KEEPALIVE_MS);
  }, [enableRealtimeStreaming, stopRealtimeKeepAlive]);

  const stopHistorySync = useCallback(() => {
    const session = historySessionRef.current;
    historySessionRef.current = null;
    if (session) {
      clearTimeout(session.startTimer);
      if (session.activeType != null) cancelHistorySync();
    }
    const pending = uploadAckRef.current;
    uploadAckRef.current = null;
    pending?.reject(new Error('Band history sync interrupted'));
  }, []);

  const stopRealtimeFlushLoop = useCallback(() => {
    if (realtimeFlushIntervalRef.current !== null) {
      clearInterval(realtimeFlushIntervalRef.current);
      realtimeFlushIntervalRef.current = null;
    }
    pendingMetricsRef.current = null;
  }, []);

  const flushPendingMetrics = useCallback(() => {
    const queued = pendingMetricsRef.current;
    if (!queued) {
      return;
    }
    pendingMetricsRef.current = null;

    setLiveMetrics(previous => {
      const nextStep = queued.step ?? previous.step;
      const nextHeartRate = queued.heartRate ?? previous.heartRate;
      const nextCalories = queued.calories ?? previous.calories;
      const nextDistanceKm = queued.distanceKm ?? previous.distanceKm;
      const nextSpO2 = queued.spO2 ?? previous.spO2;
      const nextBattery = queued.battery ?? previous.battery;
      const nextTempData = queued.tempData ?? previous.tempData;

      const stepDelta = Math.max(0, (nextStep || 0) - (prevStepRef.current || 0));
      prevStepRef.current = nextStep || 0;

      const {stress, stressLevel} = calculateStressScore({
        heartRate: nextHeartRate,
        spO2: nextSpO2,
        tempData: nextTempData,
        stepDelta,
        directStress: queued.directStress,
      });

      return {
        ...previous,
        step: nextStep,
        heartRate: nextHeartRate,
        calories: nextCalories,
        distanceKm: nextDistanceKm,
        spO2: nextSpO2,
        stress,
        stressLevel,
        battery: nextBattery,
        tempData: nextTempData,
      };
    });
  }, []);

  const startRealtimeFlushLoop = useCallback(() => {
    if (realtimeFlushIntervalRef.current !== null) {
      return;
    }

    realtimeFlushIntervalRef.current = setInterval(() => {
      flushPendingMetrics();
    }, REALTIME_UI_FLUSH_MS);
  }, [flushPendingMetrics]);

  // Resolves band MAC address first so it can be checked against DB before starting SDK sync/upload
  const resolveBandMacAddress = useCallback(async device => {
    const fromDevice = extractMacFromValue(device?.macAddress ?? device?.mac);
    if (fromDevice) {
      return fromDevice;
    }

    // getMacAddress() sends a BLE command; its return value is not the MAC.
    // Wait for its asynchronous DATA response (dataType 10) instead.
    const responsePromise = new Promise(resolve => {
      const timer = setTimeout(() => {
        if (macAddressWaitRef.current?.resolve === resolve) macAddressWaitRef.current = null;
        resolve(null);
      }, 5000);
      macAddressWaitRef.current = {resolve, timer};
    });
    await callSdkFunction(getMacAddress, 'Request band MAC address');
    return await responsePromise;
  }, []);

  useEffect(() => {
    startRealtimeFlushLoop();

    const uploadFilteredPage = async (session, packet) => {
      const attemptId = `${session.syncId}-${++uploadSequenceRef.current}`;
      let pending;
      const acknowledgement = new Promise((resolve, reject) => {
        pending = {attemptId, session, resolve, reject};
        uploadAckRef.current = pending;
      });
      const timeout = setTimeout(
        () => pending.reject(new Error('Timed out waiting for HTTP upload status')),
        UPLOAD_ACK_TIMEOUT_MS,
      );

      try {
        await Promise.all([
          acknowledgement,
          uploadData({
            ...packet,
            clientUploadId: attemptId,
            clientAttemptId: attemptId,
            clientSyncId: session.syncId,
          }, session.uploadConfig),
        ]);
      } finally {
        clearTimeout(timeout);
        if (uploadAckRef.current === pending) uploadAckRef.current = null;
      }
    };

    const collectPage = (session, incoming) => {
      session.uploads = session.uploads.then(async () => {
        if (historySessionRef.current !== session || session.uploadFailed) return;
        const filtered = filterPayloadToMonth(incoming, session.monthStart, session.acceptedKeys, session.scope);
        if (!filtered) return;
        const identity = session.identity;
        await uploadFilteredPage(session, {
          ...filtered.payload,
          uuid: identity.uuid || filtered.payload.uuid,
          name: identity.name || filtered.payload.name,
          address: identity.address || identity.uuid || filtered.payload.address,
          macAddress: identity.macAddress || filtered.payload.macAddress,
        });
        if (historySessionRef.current !== session) return;
        for (const key of filtered.recordKeys) {
          session.acceptedKeys.add(key);
          if (session.acceptedKeys.size > MAX_ACCEPTED_RECORD_KEYS) {
            session.acceptedKeys.delete(session.acceptedKeys.values().next().value);
          }
        }
      }).catch(() => {
        session.uploadFailed = true;
        if (historySessionRef.current === session) {
          setConnectionError('History upload failed. Reconnect to retry the current-month read.');
          cancelHistorySync();
        }
      });
    };

    const startHistorySync = (device, uploadConfig) => {
      stopHistorySync();
      stopRealtimeKeepAlive();
      const now = new Date();
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      const identity = {...bandIdentityRef.current};
      const scope = JSON.stringify([
        uploadConfig.baseUrl, uploadConfig.endpoint, uploadConfig.deviceId,
        identity.macAddress, now.getFullYear(), now.getMonth(),
      ]);
      if (acceptedHistoryRef.current.scope !== scope ||
          acceptedHistoryRef.current.authToken !== uploadConfig.authToken) {
        acceptedHistoryRef.current = {scope, authToken: uploadConfig.authToken, keys: new Set()};
      }
      if (deferredHistoryRef.current.scope !== scope ||
          deferredHistoryRef.current.authToken !== uploadConfig.authToken) {
        deferredHistoryRef.current = {scope, authToken: uploadConfig.authToken, types: new Set()};
      }
      const session = {
        scope,
        deferredTypes: deferredHistoryRef.current.types,
        identity,
        uploadConfig,
        configuredDeviceId: backendConfigRef.current?.deviceId,
        monthStart,
        syncId: `band-${Date.now()}-${++uploadSequenceRef.current}`,
        packetIds: new Set([device?.uuid, device?.address, lastConnectedAddressRef.current].filter(Boolean)),
        activeType: null,
        requestId: null,
        uploads: Promise.resolve(),
        acceptedKeys: acceptedHistoryRef.current.keys,
      };
      historySessionRef.current = session;
      session.startTimer = setTimeout(async () => {
        try {
          if (session.deferredTypes.size) {
            setConnectionError('History sync is partial. Some categories timed out on the previous connection.');
          }
          for (const type of HISTORY_TYPES) {
            if (historySessionRef.current !== session || session.uploadFailed) break;
            if (session.deferredTypes.has(type)) continue;
            session.activeType = type;
            session.requestId = null;
            try {
              await syncHistoryByType(type, {startDate: monthStart, maxPages: HISTORY_MAX_PAGES, retries: 1});
            } catch (error) {
              await session.uploads;
              if (historySessionRef.current === session && !session.uploadFailed) {
                setConnectionError(`History sync incomplete for data type ${type} (${error?.code || 'FAILED'}).`);
              }
              if (error?.code !== 'PAGE_LIMIT' && error?.code !== 'UNSUPPORTED') return;
            }
            await session.uploads;
          }
          if (historySessionRef.current === session && !session.uploadFailed) {
            session.deferredTypes.clear();
          }
        } finally {
          if (historySessionRef.current === session) {
            historySessionRef.current = null;
            startRealtimeKeepAlive();
          }
        }
      }, HISTORY_START_DELAY_MS);
    };

    const commandSubscription = addBleListener(BleEvents.COMMAND_STATUS, event => {
      const session = historySessionRef.current;
      if (session?.activeType === event?.dataType && event?.status === 'QUEUED' &&
          event.requestId?.startsWith('history-')) {
        session.requestId = event.requestId;
      }
    });

    const historyStatusSubscription = addBleListener(BleEvents.HISTORY_STATUS, event => {
      const session = historySessionRef.current;
      if (session?.requestId && session.requestId === event?.requestId &&
          event.status === 'FAILED' && event.reason === 'HISTORY_TIMEOUT') {
        session.deferredTypes.add(session.activeType);
      }
    });

    const connectedSubscription = addBleListener(BleEvents.CONNECTED, async device => {
      const incomingId = device?.uuid || device?.address;
      if (incomingId && historySessionRef.current?.packetIds.has(incomingId)) return;
      const generation = ++connectionGenerationRef.current;
      stopHistorySync();
      stopRealtimeKeepAlive();
      clearConnectionTimeout();
      clearDisconnectionTimeout();

      isUploadingEnabledRef.current = false;

      if (device?.address) {
        lastConnectedAddressRef.current = device.address;
      }

      bandIdentityRef.current = {
        name: device?.name || device?.localName || null,
        uuid: device?.uuid || null,
        address: device?.address || null,
        macAddress: null,
      };

      // Step 1: Retrieve MAC address first before starting upload/sync or calling SDK data commands
      const macAddress = await resolveBandMacAddress(device);
      if (generation !== connectionGenerationRef.current) return;
      if (macAddressWaitRef.current?.timer) clearTimeout(macAddressWaitRef.current.timer);
      macAddressWaitRef.current = null;
      activeMacAddressRef.current = macAddress;
      bandIdentityRef.current = {...(bandIdentityRef.current || {}), macAddress};

      if (!macAddress) {
        isUploadingEnabledRef.current = false;
        updateConnectionState('failed');
        setConnectionError('Unable to read fitness band MAC address.');
        setConnectedDevice(null);
        callSdkFunction(disconnect, 'Disconnect when MAC missing');
        return;
      }
      // Raw logging is opt-in for diagnostics; leave it off during normal sync.
      setRawPacketLoggingEnabled(false);
      dispatch(setBandDetails({macAddress, address: device?.address || macAddress}));
      setConnectedDevice(previous => ({...previous, ...device, macAddress}));

      // Step 2: Run DB / backend ownership & connection check before starting upload/sync
      let verification = null;
      if (connectionVerifierRef.current) {
        try {
          verification = await connectionVerifierRef.current({device, macAddress});
        } catch {
          verification = {allowed: false, error: 'Could not verify ownership of this fitness band.'};
        }
        if (generation !== connectionGenerationRef.current) return;

        if (!verification?.allowed) {
          isUploadingEnabledRef.current = false;
          stopHistorySync();
          stopRealtimeKeepAlive();

          updateConnectionState('failed');
          setConnectionError(verification?.error || 'This fitness band cannot be connected.');
          setConnectedDevice(null);

          callSdkFunction(disconnect, 'Disconnect after backend check rejected band');
          return;
        }
      }

      // Configure explicit uploads. Native auto-upload is not started because
      // it sends every packet without applying the month filter.
      const resolvedBackendConfig = normalizeBackendConfig(backendConfigRef.current, macAddress);

      const stableBackendDeviceId = verification?.deviceId || resolvedBackendConfig?.deviceId;
      if (!resolvedBackendConfig || !stableBackendDeviceId) {
        isUploadingEnabledRef.current = false;
        updateConnectionState('failed');
        setConnectionError('Pass a valid backend URL and stable backend deviceId in backendConfig before syncing.');
        return;
      }
      const uploadConfig = {
        ...resolvedBackendConfig,
        deviceId: stableBackendDeviceId,
        enableSleepContext: false,
        retryCount: 0,
      };
      const matchesUpload = (body, event) => {
        const pending = uploadAckRef.current;
        const payload = body?.payload ?? body;
        const attemptId = event?.clientAttemptId ?? payload?.clientAttemptId;
        const syncId = event?.clientSyncId ?? payload?.clientSyncId;
        return pending && pending.attemptId === attemptId && pending.session.syncId === syncId ? pending : null;
      };
      stopAutoUpload();
      configureServer({
        ...uploadConfig,
        onSuccess: (body, event) => matchesUpload(body, event)?.resolve(),
        onError: (error, body, event) => matchesUpload(body, event)?.reject(error),
      });

      isUploadingEnabledRef.current = true;
      updateConnectionState('connected');
      setConnectionError(null);
      callSdkFunction(getBatteryLevel, 'Get battery level');
      callSdkFunction(getDeviceVersion, 'Get device version');
      startHistorySync(device, uploadConfig);
    });

    const rawSub = addBleListener(BleEvents.RAW_PACKET, () => {});

    const disconnectedSubscription = addBleListener(BleEvents.DISCONNECTED, option => {
      const disconnectedId = option?.uuid || option?.address;
      const activeId = activeMacAddressRef.current;
      const session = historySessionRef.current;

      if (disconnectedId && activeId && disconnectedId !== activeId &&
          disconnectedId !== lastConnectedAddressRef.current && !session?.packetIds.has(disconnectedId)) {
        return;
      }

      connectionGenerationRef.current++;
      isUploadingEnabledRef.current = false;
      activeMacAddressRef.current = null;

      stopHistorySync();
      stopRealtimeKeepAlive();

      clearConnectionTimeout();
      clearDisconnectionTimeout();

      if (connectionStateRef.current !== 'failed') {
        updateConnectionState('disconnected');
      }

      setConnectedDevice(null);
    });

    const failedSubscription = addBleListener(BleEvents.CONNECT_FAILED, error => {
      if (connectionStateRef.current !== 'connecting') {
        return;
      }

      connectionGenerationRef.current++;
      isUploadingEnabledRef.current = false;
      activeMacAddressRef.current = null;

      stopHistorySync();
      stopRealtimeKeepAlive();

      clearConnectionTimeout();
      clearDisconnectionTimeout();

      const message = error?.message || 'Unable to connect to your fitness band.';

      updateConnectionState('failed');
      setConnectionError(message);
      setConnectedDevice(null);
    });

    const dataSubscription = addBleListener(BleEvents.DATA, async payload => {
      const eventType = Number(payload?.dataType);
      const session = historySessionRef.current;
      const packetId = payload?.uuid || payload?.address;
      if (packetId && session?.packetIds.size && !session.packetIds.has(packetId)) return;
      if (session?.activeType === eventType && session.requestId && payload.requestId === session.requestId) {
        collectPage(session, payload);
      }

      if (!payload?.data) {
        return;
      }

      const data = payload.data;
      const macAddress = Number(payload?.dataType) === 10 ? extractMacFromValue(data) : undefined;
      if (macAddress) {
        bandIdentityRef.current = {...(bandIdentityRef.current || {}), macAddress};
        activeMacAddressRef.current = macAddress;
        const pendingMac = macAddressWaitRef.current;
        if (pendingMac) {
          clearTimeout(pendingMac.timer);
          macAddressWaitRef.current = null;
          pendingMac.resolve(macAddress);
        }
      }
      const batteryLevel = data.battery ?? data.batteryLevel;
      const deviceVersion = data.deviceVersion;

      const bandDetails = {};
      if (batteryLevel !== undefined && batteryLevel !== null) {
        bandDetails.battery = batteryLevel;
      }
      if (deviceVersion !== undefined && deviceVersion !== null) {
        bandDetails.deviceVersion = deviceVersion;
      }
      if (macAddress !== undefined && macAddress !== null) {
        bandDetails.macAddress = macAddress;
        activeMacAddressRef.current = macAddress;
        setConnectedDevice(previous => (previous ? {...previous, macAddress} : previous));
      }
      if (Object.keys(bandDetails).length > 0) {
        dispatch(setBandDetails(bandDetails));
      }

      // Buffer realtime values and flush on an interval so UI updates stay smooth and non-blocking
      const currentQueued = pendingMetricsRef.current || {};
      pendingMetricsRef.current = {
        step: data.step !== undefined ? data.step : currentQueued.step,
        heartRate: data.heartRate ?? data.hr ?? currentQueued.heartRate,
        calories: data.calories !== undefined ? data.calories : currentQueued.calories,
        distanceKm: data.distance !== undefined ? data.distance : currentQueued.distanceKm,
        spO2: data.spo2 ?? data.spO2 ?? currentQueued.spO2,
        battery: batteryLevel !== undefined && batteryLevel !== null ? batteryLevel : currentQueued.battery,
        tempData: data.TempData ?? data.tempData ?? currentQueued.tempData,
        directStress: data.stress ?? data.pressure ?? currentQueued.directStress,
      };
    });

    const logsSubscription = addBleListener(BleEvents.LOG, () => {});

    return () => {
      stopHistorySync();
      stopRealtimeKeepAlive();
      stopRealtimeFlushLoop();

      clearConnectionTimeout();
      clearDisconnectionTimeout();

      connectionGenerationRef.current++;
      commandSubscription?.remove?.();
      historyStatusSubscription?.remove?.();
      connectedSubscription?.remove?.();
      disconnectedSubscription?.remove?.();
      rawSub?.remove?.();
      failedSubscription?.remove?.();
      dataSubscription?.remove?.();
      logsSubscription?.remove?.();
    };
  }, [
    clearConnectionTimeout,
    clearDisconnectionTimeout,
    dispatch,
    enableRealtimeStreaming,
    resolveBandMacAddress,
    startRealtimeFlushLoop,
    startRealtimeKeepAlive,
    stopHistorySync,
    stopRealtimeFlushLoop,
    stopRealtimeKeepAlive,
    updateConnectionState,
  ]);

  useEffect(() => {
    const session = historySessionRef.current;
    if (!session) return;
    const config = normalizeBackendConfig(backendConfig, session.identity.macAddress);
    if (!config || config.authToken !== session.uploadConfig.authToken ||
        config.baseUrl !== session.uploadConfig.baseUrl || config.endpoint !== session.uploadConfig.endpoint ||
        backendConfig?.deviceId !== session.configuredDeviceId) {
      connectionGenerationRef.current++;
      stopHistorySync();
      setConnectionError('Upload configuration changed. Reconnect to resume history sync.');
    }
  }, [backendConfig, stopHistorySync]);

  const connectDevice = useCallback(
    (address, name = '') => {
      if (!address) {
        setConnectionError('No fitness band was selected.');
        updateConnectionState('failed');
        return;
      }

      if (connectionStateRef.current === 'connecting' || connectionStateRef.current === 'disconnecting') {
        return;
      }

      connectionGenerationRef.current++;
      isUploadingEnabledRef.current = false;
      activeMacAddressRef.current = null;
      bandIdentityRef.current = null;

      stopHistorySync();
      stopRealtimeKeepAlive();

      clearConnectionTimeout();
      clearDisconnectionTimeout();

      setConnectionError(null);
      setConnectedDevice(null);
      prevStepRef.current = 0;

      updateConnectionState('connecting');

      try {
        connect(address, name);
        dispatch(setBandDetails({address, name}));

        connectionTimeoutRef.current = setTimeout(() => {
          if (connectionStateRef.current !== 'connecting') {
            return;
          }

          isUploadingEnabledRef.current = false;
          stopHistorySync();
          stopRealtimeKeepAlive();

          updateConnectionState('failed');
          setConnectionError('Connection timed out. Make sure your band is nearby and try again.');

          callSdkFunction(disconnect, 'Disconnect after timeout');
          connectionTimeoutRef.current = null;
        }, CONNECTION_TIMEOUT);
      } catch (error) {
        clearConnectionTimeout();
        updateConnectionState('failed');
        setConnectionError(error?.message || 'Unable to start the connection.');
      }
    },
    [clearConnectionTimeout, clearDisconnectionTimeout, dispatch, startRealtimeKeepAlive, stopHistorySync, stopRealtimeKeepAlive, updateConnectionState],
  );

  const disconnectDevice = useCallback(() => {
    connectionGenerationRef.current++;
    dispatch(removeBandDetails());
    isUploadingEnabledRef.current = false;
    activeMacAddressRef.current = null;

    stopHistorySync();
    stopRealtimeKeepAlive();

    clearConnectionTimeout();
    clearDisconnectionTimeout();

    updateConnectionState('disconnecting');
    setConnectionError(null);
    setConnectedDevice(null);

    try {
      disconnect();
      disconnectionTimeoutRef.current = setTimeout(() => {
        if (connectionStateRef.current === 'disconnecting') {
          updateConnectionState('disconnected');
        }
        disconnectionTimeoutRef.current = null;
      }, DISCONNECTION_TIMEOUT);
    } catch (error) {
      clearDisconnectionTimeout();
      updateConnectionState('disconnected');
      console.warn('[BLE] Disconnect error:', error);
    }
  }, [clearConnectionTimeout, clearDisconnectionTimeout, dispatch, stopHistorySync, stopRealtimeKeepAlive, updateConnectionState]);

  const resetConnectionError = useCallback(() => {
    setConnectionError(null);

    if (connectionStateRef.current === 'failed') {
      updateConnectionState('disconnected');
    }
  }, [updateConnectionState]);

  const value = useMemo(
    () => ({
      connectionState,
      connectionError,
      connectedDevice: connectedDevice ? {...connectedDevice, ...savedBandDetails} : connectedDevice,
      liveMetrics,
      connectDevice,
      disconnectDevice,
      resetConnectionError,
      setConnectionVerifier,
      lastConnectedAddress: lastConnectedAddressRef.current,
      isConnecting: connectionState === 'connecting',
      isConnected: connectionState === 'connected',
    }),
    [connectionState, connectionError, connectedDevice, savedBandDetails, liveMetrics, connectDevice, disconnectDevice, resetConnectionError, setConnectionVerifier],
  );

  return <BandContext.Provider value={value}>{children}</BandContext.Provider>;
};

export const useBandContext = () => {
  const context = useContext(BandContext);

  if (!context) {
    throw new Error('useBandContext must be used within a BandProvider');
  }

  return context;
};
