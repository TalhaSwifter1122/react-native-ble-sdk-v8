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
  getSleepHistory,
  getSleepAndActivityHistory,
  getTotalActivityData,
  getDetailActivityData,
  getActivityModeHistory,
  getContinuousHRHistory,
  getSingleHRHistory,
  getAutomaticSpo2History,
  getManualSpo2History,
  getTemperatureHistory,
  getHRVHistory,
  getPPIHistory,
} from 'react-native-ble-sdk-v8';

import {removeBandDetails, setBandDetails} from '../redux/features/band/bandSlice';

import {useDispatch, useSelector} from 'react-redux';

const CONNECTION_TIMEOUT = 20000;
const DISCONNECTION_TIMEOUT = 5000;
const HISTORY_START_DELAY_MS = 1000;
const HISTORY_PAGE_DELAY_MS = 1200;
const HISTORY_TYPE_GAP_MS = 500;
const UPLOAD_ACK_TIMEOUT_MS = 90000;
const REALTIME_KEEPALIVE_MS = 30000;
const REALTIME_UI_FLUSH_MS = 250;
const MAC_ADDRESS_RETRY_DELAY_MS = 400;
const BASELINE_HR = 65;

const HISTORY_REQUESTS = new Map([
  [27, getSleepHistory],
  [81, getSleepAndActivityHistory],
  [82, getPPIHistory],
  [25, getTotalActivityData],
  [26, getDetailActivityData],
  [30, getActivityModeHistory],
  [28, getContinuousHRHistory],
  [29, getSingleHRHistory],
  [45, getAutomaticSpo2History],
  [46, getManualSpo2History],
  [48, getTemperatureHistory],
  [41, getHRVHistory],
]);

const HISTORY_TYPES = [...HISTORY_REQUESTS.keys()];
const HISTORY_ARRAY_KEYS = [
  'arrayTotalActivityData', 'arrayDetailActivityData', 'arrayDetailSleepData',
  'arrayContinuousHR', 'arraySingleHR', 'arrayActivityModeData', 'arrayHRVData',
  'arrayManualSpo2Data', 'arrayAutomaticSpo2Data', 'arrayTemperatureData',
  'arrayDetailSleepAndActivityData', 'arrayPPIData', 'arrayRRIntervalData',
];

