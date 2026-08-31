// --- Configuration ---
const BOB_HOST = '192.168.4.1';
const API_BASE = `http://${BOB_HOST}`;   // was '' -> calling localhost:8008
const WS_URL = `ws://${BOB_HOST}/ws`;
const INITIAL_ZOOM = 18;
const ACCEL_STEP = 12;
const ACCEL_INTERVAL_MS = 40;
const LAUNCH_SPEED_FLOOR = 45;
const MIN_RECORDED_STEP_MS = 350;
const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 10000;

// --- State ---
let robotMarker = null;
let headingLine = null;
let pathLine = null;
let destinationMarker = null;
let pathPoints = [];
let isConnected = false;
let ws = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let accelTimer = null;
let heartbeatTimer = null;
let movementCache = [];
let isRecording = false;
let recordedSteps = [];
let recordedDraft = null;
let pilotHidden = false;

// Steering mode: true = coarse (step 15), false = fine (step 1)
let isCoarse = true;

const telemetryState = {
    movement_running: false,
    active_movement_id: null,
    active_step_index: null,
    lidar_active: null,
    lidar_forward_mm: null,
    lidar_blocked: null
};

// Keyboard state
const keys = {w: false, a: false, s: false, d: false};
const buttonDrive = {fwd: false, bwd: false};
const currentMotion = {direction: 'stop', speed: 0};
const targetMotion = {direction: 'stop', speed: 0};

// --- DOM refs ---
const steerSlider = document.getElementById('steerSlider');
const toggleBtn = document.getElementById('toggleSteerMode');
const speedSlider = document.getElementById('speedSlider');
const speedVal = document.getElementById('speedVal');
const steerVal = document.getElementById('steerVal');
const gpsInfo = document.getElementById('gpsInfo');
const movementIdInput = document.getElementById('movementId');
const movementState = document.getElementById('movementState');
const recordedPreview = document.getElementById('recordedPreview');
const movementList = document.getElementById('movementList');
const btnRecordMovement = document.getElementById('btnRecordMovement');
const btnClearMovement = document.getElementById('btnClearMovement');
const btnRefreshMovements = document.getElementById('btnRefreshMovements');
const btnSaveMovement = document.getElementById('btnSaveMovement');
const btnRunMovement = document.getElementById('btnRunMovement');
const btnStopMovement = document.getElementById('btnStopMovement');
const pilotToggle = document.getElementById('pilotToggle');

// --- Initialize Map ---
const map = L.map('map', {
    center: [0, 0],
    zoom: INITIAL_ZOOM,
    zoomControl: true
});

// Use OpenStreetMap tiles (Free, no API key needed)
L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    maxZoom: 19
}).addTo(map);

// Custom Robot Icon (a blue circle with an arrow)
const robotIcon = L.divIcon({
    className: 'robot-icon',
    html: `<div style="background:#00d4ff; width:20px; height:20px; border-radius:50%; border:3px solid white; box-shadow: 0 0 20px #00d4ffaa;"></div>`,
    iconSize: [20, 20],
    iconAnchor: [10, 10]
});

// --- WebSocket Connection ---
function updateConnectionStatus(connected, label) {
    const status = document.getElementById('status-badge');
    status.innerText = label;
    status.className = connected ? 'connected' : '';
}

