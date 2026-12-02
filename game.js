let clickCount = 0;
let onesClicked = 0;

let setupScreen;
let setupButton;
let participantNameInput;
let gazeResponsiveCheckbox;
let startScreen;
let pointsScreen;
let gridScreen;
let startButton;
let pointsContainer;
let gridContainer;

// Experiment setup variables (persisted in localStorage)
var gaze_responsive = false;
var participant_name = '';

var gaze_x;
var gaze_y;

// Smoothed gaze position: running average of the raw gaze samples over a
// 0.5 second window, drawn on screen as an overlayed red circle.
const GAZE_SMOOTHING_WINDOW_MS = 500;
const GAZE_CIRCLE_DIAMETER_PX = 10;
const gaze_buffer = [];

// Play time after which the pet asks for attention (set to 5 * 60 * 1000 for 5 minutes).
const ATTENTION_INTERVAL_MS = 60 * 1000;

// Count-up timer: ms spent on the grid screen since the pet was last petted.
let playTimeMs = 0;
let petWaitingForAttention = false;

// Write a pet event to the same gameLog_ stream the grid clicks and
// submissions use (see createGrid): type 'petSad' when the pet starts asking
// for attention, type 'petPetted' when a double click on the pet ends it.
// withSinceLastClick adds the gap to the previous logged click/submission and
// moves that baseline forward, exactly like the clicks and submissions do;
// without it the entry gets no sinceLastClick (blank in the CSV export, like
// the lookAt/lookAway entries) and the baseline stays untouched. A double
// click on the pet also clicks the grid cell underneath it (the canvas lets
// clicks pass through), so the petPetted entry usually lands in the same
// millisecond as that cell's click entry: the key is bumped forward until it
// is free, so neither entry is lost.
function logPetEvent(type, withSinceLastClick) {
    let t = calculateTimeStamp();
    const logEntry = { type: type };
    if (withSinceLastClick) {
        logEntry.sinceLastClick = t - previous_timeStamp;
        previous_timeStamp = t;
    }
    while (localStorage.getItem('gameLog_' + t) !== null) {
        t++;
    }
    localStorage.setItem('gameLog_' + t, JSON.stringify(logEntry));
}

var smoothed_gaze_x;
var smoothed_gaze_y;
let gazeOverlay;

// Whether WebGazer found a face in the latest frame. WebGazer calls the gaze
// listener every frame with null when it can't find a face (participant
// looks away, leaves, turns their head). companion.js uses this in the
// gaze-responsive condition to make the pet sad when the participant looks
// away from the screen.
var face_found = false;

// Log a reaction of the pet (an emotion it shows on its own, see
// updateReactions in companion.js) in the same gameLog_ stream as the clicks.
// type 'petReaction', target = the emotion shown ('Sad', 'Happy', 'Content').
// Only logged while the grid screen is active.
window.logPetReaction = function (emotion) {
    if (!gridScreen || !gridScreen.classList.contains('active') || startTime === null) {
        return;
    }
    let t = calculateTimeStamp();
    while (localStorage.getItem('gameLog_' + t) !== null) {
        t++;
    }
    localStorage.setItem('gameLog_' + t, JSON.stringify({ type: 'petReaction', target: emotion }));
};

