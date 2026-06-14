// Configuration
const CANVAS_WIDTH = 640;
const CANVAS_HEIGHT = 480;
const GESTURE_FRAME_THRESHOLD = 10;
const CAPTURE_COOLDOWN_MS = 2000;

// Application State
let currentMode = "normal"; // normal, vintage, eerie, morandi, whitening, cpm35, instc, rain
let showGrid = false;
let showGolden = false;
let isCameraActive = false;
let modelLoaded = false;
let lastCaptureTime = 0;

// Countdown State
let countdownActive = false;
let countdownStart = 0;

// Rain Filter State
let rainDrops = [];

// CPM35 Vignette Cache
let vignetteCache = null;

// Global reusable offscreen canvas for performance
const offscreenCanvas = document.createElement("canvas");
offscreenCanvas.width = CANVAS_WIDTH;
offscreenCanvas.height = CANVAS_HEIGHT;
const offscreenCtx = offscreenCanvas.getContext("2d");

// Pre-generated grain noise array for CPM35
const GRAIN_SIZE = 10007; // Prime number
const grainCache = new Float32Array(GRAIN_SIZE);
for (let i = 0; i < GRAIN_SIZE; i++) {
    grainCache[i] = (Math.random() - 0.5) * 36;
}
let grainIndex = 0;

// MediaPipe & Camera Instances
let hands = null;
let camera = null;
let latestHandResults = null;

// DOM Elements
const videoEl = document.getElementById("webcam");
const canvasEl = document.getElementById("output-canvas");
const ctx = canvasEl.getContext("2d", { willReadFrequently: true });
const loadingOverlay = document.getElementById("loading-overlay");
const countdownOverlay = document.getElementById("countdown-overlay");
const flashOverlay = document.getElementById("flash-overlay");
const toastSaved = document.getElementById("toast-saved");
const systemStatusBadge = document.getElementById("system-status");

// Controls buttons
const btnCameraToggle = document.getElementById("btn-camera-toggle");
const btnCapture = document.getElementById("btn-capture");
const btnCountdown = document.getElementById("btn-countdown");
const btnToggleGrid = document.getElementById("btn-toggle-grid");
const btnToggleGolden = document.getElementById("btn-toggle-golden");
const filterButtons = document.querySelectorAll(".filter-btn");
const gestureCards = document.querySelectorAll(".gesture-card");

// Gesture Debouncing Counters
const gestureCounters = {
    normal: 0, vintage: 0, eerie: 0, morandi: 0,
    whitening: 0, cpm35: 0, rain: 0, instc: 0, "135ne": 0,
    ya: 0, five: 0, grid: 0, golden: 0
};

// Hand Connections Map
const HAND_CONNECTIONS = [
    [0, 1], [1, 2], [2, 3], [3, 4],       // Thumb
    [0, 5], [5, 6], [6, 7], [7, 8],       // Index
    [5, 9], [9, 10], [10, 11], [11, 12],  // Middle
    [9, 13], [13, 14], [14, 15], [15, 16],// Ring
    [13, 17], [17, 18], [18, 19], [19, 20],// Pinky
    [0, 17]                               // Palm base
];

// Initialize Vignette Map for CPM35 Filter
function initVignette(w, h) {
    vignetteCache = new Float32Array(w * h);
    const cx = w / 2;
    const cy = h / 2;
    const max_d = Math.sqrt(cx * cx + cy * cy);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const dist = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
            let factor = 1.0 - 0.60 * Math.pow(dist / max_d, 1.8);
            vignetteCache[y * w + x] = Math.max(0.25, Math.min(1.0, factor));
        }
    }
}

// Check for WebRTC camera support
async function checkCameraPermission() {
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const hasVideo = devices.some(device => device.kind === 'videoinput');
        if (!hasVideo) {
            updateStatus("無可用相機鏡頭", "loading");
            alert("找不到可用的相機鏡頭，請檢查硬體連接。");
            return false;
        }
        return true;
    } catch (err) {
        console.error("Enumerate devices failed: ", err);
        return false;
    }
}

// Start/Stop Camera stream
async function toggleCamera() {
    if (isCameraActive) {
        // Stop Camera
        if (camera) {
            await camera.stop();
        }
        const stream = videoEl.srcObject;
        if (stream) {
            stream.getTracks().forEach(track => track.stop());
        }
        videoEl.srcObject = null;
        isCameraActive = false;
        btnCameraToggle.textContent = "啟動鏡頭";
        btnCameraToggle.classList.remove("success");
        btnCameraToggle.classList.add("primary");
        updateStatus("鏡頭已關閉", "loading");
        
        // Disable controls
        btnCapture.disabled = true;
        btnCountdown.disabled = true;
        btnToggleGrid.disabled = true;
        btnToggleGolden.disabled = true;
        
        // Clear canvas
        ctx.fillStyle = "#1e293b";
        ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
        ctx.fillStyle = "#fff";
        ctx.font = "16px sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("鏡頭關閉。點擊「啟動鏡頭」按鈕以開啟畫面。", CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2);
    } else {
        // Start Camera
        updateStatus("正在開啟相機...", "loading");
        const hasCam = await checkCameraPermission();
        if (!hasCam) return;
        
        loadingOverlay.style.display = "flex";
        
        try {
            if (!hands) {
                initMediaPipe();
            }
            
            if (!camera) {
                camera = new Camera(videoEl, {
                    onFrame: async () => {
                        if (isCameraActive) {
                            await hands.send({ image: videoEl });
                        }
                    },
                    width: CANVAS_WIDTH,
                    height: CANVAS_HEIGHT
                });
            }
            
            await camera.start();
            isCameraActive = true;
            btnCameraToggle.textContent = "關閉鏡頭";
            btnCameraToggle.classList.remove("primary");
            btnCameraToggle.classList.add("success");
            
            // Enable controls
            btnCapture.disabled = false;
            btnCountdown.disabled = false;
            btnToggleGrid.disabled = false;
            btnToggleGolden.disabled = false;
            
            updateStatus("鏡頭與偵測系統運行中", "connected");
            
            // Start the single rendering loop
            requestAnimationFrame(renderFrame);
        } catch (err) {
            console.error("Failed to start camera: ", err);
            loadingOverlay.style.display = "none";
            updateStatus("鏡頭啟動失敗", "loading");
            alert("無法啟動相機，請確保已授予瀏覽器相機使用權限。");
        }
    }
}

