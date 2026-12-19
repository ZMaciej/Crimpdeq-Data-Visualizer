import { decodeBatteryResponse } from './battery.js';
import { decodeMeasurements, Session } from './session.js';

const SERVICE = '7e4e1701-1ea6-40c9-9dcc-13d34ffead57';
const DATA = '7e4e1702-1ea6-40c9-9dcc-13d34ffead57';
const CONTROL = '7e4e1703-1ea6-40c9-9dcc-13d34ffead57';
const COMMAND = { tare: 100, start: 101, stop: 102, batteryVoltage: 111, batteryStatus: 0x77 };
const COMMAND_DELAY_MS = 200;
const BATTERY_STATUS_TIMEOUT_MS = 100;
const BATTERY_RESPONSE_TIMEOUT_MS = 3000;
const GAUGE_ENABLED_KEY = 'crimpdeq-data-visualizer.gauge-enabled';
const GAUGE_TARGET_KEY = 'crimpdeq-data-visualizer.gauge-target';
const $ = id => document.getElementById(id);
const connectButton = $('connect');
const tareButton = $('tare');
const startButton = $('start');
const stopButton = $('stop');
const batteryStatus = $('battery-status');
const canvas = $('chart');
const sessionHistoryBody = $('session-history-body');
const gaugeToggle = $('gauge-enabled');
const gaugeContent = $('gauge-content');
const gaugeTargetInput = $('gauge-target');
const gaugeNeedle = $('gauge-needle');
let device = null;
let control = null;
let data = null;
let disconnectHandler = null;
let connectionGeneration = 0;
let running = false;
let busy = false;
let batteryTimer = null;
let batteryTimeout = null;
let batteryRequest = null;
let hasBatteryReading = false;
let session = new Session();
let sessionActive = false;
let completedSessions = [];
let sessionStartedAt = null;
let frame = null;

function setNotice(message, error = false) {
  const notice = $('notice');
  notice.textContent = message;
  notice.hidden = !message;
  notice.classList.toggle('notice-error', error);
}

function loadGaugeSettings() {
  let enabled = true;
  let target = 0;
  try {
    const savedEnabled = localStorage.getItem(GAUGE_ENABLED_KEY);
    const savedTarget = localStorage.getItem(GAUGE_TARGET_KEY);
    if (savedEnabled !== null) enabled = savedEnabled === 'true';
    if (savedTarget !== null && Number.isFinite(Number(savedTarget))) target = Number(savedTarget);
  } catch (error) {
    setNotice(`Could not load gauge settings: ${error.message}`, true);
  }
  gaugeToggle.checked = enabled;
  gaugeContent.hidden = !enabled;
  gaugeTargetInput.value = String(target);
}

function saveGaugeSettings() {
  try {
    localStorage.setItem(GAUGE_ENABLED_KEY, String(gaugeToggle.checked));
    if (Number.isFinite(gaugeTargetInput.valueAsNumber)) {
      localStorage.setItem(GAUGE_TARGET_KEY, String(gaugeTargetInput.valueAsNumber));
    }
  } catch (error) {
    setNotice(`Could not save gauge settings: ${error.message}`, true);
  }
}

function updateGauge(value) {
  const target = gaugeTargetInput.valueAsNumber;
  if (!Number.isFinite(target) || value === null) {
    gaugeNeedle.setAttribute('hidden', '');
    return;
  }

  const offset = value - target;
  const position = offset < -1
    ? 0.25 / Math.abs(offset)
    : offset > 1
      ? 1 - 0.25 / offset
      : 0.5 + offset * 0.25;
  gaugeNeedle.setAttribute('transform', `translate(${position * 280 - 140} 0)`);
  gaugeNeedle.removeAttribute('hidden');
}

loadGaugeSettings();
gaugeToggle.addEventListener('change', () => {
  gaugeContent.hidden = !gaugeToggle.checked;
  saveGaugeSettings();
});
gaugeTargetInput.addEventListener('input', () => {
  updateGauge(session.current);
  saveGaugeSettings();
});

