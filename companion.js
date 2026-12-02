// The sketch runs in instance mode so it does not clash with game.js / WebGazer.

(function () {
    'use strict';

    const PET_IMAGE_PATH = 'assets/PetBody.png';
    const PET_CLOSED_EYES_IMAGE_PATH = 'assets/PetClosedEyes.png';
    const BLINK_DURATION = 200; // ms
    const BLINK_MIN_INTERVAL = 2000; // ms
    const BLINK_MAX_INTERVAL = 5000; // ms

    // The emotions the pet can express. Each value matches the file name of
    // its overlay image: assets/Pet<Emotion>.png.
    const PET_EMOTIONS = ['Confused', 'Content', 'Sad', 'Happy', 'Sound'];

    // The emotion currently drawn on top of the pet body. Must be one of
    // PET_EMOTIONS, or null to draw the body without an emotion overlay.
    // Change it via setPetEmotion(), e.g. from game.js.
    let currentEmotion = 'Content';

    // State: while true the pet looks straight out at the user, shows the Sad overlay
    // and waits for a double click. See requestPetAttention().
    let seekingAttention = false;
    let onPetted = null;

    // How long the pet shows the Happy emotion after being petted (double
    // clicked while seeking attention) before returning to Content.
    const HAPPY_EMOTION_DURATION = 3000; // ms

    // How long the pet shows the Confused emotion after being double
    // clicked while not seeking attention, before returning to Content.
    const CONFUSED_EMOTION_DURATION = 3000; // ms

    // Timeout handle for the scheduled return to Content after a temporary
    // emotion (Happy after a petting, Confused after an unprompted double
    // click), or null while none is pending. A new temporary emotion
    // replaces a still pending return so its duration restarts, and
    // requestPetAttention() cancels it so a stale return cannot overwrite
    // the Sad attention-seeking emotion.
    let emotionReturnTimeout = null;

    // Sounds that go with the pet's emotions. When the pet switches to an
    // emotion listed here, the matching file plays once. Emotions that are
    // not listed (Content, Confused, Sound) are silent. The files live in
    // assets/ next to the emotion images; add more entries to give other
    // emotions a sound.
    const EMOTION_SOUNDS = {
        Happy: 'assets/pet_happy.mp3',
        Sad: 'assets/pet_unhappy.mp3',
    };

    // Volume of all pet sounds, from 0 (silent) to 1 (full volume).
    const PET_SOUND_VOLUME = 0.5;

    // One Audio object per sound, created once so the files are preloaded.
    const petSounds = {};
    for (const [emotion, path] of Object.entries(EMOTION_SOUNDS)) {
        const audio = new Audio(path);
        audio.preload = 'auto';
        audio.volume = PET_SOUND_VOLUME;
        petSounds[emotion] = audio;
    }

    // Play the sound that belongs to an emotion from the start. Does nothing
    // for emotions without a sound (and for null).
    function playEmotionSound(emotion) {
        const audio = petSounds[emotion];
        if (!audio) {
            return;
        }
        audio.currentTime = 0;
        audio.play().catch((error) => console.warn('Pet sound blocked:', error));
    }

    // Stop every pet sound that is currently playing.
    function stopAllPetSounds() {
        for (const audio of Object.values(petSounds)) {
            audio.pause();
            audio.currentTime = 0;
        }
    }

    // Browsers only allow sound after the user has clicked something. game.js
    // calls this from the Start button so every later play() is allowed.
    window.unlockPetSounds = function () {
        for (const audio of Object.values(petSounds)) {
            audio.muted = true;
            audio.play()
                .then(() => {
                    audio.pause();
                    audio.currentTime = 0;
                    audio.muted = false;
                })
                .catch(() => { audio.muted = false; });
        }
    };

    // Active glance target in page coordinates, or null when the pupils are
    // not glancing. Set by glanceAt() and by the random glancing in
    // updateRandomGlance(); while it is active the pupils look at this
    // point instead of following the cursor.
    let glanceTarget = null;

    // performance.now() timestamp at which the active glance ends. Uses
    // performance.now() rather than p.millis() because glanceAt() is defined
    // outside the sketch closure, where p is not in scope.
    let glanceUntil = 0;

    // Current cursor position in page coordinates, or null before the
    // first mousemove. The pupils follow the cursor while it is within the
    // grid container.
    let cursorX = null;
    let cursorY = null;
    document.addEventListener('mousemove', (event) => {
        cursorX = event.clientX;
        cursorY = event.clientY;
    });

    // The grid container the pupils follow the cursor within.
    const gridContainer = document.getElementById('gridContainer');

    // True when the cursor's last known position lies within the grid
    // container's bounding box. While the grid screen is hidden its
    // container has no area, so the rect check fails and the pupils stay
    // centred.
    function isCursorInGrid() {
        if (cursorX === null || cursorY === null) {
            return false;
        }
        const rect = gridContainer.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 &&
            cursorX >= rect.left && cursorX <= rect.right &&
            cursorY >= rect.top && cursorY <= rect.bottom;
    }

    // True while the smoothed gaze point lies within the bounding box around
    // the drawn pet image. Updated every frame in draw() by checkGazeOverPet().
    // Every change is logged as a gameLog_ entry via logLookChange()
    // (defined in game.js): type 'lookAt' when the gaze arrives on the pet,
    // type 'lookAway' when it leaves again.
    let petLookedAt = false;

    // True while the smoothed gaze point lies within the grid container's
    // bounding box. Updated every frame in draw() by checkGazeOverGrid().
    // Every change is logged as a gameLog_ entry via logLookChange()
    // (defined in game.js): type 'lookAt' when the gaze arrives on the grid,
    // type 'lookAway' when it leaves again.
    let gridLookedAt = false;

    // Central pupil positions in the pet image's own pixel space
    // (2360 x 1640). They mark the centres of the body's blank white eyes.
    const PUPILS = [
        { x: 998, y: 683 }, // left eye
        { x: 1280, y: 683 }, // right eye
    ];

    // Pupil radius in image pixels.
    const PUPIL_RADIUS = 30;

    // How far (in image pixels) a pupil may wander from its central
    // position while following a look target (an active glance, or the
    // cursor while it is within the grid).
    const PUPIL_MAX_OFFSET = 40;

    // Half-life (in ms) of the exponential easing applied to the drawn
    // pupil offset: after this much time the remaining distance to the
    // offset the current look target implies has halved. Smaller values
    // make glances snappier, larger ones smoother and slower.
    const PUPIL_EASE_HALF_LIFE = 80; // ms

    // Upper bound (in ms) for the time step used in the easing, so a long
    // pause of the draw loop (e.g. the tab being suspended) cannot make
    // the pupils jump.
    const PUPIL_EASE_MAX_STEP = 100; // ms

    // Default duration of a glance started with glanceAt().
    const GLANCE_DEFAULT_DURATION = 3000; // ms

    // Random glancing: every 2 to 6 seconds the pet glances at a
    // completely random point on the screen for a random 1 to 5 seconds.
    // The interval is counted from the end of one glance to the start of
    // the next, so the glances interrupt the grid-following often.
    const RANDOM_GLANCE_MIN_DURATION = 1000; // ms
    const RANDOM_GLANCE_MAX_DURATION = 5000; // ms
    const RANDOM_GLANCE_MIN_INTERVAL = 2000; // ms
    const RANDOM_GLANCE_MAX_INTERVAL = 6000; // ms

    // How far (in canvas pixels) the bounding box used for the "is the user
    // looking at the pet" check extends beyond the drawn pet image on every
    // side. Set to 0 to require the gaze to be exactly on the drawn image.
    const PET_LOOK_BOX_PADDING = 50;

    // How far (in page pixels) the bounding box used for the "is the user
    // looking at the grid" check extends beyond the grid container on every
    // side, mirroring PET_LOOK_BOX_PADDING so gaze that lands just outside
    // the grid still counts. Set to 0 to require the gaze to be exactly on
    // the grid.
    const GRID_LOOK_BOX_PADDING = 50;

    // Smoothed gaze position relative to the canvas, or null before
    // webgazer has produced its first smoothed sample.
    // let gazeCanvasX = null;
    // let gazeCanvasY = null;

    new p5(function (p) {
        let petImage = null;

        // Emotion overlay images, keyed by emotion name (loaded in setup).
        const emotionImages = {};

        let closedEyesImage = null;
        let nextBlinkAt = p.random(BLINK_MIN_INTERVAL, BLINK_MAX_INTERVAL);

        // p.millis() time at which the next random glance starts; the first
        // one happens 2 to 6 seconds after the sketch starts. See
        // updateRandomGlance().
        let nextRandomGlanceAt = p.random(RANDOM_GLANCE_MIN_INTERVAL, RANDOM_GLANCE_MAX_INTERVAL);

        // Pupil offset currently drawn, in canvas pixels, eased towards the
        // offset the current look target implies (see drawPupils). Starts
        // centred. Both pupils share it.
        let pupilOffsetX = 0;
        let pupilOffsetY = 0;

        // performance.now() timestamp of the frame in which the pupil offset
        // was last eased; used to make the easing frame-rate independent.
        let lastPupilEaseAt = null;

        // The existing #companionCanvas element the sketch draws on. Looked
        // up once here because both setup and the per-frame gaze tracking
        // below need it (this script is loaded after the canvas element in
        // game.html, so the element exists already).
        const canvasElement = document.getElementById('companionCanvas');

        // --- Hand cursor over the fox ---
        // While the mouse is over the fox itself (its non-transparent pixels,
        // not just its canvas box) the cursor becomes a hand. The canvas has
        // pointer-events: none, so a CSS cursor on it would never apply;
        // instead a class on <body> is toggled on every mouse move.

        // Cursor over the fox: 'grab' is an open hand. A custom image also works,
        // e.g. 'url("assets/PetHand.png") 16 16, grab' (hotspot at 16,16).
        const PET_HOVER_CURSOR = 'grab';
        // Cursor while the mouse button is held down over the fox (a closed hand).
        const PET_HOVER_CURSOR_PRESSED = 'grabbing';
        // 0-255: pixels with less alpha than this do not count as "on the fox".
        const PET_HOVER_ALPHA_THRESHOLD = 20;
        // The hit-test mask is the pet image shrunk by this factor (saves memory).
        const PET_MASK_DOWNSCALE = 4;

        // Where the pet body was last drawn on the canvas (set in draw()).
        let petDrawRect = null;

        // Force the cursor over everything, since grid cells set their own.
        const cursorStyle = document.createElement('style');
        cursorStyle.textContent = `
            body.pet-hover, body.pet-hover * { cursor: ${PET_HOVER_CURSOR} !important; }
            body.pet-hover:active, body.pet-hover:active * { cursor: ${PET_HOVER_CURSOR_PRESSED} !important; }`;
        document.head.appendChild(cursorStyle);

        // Small copy of the pet body image whose alpha channel tells fox from empty space.
        let petMask = null;
        const maskImage = new Image();
        maskImage.onload = () => {
            const width = Math.max(1, Math.round(maskImage.naturalWidth / PET_MASK_DOWNSCALE));
            const height = Math.max(1, Math.round(maskImage.naturalHeight / PET_MASK_DOWNSCALE));
            const maskCanvas = document.createElement('canvas');
            maskCanvas.width = width;
            maskCanvas.height = height;
            const ctx = maskCanvas.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(maskImage, 0, 0, width, height);
            petMask = { ctx: ctx, width: width, height: height };
        };
        maskImage.src = PET_IMAGE_PATH;

        // True when the page position (clientX, clientY) lies on a visible pixel of the fox.
        function isCursorOnPet(clientX, clientY) {
            if (!petMask || !petDrawRect) {
                return false;
            }
            const rect = canvasElement.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) {
                return false; // grid screen hidden
            }
            // Page position -> canvas drawing coordinates.
            const canvasX = (clientX - rect.left) * (p.width / rect.width);
            const canvasY = (clientY - rect.top) * (p.height / rect.height);
            // Canvas position -> fraction (0..1) across the drawn pet image.
            const fx = (canvasX - petDrawRect.x) / petDrawRect.width;
            const fy = (canvasY - petDrawRect.y) / petDrawRect.height;
            if (fx < 0 || fx >= 1 || fy < 0 || fy >= 1) {
                return false;
            }
            const px = Math.floor(fx * petMask.width);
            const py = Math.floor(fy * petMask.height);
            return petMask.ctx.getImageData(px, py, 1, 1).data[3] > PET_HOVER_ALPHA_THRESHOLD;
        }

        document.addEventListener('mousemove', (event) => {
            document.body.classList.toggle('pet-hover', isCursorOnPet(event.clientX, event.clientY));
        });

        p.setup = async function () {
            // Attach the sketch to the existing #companionCanvas element
            // instead of letting p5 create a new canvas.
            let companionCanvas = p.createCanvas(canvasElement.width, canvasElement.height, canvasElement);
            companionCanvas.parent("gridScreen");

            // p5 2.x: loadImage returns a Promise, so await it in setup.
            // The draw loop only starts once setup has finished.
            petImage = await p.loadImage(PET_IMAGE_PATH);
            // Load the closed eyes image for blinking
            closedEyesImage = await p.loadImage(PET_CLOSED_EYES_IMAGE_PATH);

            // Load every emotion overlay; they share the body's dimensions,
            // so each can be drawn on top of it with the same transform.
            await Promise.all(PET_EMOTIONS.map(async (emotion) => {
                emotionImages[emotion] = await p.loadImage(`assets/Pet${emotion}.png`);
            }));
        };

        p.draw = function () {
            // Clear the background every frame before redrawing the image.
            
            p.clear();

            if (!petImage) {
                return;
            }

            // Scale the pet to fill the canvas. The canvas now matches the
            // image's aspect ratio, so it fills the canvas without distortion
            // (the fit logic also compensates for height rounding).
            const scale = Math.min(p.width / petImage.width, p.height / petImage.height);
            const drawWidth = petImage.width * scale;
            const drawHeight = petImage.height * scale;
            const drawX = (p.width - drawWidth) / 2;
            const drawY = p.height - drawHeight;

            // Remember where the pet body is drawn, for the hand-cursor hit test.
            petDrawRect = { x: drawX, y: drawY, width: drawWidth, height: drawHeight };

            // Check whether the smoothed gaze is within the bounding box
            // around the drawn image and update petLookedAt accordingly.
            checkGazeOverPet(drawX, drawY, drawWidth, drawHeight);

            // Check whether the smoothed gaze is within the grid container
            // and update gridLookedAt accordingly.
            checkGazeOverGrid();

            // Start a random glance when one is due (see
            // updateRandomGlance()).
            updateRandomGlance();

            p.image(petImage, drawX, drawY, drawWidth, drawHeight);

            // Draw the pupils on the body's blank white eyes. They are
            // drawn before the emotion overlay so an expression's own eye
            // lines sit on top of them.
            
            // Blink at random intervals: hide the pupils and show the closed eyes.
            const now = p.millis();
            if (now >= nextBlinkAt + BLINK_DURATION) {
                nextBlinkAt = now + p.random(BLINK_MIN_INTERVAL, BLINK_MAX_INTERVAL);
            }
            const blinking = now >= nextBlinkAt;

            if (!blinking) {
                drawPupils(drawX, drawY, scale);
            }

            // Draw the currently selected emotion overlay on top of the body.
            // The overlays are transparent and share the body's dimensions, so
            // they are drawn with the exact same rect to stay registered.
            const emotionImage = currentEmotion ? emotionImages[currentEmotion] : null;
            if (emotionImage) {
                p.image(emotionImage, drawX, drawY, drawWidth, drawHeight);
            }

            // Drawn last so the closed eyes cover the emotion's open eye lines.
            if (blinking) {
                p.image(closedEyesImage, drawX, drawY, drawWidth, drawHeight);
            }
        };

        // Draw one black pupil per eye. The pupils follow the cursor while
        // it is within the grid container and stay centred otherwise; in
        // the gaze-responsive condition (window.gaze_responsive) they
        // return to the centre while the participant's gaze is on the pet.
        // An active glance always wins. Any offset is computed from the
        // midpoint between the two eyes and applied identically to each of
        // them, so the pupils always stay at the same height (each eye
        // following a look target on its own would give the two pupils
        // different vertical offsets, e.g. when the target is off to one
        // side). The offset never moves further than PUPIL_MAX_OFFSET
        // (given in image pixels, so it scales together with the pet) away
        // from the eyes' central position, and the drawn offset is eased
        // towards its target with a fixed half-life (PUPIL_EASE_HALF_LIFE),
        // so glance movements and the return to the centre are smooth
        // instead of snapping.
        function drawPupils(drawX, drawY, scale) {
            // An active glance overrides everything else, including the
            // attention-seeking stare.
            const glancing = glanceTarget !== null && performance.now() < glanceUntil;

            p.noStroke();
            p.fill(0);

            const rect = canvasElement.getBoundingClientRect();

            // Pick the current look target, in priority order: an active
            // glance (random or manual) always wins, interrupting the
            // cursor-following on the grid; then the cursor while it is
            // within the grid. In the gaze-responsive condition
            // (window.gaze_responsive) the participant's gaze on the pet
            // (petLookedAt) stops cursor-following, so the pupils return to
            // the centre. Without a target the offsets below stay 0 and the
            // pupils stay centred in the eyes.
            let lookat_x = null;
            let lookat_y = null;
            if (glancing) {
                lookat_x = glanceTarget.x - rect.left;
                lookat_y = glanceTarget.y - rect.top;
            } else if (isCursorInGrid() &&
                    !(window.gaze_responsive === true && petLookedAt)) {
                lookat_x = cursorX - rect.left;
                lookat_y = cursorY - rect.top;
            }

            // Midpoint between both eyes, converted from image space to
            // canvas space with the same transform as the pet image.
            const midX = drawX + ((PUPILS[0].x + PUPILS[1].x) / 2) * scale;
            const midY = drawY + ((PUPILS[0].y + PUPILS[1].y) / 2) * scale;

            // Offset the pupils towards the look target, clamped to the
            // maximum offset so they stay near the eyes' central position.
            let targetOffsetX = 0;
            let targetOffsetY = 0;
            if (lookat_x !== null) {
                const dx = lookat_x - midX;
                const dy = lookat_y - midY;
                const distance = Math.sqrt(dx * dx + dy * dy);
                if ((!seekingAttention || glancing) && distance > 0) {
                    const applied = Math.min(distance, PUPIL_MAX_OFFSET * scale) / distance;
                    targetOffsetX = dx * applied;
                    targetOffsetY = dy * applied;
                }
            }

            // Ease the drawn offset towards the target offset so glance
            // movements (and the return to centre afterwards) are smooth
            // instead of snapping. Exponential smoothing with a fixed
            // half-life, made frame-rate independent by using the real
            // time between frames.
            const now = performance.now();
            const stepMs = lastPupilEaseAt === null
                ? 0
                : Math.min(now - lastPupilEaseAt, PUPIL_EASE_MAX_STEP);
            lastPupilEaseAt = now;
            const ease = stepMs > 0 ? 1 - Math.exp(-stepMs / PUPIL_EASE_HALF_LIFE) : 0;
            pupilOffsetX += (targetOffsetX - pupilOffsetX) * ease;
            pupilOffsetY += (targetOffsetY - pupilOffsetY) * ease;

            for (const pupil of PUPILS) {
                // Central pupil position converted from image space to
                // canvas space with the same transform as the pet image.
                const centerX = drawX + pupil.x * scale;
                const centerY = drawY + pupil.y * scale;

                p.circle(centerX + pupilOffsetX, centerY + pupilOffsetY, PUPIL_RADIUS * 2 * scale);
            }
        }

        // Check whether the smoothed gaze point lies within the bounding box
        // around the drawn pet image and set petLookedAt to true when it does
        // and to false otherwise. The gaze arrives in page coordinates (like
        // in drawPupils), so it is first translated into canvas space with the
        // canvas' bounding rect, then compared against the drawn image's rect
        // extended by PET_LOOK_BOX_PADDING on every side. Every change of
        // petLookedAt is logged as a gameLog_ entry (target 'pet', type
        // 'lookAt' or 'lookAway') via logLookChange() from game.js.
        function checkGazeOverPet(drawX, drawY, drawWidth, drawHeight) {
            const previous = petLookedAt;

            if (smoothed_gaze_x == null || smoothed_gaze_y == null) {
                petLookedAt = false;
            } else {
                const rect = canvasElement.getBoundingClientRect();
                const gazeX = smoothed_gaze_x - rect.left;
                const gazeY = smoothed_gaze_y - rect.top;

                petLookedAt = gazeX >= drawX - PET_LOOK_BOX_PADDING &&
                    gazeX <= drawX + drawWidth + PET_LOOK_BOX_PADDING &&
                    gazeY >= drawY - PET_LOOK_BOX_PADDING &&
                    gazeY <= drawY + drawHeight + PET_LOOK_BOX_PADDING;
            }

            // Log every change of petLookedAt to the same gameLog_ stream the
            // clicks and submissions are written to (see logLookChange in
            // game.js). The guard keeps the sketch working when game.js is
            // not loaded (it loads after this script).
            if (petLookedAt !== previous &&
                    typeof window.logLookChange === 'function') {
                window.logLookChange(petLookedAt, 'pet');
            }
        }

        // Check whether the smoothed gaze point lies within the grid
        // container's bounding box and set gridLookedAt to true when it does
        // and to false otherwise. The gaze arrives in page coordinates, so it
        // is compared against the container's bounding rect extended by
        // GRID_LOOK_BOX_PADDING on every side (like the pet's look box).
        // While the grid screen is hidden the container has no area, so the
        // check fails and gridLookedAt stays false.
        function checkGazeOverGrid() {
            const previous = gridLookedAt;

            if (smoothed_gaze_x == null || smoothed_gaze_y == null) {
                gridLookedAt = false;
            } else {
                const rect = gridContainer.getBoundingClientRect();
                gridLookedAt = rect.width > 0 && rect.height > 0 &&
                    smoothed_gaze_x >= rect.left - GRID_LOOK_BOX_PADDING &&
                    smoothed_gaze_x <= rect.right + GRID_LOOK_BOX_PADDING &&
                    smoothed_gaze_y >= rect.top - GRID_LOOK_BOX_PADDING &&
                    smoothed_gaze_y <= rect.bottom + GRID_LOOK_BOX_PADDING;
            }

            // Log every change of gridLookedAt to the same gameLog_ stream
            // the clicks and submissions are written to (see logLookChange in
            // game.js). The guard keeps the sketch working when game.js is
            // not loaded (it loads after this script).
            if (gridLookedAt !== previous &&
                    typeof window.logLookChange === 'function') {
                window.logLookChange(gridLookedAt, 'grid');
            }
        }

        // Start a random glance when its scheduled time has arrived: the
        // pupils then look at a completely random point on the screen for a
        // random 1 to 5 seconds, and the next glance is scheduled 2 to 6
        // seconds after this one ends. While a glance runs it overrides the
        // pupils' other look targets, including following the cursor on the
        // grid (see drawPupils). No glance is started while the pet is
        // seeking attention (its straight-ahead stare should not be
        // interrupted) or while another glance is still running; in both
        // cases the next attempt is simply rescheduled.
        function updateRandomGlance() {
            const now = p.millis();
            if (now < nextRandomGlanceAt) {
                return;
            }

            const glanceRunning = glanceTarget !== null && performance.now() < glanceUntil;
            if (!seekingAttention && !glanceRunning) {
                const duration = p.random(RANDOM_GLANCE_MIN_DURATION, RANDOM_GLANCE_MAX_DURATION);
                const targetX = p.random(0, window.innerWidth);
                const targetY = p.random(0, window.innerHeight);
                window.glanceAt(targetX, targetY, duration);

                // The next glance starts 2 to 6 seconds after this one ends.
                nextRandomGlanceAt = now + duration +
                    p.random(RANDOM_GLANCE_MIN_INTERVAL, RANDOM_GLANCE_MAX_INTERVAL);
            } else {
                // Try again after a full interval.
                nextRandomGlanceAt = now +
                    p.random(RANDOM_GLANCE_MIN_INTERVAL, RANDOM_GLANCE_MAX_INTERVAL);
            }
        }

    });

    // Change the emotion shown on top of the pet body. Accepts one of the
    // values in PET_EMOTIONS, or null to show no emotion. E.g. from game.js:
    //   setPetEmotion('Happy');
    window.setPetEmotion = function (emotion) {
        if (emotion === null || PET_EMOTIONS.includes(emotion)) {
            currentEmotion = emotion;
            playEmotionSound(emotion); // The sound follows the emotion change
        } else {
            console.warn(`Unknown pet emotion: ${emotion}. Expected one of: ${PET_EMOTIONS.join(', ')}, or null.`);
        }
    };

    // Show a temporary emotion on the pet and schedule the return to
    // Content after duration ms. Used for the Happy expression after a
    // petting and the Confused expression after an unprompted double
    // click. A still pending return from an earlier temporary emotion is
    // replaced, so the new duration restarts.
    function showEmotionThenContent(emotion, duration) {
        window.setPetEmotion(emotion);
        if (emotionReturnTimeout !== null) {
            clearTimeout(emotionReturnTimeout);
        }
        emotionReturnTimeout = setTimeout(() => {
            emotionReturnTimeout = null;
            window.setPetEmotion('Content');
        }, duration);
    }

    // Make the pet ask for attention
    window.requestPetAttention = function (callback) {
        // Cancel a still pending return from a previous temporary emotion
        // so it cannot overwrite the Sad attention-seeking emotion.
        if (emotionReturnTimeout !== null) {
            clearTimeout(emotionReturnTimeout);
            emotionReturnTimeout = null;
        }
        seekingAttention = true;
        window.setPetEmotion('Sad');
        onPetted = callback;
    };

    // Make the pet's pupils glance at a point on the screen for a few
    // seconds, then return to their default behaviour. x and y are page
    // coordinates (the same space as the smoothed gaze, e.g.
    // event.clientX / event.clientY), duration is in milliseconds and
    // defaults to GLANCE_DEFAULT_DURATION. E.g. from game.js:
    //   glanceAt(400, 300);        // glance there for the default duration
    //   glanceAt(400, 300, 5000);  // glance there for 5 seconds
    // While a glance is active it overrides the pupils' centred default,
    // cursor following and the attention-seeking stare, and the pupils
    // still stay clamped to PUPIL_MAX_OFFSET around the eyes' central
    // position. A duration <= 0 cancels an active glance immediately.
    window.glanceAt = function (x, y, duration = GLANCE_DEFAULT_DURATION) {
        if (typeof x !== 'number' || !Number.isFinite(x) ||
            typeof y !== 'number' || !Number.isFinite(y)) {
            console.warn(`glanceAt: invalid coordinates (${x}, ${y}). Expected finite numbers.`);
            return;
        }
        if (typeof duration !== 'number' || !Number.isFinite(duration)) {
            console.warn(`glanceAt: invalid duration ${duration}. Expected a finite number of milliseconds.`);
            return;
        }
        if (duration <= 0) {
            glanceTarget = null;
            glanceUntil = 0;
            return;
        }
        glanceTarget = { x, y };
        glanceUntil = performance.now() + duration;
    };

    // The canvas sits behind the page (z-index -10) and never receives mouse
    // events itself, so listen on the document and check whether the double
    // click landed on the canvas. A double click on the pet ends its
    // attention-seeking (making it Happy for a while, see
    // requestPetAttention()); double clicking it at any other time confuses
    // it for a few seconds. The canvas only exists on the grid screen, so
    // while that screen is hidden its zero-area bounding box makes the
    // bounds check fail and double clicks elsewhere do nothing.
    document.addEventListener('dblclick', (event) => {
        const rect = document.getElementById('companionCanvas').getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 ||
                event.clientX < rect.left || event.clientX > rect.right ||
                event.clientY < rect.top || event.clientY > rect.bottom) {
            return;
        }
        if (seekingAttention) {
            seekingAttention = false;
            stopAllPetSounds();
            // Reward the petting with a happy expression before returning
            // to Content.
            showEmotionThenContent('Happy', HAPPY_EMOTION_DURATION);
            if (onPetted) {
                onPetted();
            }
        } else {
            // Double clicked without being asked for attention: the pet is
            // confused for a few seconds, then returns to Content.
            showEmotionThenContent('Confused', CONFUSED_EMOTION_DURATION);
        }
    });

    // Also expose the valid emotion names for callers.
    window.PET_EMOTIONS = PET_EMOTIONS;
})();