function updateTelemetryPanel(data = {}) {
    if (data.movement_running !== undefined) {
        telemetryState.movement_running = Boolean(data.movement_running);
    }
    if (data.active_movement_id !== undefined) {
        telemetryState.active_movement_id = data.active_movement_id;
    }
    if (data.active_step_index !== undefined) {
        telemetryState.active_step_index = data.active_step_index;
    }
    if (data.lidar_active !== undefined) {
        telemetryState.lidar_active = data.lidar_active;
    }
    if (data.lidar_forward_mm !== undefined) {
        telemetryState.lidar_forward_mm = data.lidar_forward_mm;
    }
    if (data.lidar_blocked !== undefined) {
        telemetryState.lidar_blocked = data.lidar_blocked;
    }

    const lat = data.latitude !== undefined && data.latitude !== null ? data.latitude.toFixed(6) : '--';
    const lng = data.longitude !== undefined && data.longitude !== null ? data.longitude.toFixed(6) : '--';
    const lidarActive = telemetryState.lidar_active === null ? '--' : (telemetryState.lidar_active ? 'ON' : 'OFF');
    const lidarForward = telemetryState.lidar_forward_mm === null ? '--' : telemetryState.lidar_forward_mm;
    const lidarBlocked = telemetryState.lidar_blocked === null ? '--' : (telemetryState.lidar_blocked ? 'YES' : 'NO');
    const activeMovement = telemetryState.active_movement_id ?? '--';
    const activeStep = telemetryState.active_step_index ?? '--';

    gpsInfo.innerHTML = [
        `LAT: ${lat}`,
        `LNG: ${lng}`,
        `LIDAR: ${lidarActive} | FWD: ${lidarForward} mm | BLOCKED: ${lidarBlocked}`,
        `RUN: ${telemetryState.movement_running ? 'YES' : 'NO'} | ID: ${activeMovement} | STEP: ${activeStep}`
    ].map((line) => `<div>${line}</div>`).join('');

    movementState.innerText = `running: ${telemetryState.movement_running ? 'yes' : 'no'} | active: ${activeMovement} | step: ${activeStep} | record: ${isRecording ? 'on' : 'off'}`;
}

function sendWs(payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(payload));
    return true;
}

async function fetchJson(path, options = {}) {
    const hasBody = options.body !== undefined && options.body !== null;
    const response = await fetch(`${API_BASE}${path}`, {
        ...options,
        headers: {
            ...(hasBody ? {'Content-Type': 'application/json'} : {}),
            ...(options.headers || {})
        }
    });

    if (!response.ok) {
        throw new Error(`Request failed: ${response.status}`);
    }

    return response.status === 204 ? null : response.json();
}

function getMovementId() {
    return movementIdInput.value.trim();
}

function getRecordedSteps() {
    return recordedSteps.map((step) => {
        const {startedAt, ...saved} = step;
        return saved;
    });
}

function renderRecordedPreview() {
    const lines = recordedSteps.map((step, index) => {
        const parts = [`${index + 1}. ${step.instruction}`];
        if (step.steer !== undefined) parts.push(`steer=${step.steer}`);
        if (step.speed !== undefined) parts.push(`speed=${step.speed}`);
        parts.push(`duration=${step.duration_ms}ms`);
        return parts.join(' • ');
    });

    if (isRecording && recordedDraft) {
        const parts = [`${lines.length + 1}. ${recordedDraft.instruction} (recording)`];
        if (recordedDraft.steer !== undefined) parts.push(`steer=${recordedDraft.steer}`);
        if (recordedDraft.speed !== undefined) parts.push(`speed=${recordedDraft.speed}`);
        lines.push(parts.join(' • '));
    }

    recordedPreview.textContent = lines.length ? lines.join('\n') : 'No recorded steps yet';
}

function updateRecordingUi() {
    btnRecordMovement.textContent = isRecording ? 'STOP REC' : 'RECORD';
    btnRecordMovement.classList.toggle('active', isRecording);
    btnClearMovement.disabled = isRecording;
    movementState.innerText = `running: ${telemetryState.movement_running ? 'yes' : 'no'} | active: ${telemetryState.active_movement_id ?? '--'} | step: ${telemetryState.active_step_index ?? '--'} | record: ${isRecording ? 'on' : 'off'}`;
    renderRecordedPreview();
}

