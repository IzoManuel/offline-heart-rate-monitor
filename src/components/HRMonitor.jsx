import React, { useState, useEffect, useRef, useMemo } from 'react';
import ConnectionButton from './ConnectionButton';
import HRVAnalysis from './HRVAnalysis';
import RespiratoryAnalysis from './RespiratoryAnalysis';
import DDFAAnalysis from './DDFAAnalysis';
import TrendGraph from './TrendGraph';
import ScreenReaderControls from './ScreenReaderControls';
import AverageScopeControls from './AverageScopeControls';
import WebAlarmControls from './WebAlarmControls';
import StorageDiagnostics from './StorageDiagnostics';
import DashboardTabs from './DashboardTabs';
import {
  connectToHeartRateMonitor,
  startHeartRateNotifications,
  stopHeartRateNotifications,
  disconnectDevice,
  readBatteryLevel,
  readDeviceInformation,
  readBodySensorLocation
} from '../utils/bluetooth';
import debugRecorder from '../utils/debugBluetooth';
import {
  ANALYSIS_REFRESH_INTERVAL,
  ANALYSIS_WINDOW_DURATION,
  analyzeRollingWindow,
  appendRollingReading,
  isRollingWindowReady,
  pruneRollingReadings,
} from '../utils/rollingAnalysis';
import { EMPTY_HEART_RATE_STATS, updateHeartRateStats, updateExtrema } from '../utils/sessionExtrema';
import {
  clearSessionSnapshot,
  createSessionSnapshot,
  loadSessionSnapshot,
  saveSessionSnapshot
} from '../utils/sessionStorage';
import {
  CHART_POINT_LIMIT,
  boundChartPoints,
  clearChartPoints,
  compactChartPoints,
  loadChartPoints,
  saveChartPoint
} from '../utils/chartStorage';