function createWakeLockManager() {
  const isSupported = 'wakeLock' in navigator;
  const noSleep = window.NoSleep ? new window.NoSleep() : null;
  let active = false;
  let userActivated = false;
  let lock = null;
  let requesting = false;
  let fallbackEnabled = false;
  let fallbackRequest = null;
  let fallbackGeneration = 0;

  function enableFallback() {
    if (!noSleep || fallbackEnabled || fallbackRequest) return;
    const generation = ++fallbackGeneration;
    try {
      fallbackRequest = Promise.resolve(noSleep.enable())
        .then(() => {
          if (generation === fallbackGeneration) fallbackEnabled = true;
        })
        .catch(error => {
          if (generation === fallbackGeneration &&
            (userActivated || (error.name !== 'NotAllowedError' && error.name !== 'AbortError'))) {
            setNotice(`Could not enable background media: ${error.message}`, true);
          }
        })
        .finally(() => {
          if (generation === fallbackGeneration) fallbackRequest = null;
        });
    } catch (error) {
      if (userActivated || (error.name !== 'NotAllowedError' && error.name !== 'AbortError')) {
        setNotice(`Could not enable background media: ${error.message}`, true);
      }
    }
  }

  function disableFallback() {
    if (!noSleep || (!fallbackEnabled && !fallbackRequest)) return;
    fallbackGeneration++;
    fallbackEnabled = false;
    fallbackRequest = null;
    try {
      noSleep.disable();
    } catch (error) {
      setNotice(`Could not stop background media: ${error.message}`, true);
    }
  }

  async function releaseLock() {
    if (!lock) return;
    const activeLock = lock;
    lock = null;
    try {
      await activeLock.release();
    } catch (error) {
      if (error.name !== 'NotAllowedError' && error.name !== 'AbortError') {
        setNotice(`Could not release screen wake lock: ${error.message}`, true);
      }
    }
  }

  async function requestLock() {
    if (!isSupported || !active || document.visibilityState !== 'visible' || lock || requesting) return;
    requesting = true;
    try {
      const requestedLock = await navigator.wakeLock.request('screen');
      if (!active || document.visibilityState !== 'visible') {
        await requestedLock.release();
        return;
      }
      lock = requestedLock;
      requestedLock.addEventListener('release', () => {
        if (lock !== requestedLock) return;
        lock = null;
        if (active && document.visibilityState === 'visible') {
          enableFallback();
          void requestLock();
        }
      });
    } catch (error) {
      if (userActivated) enableFallback();
      if (!noSleep && active) {
        setNotice(`Could not keep the screen awake: ${error.message}`, true);
      }
    } finally {
      requesting = false;
    }
  }

  function setActive(nextActive, fromUserGesture = false) {
    active = nextActive;
    if (fromUserGesture) userActivated = true;
    if (active && document.visibilityState === 'visible') {
      enableFallback();
      if (!isSupported && !noSleep) {
        setNotice('Screen wake prevention is not supported in this browser.', true);
      }
      void requestLock();
    } else {
      void releaseLock();
      disableFallback();
    }
  }

  return { setActive };
}

const wakeLockManager = createWakeLockManager();
if (document.visibilityState === 'visible') wakeLockManager.setActive(true);
document.addEventListener('touchstart', () => wakeLockManager.setActive(document.visibilityState === 'visible', true), { passive: true });
document.addEventListener('pointerdown', () => wakeLockManager.setActive(document.visibilityState === 'visible', true), { passive: true });
document.addEventListener('keydown', () => wakeLockManager.setActive(document.visibilityState === 'visible', true));
document.addEventListener('visibilitychange', () => wakeLockManager.setActive(document.visibilityState === 'visible'));

function updateControls() {
  const connected = Boolean(device?.gatt.connected && control);
  connectButton.disabled = busy || !navigator.bluetooth;
  connectButton.textContent = connected ? 'Disconnect' : 'Connect device';
  tareButton.disabled = busy || !connected;
  startButton.disabled = busy || !connected;
  startButton.textContent = running ? 'Restart' : 'Start';
  stopButton.disabled = busy || !connected || !running;
  $('connection-status').classList.toggle('connected', connected);
  $('status-text').textContent = connected ? (device.name || 'Connected') : 'Not connected';
  batteryStatus.hidden = !connected;
}