document.addEventListener('DOMContentLoaded', () => {
    setupScreen = document.getElementById('setupScreen');
    setupButton = document.getElementById('setupButton');
    participantNameInput = document.getElementById('participantName');
    gazeResponsiveCheckbox = document.getElementById('gazeResponsive');
    startScreen = document.getElementById('startScreen');
    pointsScreen = document.getElementById('pointsScreen');
    gridScreen = document.getElementById('gridScreen');
    startButton = document.getElementById('startButton');
    pointsContainer = document.getElementById('pointsContainer');
    gridContainer = document.getElementById('gridContainer');

    // Count up while the grid screen is shown. Once the interval is reached the
    // companion asks for attention, and the timer pauses until it has been petted.
    setInterval(() => {
        if (!gridScreen.classList.contains('active') || petWaitingForAttention) {
            return;
        }
        playTimeMs += 1000;
        if (playTimeMs >= ATTENTION_INTERVAL_MS) {
            petWaitingForAttention = true;
            // The pet starts asking for attention (Sad overlay and straight
            // stare, see requestPetAttention in companion.js). Logged without
            // a sinceLastClick: it is not a click, so the click baseline in
            // logPetEvent stays untouched.
            logPetEvent('petSad');
            requestPetAttention(() => {
                petWaitingForAttention = false;
                playTimeMs = 0;
                // The double click ended the attention-seeking: log the
                // petting with the time since the last click, like the
                // other click events (this also makes the petting the new
                // baseline for the next click).
                logPetEvent('petPetted', true);
            });
        }
    }, 1000); // Adjust the interval to control how often the timer updates (1000ms = 1 second)

    // Restore previously saved experiment setup from localStorage
    loadSetup();

    // Clear localStorage, save the experiment setup and show the start screen
    setupButton.addEventListener('click', () => {
        // Start each experiment session with an empty storage (old game logs etc.)
        localStorage.clear();

        gaze_responsive = gazeResponsiveCheckbox.checked;
        participant_name = participantNameInput.value.trim();
        localStorage.setItem('gaze_responsive', gaze_responsive);
        localStorage.setItem('participant_name', participant_name);

        setupScreen.classList.remove('active');
        startScreen.classList.add('active');
    });

    // Start the game
    startButton.addEventListener('click', () => {
        if (window.unlockPetSounds) window.unlockPetSounds(); 
        startScreen.classList.remove('active');
        pointsScreen.classList.add('active');
        startWebGazer();
        createPoints();
        webgazer.showVideo(true);
    });

    
});

// Load the experiment setup values from localStorage into the setup form
function loadSetup() {
    const savedGazeResponsive = localStorage.getItem('gaze_responsive');
    if (savedGazeResponsive !== null) {
        gaze_responsive = savedGazeResponsive === 'true';
    }

    const savedParticipantName = localStorage.getItem('participant_name');
    if (savedParticipantName !== null) {
        participant_name = savedParticipantName;
    }

    gazeResponsiveCheckbox.checked = gaze_responsive;
    participantNameInput.value = participant_name;
}


async function startWebGazer() {
    // Don't load old calibration data from previous sessions (WebGazer keeps
    // it in IndexedDB, which localStorage.clear() does NOT remove). Every
    // participant must start with a fresh model.
    webgazer.saveDataAcrossSessions(false);
    webgazer.clearData();

    webgazer.setGazeListener(function(data, elapsedTime) {
	if (data == null) {
		face_found = false;
		return;
	}
	face_found = true;
	gaze_x = data.x; //these x coordinates are relative to the viewport
	gaze_y = data.y; //these y coordinates are relative to the viewport
	updateSmoothedGaze(gaze_x, gaze_y);
    });

    await webgazer.begin();

    // By default WebGazer trains on EVERY mouse move and click: it assumes
    // you always look at the cursor. That is why the prediction followed the
    // cursor, and jumped back to one spot once the cursor stood still (the
    // mouse-move data expires after 1 second). We switch that off and only
    // train on the calibration clicks ourselves (see createPoints).
    webgazer.removeMouseEventListeners();

    webgazer.showPredictionPoints(false);
    ensureGazeOverlay();
    updateCalibrationStatus();
}

// Number of training samples the gaze model currently has. A sample is only
// added when WebGazer sees your eyes at the moment of the click.
function getTrainingSampleCount() {
    if (typeof webgazer === 'undefined' || !webgazer.getRegression) {
        return 0;
    }
    const regs = webgazer.getRegression();
    if (!regs || regs.length === 0 || !regs[0].eyeFeaturesClicks) {
        return 0;
    }
    return regs[0].eyeFeaturesClicks.length;
}

// Teach the model "the participant is looking at (x, y) right now".
// Returns true if WebGazer actually stored the sample (i.e. a face was found).
function trainGazeAt(x, y) {
    const before = getTrainingSampleCount();
    webgazer.recordScreenPosition(x, y, 'click');
    return getTrainingSampleCount() > before;
}