function isRecordInMonth(record, monthStart) {
  if (!record || record.measurementDateValid === false) return false;
  const rawDate = record.measurementDateRaw ?? record.date ?? record.Date ??
    record.startTime ?? record.StartTime ?? record.startDate ??
    record.startTime_SleepData ?? record.measurementTime ?? record.timestamp ??
    record.time ?? record.Time;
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

function filterPayloadToMonth(payload, monthStart) {
  if (!payload?.data || typeof payload.data !== 'object') return null;
  const data = {...payload.data};
  let hasMonthRecords = false;
  for (const key of HISTORY_ARRAY_KEYS) {
    if (!Array.isArray(data[key])) continue;
    data[key] = data[key].filter(record => isRecordInMonth(record, monthStart));
    if (data[key].length) hasMonthRecords = true;
  }
  return hasMonthRecords ? {...payload, data} : null;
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
    if (!isUploadingEnabledRef.current || connectionStateRef.current !== 'connected') {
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

    if (!session) {
      return;
    }

    historySessionRef.current = null;

    session.timers.forEach(timer => {
      clearTimeout(timer);
    });

    session.timers.clear();
    session.activeTypes.clear();
    if (session.nextPageTimer !== null) {
      clearTimeout(session.nextPageTimer);
      session.nextPageTimer = null;
    }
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

    const scheduleHistoryWork = (session, action, delay) => {
      if (historySessionRef.current !== session || !isUploadingEnabledRef.current) {
        return null;
      }

      const timer = setTimeout(() => {
        session.timers.delete(timer);

        if (historySessionRef.current === session && isUploadingEnabledRef.current) {
          action();
        }
      }, delay);

      session.timers.add(timer);
      return timer;
    };

    const requestHistoryPage = async (session, type, mode) => {
      if (historySessionRef.current !== session || !isUploadingEnabledRef.current) return false;
      const historyFunction = HISTORY_REQUESTS.get(type);
      if (!historyFunction) return false;

      // SDK modes: 0 starts a history read; 2 requests the next page.
      const {ok} = await callSdkFunction(
        () => historyFunction(mode, session.monthStart),
        `History request (${type}, mode ${mode})`,
      );
      return ok;
    };

    const uploadFilteredPage = async filteredPayload => {
      let resolveAck;
      let rejectAck;
      const acknowledgement = new Promise((resolve, reject) => {
        resolveAck = resolve;
        rejectAck = reject;
      });
      const pending = {resolve: resolveAck, reject: rejectAck};
      uploadAckRef.current = pending;
      const timeout = setTimeout(() => {
        if (uploadAckRef.current === pending) {
          uploadAckRef.current = null;
          rejectAck(new Error('Timed out waiting for backend upload acknowledgement'));
        }
      }, UPLOAD_ACK_TIMEOUT_MS);

      try {
        await uploadData(filteredPayload);
        await acknowledgement;
        return true;
      } catch (error) {
        console.error('[BLE] Filtered history upload failed', filteredPayload?.dataType, error);
        return false;
      } finally {
        clearTimeout(timeout);
        if (uploadAckRef.current === pending) uploadAckRef.current = null;
      }
    };

    const requestNextHistoryType = async session => {
      if (historySessionRef.current !== session || !isUploadingEnabledRef.current) return;
      const type = session.queue.shift();
      if (type === undefined) {
        console.info('[BLE] Current-month history sync complete');
        return;
      }

      session.activeType = type;
      session.activeTypes.add(type);
      const ok = await requestHistoryPage(session, type, 0);
      if (!ok) {
        session.activeTypes.delete(type);
        session.activeType = null;
        scheduleHistoryWork(session, () => requestNextHistoryType(session), HISTORY_TYPE_GAP_MS);
      }
    };

    const startHistorySync = device => {
      if (!isUploadingEnabledRef.current) return;
      stopHistorySync();
      const now = new Date();
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      const session = {
        deviceId: activeMacAddressRef.current || device?.uuid || device?.address || null,
        packetIds: new Set([device?.uuid, device?.address, lastConnectedAddressRef.current].filter(Boolean)),
        monthStart,
        queue: [...HISTORY_TYPES],
        timers: new Set(),
        activeTypes: new Set(),
        activeType: null,
        nextPageTimer: null,
      };
      historySessionRef.current = session;
      scheduleHistoryWork(session, () => requestNextHistoryType(session), HISTORY_START_DELAY_MS);
      callSdkFunction(getBatteryLevel, 'Get battery level');
      callSdkFunction(getDeviceVersion, 'Get device version');
    };

    const connectedSubscription = addBleListener(BleEvents.CONNECTED, async device => {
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
        verification = await connectionVerifierRef.current({device, macAddress});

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
      const resolvedBackendConfig = normalizeBackendConfig(
        backendConfig,
        verification?.deviceId,
      );
      const stableBackendDeviceId = verification?.deviceId || resolvedBackendConfig?.deviceId;
      if (!resolvedBackendConfig || !stableBackendDeviceId) {
        isUploadingEnabledRef.current = false;
        updateConnectionState('failed');
        setConnectionError('Pass a valid backend URL and stable backend deviceId in backendConfig before syncing.');
        return;
      }
      configureServer({
        ...resolvedBackendConfig,
        deviceId: stableBackendDeviceId,
        onSuccess: () => {
          const pending = uploadAckRef.current;
          uploadAckRef.current = null;
          pending?.resolve();
        },
        onError: (error, body) => {
          const pending = uploadAckRef.current;
          uploadAckRef.current = null;
          pending?.reject(error);
          console.error('[BLE] Backend upload failed', body?.dataType, error);
        },
      });

      isUploadingEnabledRef.current = true;
      updateConnectionState('connected');
      setConnectionError(null);

      await callSdkFunction(getBatteryLevel, 'Get battery level');
      await callSdkFunction(getDeviceVersion, 'Get device version');
      startRealtimeKeepAlive();

      const deviceId = macAddress || device?.uuid || device?.address || null;

      if (historySessionRef.current && historySessionRef.current.deviceId === deviceId) {
        return;
      }

      startHistorySync(device);
    });

    const rawSub = addBleListener(BleEvents.RAW_PACKET, () => {});

    const disconnectedSubscription = addBleListener(BleEvents.DISCONNECTED, option => {
      const disconnectedId = option?.uuid || option?.address;
      const activeId = activeMacAddressRef.current || historySessionRef.current?.deviceId;

      if (disconnectedId && activeId && disconnectedId !== activeId && disconnectedId !== lastConnectedAddressRef.current) {
        return;
      }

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
      const session = historySessionRef.current;
      const type = Number(payload?.dataType);
      const packetId = payload?.uuid || payload?.address;
      if (packetId && session?.packetIds?.size && !session.packetIds.has(packetId)) {
        return;
      }
      if (isUploadingEnabledRef.current && session?.activeType === type) {
        const filteredPayload = filterPayloadToMonth(payload, session.monthStart);
        if (filteredPayload) {
          const identity = bandIdentityRef.current || {};
          const packetWithBandIdentity = {
            ...filteredPayload,
            uuid: identity.uuid || filteredPayload.uuid,
            name: identity.name || filteredPayload.name,
            address: identity.address || identity.uuid || filteredPayload.address,
            macAddress: identity.macAddress || filteredPayload.macAddress,
          };
          const uploaded = await uploadFilteredPage(packetWithBandIdentity);
          if (!uploaded) {
            setConnectionError(`History upload failed for data type ${type}; sync stopped. Reconnect to retry.`);
            return;
          }
        }

        if (payload?.dataEnd === true) {
          session.activeTypes.delete(type);
          session.activeType = null;
          scheduleHistoryWork(session, () => requestNextHistoryType(session), HISTORY_TYPE_GAP_MS);
        } else if (payload?.dataEnd === false && session.nextPageTimer === null) {
          session.nextPageTimer = scheduleHistoryWork(
            session,
            async () => {
              session.nextPageTimer = null;
              if (historySessionRef.current !== session || !isUploadingEnabledRef.current || session.activeType !== type) return;
              const ok = await requestHistoryPage(session, type, 2);
              if (!ok) {
                session.activeTypes.delete(type);
                session.activeType = null;
                scheduleHistoryWork(session, () => requestNextHistoryType(session), HISTORY_TYPE_GAP_MS);
              }
            },
            HISTORY_PAGE_DELAY_MS,
          );
        }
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
      dispatch(removeBandDetails());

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