function HRMonitor() {
  const [isConnected, setIsConnected] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [currentHR, setCurrentHR] = useState(0);
  const [heartRateStats, setHeartRateStats] = useState(EMPTY_HEART_RATE_STATS);
  const [deviceName, setDeviceName] = useState('');
  const [batteryLevel, setBatteryLevel] = useState(null);
  const [deviceInfo, setDeviceInfo] = useState({});
  const [sensorLocation, setSensorLocation] = useState(null);
  const [error, setError] = useState('');
  const [server, setServer] = useState(null);
  const [characteristic, setCharacteristic] = useState(null);
  const [sessionStartedAt, setSessionStartedAt] = useState(null);
  const [savedSession, setSavedSession] = useState(() => loadSessionSnapshot());
  const isPlaybackMode = useRef(false);

  // Rolling HRV and breathing-rate analysis state
  const [analysisStartedAt, setAnalysisStartedAt] = useState(null);
  const [hrvClock, setHRVClock] = useState(Date.now());
  const [hrvReadings, setHRVReadings] = useState([]);
  const [hrvResults, setHRVResults] = useState(null);
  const [rmssdExtrema, setRMSSDExtrema] = useState(null);
  const [ddfaExtrema, setDDFAExtrema] = useState(null);
  const [sdnnExtrema, setSDNNExtrema] = useState(null);
  const [brpmExtrema, setBRPMExtrema] = useState(null);
  const [chartPoints, setChartPoints] = useState([]);
  const [averageScope, setAverageScope] = useState({ values: {}, label: 'Current Session' });
  const hrvReadingsRef = useRef([]);
  const lastAnalysisAtRef = useRef(null);
  const lastPublishedReadingsAtRef = useRef(null);
  const currentHRRef = useRef(0);
  const hrvResultsRef = useRef(null);

  const collectRRReading = (data, receivedAt = Date.now()) => {
    if (!data.rrIntervals?.length) return;

    appendRollingReading(hrvReadingsRef.current, data, receivedAt);
  };

  // The Linux memory soak harness drives this same state/update path without
  // requiring a physical Bluetooth device. It is only exposed by the Electron
  // preload when HR_MONITOR_SOAK=1.
  useEffect(() => {
    if (!window.electronAPI?.isSoakTest) return undefined;
    const start = event => {
      const startedAt = Number.isFinite(event?.detail?.startedAt) ? event.detail.startedAt : Date.now();
      setIsConnected(true);
      setCurrentHR(0);
      setHeartRateStats(EMPTY_HEART_RATE_STATS);
      setSessionStartedAt(startedAt);
      setHRVResults(null);
      setRMSSDExtrema(null);
      setDDFAExtrema(null);
      setSDNNExtrema(null);
      setBRPMExtrema(null);
      setError('');
    };
    const reading = event => {
      const data = event.detail;
      if (!data || !Number.isFinite(data.heartRate)) return;
      setCurrentHR(data.heartRate);
      setHeartRateStats(previous => updateHeartRateStats(previous, data.heartRate, Date.now()));
      collectRRReading(data, data.receivedAt);
    };
    const chartPoint = event => {
      if (event.detail) saveChartPoint(event.detail);
    };
    window.addEventListener('hr-monitor-soak-start', start);
    window.addEventListener('hr-monitor-soak-reading', reading);
    window.addEventListener('hr-monitor-soak-chart-point', chartPoint);
    return () => {
      window.removeEventListener('hr-monitor-soak-start', start);
      window.removeEventListener('hr-monitor-soak-reading', reading);
      window.removeEventListener('hr-monitor-soak-chart-point', chartPoint);
    };
  }, []);

  const processRollingAnalysis = now => {
    if (!isConnected || analysisStartedAt === null) return;
    setHRVClock(now);
    const retained = pruneRollingReadings(hrvReadingsRef.current, now);
    hrvReadingsRef.current = retained;
    if (lastPublishedReadingsAtRef.current === null || now - lastPublishedReadingsAtRef.current >= ANALYSIS_REFRESH_INTERVAL) {
      setHRVReadings(retained);
      lastPublishedReadingsAtRef.current = now;
    }
    if (!isRollingWindowReady(analysisStartedAt, now)) return;
    if (now - lastAnalysisAtRef.current < ANALYSIS_REFRESH_INTERVAL) return;
    const results = analyzeRollingWindow(retained, now);
    setHRVResults(results);
    if (!results.error) {
      if (results.ddfa?.available) setDDFAExtrema(previous => updateExtrema(previous, results.ddfa.alpha10, now));
      setRMSSDExtrema(previous => updateExtrema(previous, results.rmssd, now));
      setSDNNExtrema(previous => updateExtrema(previous, results.sdnn, now));
    }
    if (results.respiration.available) setBRPMExtrema(previous => updateExtrema(previous, results.respiration.breathsPerMinute, now));
    lastAnalysisAtRef.current = now;
  };

  useEffect(() => {
    if (!window.electronAPI?.isSoakTest) return undefined;
    const tick = event => processRollingAnalysis(event.detail?.now ?? Date.now());
    window.addEventListener('hr-monitor-soak-tick', tick);
    return () => window.removeEventListener('hr-monitor-soak-tick', tick);
  }, [isConnected, analysisStartedAt]);

  const stats = heartRateStats;

  // Register playback callbacks with debug system
  useEffect(() => {
    // Register UI integration callbacks with hrDebug
    debugRecorder.registerUICallbacks({
      onStart: async (sessionData) => {
        // Set up playback mode
        isPlaybackMode.current = true;
        setDeviceName(sessionData.deviceName + ' (Playback)');
        setIsConnected(true);
        setCurrentHR(0);
        setHeartRateStats(EMPTY_HEART_RATE_STATS);
        setSessionStartedAt(Date.now());
        setHRVResults(null);
        setRMSSDExtrema(null);
        setDDFAExtrema(null);
        setSDNNExtrema(null);
        setBRPMExtrema(null);
        setHRVReadings([]);
        setError('');
      },
      onReading: (data) => {
        // Playback reading callback
        setCurrentHR(data.heartRate);
        setHeartRateStats(previous => updateHeartRateStats(previous, data.heartRate, Date.now()));

        collectRRReading(data);
      },
      onComplete: () => {
        // Playback end callback
        console.log('📊 Playback completed');
        setDeviceName(prev => prev + ' - Completed');
      },
      onStop: () => {
        handleDisconnect();
      },
      onError: (error) => {
        setError('Failed to load recording: ' + error.message);
        console.error('Playback error:', error);
      }
    });

    return () => {
      debugRecorder.unregisterUICallbacks();
    };
  }, []);

  // Handle disconnection events
  useEffect(() => {
    if (!server) return;

    const handleGattDisconnect = () => {
      setIsConnected(false);
      setCurrentHR(0);
      setDeviceName('');
      setBatteryLevel(null);
      setDeviceInfo({});
      setSensorLocation(null);
      setServer(null);
      setCharacteristic(null);
      setError('Sensor disconnected. Connect again to resume live measurements.');
    };

    server.device.addEventListener('gattserverdisconnected', handleGattDisconnect);

    return () => {
      server.device.removeEventListener('gattserverdisconnected', handleGattDisconnect);
    };
  }, [server]);

  // Periodic battery level polling (every 60 seconds)
  useEffect(() => {
    if (!server || !isConnected || isPlaybackMode.current) return;

    const pollBattery = async () => {
      const battery = await readBatteryLevel(server);
      if (battery !== null) {
        setBatteryLevel(battery);
      }
    };

    // Poll immediately, then every 60 seconds
    pollBattery();
    const interval = setInterval(pollBattery, 60000);

    return () => clearInterval(interval);
  }, [server, isConnected]);

  const handleConnect = async () => {
    setIsConnecting(true);
    setError('');

    try {
      // Connect to device
      const gattServer = await connectToHeartRateMonitor();
      setCurrentHR(0);
      setHeartRateStats(EMPTY_HEART_RATE_STATS);
      setSessionStartedAt(Date.now());
      setHRVResults(null);
      setRMSSDExtrema(null);
      setDDFAExtrema(null);
      setSDNNExtrema(null);
      setBRPMExtrema(null);
      setServer(gattServer);
      const deviceNameStr = gattServer.device.name || 'Unknown Device';
      setDeviceName(deviceNameStr);

      // Set connected device for debug recorder
      debugRecorder.setConnectedDevice(deviceNameStr);

      // Read initial battery level
      const battery = await readBatteryLevel(gattServer);
      setBatteryLevel(battery);

      // Read device information and sensor location
      const devInfo = await readDeviceInformation(gattServer);
      setDeviceInfo(devInfo);

      const location = await readBodySensorLocation(gattServer);
      setSensorLocation(location);

      // Start receiving heart rate data
      const char = await startHeartRateNotifications(gattServer, (data) => {
        // Record data for debugging (only if recording is active)
        debugRecorder.recordReading(data);

        setCurrentHR(data.heartRate);
        setHeartRateStats(previous => updateHeartRateStats(previous, data.heartRate, Date.now()));

        collectRRReading(data);
      });

      setCharacteristic(char);
      setIsConnected(true);
    } catch (err) {
      const disconnected = /GATT Server is disconnected|not connected|disconnected/i.test(err?.message || '');
      setIsConnected(false);
      setServer(null);
      setCharacteristic(null);
      setError(disconnected
        ? 'Sensor disconnected during setup. Reconnect to resume live measurements.'
        : (err.message || 'Failed to connect to heart rate monitor'));
      console.error('Connection error:', err);
    } finally {
      setIsConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    try {
      // Stop debug recording if active
      if (debugRecorder.getStatus().isRecording) {
        debugRecorder.stopRecording();
      }

      // Stop playback if active
      if (isPlaybackMode.current) {
        debugRecorder.stopPlayback();
        isPlaybackMode.current = false;
      } else {
        // Only disconnect real device if not in playback mode
        if (characteristic) {
          await stopHeartRateNotifications(characteristic);
        }
        if (server) {
          disconnectDevice(server);
        }
      }

      setIsConnected(false);
      setCurrentHR(0);
      setDeviceName('');
      setBatteryLevel(null);
      setDeviceInfo({});
      setSensorLocation(null);
      setServer(null);
      setCharacteristic(null);

      // Clear connected device from debug recorder
      debugRecorder.setConnectedDevice('');
    } catch (err) {
      setError('Error disconnecting: ' + err.message);
    }
  };

  // Start a fresh rolling analysis session whenever a device connects.
  useEffect(() => {
    if (!isConnected) {
      setAnalysisStartedAt(null);
      setHRVReadings([]);
      hrvReadingsRef.current = [];
      lastAnalysisAtRef.current = null;
      lastPublishedReadingsAtRef.current = null;
      return;
    }

    const startedAt = Date.now();
    setAnalysisStartedAt(startedAt);
    setHRVClock(startedAt);
    setHRVReadings([]);
    hrvReadingsRef.current = [];
    setHRVResults(null);
    setRMSSDExtrema(null);
    setDDFAExtrema(null);
    setSDNNExtrema(null);
    setBRPMExtrema(null);
    lastAnalysisAtRef.current = startedAt;
    lastPublishedReadingsAtRef.current = startedAt;
  }, [isConnected]);

  // Recompute one bounded two-minute rolling window every five seconds.
  useEffect(() => {
    if (!isConnected || analysisStartedAt === null) return;

    const timer = setInterval(() => {
      processRollingAnalysis(Date.now());
    }, 1000);

    return () => clearInterval(timer);
  }, [isConnected, analysisStartedAt]);

  const analysisState = useMemo(() => {
    if (!isConnected || analysisStartedAt === null) {
      return { isRunning: false, duration: 0, elapsed: 0, rrCount: 0, nextRefreshIn: 0 };
    }

    const elapsed = Math.min(hrvClock - analysisStartedAt, ANALYSIS_WINDOW_DURATION);
    const rrCount = hrvReadings.flatMap(r => r.rrIntervals || []).length;
    const sinceLastAnalysis = hrvClock - (lastAnalysisAtRef.current ?? analysisStartedAt);

    return {
      isRunning: true,
      duration: ANALYSIS_WINDOW_DURATION,
      elapsed,
      rrCount,
      nextRefreshIn: Math.max(0, ANALYSIS_REFRESH_INTERVAL - sinceLastAnalysis)
    };
  }, [isConnected, analysisStartedAt, hrvClock, hrvReadings]);

  useEffect(() => {
    currentHRRef.current = currentHR;
    hrvResultsRef.current = hrvResults;
  }, [currentHR, hrvResults]);

  useEffect(() => {
    if (!isConnected || !sessionStartedAt) return;

    const sample = () => {
      if (!currentHRRef.current) return;
      const results = hrvResultsRef.current;
      const point = {
        sessionStartedAt,
        timestamp: Date.now(),
        heartRate: currentHRRef.current,
        ddfaAlpha10: results?.ddfa?.available ? results.ddfa.alpha10 : null,
        rmssd: results && !results.error ? results.rmssd : null,
        sdnn: results && !results.error ? results.sdnn : null,
        brpm: results?.respiration?.available
          ? results.respiration.breathsPerMinute
          : null
      };
      setChartPoints(previous => previous.length >= CHART_POINT_LIMIT
        ? compactChartPoints([...previous, point])
        : boundChartPoints([...previous, point]));
      saveChartPoint(point);
    };

    const timer = setInterval(sample, ANALYSIS_REFRESH_INTERVAL);
    return () => clearInterval(timer);
  }, [isConnected, sessionStartedAt]);

  // History is independent of Bluetooth. Load it when the dashboard starts so
  // the Trends tab is available before a sensor is connected, and keep it
  // available after disconnecting.
  useEffect(() => {
    let active = true;
    loadChartPoints().then(points => {
      if (active) setChartPoints(points);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!isConnected || !sessionStartedAt || heartRateStats.count === 0) return;

    const snapshot = createSessionSnapshot({
      sessionStartedAt,
      currentHR,
      stats,
      readingsCount: heartRateStats.count,
      analysisResults: hrvResults,
      ddfaExtrema,
      rmssdExtrema,
      sdnnExtrema,
      brpmExtrema
    });
    saveSessionSnapshot(snapshot);
    setSavedSession(snapshot);
  }, [
    isConnected,
    sessionStartedAt,
    currentHR,
    stats,
    heartRateStats.count,
    hrvResults,
    ddfaExtrema,
    rmssdExtrema,
    sdnnExtrema,
    brpmExtrema
  ]);

  const handleClearSavedData = () => {
    clearSessionSnapshot();
    clearChartPoints();
    setSavedSession(null);
    setChartPoints([]);
  };

  const displayedCurrentHR = isConnected ? currentHR : savedSession?.currentHR ?? 0;
  const displayedStats = isConnected ? stats : savedSession?.stats;
  const displayedReadingsCount = isConnected
    ? heartRateStats.count
    : savedSession?.readingsCount ?? 0;
  const displayedResults = isConnected ? hrvResults : savedSession?.analysisResults;
  const displayedRMSSDExtrema = isConnected ? rmssdExtrema : savedSession?.rmssdExtrema;
  const displayedDDFAExtrema = isConnected ? ddfaExtrema : savedSession?.ddfaExtrema;
  const displayedSDNNExtrema = isConnected ? sdnnExtrema : savedSession?.sdnnExtrema;
  const displayedBRPMExtrema = isConnected ? brpmExtrema : savedSession?.brpmExtrema;
  const hasDisplayedData = isConnected || Boolean(savedSession) || chartPoints.length > 0;
  const scopedAverage = key => averageScope.values[key];
  const screenReaderSnapshot = {
    ddfaAlpha10: displayedResults?.ddfa?.alpha10 ?? displayedResults?.ddfaAlpha10,
    rmssd: displayedResults?.rmssd,
    sdnn: displayedResults?.sdnn,
    heartRate: displayedCurrentHR,
    brpm: displayedResults?.respiration?.breathsPerMinute ?? displayedResults?.brpm
  };
  useEffect(() => {
    window.electronAPI?.updateTrayMetrics?.({ ...screenReaderSnapshot, connected: isConnected });
  }, [isConnected, screenReaderSnapshot.ddfaAlpha10, screenReaderSnapshot.rmssd, screenReaderSnapshot.sdnn, screenReaderSnapshot.heartRate, screenReaderSnapshot.brpm]);

  return (
    <div className="hr-monitor">
      <header className="header">
        <h1>Offline Heart Rate Monitor</h1>
      </header>

      <main className="main-content">
        <section className="dashboard-connection" aria-label="Connection">
          <ConnectionButton
          isConnected={isConnected}
          isConnecting={isConnecting}
          deviceName={deviceName}
          batteryLevel={batteryLevel}
          deviceInfo={deviceInfo}
          sensorLocation={sensorLocation}
          currentHR={displayedCurrentHR}
          analysisResults={displayedResults}
          heartRateStats={displayedStats}
          ddfaExtrema={displayedDDFAExtrema}
          rmssdExtrema={displayedRMSSDExtrema}
          sdnnExtrema={displayedSDNNExtrema}
          brpmExtrema={displayedBRPMExtrema}
          averageOverrides={averageScope.values}
          averageLabel={averageScope.label}
          savedSession={isConnected ? null : savedSession}
          onClearSavedData={handleClearSavedData}
          onConnect={handleConnect}
            onDisconnect={handleDisconnect}
          />

          {error && (
            <div className="error-message">
              {error}
            </div>
          )}
        </section>

        <>
            <DashboardTabs
              overview={(
                <section className="dashboard-workspace" aria-label="Current Metrics">
                  <section className="dashboard-metrics">
                <DDFAAnalysis results={displayedResults} extrema={displayedDDFAExtrema} averageOverride={scopedAverage('ddfaAlpha10')} />
                <HRVAnalysis
                  isConnected={isConnected}
                  analysisState={analysisState}
                  results={displayedResults}
                  rmssdExtrema={displayedRMSSDExtrema}
                  sdnnExtrema={displayedSDNNExtrema}
                  averageOverride={scopedAverage('rmssd')}
                  sdnnAverageOverride={scopedAverage('sdnn')}
                />
                <RespiratoryAnalysis
                  results={displayedResults}
                  rrCount={isConnected ? analysisState.rrCount : 0}
                  brpmExtrema={displayedBRPMExtrema}
                  averageOverride={scopedAverage('brpm')}
                />
                  </section>
                </section>
              )}
              tools={(
                <aside className="dashboard-tools" aria-label="Controls">
                <AverageScopeControls points={chartPoints} sessionStartedAt={sessionStartedAt ?? savedSession?.sessionStartedAt} onChange={setAverageScope} />
                <ScreenReaderControls snapshot={screenReaderSnapshot} disabled={!hasDisplayedData} />
                <WebAlarmControls snapshot={screenReaderSnapshot} />
                <StorageDiagnostics />
                </aside>
              )}
              trends={(
                <section className="dashboard-trends" aria-label="Trends">
                  <TrendGraph points={chartPoints} />
                </section>
              )}
            />
        </>

        {!isConnected && !error && !savedSession && (
          <div className="info-message">
            <p>Make sure your heart rate monitor is turned on and in pairing mode</p>
            <p>This app requires a browser with Web Bluetooth support (Chrome or Edge)</p>
            <p>Linux users: Enable Web Bluetooth at <code>chrome://flags#enable-experimental-web-platform-features</code></p>
          </div>
        )}
      </main>

      <footer className="footer">
        <p>© 2025. Licensed under MIT.</p>
      </footer>
    </div>
  );
}

export default HRMonitor;