// One click gives only one sample, which is far too little: the model uses
// 120 eye-pixel features, and with fewer samples than features every
// prediction drifts to the average of the calibration points (the centre of
// the screen). So after each click we keep recording while the participant
// is still looking at the target. Resolves with the number of samples added.
const TRAIN_DURATION_MS = 600;
const TRAIN_INTERVAL_MS = 50;

function trainGazeOverTime(x, y, durationMs = TRAIN_DURATION_MS) {
    return new Promise(resolve => {
        const start = performance.now();
        let added = 0;
        const timer = setInterval(() => {
            if (trainGazeAt(x, y)) {
                added++;
            }
            if (performance.now() - start >= durationMs) {
                clearInterval(timer);
                resolve(added);
            }
        }, TRAIN_INTERVAL_MS);
    });
}

function updateCalibrationStatus(message) {
    const status = document.getElementById('calibrationStatus');
    if (!status) {
        return;
    }
    status.textContent = message || `Calibration samples recorded: ${getTrainingSampleCount()}`;
}

// Update the 1 second moving average of the raw gaze position and redraw
// the overlay circle at the smoothed position.
function updateSmoothedGaze(x, y) {
    const now = performance.now();

    // Record the newest raw sample
    gaze_buffer.push({ x: x, y: y, t: now });

    // Drop samples that fell out of the 1 second smoothing window
    while (gaze_buffer.length > 0 && now - gaze_buffer[0].t > GAZE_SMOOTHING_WINDOW_MS) {
        gaze_buffer.shift();
    }

    // Average position over all samples inside the window
    let sumX = 0;
    let sumY = 0;
    for (const sample of gaze_buffer) {
        sumX += sample.x;
        sumY += sample.y;
    }
    smoothed_gaze_x = sumX / gaze_buffer.length;
    smoothed_gaze_y = sumY / gaze_buffer.length;

    drawGazeOverlay();
}

// Create the overlay circle once, fixed to the viewport so it sits on top
// of every screen. Pointer events are disabled so it never blocks clicks
// on the points or grid cells.
function ensureGazeOverlay() {
    if (gazeOverlay) {
        return;
    }
    gazeOverlay = document.createElement('div');
    gazeOverlay.style.position = 'fixed';
    gazeOverlay.style.width = GAZE_CIRCLE_DIAMETER_PX + 'px';
    gazeOverlay.style.height = GAZE_CIRCLE_DIAMETER_PX + 'px';
    gazeOverlay.style.backgroundColor = 'red';
    gazeOverlay.style.borderRadius = '50%';
    gazeOverlay.style.pointerEvents = 'none';
    gazeOverlay.style.zIndex = '9999';
    gazeOverlay.style.transform = 'translate(-50%, -50%)'; // centre the circle on the position
    gazeOverlay.style.display = 'none';
    document.body.appendChild(gazeOverlay);
}

// Move the overlay circle to the current smoothed gaze position
function drawGazeOverlay() {
    if (!gazeOverlay) {
        return;
    }

    // Hide the dot during the clicking game (grid screen)
    if (gridScreen.classList.contains('active')) {
        gazeOverlay.style.display = 'none';
        return;
    }
    
    gazeOverlay.style.display = 'block';
    gazeOverlay.style.left = smoothed_gaze_x + 'px';
    gazeOverlay.style.top = smoothed_gaze_y + 'px';
}

// --- Points screen: initial calibration for webgazer ---

// Create points for the points screen
const CLICKS_PER_POINT = 5;