function formatTime(seconds) {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function formatSessionStart(date) {
  const twoDigits = value => String(value).padStart(2, '0');
  return `${twoDigits(date.getDate())}.${twoDigits(date.getMonth() + 1)} ${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}:${twoDigits(date.getSeconds())}`;
}

function updateDisplay() {
  const format = value => value === null ? '—' : value.toFixed(2);
  $('current').textContent = format(session.current);
  $('maximum').textContent = format(session.maximum);
  $('mean').textContent = format(session.mean);
  $('max-mean').textContent = format(session.maxMean);
  $('elapsed').textContent = formatTime(session.elapsed);
  updateGauge(session.current);
  drawChart();
  renderSessionHistory();
  frame = null;
}

function renderSessionHistory() {
  sessionHistoryBody.replaceChildren();
  const addRow = (label, values, isCurrent = false) => {
    const row = document.createElement('tr');
    if (isCurrent) row.classList.add('session-history-current');
    const labelCell = document.createElement('th');
    labelCell.scope = 'row';
    labelCell.textContent = label;
    row.append(labelCell);
    for (const value of [values.maximum, values.maxMean]) {
      const cell = document.createElement('td');
      cell.textContent = value === null ? '—' : value.toFixed(2);
      row.append(cell);
    }
    sessionHistoryBody.append(row);
  };

  if (sessionActive) addRow('Current session', session, true);
  for (const completed of completedSessions) {
    addRow(formatSessionStart(completed.startedAt), completed);
  }
  if (!sessionActive && completedSessions.length === 0) {
    const row = document.createElement('tr');
    row.classList.add('session-history-empty');
    const cell = document.createElement('td');
    cell.colSpan = 3;
    cell.textContent = 'No completed sessions yet.';
    row.append(cell);
    sessionHistoryBody.append(row);
  }
}

function completeSession() {
  if (!sessionActive) return;
  sessionActive = false;
  if (session.maximum !== null || session.maxMean !== null) {
    completedSessions.unshift({
      startedAt: sessionStartedAt,
      maximum: session.maximum,
      maxMean: session.maxMean
    });
  }
  sessionStartedAt = null;
  scheduleDisplay();
}

function scheduleDisplay() {
  if (frame === null) frame = requestAnimationFrame(updateDisplay);
}

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function drawChart() {
  const bounds = canvas.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(bounds.width * ratio);
  canvas.height = Math.round(bounds.height * ratio);
  const ctx = canvas.getContext('2d');
  ctx.scale(ratio, ratio);
  const width = bounds.width;
  const height = bounds.height;
  const left = 44;
  const right = 12;
  const top = 14;
  const bottom = 16;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const duration = Math.max(session.elapsed, 1);
  const x = time => left + Math.max(0, Math.min(1, time / duration)) * plotWidth;
  const samples = session.samples;
  const low = 0;
  let high = 0;
  for (const point of samples) {
    high = Math.max(high, point.weight);
  }
  high = Math.max(5, Math.ceil(high / 5) * 5);
  if (session.maxMeanStart !== null && session.maxMeanEnd !== null) {
    const rangeStart = x(session.maxMeanStart);
    const rangeEnd = x(session.maxMeanEnd);
    if (rangeEnd > rangeStart) {
      ctx.fillStyle = 'rgba(191, 135, 0, .16)';
      ctx.fillRect(rangeStart, top, rangeEnd - rangeStart, plotHeight);
      ctx.strokeStyle = '#bf8700';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(rangeStart, top);
      ctx.lineTo(rangeStart, top + plotHeight);
      ctx.moveTo(rangeEnd, top);
      ctx.lineTo(rangeEnd, top + plotHeight);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
  ctx.font = '11px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif';
  ctx.fillStyle = '#8c959f';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const y = top + plotHeight * i / 4;
    ctx.strokeStyle = '#eaeef2';
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(width - right, y);
    ctx.stroke();
    ctx.fillText(((high - (high - low) * i / 4)).toFixed(2), left - 8, y);
  }
  if (!samples.length) return;
  const y = weight => top + (high - Math.max(0, weight)) / (high - low) * plotHeight;
  ctx.strokeStyle = '#0969da';
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  samples.forEach((point, index) => {
    if (index === 0) ctx.moveTo(x(point.time), y(point.weight));
    else ctx.lineTo(x(point.time), y(point.weight));
  });
  ctx.stroke();
  if (session.maximumTime !== null) {
    const peakX = x(session.maximumTime);
    const peakY = y(session.maximum);
    ctx.strokeStyle = '#cf222e';
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(peakX, top);
    ctx.lineTo(peakX, top + plotHeight);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#cf222e';
    ctx.beginPath();
    ctx.arc(peakX, peakY, 5, 0, Math.PI * 2);
    ctx.fill();
  }
}

function clearBatteryRequest() {
  if (batteryTimeout !== null) clearTimeout(batteryTimeout);
  batteryTimeout = null;
  batteryRequest = null;
}

function stopBatteryRefresh() {
  if (batteryTimer !== null) clearInterval(batteryTimer);
  batteryTimer = null;
  clearBatteryRequest();
  hasBatteryReading = false;
  batteryStatus.textContent = '';
  batteryStatus.hidden = true;
}

async function requestBattery(kindOverride = null) {
  if (!device?.gatt.connected || !control || busy || batteryRequest) return;
  const requestedDevice = device;
  const kind = kindOverride || (requestedDevice.name?.toLowerCase().startsWith('crimpdeq') ? 'status' : 'voltage');
  const request = { device: requestedDevice, kind };
  batteryRequest = request;
  try {
    const command = kind === 'status' ? COMMAND.batteryStatus : COMMAND.batteryVoltage;
    await control.writeValue(new Uint8Array([command]));
  } catch (error) {
    if (batteryRequest === request) {
      clearBatteryRequest();
      if (!hasBatteryReading) batteryStatus.textContent = 'Battery unavailable';
      setNotice(`Could not read battery: ${error.message}`, true);
    }
    return;
  }
  if (batteryRequest === request) {
    batteryTimeout = setTimeout(() => {
      if (batteryRequest === request) {
        clearBatteryRequest();
        if (kind === 'status') {
          requestBattery('voltage');
        } else if (!hasBatteryReading) {
          batteryStatus.textContent = 'Battery unavailable';
        }
      }
    }, kind === 'status' ? BATTERY_STATUS_TIMEOUT_MS : BATTERY_RESPONSE_TIMEOUT_MS);
  }
}

function startBatteryRefresh() {
  stopBatteryRefresh();
  if (!device?.gatt.connected) return;
  batteryStatus.hidden = false;
  batteryStatus.textContent = 'Battery --%';
  hasBatteryReading = false;
  requestBattery();
  batteryTimer = setInterval(requestBattery, 10000);
}

function onData(event) {
  const view = event.target.value;
  if (!view.byteLength) return;
  if (view.byteLength && view.getUint8(0) === 4) {
    setNotice('Your device reports a low battery.', true);
    return;
  }
  if (batteryRequest) {
    const result = decodeBatteryResponse(view, batteryRequest.kind);
    if (result) {
      const estimate = result.estimated ? '~' : '';
      batteryStatus.textContent = `Battery ${estimate}${result.percent}%`;
      hasBatteryReading = true;
      clearBatteryRequest();
    }
  }
  const measurements = decodeMeasurements(view);
  if (!running) return;
  for (const sample of measurements) session.add(sample.weight, sample.timestamp);
  scheduleDisplay();
}

function resetConnection(disconnectedDevice, handler) {
  if (handler) disconnectedDevice.removeEventListener('gattserverdisconnected', handler);
  if (disconnectedDevice !== device || handler !== disconnectHandler) return false;
  completeSession();
  stopBatteryRefresh();
  if (data) data.removeEventListener('characteristicvaluechanged', onData);
  device = null;
  data = null;
  control = null;
  disconnectHandler = null;
  running = false;
  updateControls();
  return true;
}

function onDisconnected(disconnectedDevice, handler, generation) {
  if (!resetConnection(disconnectedDevice, handler)) return;
  if (generation === connectionGeneration) setNotice('Device disconnected. Connect again to start a new session.');
}

connectButton.addEventListener('click', async () => {
  if (device?.gatt.connected) {
    busy = true;
    updateControls();
    try {
      if (running) await control.writeValue(new Uint8Array([COMMAND.stop]));
    } catch {
      // Disconnect even if the device no longer accepts commands.
    } finally {
      device?.gatt.disconnect();
      busy = false;
      updateControls();
    }
    return;
  }
  if (device && !device.gatt.connected) resetConnection(device, disconnectHandler);
  const generation = ++connectionGeneration;
  let connectingDevice = null;
  let handler = null;
  busy = true;
  updateControls();
  try {
    connectingDevice = await navigator.bluetooth.requestDevice({
      filters: [{ services: [SERVICE] }, { namePrefix: 'Progressor' }, { namePrefix: 'Crimpdeq' }],
      optionalServices: [SERVICE]
    });
    device = connectingDevice;
    handler = () => onDisconnected(connectingDevice, handler, generation);
    disconnectHandler = handler;
    connectingDevice.addEventListener('gattserverdisconnected', handler);
    const server = await connectingDevice.gatt.connect();
    const service = await server.getPrimaryService(SERVICE);
    data = await service.getCharacteristic(DATA);
    control = await service.getCharacteristic(CONTROL);
    data.addEventListener('characteristicvaluechanged', onData);
    await data.startNotifications();
    await delay(COMMAND_DELAY_MS);
    setNotice('');
  } catch (error) {
    if (connectingDevice?.gatt.connected) connectingDevice.gatt.disconnect();
    if (connectingDevice) resetConnection(connectingDevice, handler);
    setNotice(error.name === 'NotFoundError' ? 'No device selected. Try connecting again.' : `Could not connect: ${error.message}`, error.name !== 'NotFoundError');
  } finally {
    busy = false;
    updateControls();
    if (device?.gatt.connected && control) startBatteryRefresh();
  }
});

tareButton.addEventListener('click', async () => {
  const activeControl = control;
  if (!activeControl || busy) return;
  busy = true;
  updateControls();
  const wasRunning = running;
  let stoppedForTare = false;
  let startAttempted = false;
  try {
    setNotice('');
    if (wasRunning) {
      await activeControl.writeValue(new Uint8Array([COMMAND.stop]));
      running = false;
      stoppedForTare = true;
      await delay(COMMAND_DELAY_MS);
      if (control !== activeControl || !device?.gatt.connected) throw new Error('Device disconnected.');
    }
    await activeControl.writeValue(new Uint8Array([COMMAND.tare]));
    if (control !== activeControl || !device?.gatt.connected) throw new Error('Device disconnected.');
    if (wasRunning) {
      completeSession();
      session = new Session();
      sessionStartedAt = new Date();
      sessionActive = true;
      scheduleDisplay();
      await delay(COMMAND_DELAY_MS);
      if (control !== activeControl || !device?.gatt.connected) throw new Error('Device disconnected.');
      startAttempted = true;
      running = true;
      await activeControl.writeValue(new Uint8Array([COMMAND.start]));
      stoppedForTare = false;
    }
    setNotice('');
  } catch (error) {
    let message = `Could not tare the sensor: ${error.message}`;
    if (stoppedForTare && !startAttempted && control === activeControl && device?.gatt.connected) {
      await delay(COMMAND_DELAY_MS);
      try {
        if (control !== activeControl || !device?.gatt.connected) throw new Error('Device disconnected.');
        startAttempted = true;
        running = true;
        await activeControl.writeValue(new Uint8Array([COMMAND.start]));
      } catch (resumeError) {
        running = false;
        completeSession();
        message += ` Could not resume the session: ${resumeError.message}`;
      }
    } else if (startAttempted) {
      running = false;
      completeSession();
    }
    setNotice(message, true);
  } finally {
    busy = false;
    updateControls();
  }
});

startButton.addEventListener('click', async () => {
  const activeControl = control;
  if (!activeControl) return;
  busy = true;
  updateControls();
  let streaming = false;
  try {
    if (running) {
      await activeControl.writeValue(new Uint8Array([COMMAND.stop]));
      running = false;
      completeSession();
      await delay(COMMAND_DELAY_MS);
    }
    if (control !== activeControl || !device?.gatt.connected) throw new Error('Device disconnected.');
    session = new Session();
    sessionStartedAt = new Date();
    sessionActive = true;
    scheduleDisplay();
    running = true;
    streaming = true;
    await activeControl.writeValue(new Uint8Array([COMMAND.start]));
    setNotice('');
  } catch (error) {
    running = false;
    if (streaming && control === activeControl) {
      try { await activeControl.writeValue(new Uint8Array([COMMAND.stop])); } catch {}
    }
    completeSession();
    setNotice(`Could not start the session: ${error.message}`, true);
  } finally {
    busy = false;
    updateControls();
  }
});

stopButton.addEventListener('click', async () => {
  const activeControl = control;
  if (!activeControl || !running) return;
  busy = true;
  updateControls();
  try {
    await activeControl.writeValue(new Uint8Array([COMMAND.stop]));
    if (control !== activeControl || !device?.gatt.connected) throw new Error('Device disconnected.');
    running = false;
    completeSession();
    setNotice('');
  } catch (error) {
    setNotice(`Could not stop the session: ${error.message}`, true);
  } finally {
    busy = false;
    updateControls();
  }
});

window.addEventListener('resize', scheduleDisplay);
if (!navigator.bluetooth) {
  setNotice('Web Bluetooth is unavailable. Use Chrome or Edge on a supported device over HTTPS or localhost.', true);
}
updateControls();
scheduleDisplay();
