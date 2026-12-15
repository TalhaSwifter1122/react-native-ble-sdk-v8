import React, {createContext, useContext, useEffect, useState, useCallback, useRef, useMemo} from 'react';

import {
  BleEvents,
  addBleListener,
  connect,
  disconnect,
  setRealtimeData,
  setRawPacketLoggingEnabled,
  configureServer,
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
const REALTIME_KEEPALIVE_MS = 30000;
const REALTIME_UI_FLUSH_MS = 250;
const MAC_ADDRESS_RETRY_DELAY_MS = 400;
const BASELINE_HR = 65;

// Read the distinct manual SpO₂ stream only where the SDK exposes it.
const HISTORY_TYPES = [41, 27, 81, 82, 25, 26, 30, 28, 29, 45, 46, 48]
  .filter(type => type !== 46 || Platform.OS !== 'android');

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
  const historyPlanRef = useRef(null);
  const connectionGenerationRef = useRef(0);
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

    const startHistorySync = (device, uploadConfig) => {
      stopHistorySync();
      stopRealtimeKeepAlive();
      const startDate = new Date();
      startDate.setHours(0, 0, 0, 0);
      startDate.setDate(startDate.getDate() - 6);
      const identity = {...bandIdentityRef.current};
      const scope = JSON.stringify([
        uploadConfig.baseUrl, uploadConfig.endpoint, uploadConfig.deviceId,
        identity.macAddress, startDate.toISOString(),
      ]);
      let plan = historyPlanRef.current;
      if (!plan || plan.scope !== scope || plan.authToken !== uploadConfig.authToken) {
        plan = {
          scope,
          authToken: uploadConfig.authToken,
          remaining: new Set(HISTORY_TYPES),
          failures: new Map(),
        };
        historyPlanRef.current = plan;
      }
      const session = {
        identity,
        uploadConfig,
        configuredDeviceId: backendConfigRef.current?.deviceId,
        packetIds: new Set([device?.uuid, device?.address, lastConnectedAddressRef.current].filter(Boolean)),
        activeType: null,
      };
      historySessionRef.current = session;
      session.startTimer = setTimeout(async () => {
        try {
          await plan.inFlight?.catch(() => {});
          for (const type of plan.remaining) {
            if (historySessionRef.current !== session) return;
            session.activeType = type;
            plan.remaining.delete(type);
            plan.failures.set(type, 'INTERRUPTED');
            console.info('RESULTINSYC', {stage: 'START', type});
            try {
              plan.inFlight = syncHistoryByType(type, {
                startDate,
                deviceId: uploadConfig.deviceId,
                upload: uploadConfig,
                maxPages: HISTORY_MAX_PAGES,
                timeoutMs: 30000,
                retries: 1,
              });
              const result = await plan.inFlight;
              plan.failures.delete(type);
              console.info('RESULTINSYC', {stage: 'DONE', type, ...result});
            } catch (error) {
              const code = error?.code || 'FAILED';
              plan.failures.set(type, code);
              console.warn('RESULTINSYC', {stage: 'FAILED', type, code, result: error?.result});
              // The disconnect event may arrive after the SDK rejects the read.
              if (code === 'DISCONNECTED') return;
            } finally {
              plan.inFlight = null;
              session.activeType = null;
            }
          }
          if (historySessionRef.current === session) {
            const failed = [...plan.failures].map(([type, code]) => type + ' (' + code + ')');
            setConnectionError(failed.length ? 'History sync incomplete for ' + failed.join(', ') + '.' : null);
            historyPlanRef.current = null;
          }
        } finally {
          if (historySessionRef.current === session) {
            historySessionRef.current = null;
            startRealtimeKeepAlive();
          }
        }
      }, HISTORY_START_DELAY_MS);
    };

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

      // Each managed history call owns its upload and measurement-date filtering.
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
        retryCount: resolvedBackendConfig.retryCount ?? 1,
      };
      stopAutoUpload();
      configureServer(uploadConfig);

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
      const session = historySessionRef.current;
      const packetId = payload?.uuid || payload?.address;
      if (packetId && session?.packetIds.size && !session.packetIds.has(packetId)) return;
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