function createPoints() {
    const points = [
        { top: '10%', left: '10%' }, // Top-left corner
        { top: '10%', left: '50%' }, // Top edge
        { top: '10%', right: '10%' }, // Top-right corner
        { top: '50%', left: '10%' }, // Left edge
        { top: '50%', left: '50%' }, // Center
        { top: '50%', right: '10%' }, // Right edge
        { bottom: '10%', left: '10%' }, // Bottom-left corner
        { bottom: '10%', left: '50%' }, // Bottom edge
        { bottom: '10%', right: '10%' } // Bottom-right corner
    ];

    let pointsDone = 0;

    points.forEach(point => {
        const pointElement = document.createElement('div');
        pointElement.className = 'point';
        Object.assign(pointElement.style, point);
        let clicks = 0;
        let recording = false;

        pointElement.addEventListener('click', async (event) => {
            if (clicks >= CLICKS_PER_POINT || recording) {
                return; // already calibrated, or still recording the previous click
            }

            // Train the model with the CENTRE of the dot: the participant
            // keeps looking at the dot while it is yellow.
            const rect = pointElement.getBoundingClientRect();
            recording = true;
            const previousColor = pointElement.style.backgroundColor;
            pointElement.style.backgroundColor = 'gold';
            const added = await trainGazeOverTime(rect.left + rect.width / 2, rect.top + rect.height / 2);
            pointElement.style.backgroundColor = previousColor;
            recording = false;

            if (added === 0) {
                // Camera not ready yet or face not found: this click doesn't count
                updateCalibrationStatus('No face detected - keep your face in the green box and click again.');
                return;
            }
            updateCalibrationStatus();

            clicks++;
            clickCount++;
            // Fade from red to green so the participant sees progress
            pointElement.style.opacity = 0.4 + 0.6 * (1 - clicks / CLICKS_PER_POINT);
            if (clicks === CLICKS_PER_POINT) {
                pointElement.style.backgroundColor = 'green';
                pointElement.style.opacity = 1;
                pointsDone++;
                if (pointsDone === points.length) {
                    finishCalibration();
                }
            }
        });
        pointsContainer.appendChild(pointElement);
    });

    // The skip button stays available for testing, but skipping means the
    // model has (almost) no calibration data and gaze will be poor.
    const skipButton = document.getElementById('skipButton');
    skipButton.addEventListener('click', finishCalibration);
}

function finishCalibration() {
    if (!pointsScreen.classList.contains('active')) {
        return; // already finished
    }
    pointsScreen.classList.remove('active');
    gridScreen.classList.add('active');
    createGrid();
    hideWebcamPreview();
}

// Hide the webcam preview WITHOUT webgazer.showVideo(false). showVideo(false)
// sets the video to display:none, and browsers pause a hidden muted video to
// save power. WebGazer then keeps analysing the same frozen frame, so the
// gaze prediction stops reacting to your eyes. Making it invisible with
// opacity keeps the video playing.
function hideWebcamPreview() {
    const container = document.getElementById('webgazerVideoContainer');
    if (container) {
        container.style.opacity = '0';
        container.style.pointerEvents = 'none';
    }
}

// --- Grid screen: the experiment ---


let totalOnes;
let startTime = null;
let previous_timeStamp = 0;


function calculateTimeStamp(){
    // Pure on purpose: it must not touch previous_timeStamp. That variable
    // tracks the previous click's timestamp so the next click can log its
    // sinceLastClick gap; overwriting it here first would make every gap 0.
    return Math.floor((Date.now() - startTime));
}

// Use clicks on grid cells as extra calibration data (see createGrid).
const TRAIN_ON_GRID_CLICKS = true;