function makeRecordedStep(instructions, speed, steer) {
    if (instructions === 'steer') {
        const steerInt = Number.parseInt(String(steer ?? 90), 10);
        return {instruction: 'steer', steer: Number.isNaN(steerInt) ? 90 : steerInt};
    }
    if (instructions === 'fwd' || instructions === 'bwd') {
        return {instruction: instructions, speed: speed ?? parseInt(speedSlider.value, 10)};
    }
    if (instructions === 'stop') {
        return {instruction: 'stop', duration_ms: 0};
    }
    return null;
}

function pushRecordedStep(step, now = Date.now()) {
    if (!recordedDraft) {
        recordedDraft = {...step, startedAt: now};
        return;
    }

    const duration_ms = Math.max(0, now - recordedDraft.startedAt);
    recordedSteps.push({...recordedDraft, duration_ms});
    recordedDraft = {...step, startedAt: now};
}

function recordManualCommand(instructions, speed, steer) {
    if (!isRecording) return;
    const step = makeRecordedStep(instructions, speed, steer);
    if (!step) return;

    const now = Date.now();
    if (recordedDraft) {
        const sameInstruction = recordedDraft.instruction === step.instruction;
        const sameSpeed = recordedDraft.speed === step.speed;
        const sameSteer = recordedDraft.steer === step.steer;
        if (sameInstruction && sameSpeed && sameSteer) {
            return;
        }
        if (now - recordedDraft.startedAt < MIN_RECORDED_STEP_MS) {
            recordedDraft = {...step, startedAt: recordedDraft.startedAt};
            return;
        }
    }

    pushRecordedStep(step, now);
    updateRecordingUi();
}

function finalizeRecording() {
    if (!recordedDraft) return;
    const duration_ms = Math.max(0, Date.now() - recordedDraft.startedAt);
    recordedSteps.push({...recordedDraft, duration_ms});
    recordedDraft = null;
}