// Update UI Badge Status
function updateStatus(text, type) {
    systemStatusBadge.textContent = text;
    systemStatusBadge.className = `status-badge ${type}`;
}

// MediaPipe Init
function initMediaPipe() {
    hands = new Hands({
        locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`
    });
    
    hands.setOptions({
        maxNumHands: 2,
        modelComplexity: 1,
        minDetectionConfidence: 0.7,
        minTrackingConfidence: 0.7
    });
    
    hands.onResults(onResults);
    modelLoaded = true;
}

// Trigger instant capture and automatically download the image
function capturePhoto() {
    const now = Date.now();
    if (now - lastCaptureTime < CAPTURE_COOLDOWN_MS) return;
    lastCaptureTime = now;
    
    // 1. Play Flash Animation
    flashOverlay.classList.add("active");
    setTimeout(() => {
        flashOverlay.classList.remove("active");
    }, 200);
    
    // 2. Show PHOTO SAVED toast
    toastSaved.classList.add("show");
    setTimeout(() => {
        toastSaved.classList.remove("show");
    }, 1500);
    
    // 3. Perform canvas capture and trigger browser download
    let dataUrl;
    if (currentMode === "instc") {
        // If in Inst C mode, export ONLY the Polaroid frame (width: 296, height: 426, from frameX: 172, frameY: 27)
        const tempCanvas = document.createElement("canvas");
        const imgH = 330;
        const imgW = 248;
        const padSide = 24;
        const padTop = 24;
        const padBottom = 72;
        const frameW = imgW + padSide * 2; // 296
        const frameH = imgH + padTop + padBottom; // 426
        const frameX = (CANVAS_WIDTH - frameW) / 2; // 172
        const frameY = (CANVAS_HEIGHT - frameH) / 2; // 27
        
        tempCanvas.width = frameW;
        tempCanvas.height = frameH;
        const tempCtx = tempCanvas.getContext("2d");
        
        // Copy only the Polaroid box area from canvasEl to tempCanvas
        tempCtx.drawImage(canvasEl, frameX, frameY, frameW, frameH, 0, 0, frameW, frameH);
        dataUrl = tempCanvas.toDataURL("image/png");
    } else {
        dataUrl = canvasEl.toDataURL("image/png");
    }
    
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = `photo_${Math.floor(now / 1000)}.png`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    
    console.log("Photo saved!");
}

// Start 5-second countdown
function startCountdown() {
    if (countdownActive) return;
    countdownActive = true;
    countdownStart = Date.now();
    countdownOverlay.style.display = "flex";
}

// =====================================================================
//  Hand Gesture Recognition Logic
// =====================================================================

function getDistance(p1, p2) {
    return Math.sqrt((p1.x - p2.x) ** 2 + (p1.y - p2.y) ** 2);
}

// OK gesture: Thumb tip (4) close to Index tip (8)
function isOk(hand) {
    return getDistance(hand[4], hand[8]) < 0.05;
}

// Ya/V gesture: Index (8) & Middle (12) extended, Ring (16) & Pinky (20) curled
function isYa(hand) {
    return (hand[8].y < hand[6].y &&
            hand[12].y < hand[10].y &&
            hand[16].y > hand[14].y &&
            hand[20].y > hand[18].y);
}

// V gesture rotated 90 degrees counterclockwise (pointing left)
function isVRotated90CCW(hand) {
    // Index finger tip (8) is to the left of Index MCP (5)
    // Middle finger tip (12) is to the left of Middle MCP (9)
    const indexPointsLeft = hand[8].x < hand[5].x;
    const middlePointsLeft = hand[12].x < hand[9].x;
    
    // Ring and pinky are curled (tips are to the right of their MCPs)
    const ringCurled = hand[16].x > hand[13].x;
    const pinkyCurled = hand[20].x > hand[17].x;
    
    // Check index and middle are actually extended (distance from MCP is significant)
    const indexDist = getDistance(hand[8], hand[5]);
    const middleDist = getDistance(hand[12], hand[9]);
    
    return indexPointsLeft && middlePointsLeft && ringCurled && pinkyCurled && indexDist > 0.1 && middleDist > 0.1;
}

// Thumbs Up: Thumb pointing up, others curled
function isThumbsUp(hand) {
    return (hand[4].y < hand[2].y &&
            hand[8].y > hand[6].y &&
            hand[12].y > hand[10].y &&
            hand[16].y > hand[14].y &&
            hand[20].y > hand[18].y);
}

// Shaka gesture: Thumb & Pinky extended, others curled
function isShaka(hand) {
    return (hand[4].y < hand[2].y &&
            hand[20].y < hand[18].y &&
            hand[8].y > hand[6].y &&
            hand[12].y > hand[10].y &&
            hand[16].y > hand[14].y);
}

// Gesture 7 (Eerie): Only Thumb & Index extended, others curled
function isThumbIndexOnly(hand) {
    const dist_4_9 = getDistance(hand[4], hand[9]);
    const dist_3_9 = getDistance(hand[3], hand[9]);
    const thumb_open = dist_4_9 > dist_3_9;
    const index_open = hand[8].y < hand[6].y;
    const others_closed = (hand[12].y > hand[10].y &&
                           hand[16].y > hand[14].y &&
                           hand[20].y > hand[18].y);
    return thumb_open && index_open && others_closed;
}

// Thumbs Down: Thumb pointing down, others curled
function isThumbsDown(hand) {
    return (hand[4].y > hand[2].y &&
            hand[8].y > hand[6].y &&
            hand[12].y > hand[10].y &&
            hand[16].y > hand[14].y &&
            hand[20].y > hand[18].y);
}

// Rock and Roll gesture: Thumb, Index, Pinky extended, Middle & Ring curled
function isRockAndRoll(hand) {
    const dist_4_9 = getDistance(hand[4], hand[9]);
    const dist_3_9 = getDistance(hand[3], hand[9]);
    const thumb_open = dist_4_9 > dist_3_9;
    const index_open = hand[8].y < hand[6].y;
    const pinky_open = hand[20].y < hand[18].y;
    const middle_closed = hand[12].y > hand[10].y;
    const ring_closed = hand[16].y > hand[14].y;
    return thumb_open && index_open && pinky_open && middle_closed && ring_closed;
}

// Double hands Triangle (Whitening)
function isTriangleGesture(handsList) {
    if (handsList.length !== 2) return false;
    const h1 = handsList[0];
    const h2 = handsList[1];
    
    const dist_thumbs = getDistance(h1[4], h2[4]);
    const dist_indices = getDistance(h1[8], h2[8]);
    
    // Thumbs and Index tips must be spread open on their respective hands
    const dist_h1_open = getDistance(h1[4], h1[8]);
    const dist_h2_open = getDistance(h2[4], h2[8]);
    
    return (dist_thumbs < 0.12 && dist_indices < 0.12 &&
            dist_h1_open > 0.08 && dist_h2_open > 0.08);
}

// Double hands Index Cross (Golden Ratio)
function isGoldenRatioCross(handsList) {
    if (handsList.length !== 2) return false;
    const h1 = handsList[0];
    const h2 = handsList[1];
    
    const h1_index = h1[8].y < h1[6].y;
    const h2_index = h2[8].y < h2[6].y;
    const h1_others = h1[12].y > h1[10].y && h1[16].y > h1[14].y;
    const h2_others = h2[12].y > h2[10].y && h2[16].y > h2[14].y;
    
    if (h1_index && h2_index && h1_others && h2_others) {
        const dist_tips = getDistance(h1[8], h2[8]);
        const dist_t1_p2 = getDistance(h1[8], h2[6]);
        const dist_t2_p1 = getDistance(h2[8], h1[6]);
        return dist_tips < 0.12 || dist_t1_p2 < 0.12 || dist_t2_p1 < 0.12;
    }
    return false;
}

// Count extended fingers (0-5)
function countFingers(hand) {
    let count = 0;
    // Thumb: Compare x coordinates (mirrored coordinates depend on which hand, but simple test works)
    if (hand[4].x < hand[3].x) {
        count++;
    }
    // Other fingers
    const tips = [8, 12, 16, 20];
    for (let tip of tips) {
        if (hand[tip].y < hand[tip - 2].y) {
            count++;
        }
    }
    return count;
}

// Highlight triggered gesture card
function triggerHighlight(gestureName) {
    const card = document.querySelector(`.gesture-card[data-gesture="${gestureName}"]`);
    if (card) {
        card.classList.add("active-trigger");
        setTimeout(() => {
            card.classList.remove("active-trigger");
        }, 800);
    }
}

// =====================================================================
//  MediaPipe Results & Drawing Loop
// =====================================================================

function onResults(results) {
    // Hide loader overlay upon receiving first result frame
    if (loadingOverlay.style.display !== "none") {
        loadingOverlay.style.display = "none";
    }
    
    latestHandResults = results;
}

function renderFrame() {
    ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    
    if (!isCameraActive) return;
    
    // 1. Draw camera video frame mirrored horizontally
    ctx.save();
    ctx.translate(CANVAS_WIDTH, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(videoEl, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    ctx.restore();
    
    // 2. Apply chosen image filters
    applySelectedFilter();
    
    // 3. Process hand gestures
    let detectedGesture = null;
    let totalFingers = 0;
    let handLandmarksList = [];
    
    if (latestHandResults && latestHandResults.multiHandLandmarks) {
        handLandmarksList = latestHandResults.multiHandLandmarks;
    }
    
    // Double Hands Gestures (highest priority)
    if (handLandmarksList.length === 2) {
        if (isGoldenRatioCross(handLandmarksList)) {
            detectedGesture = "golden";
        } else if (isTriangleGesture(handLandmarksList)) {
            detectedGesture = "whitening";
        }
    }
    
    // Single Hand Gestures
    if (!detectedGesture && handLandmarksList.length > 0) {
        for (let hand of handLandmarksList) {
            totalFingers += countFingers(hand);
            
            if (isOk(hand)) {
                detectedGesture = "cpm35";
            } else if (isVRotated90CCW(hand)) {
                detectedGesture = "135ne";
            } else if (isYa(hand)) {
                detectedGesture = "ya";
            } else if (isThumbIndexOnly(hand)) {
                detectedGesture = "eerie";
            } else if (isRockAndRoll(hand)) {
                detectedGesture = "morandi";
            } else if (isShaka(hand)) {
                detectedGesture = "rain";
            } else if (isThumbsUp(hand)) {
                detectedGesture = "instc";
            } else if (isThumbsDown(hand)) {
                detectedGesture = "grid";
            }
        }
        
        // Count-based backup if no specific gesture recognized
        if (!detectedGesture) {
            if (totalFingers === 5) {
                detectedGesture = "five";
            } else if (totalFingers === 3) {
                detectedGesture = "vintage";
            } else if (totalFingers === 1) {
                detectedGesture = "normal";
            }
        }
    }
    
    // Update Gesture Debounce Counters
    for (let key in gestureCounters) {
        if (key === detectedGesture) {
            gestureCounters[key]++;
        } else {
            gestureCounters[key] = 0;
        }
    }
    
    // Trigger gesture actions if threshold exceeded
    handleGestureTrigger();
    
    // 4. Draw Hand Skeletal Overlay (mirrored coordinate math)
    if (handLandmarksList.length > 0) {
        drawHandSkeletons(handLandmarksList);
    }
    
    // 5. Draw Helper lines (3x3 grid & Golden Spiral)
    if (showGrid) {
        drawGridHelper();
    }
    if (showGolden) {
        drawGoldenHelper();
    }
    
    // 6. Draw Countdown overlay & capture logic
    handleCountdownTimer();
    
    // 7. Draw Symmetrical Text HUD (Instructions & Mode Name)
    drawStackedHUD();
    
    // Request next frame update to ensure continuous rendering (especially for animated filters like Rain/Bling)
    if (isCameraActive) {
        requestAnimationFrame(renderFrame);
    }
}

// Hand Skeleton drawing
function drawHandSkeletons(handLandmarksList) {
    ctx.lineWidth = 3;
    ctx.lineCap = "round";
    
    for (let hand of handLandmarksList) {
        // Draw connection lines
        ctx.strokeStyle = "#2efc8e";
        for (let conn of HAND_CONNECTIONS) {
            const p1 = hand[conn[0]];
            const p2 = hand[conn[1]];
            
            ctx.beginPath();
            ctx.moveTo((1.0 - p1.x) * CANVAS_WIDTH, p1.y * CANVAS_HEIGHT);
            ctx.lineTo((1.0 - p2.x) * CANVAS_WIDTH, p2.y * CANVAS_HEIGHT);
            ctx.stroke();
        }
        
        // Draw joints
        ctx.fillStyle = "#ff4d6d";
        for (let lm of hand) {
            ctx.beginPath();
            ctx.arc((1.0 - lm.x) * CANVAS_WIDTH, lm.y * CANVAS_HEIGHT, 5, 0, 2 * Math.PI);
            ctx.fill();
        }
    }
}

// Handle Gesture Actions
function handleGestureTrigger() {
    if (gestureCounters["normal"] >= GESTURE_FRAME_THRESHOLD) {
        setFilterMode("normal");
        gestureCounters["normal"] = 0;
        triggerHighlight("normal");
    }
    else if (gestureCounters["vintage"] >= GESTURE_FRAME_THRESHOLD) {
        setFilterMode("vintage");
        gestureCounters["vintage"] = 0;
        triggerHighlight("vintage");
    }
    else if (gestureCounters["whitening"] >= GESTURE_FRAME_THRESHOLD) {
        setFilterMode("whitening");
        gestureCounters["whitening"] = 0;
        triggerHighlight("whitening");
    }
    else if (gestureCounters["eerie"] >= GESTURE_FRAME_THRESHOLD) {
        setFilterMode("eerie");
        gestureCounters["eerie"] = 0;
        triggerHighlight("eerie");
    }
    else if (gestureCounters["morandi"] >= GESTURE_FRAME_THRESHOLD) {
        setFilterMode("morandi");
        gestureCounters["morandi"] = 0;
        triggerHighlight("morandi");
    }
    else if (gestureCounters["cpm35"] >= GESTURE_FRAME_THRESHOLD) {
        setFilterMode("cpm35");
        gestureCounters["cpm35"] = 0;
        triggerHighlight("cpm35");
    }
    else if (gestureCounters["rain"] >= GESTURE_FRAME_THRESHOLD) {
        setFilterMode("rain");
        gestureCounters["rain"] = 0;
        triggerHighlight("rain");
    }
    else if (gestureCounters["instc"] >= GESTURE_FRAME_THRESHOLD) {
        setFilterMode("instc");
        gestureCounters["instc"] = 0;
        triggerHighlight("instc");
    }
    else if (gestureCounters["135ne"] >= GESTURE_FRAME_THRESHOLD) {
        setFilterMode("135ne");
        gestureCounters["135ne"] = 0;
        triggerHighlight("135ne");
    }
    else if (gestureCounters["ya"] >= GESTURE_FRAME_THRESHOLD) {
        gestureCounters["ya"] = 0;
        triggerHighlight("ya");
        if (!countdownActive) {
            capturePhoto();
        }
    }
    else if (gestureCounters["five"] >= GESTURE_FRAME_THRESHOLD) {
        gestureCounters["five"] = 0;
        triggerHighlight("five");
        if (!countdownActive) {
            startCountdown();
        }
    }
    else if (gestureCounters["grid"] >= GESTURE_FRAME_THRESHOLD) {
        showGrid = !showGrid;
        updateGridButton();
        gestureCounters["grid"] = 0;
        triggerHighlight("grid");
    }
    else if (gestureCounters["golden"] >= GESTURE_FRAME_THRESHOLD) {
        showGolden = !showGolden;
        updateGoldenButton();
        gestureCounters["golden"] = 0;
        triggerHighlight("golden");
    }
}

// Adjust UI buttons state
function updateGridButton() {
    if (showGrid) btnToggleGrid.classList.add("active");
    else btnToggleGrid.classList.remove("active");
}
function updateGoldenButton() {
    if (showGolden) btnToggleGolden.classList.add("active");
    else btnToggleGolden.classList.remove("active");
}

// Set active filter mode (syncs with UI buttons)
function setFilterMode(mode) {
    currentMode = mode;
    filterButtons.forEach(btn => {
        if (btn.dataset.filter === mode) {
            btn.classList.add("active");
        } else {
            btn.classList.remove("active");
        }
    });
    if (mode === "rain") {
        rainDrops = [];
    }
}

// Draw Rounded Rect Helper
function drawRoundedRect(c, rx, ry, rw, rh, radius) {
    c.beginPath();
    c.moveTo(rx + radius, ry);
    c.lineTo(rx + rw - radius, ry);
    c.quadraticCurveTo(rx + rw, ry, rx + rw, ry + radius);
    c.lineTo(rx + rw, ry + rh - radius);
    c.quadraticCurveTo(rx + rw, ry + rh, rx + rw - radius, ry + rh);
    c.lineTo(rx + radius, ry + rh);
    c.quadraticCurveTo(rx, ry + rh, rx, ry + rh - radius);
    c.lineTo(rx, ry + radius);
    c.quadraticCurveTo(rx, ry, rx + radius, ry);
    c.closePath();
}

// Draw Info Text Helper with Morandi colors (Chinese only, no English and no boxes)
function drawInfoText(zh, en, x, y, color) {
    ctx.save();
    ctx.shadowColor = "rgba(0, 0, 0, 0.6)";
    ctx.shadowBlur = 4;
    ctx.shadowOffsetX = 1;
    ctx.shadowOffsetY = 1;
    
    ctx.textAlign = "center";
    ctx.fillStyle = color;
    ctx.font = "bold 14px 'Noto Sans TC', sans-serif";
    ctx.fillText(zh, x, y);
    ctx.restore();
}

// Draw Symmetrical Text HUD stacked in bottom-left corner
function drawStackedHUD() {
    let currentY = CANVAS_HEIGHT - 20;
    const spacing = 24;
    
    ctx.save();
    ctx.textAlign = "center";
    
    // Draw Grid instruction if active
    if (showGrid) {
        drawInfoText("請將拍攝主體對齊於四個交叉點或格線上", "", 160, currentY, "#acbba6");
        currentY -= spacing;
    }
    
    // Draw Golden Ratio instruction if active
    if (showGolden) {
        drawInfoText("請將視覺焦點對齊於螺旋最中心的點", "", 160, currentY, "#9cb4cc");
        currentY -= spacing;
    }
    
    // Draw style/filter name above the instructions
    let drawText = true;
    if (currentMode === "morandi") {
        // Toggle visibility every 500ms for flashing effect
        drawText = (Math.floor(Date.now() / 500) % 2 === 0);
    }
    
    if (drawText) {
        ctx.shadowColor = "rgba(0, 0, 0, 0.6)";
        ctx.shadowBlur = 4;
        ctx.shadowOffsetX = 1;
        ctx.shadowOffsetY = 1;
        
        ctx.fillStyle = "#9bb0c1"; // Premium Morandi Dusty Blue
        ctx.font = "bold 18px 'Noto Sans TC', sans-serif";
        ctx.fillText(`風格: ${getModeName(currentMode)}`, 160, currentY);
    }
    
    ctx.restore();
}

// Draw the beautiful 135 Film negative border overlay
function draw135FilmBorder() {
    ctx.save();
    
    // Top and bottom borders (charcoal black)
    ctx.fillStyle = "#121212";
    ctx.fillRect(0, 0, CANVAS_WIDTH, 44);
    ctx.fillRect(0, CANVAS_HEIGHT - 44, CANVAS_WIDTH, 44);
    
    // Draw subtle film edges lines
    ctx.strokeStyle = "#1a1a1a";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, 44);
    ctx.lineTo(CANVAS_WIDTH, 44);
    ctx.moveTo(0, CANVAS_HEIGHT - 44);
    ctx.lineTo(CANVAS_WIDTH, CANVAS_HEIGHT - 44);
    ctx.stroke();
    
    // Sprocket holes (rounded rectangles)
    ctx.fillStyle = "#050505"; // Pitch black hole interior
    ctx.strokeStyle = "#222222"; // Subtle outer plastic rim
    ctx.lineWidth = 1;
    
    const holeW = 18;
    const holeH = 14;
    const holeRadius = 3;
    const holeCount = 11;
    const holeSpacing = CANVAS_WIDTH / holeCount; // ~58px
    
    for (let i = 0; i < holeCount; i++) {
        const x = i * holeSpacing + (holeSpacing - holeW) / 2;
        
        // Top hole
        const topY = 10;
        drawRoundedRect(ctx, x, topY, holeW, holeH, holeRadius);
        ctx.fill();
        ctx.stroke();
        
        // Bottom hole
        const botY = CANVAS_HEIGHT - 10 - holeH;
        drawRoundedRect(ctx, x, botY, holeW, holeH, holeRadius);
        ctx.fill();
        ctx.stroke();
    }
    
    // Film labeling (KODAK GOLD 200, 135, exposure number 12, barcode)
    // Orange-yellow retro film ink color
    ctx.fillStyle = "rgba(224, 130, 38, 0.9)"; 
    ctx.font = "bold 9px 'Courier New', monospace";
    ctx.textAlign = "left";
    
    // Top labels
    ctx.fillText("KODAK GOLD 200", 40, 36);
    ctx.fillText("5028", 220, 36);
    ctx.fillText("135", 520, 36);
    
    // Bottom labels
    ctx.fillText("▲ 12", 40, CANVAS_HEIGHT - 28);
    ctx.fillText("12A", 220, CANVAS_HEIGHT - 28);
    ctx.fillText("SAFE FILM", 520, CANVAS_HEIGHT - 28);
    
    // Barcode lines in the middle-bottom
    const barcodeX = 320;
    const barcodeY = CANVAS_HEIGHT - 38;
    ctx.fillStyle = "rgba(224, 130, 38, 0.9)";
    const barHeights = [8, 8, 8, 8, 8, 8, 8, 8];
    const barWidths = [2, 1, 3, 1, 2, 3, 1, 2];
    let currentBarX = barcodeX;
    for (let j = 0; j < barWidths.length; j++) {
        ctx.fillRect(currentBarX, barcodeY, barWidths[j], barHeights[j]);
        currentBarX += barWidths[j] + 2;
    }
    
    ctx.restore();
}

// 3x3 Grid rendering
function drawGridHelper() {
    ctx.strokeStyle = "rgba(200, 200, 200, 0.6)";
    ctx.lineWidth = 1;
    
    const gridW = CANVAS_WIDTH / 3;
    const gridH = CANVAS_HEIGHT / 3;
    
    // Verticals
    ctx.beginPath(); ctx.moveTo(gridW, 0); ctx.lineTo(gridW, CANVAS_HEIGHT); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(gridW * 2, 0); ctx.lineTo(gridW * 2, CANVAS_HEIGHT); ctx.stroke();
    // Horizontals
    ctx.beginPath(); ctx.moveTo(0, gridH); ctx.lineTo(CANVAS_WIDTH, gridH); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, gridH * 2); ctx.lineTo(CANVAS_WIDTH, gridH * 2); ctx.stroke();
}

// Golden Ratio Helper rendering
function drawGoldenHelper() {
    const phi = 1.6180339887;
    let rectW, rectH, startX, startY;
    
    if (CANVAS_WIDTH / CANVAS_HEIGHT > phi) {
        rectH = CANVAS_HEIGHT;
        rectW = Math.floor(CANVAS_HEIGHT * phi);
        startX = Math.floor((CANVAS_WIDTH - rectW) / 2);
        startY = 0;
    } else {
        rectW = CANVAS_WIDTH;
        rectH = Math.floor(CANVAS_WIDTH / phi);
        startX = 0;
        startY = Math.floor((CANVAS_HEIGHT - rectH) / 2);
    }
    
    // Draw golden grid lines
    const wLeft = startX + Math.floor(rectW * 0.382);
    const wRight = startX + Math.floor(rectW * 0.618);
    const hTop = startY + Math.floor(rectH * 0.382);
    const hBottom = startY + Math.floor(rectH * 0.618);
    
    ctx.strokeStyle = "rgba(150, 200, 255, 0.6)";
    ctx.lineWidth = 1;
    
    ctx.beginPath(); ctx.moveTo(wLeft, 0); ctx.lineTo(wLeft, CANVAS_HEIGHT); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(wRight, 0); ctx.lineTo(wRight, CANVAS_HEIGHT); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, hTop); ctx.lineTo(CANVAS_WIDTH, hTop); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, hBottom); ctx.lineTo(CANVAS_WIDTH, hBottom); ctx.stroke();
    
    // Golden spiral math
    let x = startX, y = startY;
    let curW = rectW, curH = rectH;
    let direction = 0;
    
    ctx.strokeStyle = "rgb(255, 209, 102)";
    ctx.lineWidth = 2;
    
    for (let i = 0; i < 9; i++) {
        if (curW <= 2 || curH <= 2) break;
        ctx.beginPath();
        if (direction === 0) {
            let side = curH;
            ctx.arc(x + side, y + side, side, Math.PI, 1.5 * Math.PI);
            x += side; curW -= side; direction = 1;
        } else if (direction === 1) {
            let side = curW;
            ctx.arc(x, y + side, side, 1.5 * Math.PI, 2 * Math.PI);
            y += side; curH -= side; direction = 2;
        } else if (direction === 2) {
            let side = curH;
            ctx.arc(x + curW - side, y, side, 0, 0.5 * Math.PI);
            curW -= side; direction = 3;
        } else if (direction === 3) {
            let side = curW;
            ctx.arc(x + side, y + curH - side, side, 0.5 * Math.PI, Math.PI);
            curH -= side; direction = 0;
        }
        ctx.stroke();
    }
    
    // Right bottom watermark
    ctx.save();
    ctx.textAlign = "center";
    ctx.fillStyle = "rgb(255, 209, 102)";
    ctx.font = "12px 'Outfit', sans-serif";
    ctx.fillText("GOLDEN RATIO ACTIVE", CANVAS_WIDTH - 160, CANVAS_HEIGHT - 20);
    ctx.restore();
}

// Countdown handler
function handleCountdownTimer() {
    if (countdownActive) {
        const elapsed = (Date.now() - countdownStart) / 1000;
        const remaining = 5 - Math.floor(elapsed);
        
        if (remaining > 0) {
            countdownOverlay.textContent = remaining;
            countdownOverlay.style.display = "flex";
        } else {
            countdownOverlay.style.display = "none";
            countdownActive = false;
            capturePhoto();
        }
    }
}

// =====================================================================
//  Canvas Pixel Filter Implementations
// =====================================================================

function applySelectedFilter() {
    if (currentMode === "normal") return;
    
    if (currentMode === "whitening") {
        // Overlay a 4px blurred version at 45% opacity to smooth skin (磨皮)
        offscreenCtx.drawImage(canvasEl, 0, 0);
        
        ctx.save();
        ctx.globalAlpha = 0.45;
        ctx.filter = "blur(4px)";
        ctx.drawImage(offscreenCanvas, 0, 0);
        ctx.restore();
        
        // Whitening brightness & contrast scaling
        const imgData = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
        const d = imgData.data;
        const len = d.length;
        for (let i = 0; i < len; i += 4) {
            let r = d[i] * 1.15 + 15;
            let g = d[i+1] * 1.15 + 15;
            let b = d[i+2] * 1.15 + 15;
            d[i]   = r > 255 ? 255 : r;   // R
            d[i+1] = g > 255 ? 255 : g; // G
            d[i+2] = b > 255 ? 255 : b; // B
        }
        ctx.putImageData(imgData, 0, 0);
        return;
    }
    
    if (currentMode === "instc") {
        // Polaroid filter: Crop a vertical image, draw a centered Polaroid frame
        offscreenCtx.drawImage(canvasEl, 0, 0);
        
        // Apply color adjustments on the offscreen canvas to keep original pixels filtered
        const imgData = offscreenCtx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
        const d = imgData.data;
        const len = d.length;
        for (let i = 0; i < len; i += 4) {
            let r = d[i], g = d[i+1], b = d[i+2];
            // Simplified linear equations for speed
            r = r * 1.38768 + 28.74;
            g = g * 1.27008 + 22.86;
            b = b * 0.96432 + 11.1;
            
            d[i]   = r > 255 ? 255 : (r < 15 ? 15 : r);
            d[i+1] = g > 255 ? 255 : (g < 15 ? 15 : g);
            d[i+2] = b > 255 ? 255 : (b < 15 ? 15 : b);
        }
        offscreenCtx.putImageData(imgData, 0, 0);
        
        // 1. Draw blurred and darkened original frame on main canvas as backdrop
        ctx.save();
        ctx.filter = "blur(10px) brightness(0.4)";
        ctx.drawImage(offscreenCanvas, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
        ctx.restore();
        
        // 2. Define Polaroid dimensions (standard vertical proportion centered on canvas)
        const imgH = 330;
        const imgW = 248; // 3:4 aspect ratio (vertical)
        const padSide = 24;
        const padTop = 24;
        const padBottom = 72; // classic wider bottom border
        
        const frameW = imgW + padSide * 2; // 296
        const frameH = imgH + padTop + padBottom; // 426
        
        const frameX = (CANVAS_WIDTH - frameW) / 2; // 172
        const frameY = (CANVAS_HEIGHT - frameH) / 2; // 27
        
        // 3. Draw the white Polaroid frame card (sharp rectangle corners to prevent export leakage)
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(frameX, frameY, frameW, frameH);
        
        // Draw subtle shadow/border on Polaroid card
        ctx.strokeStyle = "rgba(0, 0, 0, 0.15)";
        ctx.lineWidth = 1;
        ctx.strokeRect(frameX, frameY, frameW, frameH);
        
        // 4. Crop a vertical portrait section from the center of the original landscape frame
        // Source crop coordinates on 640x480 canvas:
        const srcH = CANVAS_HEIGHT; // 480
        const srcW = Math.floor(CANVAS_HEIGHT * 0.75); // 360 (3:4 vertical ratio)
        const srcX = (CANVAS_WIDTH - srcW) / 2; // 140
        const srcY = 0;
        
        // Draw the cropped filtered image inside the Polaroid frame
        const destX = frameX + padSide;
        const destY = frameY + padTop;
        
        ctx.save();
        // Create clipping region to ensure image has sharp corners matching the inner border
        ctx.beginPath();
        ctx.rect(destX, destY, imgW, imgH);
        ctx.clip();
        
        // Draw the vertical cropped image
        ctx.drawImage(offscreenCanvas, srcX, srcY, srcW, srcH, destX, destY, imgW, imgH);
        ctx.restore();
        
        // Draw inner border around the photo
        ctx.strokeStyle = "rgba(0, 0, 0, 0.08)";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(destX, destY, imgW, imgH);
        return;
    }
    
    if (currentMode === "135ne") {
        // 135 Negative film filter: faded warm colors & green shadow tint
        const imgData = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
        const d = imgData.data;
        const len = d.length;
        for (let i = 0; i < len; i += 4) {
            let r = d[i], g = d[i+1], b = d[i+2];
            
            // Warm tint and low negative blacks curve
            r = r * 1.16 + 12;
            g = g * 1.08 + 8;
            b = b * 0.88 + 14;
            
            // Green-teal shadow tint
            if (r < 90) {
                g += (90 - r) * 0.12;
                b += (90 - r) * 0.06;
            }
            
            const grain = grainCache[grainIndex];
            r += grain * 0.8; g += grain * 0.8; b += grain * 0.8;
            grainIndex = (grainIndex + 1) % GRAIN_SIZE;
            
            d[i]   = r > 255 ? 255 : (r < 0 ? 0 : r);
            d[i+1] = g > 255 ? 255 : (g < 0 ? 0 : g);
            d[i+2] = b > 255 ? 255 : (b < 0 ? 0 : b);
        }
        ctx.putImageData(imgData, 0, 0);
        
        draw135FilmBorder();
        return;
    }
    
    // Pixel Loop filters: Vintage, Eerie, Morandi, CPM35, Rain
    const imgData = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    const d = imgData.data;
    const len = d.length;
    
    if (currentMode === "vintage") {
        for (let i = 0; i < len; i += 4) {
            let r = d[i] * 1.25;
            let b = d[i + 2] * 0.72;
            d[i]     = r > 255 ? 255 : r;
            d[i + 2] = b; // b * 0.72 < 255, no clamp needed
        }
    }
    else if (currentMode === "eerie") {
        for (let i = 0; i < len; i += 4) {
            let r = d[i] * 0.451;
            let g = d[i + 1] * 0.533;
            let b = d[i + 2] * 1.189;
            d[i]     = r; // r < 255
            d[i + 1] = g; // g < 255
            d[i + 2] = b > 255 ? 255 : b;
        }
    }
    else if (currentMode === "morandi") {
        for (let i = 0; i < len; i += 4) {
            let r = d[i], g = d[i+1], b = d[i+2];
            let gray_06 = (r + g + b) * 0.2;
            let mixR = gray_06 + r * 0.4 - 12;
            let mixG = gray_06 + g * 0.4 + 18;
            let mixB = gray_06 + b * 0.4 - 5;
            d[i]     = mixR > 255 ? 255 : (mixR < 0 ? 0 : mixR);
            d[i + 1] = mixG > 255 ? 255 : (mixG < 0 ? 0 : mixG);
            d[i + 2] = mixB > 255 ? 255 : (mixB < 0 ? 0 : mixB);
        }
    }
    else if (currentMode === "cpm35") {
        if (!vignetteCache) {
            initVignette(CANVAS_WIDTH, CANVAS_HEIGHT);
        }
        for (let i = 0; i < len; i += 4) {
            let r = d[i], g = d[i+1], b = d[i+2];
            
            // Simplified linear equations
            r = r * 1.434375 + 6.5125;
            g = g * 1.26225 - 1.52;
            b = b * 0.8262 - 16.4375;
            
            // Fast pre-generated noise instead of Math.random()
            const grain = grainCache[grainIndex];
            r += grain; g += grain; b += grain;
            grainIndex = (grainIndex + 1) % GRAIN_SIZE;
            
            // Vignette
            const vig = vignetteCache[i / 4];
            r *= vig; g *= vig; b *= vig;
            
            d[i]   = r > 255 ? 255 : (r < 0 ? 0 : r);
            d[i+1] = g > 255 ? 255 : (g < 0 ? 0 : g);
            d[i+2] = b > 255 ? 255 : (b < 0 ? 0 : b);
        }
    }
    else if (currentMode === "rain") {
        for (let i = 0; i < len; i += 4) {
            let r = d[i] * 0.72;
            let b = d[i + 2] * 1.12;
            d[i]     = r; // r < 255
            d[i + 2] = b > 255 ? 255 : b;
        }
    }
    
    ctx.putImageData(imgData, 0, 0);
    
    // Post-filter drawing overlays (bling particles & rain drops)
    if (currentMode === "morandi") {
        // Silver Bling Sparkles
        ctx.fillStyle = "rgba(255, 255, 255, 0.95)";
        for (let s = 0; s < 35; s++) {
            const sx = Math.floor(Math.random() * CANVAS_WIDTH);
            const sy = Math.floor(Math.random() * CANVAS_HEIGHT);
            const radius = Math.floor(Math.random() * 5) + 1;
            
            ctx.beginPath();
            ctx.arc(sx, sy, radius, 0, 2 * Math.PI);
            ctx.fill();
            
            if (radius >= 3) {
                const lineLen = radius * 3;
                ctx.strokeStyle = "rgba(255, 255, 255, 0.75)";
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.moveTo(sx - lineLen, sy);
                ctx.lineTo(sx + lineLen, sy);
                ctx.moveTo(sx, sy - lineLen);
                ctx.lineTo(sx, sy + lineLen);
                ctx.stroke();
            }
        }
    }
    else if (currentMode === "rain") {
        // Initialize rain elements
        if (rainDrops.length === 0) {
            for (let r = 0; r < 90; r++) {
                rainDrops.push({
                    x: Math.random() * CANVAS_WIDTH,
                    y: Math.random() * -CANVAS_HEIGHT,
                    speed: Math.floor(Math.random() * 13) + 10,
                    length: Math.floor(Math.random() * 26) + 15
                });
            }
        }
        
        ctx.strokeStyle = "rgba(210, 235, 255, 0.75)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        
        for (let drop of rainDrops) {
            const ex = Math.max(0, Math.min(CANVAS_WIDTH - 1, drop.x - 3));
            const ey = Math.max(0, Math.min(CANVAS_HEIGHT - 1, drop.y + drop.length));
            ctx.moveTo(drop.x, drop.y);
            ctx.lineTo(ex, ey);
            
              // Speed adjustments
            drop.x -= 3;
            drop.y += drop.speed;
            
            if (drop.y > CANVAS_HEIGHT) {
                drop.x = Math.random() * CANVAS_WIDTH;
                drop.y = Math.random() * -60 - 5;
            }
        }
        ctx.stroke();
    }
}

// Get filter mode display name
function getModeName(mode) {
    const names = {
        normal: "正常",
        vintage: "復古",
        whitening: "美白",
        eerie: "詭異",
        morandi: "閃爍",
        cpm35: "CPM35",
        instc: "拍立得",
        rain: "雨天",
        "135ne": "135NE"
    };
    return names[mode] || mode;
}

// =====================================================================
//  Interactive Click & Key Binding Listeners
// =====================================================================

// Camera Trigger Buttons
btnCameraToggle.addEventListener("click", toggleCamera);
btnCapture.addEventListener("click", capturePhoto);
btnCountdown.addEventListener("click", startCountdown);

// Guides buttons
btnToggleGrid.addEventListener("click", () => {
    showGrid = !showGrid;
    updateGridButton();
});
btnToggleGolden.addEventListener("click", () => {
    showGolden = !showGolden;
    updateGoldenButton();
});

// Style filter selection buttons
filterButtons.forEach(btn => {
    btn.addEventListener("click", () => {
        setFilterMode(btn.dataset.filter);
    });
});

// Key bindings G, E, ESC
window.addEventListener("keydown", (e) => {
    if (!isCameraActive) return;
    
    if (e.key === "g" || e.key === "G") {
        showGrid = !showGrid;
        updateGridButton();
    }
    else if (e.key === "e" || e.key === "E") {
        showGolden = !showGolden;
        updateGoldenButton();
    }
    else if (e.key === "Escape") {
        // Reset state
        setFilterMode("normal");
        showGrid = false;
        showGolden = false;
        countdownActive = false;
        countdownOverlay.style.display = "none";
        updateGridButton();
        updateGoldenButton();
    }
});

// Initial canvas draw (instructions card before activation)
ctx.fillStyle = "#1e293b";
ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
ctx.fillStyle = "#fff";
ctx.font = "16px sans-serif";
ctx.textAlign = "center";
ctx.fillText("相機已關閉。點擊「啟動鏡頭」按鈕以開啟畫面。", CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2);

// Fullscreen mode removed by user request