// Create grid for the grid screen
function createGrid() {
    const gridSize = 10;
    const grid = [];

    if (startTime === null) startTime = Date.now();
    
    totalOnes = 0;

    // Restart the click-gap baseline so the first click on this grid
    // measures its sinceLastClick from the grid's creation time.
    previous_timeStamp = calculateTimeStamp();

    // Initialize grid with random 1s and 0s
    for (let i = 0; i < gridSize; i++) {
        grid[i] = [];
        for (let j = 0; j < gridSize; j++) {
            grid[i][j] = Math.random() > 0.5 ? 1 : 0;
            if (grid[i][j] === 1) {
                totalOnes++;
            }
        }
    }

    // Clear the grid container
    gridContainer.innerHTML = '';

    // Render grid
    grid.forEach(row => {
        row.forEach(cell => {
            const cellElement = document.createElement('div');
            cellElement.className = `cell ${cell === 1 ? 'one' : ''}`;
            cellElement.textContent = cell;
            cellElement.addEventListener('click', () => {
                // Participants look at the cell they click, so every click
                // keeps refining the gaze model during the task.
                if (TRAIN_ON_GRID_CLICKS) {
                    const rect = cellElement.getBoundingClientRect();
                    trainGazeOverTime(rect.left + rect.width / 2, rect.top + rect.height / 2, 300);
                }

                const t = calculateTimeStamp();
                // Time since the previous click (or since the grid was
                // created for the first click). This must be computed before
                // the current click's timestamp becomes the new baseline.
                const sinceLastClick = t - previous_timeStamp;
                previous_timeStamp = t;
                if (cell === 1) {
                    if (cellElement.classList.contains('highlighted'))
                    {
                        onesClicked--;
                    }
                    else
                    {
                        onesClicked++;
                    }
                    cellElement.classList.toggle('highlighted');
                    // Log click on 1
                    const logEntry = {
                        type: 'click',
                        sinceLastClick: sinceLastClick,
                        cellValue: cell,
                    };
                    localStorage.setItem('gameLog_' + t, JSON.stringify(logEntry));
                } else if (cell === 0) {
                    cellElement.classList.toggle('highlighted');
                    // Log click on 0
                    const logEntry = {
                        type: 'click',
                        sinceLastClick: sinceLastClick,
                        cellValue: cell,
                    };
                    localStorage.setItem('gameLog_' + t, JSON.stringify(logEntry));
                }
            });
            gridContainer.appendChild(cellElement);
        });
    });

    // Handle user input for total amount of 1s
    let submitTotalButton = document.getElementById('submitTotal');
    submitTotalButton.addEventListener('click', handleSubmitButton);
}

function handleSubmitButton()
{
        const userInput = parseInt(document.getElementById('totalOnes').value);
        // Log submitted count

        const t = calculateTimeStamp();

        const logEntry = {
            sinceLastClick: t - previous_timeStamp,
            type: 'submit',
            userOnes: userInput,
            totalOnes: totalOnes,
        };

        previous_timeStamp = t;

        localStorage.setItem('gameLog_' + t, JSON.stringify(logEntry));

        // Reset the totalOnes input
        document.getElementById('totalOnes').value = '';
        
        // Randomize the grid again
        let submitTotalButton = document.getElementById('submitTotal');
        submitTotalButton.removeEventListener('click',handleSubmitButton);
        createGrid();
}

// How long (in ms) the gaze must stay on or off a tracked target before the
// change is written to the game log. A change that is reverted within this
// window (gaze noise near a target's boundary) produces no entries.
const LOOK_DEBOUNCE_MS = 1000;

// Pending (debounced) look changes per tracked target ('pet' / 'grid'). Each
// holds the change, the gameLog_ timestamp of the moment it happened and its
// confirmation timer; an opposite change within LOOK_DEBOUNCE_MS replaces it
// and neither of the pair is written.
const pendingLookChanges = {};