function startRecording() {
    isRecording = true;
    recordedSteps = [];
    recordedDraft = null;
    movementIdInput.value = movementIdInput.value.trim() || `record-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    updateRecordingUi();
}

async function stopRecording() {
    if (!isRecording) return;
    finalizeRecording();
    if (!recordedSteps.length || recordedSteps[recordedSteps.length - 1].instruction !== 'stop') {
        recordedSteps.push({instruction: 'stop', duration_ms: 0});
    }
    isRecording = false;
    updateRecordingUi();
    await saveMovement();
}

function clearRecording() {
    recordedSteps = [];
    recordedDraft = null;
    updateRecordingUi();
}

function normalizeMovements(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload.movements)) return payload.movements;
    if (payload && Array.isArray(payload.items)) return payload.items;
    if (payload && Array.isArray(payload.list)) return payload.list;
    return [];
}

function renderMovements(items) {
    movementCache = items;
    movementList.replaceChildren();

    if (!items.length) {
        const empty = document.createElement('div');
        empty.className = 'movement-item';
        empty.textContent = 'No saved movements';
        movementList.appendChild(empty);
        return;
    }

    items.forEach((movement) => {
        const id = movement.id ?? movement.movement_id ?? '-';
        const steps = Array.isArray(movement.steps) ? movement.steps.length : 0;
        const item = document.createElement('div');
        item.className = 'movement-item';

        const info = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = id;
        const meta = document.createElement('small');
        const isRunning = Boolean(movement.running ?? movement.movement_running) || id === telemetryState.active_movement_id;
        meta.textContent = `${steps} steps${isRunning ? ' • running' : ''}`;
        info.append(title, document.createElement('br'), meta);

        const actions = document.createElement('div');
        const runBtn = document.createElement('button');
        runBtn.className = 'btn-fwd';
        runBtn.textContent = 'RUN';
        runBtn.onclick = () => runMovement(id);

        const delBtn = document.createElement('button');
        delBtn.className = 'btn-stop';
        delBtn.textContent = 'DEL';
        delBtn.onclick = () => deleteMovement(id);

        actions.append(runBtn, delBtn);
        item.append(info, actions);
        movementList.appendChild(item);
    });
}

async function loadMovements() {
    const data = await fetchJson('/api/movements');
    if (data && typeof data === 'object') {
        updateTelemetryPanel(data.current ?? data.state ?? data);
        renderMovements(normalizeMovements(data));
    }
}

async function saveMovement() {
    const id = getMovementId();
    if (!id) {
        alert('Movement ID is required');
        return;
    }
    const steps = getRecordedSteps();
    if (!steps.length) {
        alert('Record some movements first');
        return;
    }
    if (isConnected && sendMovementWsCommand('save_movement', {id, steps})) {
        await new Promise((resolve) => setTimeout(resolve, 150));
    } else {
        await fetchJson('/api/movements', {
            method: 'POST',
            body: JSON.stringify({id, steps})
        });
    }
    await loadMovements();
}

async function runMovement(id = getMovementId()) {
    if (!id) {
        alert('Movement ID is required');
        return;
    }
    if (isConnected && sendMovementWsCommand('run_movement', {id})) {
        await new Promise((resolve) => setTimeout(resolve, 150));
    } else {
        await fetchJson('/api/movements/run', {
            method: 'POST',
            body: JSON.stringify({id})
        });
    }
    await loadMovements();
}

async function stopMovement() {
    if (isConnected && sendMovementWsCommand('stop_movement')) {
        await new Promise((resolve) => setTimeout(resolve, 150));
    } else {
        await fetchJson('/api/movements/stop', {method: 'POST'});
    }
    await loadMovements();
}

async function deleteMovement(id = getMovementId()) {
    if (!id) {
        alert('Movement ID is required');
        return;
    }
    if (isConnected && sendMovementWsCommand('delete_movement', {id})) {
        await new Promise((resolve) => setTimeout(resolve, 150));
    } else {
        await fetchJson(`/api/movements?id=${encodeURIComponent(id)}`, {method: 'DELETE'});
    }
    await loadMovements();
}

async function sendMovementWsCommand(instructions, movement = {}) {
    const payload = {instructions};
    if (movement.id) payload.id = movement.id;
    if (movement.movement_id) payload.movement_id = movement.movement_id;
    if (movement.steps) payload.steps = movement.steps;
    return sendWs(payload);
}

function scheduleReconnect() {
    if (reconnectTimer) return;
    const delay = Math.min(
        RECONNECT_MAX_DELAY_MS,
        RECONNECT_BASE_DELAY_MS * (2 ** reconnectAttempt)
    );
    reconnectAttempt += 1;
    updateConnectionStatus(false, `🟡 RECONNECTING (${Math.ceil(delay / 1000)}s)`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectWebSocket();
    }, delay);
}

function handleTelemetry(event) {
    try {
        const data = JSON.parse(event.data);
        updateTelemetryPanel(data);

        if (data.latitude !== undefined && data.longitude !== undefined) {
            const lat = data.latitude;
            const lng = data.longitude;

            if (!robotMarker) {
                robotMarker = L.marker([lat, lng], {icon: robotIcon}).addTo(map);
                map.setView([lat, lng], INITIAL_ZOOM);
            } else {
                robotMarker.setLatLng([lat, lng]);
            }

            pathPoints.push([lat, lng]);
            if (pathPoints.length > 500) pathPoints.shift();
            if (!pathLine) {
                pathLine = L.polyline(pathPoints, {color: '#00d4ff', weight: 3, opacity: 0.6}).addTo(map);
            } else {
                pathLine.setLatLngs(pathPoints);
            }

            if (data.heading !== undefined && data.heading !== null) {
                const headingRad = (data.heading - 90) * Math.PI / 180;
                const distance = 0.00015;
                const endLat = lat + (distance * Math.cos(headingRad));
                const endLng = lng + (distance * Math.sin(headingRad));
                if (!headingLine) {
                    headingLine = L.polyline([[lat, lng], [endLat, endLng]], {
                        color: '#ffaa00',
                        weight: 4,
                        dashArray: '8, 6',
                        opacity: 0.9
                    }).addTo(map);
                } else {
                    headingLine.setLatLngs([[lat, lng], [endLat, endLng]]);
                }
            }
        }
    } catch (e) {
        console.warn('Failed to parse telemetry:', e);
    }
}

function connectWebSocket() {
    ws = new WebSocket(WS_URL);

    ws.onopen = () => {
        console.log('✅ Connected to BOB');
        isConnected = true;
        reconnectAttempt = 0;
        updateConnectionStatus(true, '🟢 CONNECTED');
        sendWs({instructions: "connect"});
        sendManualCommand('steer', null, parseInt(steerSlider.value, 10));
        // start lightweight heartbeat so server can detect stale clients (server patch will use this)
        if (!heartbeatTimer) {
            heartbeatTimer = setInterval(() => {
                if (ws && ws.readyState === WebSocket.OPEN) sendWs({instructions: 'ping', ts: Date.now()});
            }, 1000);
        }
        updateDriveControls();
        loadMovements().catch((err) => console.warn('Failed to load movements:', err));
    };

    ws.onclose = () => {
        console.warn('⚠️ Disconnected');
        isConnected = false;
        updateConnectionStatus(false, '🔴 DISCONNECTED');
        currentMotion.direction = 'stop';
        currentMotion.speed = 0;
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
        scheduleReconnect();
    };

    ws.onerror = (err) => {
        console.error('WebSocket Error:', err);
    };

    ws.onmessage = handleTelemetry;
}

// --- MAP CLICK: SET DESTINATION (Point B) ---
map.on('click', (e) => {
    const {lat, lng} = e.latlng;
    if (destinationMarker) map.removeLayer(destinationMarker);
    destinationMarker = L.marker([lat, lng], {
        icon: L.divIcon({
            className: 'dest-icon',
            html: `<div style="background:#00ff88; width:24px; height:24px; border-radius:50%; border:4px solid white; box-shadow: 0 0 30px #00ff88aa;"></div>`,
            iconSize: [24, 24],
            iconAnchor: [12, 12]
        })
    }).addTo(map)
        .bindPopup(`🎯 Destination<br>Lat: ${lat.toFixed(6)}<br>Lng: ${lng.toFixed(6)}`)
        .openPopup();

    if (isConnected) {
        sendWs({
            instructions: "navigate",
            target_lat: lat,
            target_lng: lng
        });
        console.log('📤 Sent Waypoint:', {lat, lng});
    } else {
        alert('Robot not connected!');
    }
});

// --- MANUAL CONTROL FUNCTIONS ---
function sendManualCommand(instructions, speed = null, steer = null, shouldRecord = true) {
    if (!isConnected) return;
    const payload = {instructions, ts: Date.now()};
    if (speed !== null) payload.speed = speed;
    if (steer !== null) {
        const steerInt = Number.parseInt(String(steer), 10);
        payload.steer = Number.isNaN(steerInt) ? 90 : steerInt;
    }
    if (sendWs(payload)) {
        if (shouldRecord) recordManualCommand(instructions, speed, steer);
    }
}

// --- KEYBOARD HANDLING ---
function getDriveIntent() {
    const wantsFwd = keys.w || buttonDrive.fwd;
    const wantsBwd = keys.s || buttonDrive.bwd;
    if (wantsFwd && !wantsBwd) {
        return {direction: 'fwd', speed: parseInt(speedSlider.value, 10)};
    }
    if (wantsBwd && !wantsFwd) {
        return {direction: 'bwd', speed: parseInt(speedSlider.value, 10)};
    }
    return {direction: 'stop', speed: 0};
}

function applyMotionStep() {
    if (targetMotion.direction === 'stop' || targetMotion.speed === 0) {
        if (currentMotion.speed > 0) {
            currentMotion.speed = Math.max(0, currentMotion.speed - ACCEL_STEP);
            if (currentMotion.speed > 0) {
                sendManualCommand(currentMotion.direction, currentMotion.speed, null, false);
            } else {
                currentMotion.direction = 'stop';
                sendManualCommand('stop', null, null, false);
            }
            return;
        }
        currentMotion.direction = 'stop';
        sendManualCommand('stop', null, null, false);
        clearInterval(accelTimer);
        accelTimer = null;
        return;
    }

    if (currentMotion.direction !== targetMotion.direction) {
        if (currentMotion.speed > 0) {
            currentMotion.speed = Math.max(0, currentMotion.speed - ACCEL_STEP);
            if (currentMotion.speed > 0) {
                sendManualCommand(currentMotion.direction, currentMotion.speed, null, false);
            } else {
                currentMotion.direction = 'stop';
                sendManualCommand('stop', null, null, false);
            }
            return;
        }
        currentMotion.direction = targetMotion.direction;
    }

    if (currentMotion.speed === 0 && targetMotion.speed > 0) {
        currentMotion.speed = Math.min(targetMotion.speed, LAUNCH_SPEED_FLOOR);
        sendManualCommand(currentMotion.direction, currentMotion.speed, null, false);
        if (currentMotion.speed === targetMotion.speed) {
            clearInterval(accelTimer);
            accelTimer = null;
        }
        return;
    }

    if (currentMotion.speed < targetMotion.speed) {
        currentMotion.speed = Math.min(targetMotion.speed, currentMotion.speed + ACCEL_STEP);
    } else if (currentMotion.speed > targetMotion.speed) {
        currentMotion.speed = Math.max(targetMotion.speed, currentMotion.speed - ACCEL_STEP);
    }

    if (currentMotion.speed > 0) {
        sendManualCommand(currentMotion.direction, currentMotion.speed, null, false);
    } else {
        sendManualCommand('stop', null, null, false);
    }

    if (currentMotion.direction === targetMotion.direction && currentMotion.speed === targetMotion.speed) {
        clearInterval(accelTimer);
        accelTimer = null;
    }
}

function setTargetMotion(direction, speed) {
    targetMotion.direction = direction;
    targetMotion.speed = Math.max(0, Math.min(255, speed));
    if (!accelTimer) {
        applyMotionStep();
        accelTimer = setInterval(applyMotionStep, ACCEL_INTERVAL_MS);
    }
}

function updateDriveControls() {
    const driveIntent = getDriveIntent();
    setTargetMotion(driveIntent.direction, driveIntent.speed);

    // Steering: A (left) or D (right) – with presets
    let targetSteer = 90; // center
    if (keys.a && !keys.d) {
        targetSteer = 120; // left turn (90-135 range)
    } else if (keys.d && !keys.a) {
        targetSteer = 60;  // right turn (45-90 range)
    }
    // Update slider UI to match
    steerSlider.value = targetSteer;
    steerVal.innerText = targetSteer;
    // Send steer command (only if changed, but we send always)
    sendManualCommand('steer', null, targetSteer);
}

document.addEventListener('keydown', (e) => {
    const key = e.key.toLowerCase();
    if (['w', 'a', 's', 'd'].includes(key)) {
        e.preventDefault(); // prevent scrolling
        if (!keys[key]) {
            keys[key] = true;
            updateDriveControls();
        }
    }
});

document.addEventListener('keyup', (e) => {
    const key = e.key.toLowerCase();
    if (['w', 'a', 's', 'd'].includes(key)) {
        e.preventDefault();
        if (keys[key]) {
            keys[key] = false;
            updateDriveControls();
        }
    }
});

// Also stop if window loses focus (release all keys)
window.addEventListener('blur', () => {
    for (let k in keys) keys[k] = false;
    buttonDrive.fwd = false;
    buttonDrive.bwd = false;
    updateDriveControls();
});

// --- FINE / COARSE TOGGLE ---
function snapToStep(value, step) {
    if (step === 0) return value;
    return Math.round(value / step) * step;
}

toggleBtn.addEventListener('click', () => {
    isCoarse = !isCoarse;
    const newStep = isCoarse ? 15 : 1;
    steerSlider.step = newStep;
    let current = parseInt(steerSlider.value, 10);
    let snapped = snapToStep(current, newStep);
    snapped = Math.min(135, Math.max(45, snapped));
    steerSlider.value = snapped;
    steerVal.innerText = snapped;
    toggleBtn.innerText = isCoarse ? 'COARSE' : 'FINE';
    toggleBtn.classList.toggle('active', isCoarse);
    sendManualCommand('steer', null, snapped);
});

btnRecordMovement.onclick = () => {
    if (isRecording) {
        stopRecording().catch((err) => alert(err.message));
        return;
    }
    startRecording();
};

btnClearMovement.onclick = () => {
    clearRecording();
};

btnRefreshMovements.onclick = () => {
    loadMovements().catch((err) => alert(err.message));
};

btnSaveMovement.onclick = () => {
    saveMovement().catch((err) => alert(err.message));
};

btnRunMovement.onclick = () => {
    runMovement().catch((err) => alert(err.message));
};

btnStopMovement.onclick = () => {
    stopMovement().catch((err) => alert(err.message));
};

pilotToggle.onclick = () => {
    pilotHidden = !pilotHidden;
    document.getElementById('controls').classList.toggle('collapsed', pilotHidden);
    pilotToggle.textContent = pilotHidden ? 'SHOW PILOT' : 'HIDE PILOT';
};

updateRecordingUi();

// Try to send a final stop before the page unloads (best-effort)
window.addEventListener('beforeunload', () => {
    try {
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({instructions: 'stop', ts: Date.now()}));
        }
    } catch (e) {
        // best-effort, ignore
    }
});

// --- BUTTON EVENTS (existing) ---
document.getElementById('btnFwd').onmousedown = () => {
    buttonDrive.fwd = true;
    buttonDrive.bwd = false;
    updateDriveControls();
    document.getElementById('btnFwd').style.opacity = '0.6';
};
document.getElementById('btnFwd').onmouseup = () => {
    buttonDrive.fwd = false;
    updateDriveControls();
    document.getElementById('btnFwd').style.opacity = '1';
};
document.getElementById('btnFwd').ontouchstart = (e) => {
    e.preventDefault();
    document.getElementById('btnFwd').onmousedown();
};
document.getElementById('btnFwd').ontouchend = (e) => {
    e.preventDefault();
    document.getElementById('btnFwd').onmouseup();
};

document.getElementById('btnBwd').onmousedown = () => {
    buttonDrive.bwd = true;
    buttonDrive.fwd = false;
    updateDriveControls();
    document.getElementById('btnBwd').style.opacity = '0.6';
};
document.getElementById('btnBwd').onmouseup = () => {
    buttonDrive.bwd = false;
    updateDriveControls();
    document.getElementById('btnBwd').style.opacity = '1';
};
document.getElementById('btnBwd').ontouchstart = (e) => {
    e.preventDefault();
    document.getElementById('btnBwd').onmousedown();
};
document.getElementById('btnBwd').ontouchend = (e) => {
    e.preventDefault();
    document.getElementById('btnBwd').onmouseup();
};

document.getElementById('btnStop').onclick = () => {
    buttonDrive.fwd = false;
    buttonDrive.bwd = false;
    currentMotion.direction = 'stop';
    currentMotion.speed = 0;
    setTargetMotion('stop', 0);
    steerSlider.value = 90;
    steerVal.innerText = '90';
    sendManualCommand('steer', null, 90);
    // Release all keys
    for (let k in keys) keys[k] = false;
};

steerSlider.oninput = function () {
    const val = parseInt(this.value, 10);
    steerVal.innerText = val;
    sendManualCommand('steer', null, val);
};

speedSlider.oninput = function () {
    speedVal.innerText = this.value;
    updateDriveControls();
};

// --- Initial map placeholder ---
map.setView([13.6291099, 100.6035603], 17.71);
connectWebSocket();