// Log a change of what the participant is looking at. companion.js calls this
// whenever the gaze starts or stops being on one of the tracked targets
// ('pet' or 'grid'), so the event is stored in the same gameLog_ stream as
// the clicks and submissions above: the gaze arriving on the target is logged
// as type 'lookAt', it leaving the target again as type 'lookAway'. Changes
// are debounced: an entry is only written once the gaze has stayed on or off
// the target for LOOK_DEBOUNCE_MS, timestamped with the moment the change
// happened, so gaze noise near a target's boundary produces no entries.
// Only logged while the grid screen is active: before the first grid exists
// startTime is still undefined (the timestamp would be NaN), and after
// "End trial" the session is over.
window.logLookChange = function (lookedAt, target) {
    if (target !== 'pet' && target !== 'grid') {
        console.warn(`logLookChange: unknown target ${target}. Expected 'pet' or 'grid'.`);
        return;
    }

    if (!gridScreen || !gridScreen.classList.contains('active')) {
        return;
    }

    // An opposite change within LOOK_DEBOUNCE_MS replaces the pending one
    // (clearing its timer), so the flicker is never written.
    if (pendingLookChanges[target]) {
        clearTimeout(pendingLookChanges[target].timer);
    }

    const pending = {
        lookedAt: lookedAt,
        target: target,
        t: calculateTimeStamp(),
    };
    pending.timer = setTimeout(() => {
        // A newer change would have replaced (and cancelled) this timer.
        if (pendingLookChanges[target] !== pending) {
            return;
        }
        delete pendingLookChanges[target];

        const logEntry = {
            type: pending.lookedAt ? 'lookAt' : 'lookAway',
            target: pending.target,
        };

        localStorage.setItem('gameLog_' + pending.t, JSON.stringify(logEntry));
    }, LOOK_DEBOUNCE_MS);
    pendingLookChanges[target] = pending;
};

// --- Finish screen: export logged data as CSV ---

let finishButton;
let downloadScreen;
let downloadCsvButton;
let backToGridButton;
let entryCount;

document.addEventListener('DOMContentLoaded', () => {
    finishButton = document.getElementById('finishButton');
    downloadScreen = document.getElementById('downloadScreen');
    downloadCsvButton = document.getElementById('downloadCsvButton');
    backToGridButton = document.getElementById('backToGridButton');
    entryCount = document.getElementById('entryCount');

    // Show how many entries are ready for download
    entryCount.textContent = `${getLogEntries().length} entries recorded`;

    // Switch to the download screen when the user finishes the game
    finishButton.addEventListener('click', () => {
        entryCount.textContent = `${getLogEntries().length} entries recorded`;
        gridScreen.classList.remove('active');
        downloadScreen.classList.add('active');
    });

    // Return from the download screen to the grid screen
    backToGridButton.addEventListener('click', () => {
        downloadScreen.classList.remove('active');
        gridScreen.classList.add('active');
    });

    downloadCsvButton.addEventListener('click', () =>
    {
        downloadCsv(getLogEntries());
    });
});

// Collect all entries logged to localStorage in chronological order
function getLogEntries() {
    const entries = [];
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key.startsWith('gameLog_')) {
            continue;
        }
        try {
            const entry = JSON.parse(localStorage.getItem(key));
            entry.key = key;
            entries.push(entry);
        } catch (error) {
            // Skip entries that are not valid JSON
        }
    }
    entries.sort((a, b) => Number(a.key.split('_')[1]) - Number(b.key.split('_')[1]));
    return entries;
}

// Build a CSV string from the given log entries
function entriesToCsv(entries) {
    // Get settings from local storage. Read into local constants: assigning
    // the global gaze_responsive here would turn it into the TEXT "true",
    // after which companion.js no longer sees the gaze condition as on.
    const participantSetting = localStorage.getItem('participant_name');
    const gazeSetting = localStorage.getItem('gaze_responsive');

    const header = 'timestamp,participant_name,gaze_responsive,since_last_click,type,target,cell_value,userOnes,totalOnes';
    const rows = entries.map(entry => [
        entry.key.split('_')[1],
        participantSetting,
        gazeSetting,
        entry.sinceLastClick ?? '',
        entry.type,
        entry.target ?? '',
        entry.cellValue ?? '',
        entry.userOnes ?? '',
        entry.totalOnes ?? ''
    ].join(','));
    return [header, ...rows].join('\n');
}

// Download all logged entries as a CSV file
function downloadCsv(entries) {
    const csv = entriesToCsv(entries);
    const blob = new Blob([csv], { type: 'text/csv' });
    const link = document.createElement('a');

    participant_name = localStorage.getItem('participant_name');

    link.href = URL.createObjectURL(blob);
    link.download = participant_name + '_' +  new Date().toISOString() + '_' + 'game_log.csv';
    link.click();
    URL.revokeObjectURL(link.href);
}