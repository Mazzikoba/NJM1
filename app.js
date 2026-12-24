window.addEventListener("error", function(e) {
  var h = document.getElementById("hud");
  if (h) h.textContent = "오류 발생: " + (e.message || e);
});

(function() {
const bgCanvas = document.getElementById("bgStage");
const bgCtx = bgCanvas.getContext("2d");
const glCanvas = document.getElementById("glStage");
const fxCanvas = document.getElementById("fxStage");
const fxCtx = fxCanvas.getContext("2d");
const video = document.getElementById("cam");
const hud = document.getElementById("hud");

const btnStart = document.getElementById("btnStart");
const btnCalib = document.getElementById("btnCalib");
const btnView = document.getElementById("btnView");
const btnBg = document.getElementById("btnBg");
const btnSettings = document.getElementById("btnSettings");
const btnHud = document.getElementById("btnHud");
const btnCam = document.getElementById("btnCam");

const panel = document.getElementById("panel");
const btnPanelClose = document.getElementById("btnPanelClose");
const btnMic = document.getElementById("btnMic");
const btnTestBlep = document.getElementById("btnTestBlep");
const btnTestMerong = document.getElementById("btnTestMerong");
const btnTestWink = document.getElementById("btnTestWink");
const btnTestSmile = document.getElementById("btnTestSmile");
const btnTestCat = document.getElementById("btnTestCat");
const btnCycleMouth = document.getElementById("btnCycleMouth");
const btnResetSliders = document.getElementById("btnResetSliders");

const slHead = document.getElementById("slHead");
const slBlink = document.getElementById("slBlink");
const slMouth = document.getElementById("slMouth");
const slPhys = document.getElementById("slPhys");
const valHead = document.getElementById("valHead");
const valBlink = document.getElementById("valBlink");
const valMouth = document.getElementById("valMouth");
const valPhys = document.getElementById("valPhys");

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const safeNum = (v, fb = 0) => (Number.isFinite(v) ? v : fb);
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
const gauss2D = (u, v, cu, cv, ru, rv) => {
  const du = (u - cu) / ru;
  const dv = (v - cv) / rv;
  return Math.exp(-(du * du + dv * dv));
};

// =========================================================
// 1. One-Euro 적응형 필터 + 고속 비대칭 눈 깜빡임 필터
// =========================================================
class OneEuroFilter {
  constructor(minCutoff = 1.6, beta = 0.09, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }
  alpha(cutoff, dt) {
    const tau = 1.0 / (2 * Math.PI * cutoff);
    return 1.0 / (1.0 + tau / Math.max(dt, 1e-4));
  }
  filter(val, tSec) {
    const x = safeNum(val, this.xPrev ?? 0);
    if (this.tPrev === null || this.xPrev === null) {
      this.xPrev = x;
      this.tPrev = tSec;
      return x;
    }
    const dt = clamp(tSec - this.tPrev, 0.004, 0.15);
    const dx = (x - this.xPrev) / dt;
    const aD = this.alpha(this.dCutoff, dt);
    const dxHat = this.dxPrev + aD * (dx - this.dxPrev);
    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
    const aX = this.alpha(cutoff, dt);
    const xHat = this.xPrev + aX * (x - this.xPrev);
    this.xPrev = xHat;
    this.dxPrev = dxHat;
    this.tPrev = tSec;
    return xHat;
  }
}

class FastBlinkFilter {
  constructor() { this.val = 0; }
  step(target, dt) {
    const x = clamp(safeNum(target, 0), 0, 1);
    const rate = x > this.val ? 46.0 : 22.0;
    const a = 1.0 - Math.exp(-rate * clamp(dt, 0.004, 0.05));
    this.val += (x - this.val) * a;
    return this.val;
  }
}

// =========================================================
// 2. 47종 고화질 PNG 에셋 매니페스트 (코드 도형 그리기 0%)
// =========================================================
const TEX_W = 1024;
const TEX_H = 2240;

const MOUTH_KEYS = [
  "m00_smile",   "m01_smile_wide", "m02_neutral", "m03_pout",
  "m04_a_small", "m05_a_wide",     "m06_e",       "m07_i",
  "m08_o",       "m09_u",          "m10_laugh",   "m11_gasp",
  "m12_cat",     "m13_smirk",      "m14_blep",    "m15_merong",
];

const EYE_STATES = ["0_open", "1_wide", "2_half", "3_closed", "4_smile"];
const BROW_STATES = ["0_neutral", "1_surprise", "2_angry", "3_sad", "4_focus"];

const ASSET_FILES = {
  baseBody: "./assets/base_body.png",
  eyeLSclera: "./assets/eye_l_sclera.png",
  eyeRSclera: "./assets/eye_r_sclera.png",
  eyeLIris: "./assets/eye_l_iris.png",
  eyeRIris: "./assets/eye_r_iris.png",
  eyeHlNormal: "./assets/eye_hl_normal.png",
  eyeHlSparkle: "./assets/eye_hl_sparkle.png",
  fxBlushBase: "./assets/fx_blush_base.png",
  fxBlushShy: "./assets/fx_blush_shy.png",
  fxFurrow: "./assets/fx_furrow.png",
  fxSparkle: "./assets/fx_sparkle.png",
};
for (const s of EYE_STATES) {
  ASSET_FILES["eye_l_" + s] = `./assets/eye_l_${s}.png`;
  ASSET_FILES["eye_r_" + s] = `./assets/eye_r_${s}.png`;
}
for (const s of BROW_STATES) {
  ASSET_FILES["brow_l_" + s] = `./assets/brow_l_${s}.png`;
  ASSET_FILES["brow_r_" + s] = `./assets/brow_r_${s}.png`;
}
for (const k of MOUTH_KEYS) {
  ASSET_FILES[k] = `./assets/${k}.png`;
}

// 원본 1024x2240 얼굴 정밀 앵커 좌표
const FACE_PT = {
  eyeL:   { cx: 452.0, cy: 349.5, rx: 25.8, ry: 15.0, sclX: 410, sclY: 320, sclW: 82, sclH: 54 },
  eyeR:   { cx: 571.0, cy: 349.0, rx: 25.8, ry: 15.0, sclX: 532, sclY: 320, sclW: 82, sclH: 54 },
  browL:  { cx: 454.0, cy: 306.0 },
  browR:  { cx: 567.0, cy: 306.0 },
  blush:  { cx: 511.0, cy: 384.0 },
  furrow: { cx: 511.0, cy: 315.0 },
  mouth:  { cx: 511.0, cy: 422.0 },
  headFx: { cx: 511.0, cy: 330.0 },
};

const imgs = {};
const totalAssets = Object.keys(ASSET_FILES).length;
let loadedAssets = 0;
let failedAssets = [];
let baseReady = false;

// =========================================================
// 3. WebGL 1.0 연속 메쉬 렌더러 (52x78 = 4,056 쿼드 / 8,112 삼각형)
// =========================================================
const gl = glCanvas.getContext("webgl", { alpha: true, premultipliedAlpha: true, antialias: true })
        || glCanvas.getContext("experimental-webgl", { alpha: true, premultipliedAlpha: true, antialias: true });

const GRID_X = 52;
const GRID_Y = 78;
const NUM_VERTS = (GRID_X + 1) * (GRID_Y + 1);
const uvBase = new Float32Array(NUM_VERTS * 2);
const posBuf = new Float32Array(NUM_VERTS * 2);
const indices = new Uint16Array(GRID_X * GRID_Y * 6);

const wHeadArr    = new Float32Array(NUM_VERTS);
const wNeckArr    = new Float32Array(NUM_VERTS);
const wUpperArr   = new Float32Array(NUM_VERTS);
const wFaceArr    = new Float32Array(NUM_VERTS);
const wJawArr     = new Float32Array(NUM_VERTS);
const wPonyArr    = new Float32Array(NUM_VERTS);
const wPonyDist   = new Float32Array(NUM_VERTS);
const wSideLArr   = new Float32Array(NUM_VERTS);
const wSideRArr   = new Float32Array(NUM_VERTS);
const wBangsArr   = new Float32Array(NUM_VERTS);
const wArmLArr    = new Float32Array(NUM_VERTS);
const wArmRArr    = new Float32Array(NUM_VERTS);
const wBustLArr   = new Float32Array(NUM_VERTS);
const wBustRArr   = new Float32Array(NUM_VERTS);
const wTieArr     = new Float32Array(NUM_VERTS);
const wChestArr   = new Float32Array(NUM_VERTS);
const wBodyArr    = new Float32Array(NUM_VERTS);
const wCheekLArr  = new Float32Array(NUM_VERTS);
const wCheekRArr  = new Float32Array(NUM_VERTS);

function computeWeights(u, v) {
  // 1) 전신 무게중심 이동 (발 고정) & 상체 상단 추종
  const wBody = smoothstep(0.92, 0.24, v);
  const wUpper = smoothstep(0.56, 0.25, v);

  // 2) 머리 강체 회전 마스크 (얼굴 전체가 균일하게 회전해 눈/턱 찌그러짐 0%!)
  const wHeadV = smoothstep(0.254, 0.214, v);
  const wHeadX = 1.0 - smoothstep(0.20, 0.36, Math.abs(u - 0.50));
  const wHead = clamp(wHeadV * (0.55 + 0.45 * wHeadX), 0, 1);
  const wNeck = smoothstep(0.292, 0.232, v) * (1.0 - smoothstep(0.14, 0.28, Math.abs(u - 0.50)));

  // 3) 얼굴 2.5D 평행 시차 마스크 (부드러운 평탄 영역 -> 눈 수평 깨짐 방지)
  const wFace = gauss2D(u, v, 0.500, 0.163, 0.138, 0.062);

  // 4) 미세 턱선 연동 (최대 3~4px 안전한 범위로만)
  const wJaw = gauss2D(u, v, 0.500, 0.206, 0.082, 0.024) * smoothstep(0.180, 0.198, v) * smoothstep(0.238, 0.218, v);

  // 5) 볼 부풀리기
  const wCheekL = gauss2D(u, v, 0.432, 0.174, 0.036, 0.022);
  const wCheekR = gauss2D(u, v, 0.568, 0.174, 0.036, 0.022);

  // 6) 포니테일 (우측 어깨/팔 보호)
  const ponyRight = smoothstep(0.575, 0.655, u) * smoothstep(0.398, 0.308, v) * smoothstep(0.045, 0.105, v);
  const shoulderGuard = 1.0 - smoothstep(0.245, 0.285, v) * (1.0 - smoothstep(0.655, 0.720, u));
  const wPony = clamp(ponyRight * shoulderGuard, 0, 1);
  const dPony = Math.hypot((u - 0.605) * 0.46, Math.max(0, v - 0.115));

  // 7) 좌/우 긴 옆머리 & 앞머리
  const wSideL = gauss2D(u, v, 0.362, 0.260, 0.042, 0.068) * smoothstep(0.17, 0.22, v);
  const wSideR = gauss2D(u, v, 0.636, 0.255, 0.042, 0.065) * smoothstep(0.17, 0.22, v);
  const wBangs = gauss2D(u, v, 0.500, 0.115, 0.112, 0.038);

  // 8) 양팔
  const armLOuter = 1.0 - smoothstep(0.315, 0.368, u);
  const armROuter = smoothstep(0.632, 0.685, u);
  const armBandV = smoothstep(0.258, 0.310, v) * (1.0 - smoothstep(0.585, 0.630, v));
  const wArmL = armLOuter * armBandV;
  const wArmR = armROuter * armBandV * (1.0 - wPony * 0.85);

  // 9) 가슴 탄성 & 호흡 & 넥타이
  const wBustL = gauss2D(u, v, 0.422, 0.354, 0.072, 0.044);
  const wBustR = gauss2D(u, v, 0.578, 0.354, 0.072, 0.044);
  const wChest = gauss2D(u, v, 0.500, 0.365, 0.170, 0.095);
  const wTie = gauss2D(u, v, 0.500, 0.395, 0.036, 0.075) * smoothstep(0.285, 0.335, v);

  return {
    wHead, wNeck, wUpper, wFace, wJaw, wPony, dPony, wSideL, wSideR, wBangs,
    wArmL, wArmR, wBustL, wBustR, wTie, wChest, wBody, wCheekL, wCheekR
  };
}

{
  let vi = 0;
  for (let iy = 0; iy <= GRID_Y; iy++) {
    const v = iy / GRID_Y;
    for (let ix = 0; ix <= GRID_X; ix++) {
      const u = ix / GRID_X;
      uvBase[vi * 2] = u;
      uvBase[vi * 2 + 1] = v;
      const w = computeWeights(u, v);
      wHeadArr[vi]   = w.wHead;
      wNeckArr[vi]   = w.wNeck;
      wUpperArr[vi]  = w.wUpper;
      wFaceArr[vi]   = w.wFace;
      wJawArr[vi]    = w.wJaw;
      wPonyArr[vi]   = w.wPony;
      wPonyDist[vi]  = w.dPony;
      wSideLArr[vi]  = w.wSideL;
      wSideRArr[vi]  = w.wSideR;
      wBangsArr[vi]  = w.wBangs;
      wArmLArr[vi]   = w.wArmL;
      wArmRArr[vi]   = w.wArmR;
      wBustLArr[vi]  = w.wBustL;
      wBustRArr[vi]  = w.wBustR;
      wTieArr[vi]    = w.wTie;
      wChestArr[vi]  = w.wChest;
      wBodyArr[vi]   = w.wBody;
      wCheekLArr[vi] = w.wCheekL;
      wCheekRArr[vi] = w.wCheekR;
      vi++;
    }
  }
  let ii = 0;
  for (let iy = 0; iy < GRID_Y; iy++) {
    for (let ix = 0; ix < GRID_X; ix++) {
      const a = iy * (GRID_X + 1) + ix;
      const b = a + 1;
      const c = a + (GRID_X + 1);
      const d = c + 1;
      indices[ii++] = a; indices[ii++] = b; indices[ii++] = c;
      indices[ii++] = b; indices[ii++] = d; indices[ii++] = c;
    }
  }
}

let glProg = null, glPosBuffer = null, glUvBuffer = null, glIdxBuffer = null, glTex = null;
let aPosLoc = -1, aUvLoc = -1;

function initWebGL() {
  if (!gl) return false;
  const vsSrc = `
    attribute vec2 aPos;
    attribute vec2 aUv;
    varying vec2 vUv;
    void main() {
      gl_Position = vec4(aPos, 0.0, 1.0);
      vUv = aUv;
    }
  `;
  const fsSrc = `
    precision mediump float;
    uniform sampler2D uTex;
    varying vec2 vUv;
    void main() {
      gl_FragColor = texture2D(uTex, vUv);
    }
  `;
  const compile = (type, src) => {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
    return sh;
  };
  glProg = gl.createProgram();
  gl.attachShader(glProg, compile(gl.VERTEX_SHADER, vsSrc));
  gl.attachShader(glProg, compile(gl.FRAGMENT_SHADER, fsSrc));
  gl.linkProgram(glProg);
  gl.useProgram(glProg);

  aPosLoc = gl.getAttribLocation(glProg, "aPos");
  aUvLoc  = gl.getAttribLocation(glProg, "aUv");

  glPosBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, glPosBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, posBuf.byteLength, gl.DYNAMIC_DRAW);

  glUvBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, glUvBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, uvBase, gl.STATIC_DRAW);

  glIdxBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, glIdxBuffer);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

  glTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, glTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  return true;
}

function uploadBaseTexture(img) {
  if (!gl || !glTex) return;
  gl.bindTexture(gl.TEXTURE_2D, glTex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
}

const hasWebGL = initWebGL();

// 47개 고화질 PNG 비동기 일괄 로드
Object.entries(ASSET_FILES).forEach(([k, path]) => {
  const img = new Image();
  let done = false;
  const finish = (ok) => {
    if (done) return;
    done = true;
    if (ok) {
      imgs[k] = img;
      loadedAssets++;
      if (k === "baseBody") {
        uploadBaseTexture(img);
        baseReady = true;
      }
    } else {
      imgs[k] = null;
      failedAssets.push(path);
    }
  };
  img.onload = () => finish(true);
  img.onerror = () => finish(false);
  img.src = path;
  if (img.complete && img.naturalWidth > 0) finish(true);
});

// =========================================================
// 4. 감도 설정 (기본 1.00x 무왜곡 안전 기준) · 영점 보정 · 상태
// =========================================================
const cfg = {
  headScale: 1.00,
  blinkSens: 1.00,
  mouthSens: 1.00,
  physScale: 1.00,
};

function syncSliders() {
  cfg.headScale = parseFloat(slHead.value);
  cfg.blinkSens = parseFloat(slBlink.value);
  cfg.mouthSens = parseFloat(slMouth.value);
  cfg.physScale = parseFloat(slPhys.value);
  valHead.textContent  = cfg.headScale.toFixed(2) + "x";
  valBlink.textContent = cfg.blinkSens.toFixed(2) + "x";
  valMouth.textContent = cfg.mouthSens.toFixed(2) + "x";
  valPhys.textContent  = cfg.physScale.toFixed(2) + "x";
}
[slHead, slBlink, slMouth, slPhys].forEach(el => el.addEventListener("input", syncSliders));
btnResetSliders.addEventListener("click", () => {
  slHead.value = "1.00"; slBlink.value = "1.00"; slMouth.value = "1.00"; slPhys.value = "1.00";
  syncSliders();
});
syncSliders();

// 정면 영점 보정 + 개인 열린 눈 기준선 자동 보정 (안경 착용자 대응)
const calib = {
  roll: 0, yaw: 0, pitch: 0, posX: 0, posY: 0, posZ: 0,
  rawRoll: 0, rawYaw: 0, rawPitch: 0, rawPosX: 0, rawPosY: 0, rawPosZ: 0,
  blinkBaseL: 0.06, blinkBaseR: 0.06,
  autoDone: false,
  stableFrames: 0,
};

function calibrateNow() {
  calib.roll  = calib.rawRoll;
  calib.yaw   = calib.rawYaw;
  calib.pitch = calib.rawPitch;
  calib.posX  = calib.rawPosX;
  calib.posY  = calib.rawPosY;
  calib.posZ  = calib.rawPosZ;
  calib.autoDone = true;
  ui.toast = "정면 영점 보정 완료!";
  ui.toastUntil = performance.now() + 1800;
}
btnCalib.addEventListener("click", calibrateNow);

const filters = {
  roll: new OneEuroFilter(1.7, 0.10),
  yaw: new OneEuroFilter(1.7, 0.10),
  pitch: new OneEuroFilter(1.7, 0.10),
  posX: new OneEuroFilter(1.4, 0.06),
  posY: new OneEuroFilter(1.4, 0.06),
  posZ: new OneEuroFilter(1.1, 0.05),
  wideL: new OneEuroFilter(2.5, 0.12),
  wideR: new OneEuroFilter(2.5, 0.12),
  squintL: new OneEuroFilter(2.2, 0.10),
  squintR: new OneEuroFilter(2.2, 0.10),
  cheekSqL: new OneEuroFilter(2.2, 0.10),
  cheekSqR: new OneEuroFilter(2.2, 0.10),
  gazeX: new OneEuroFilter(3.0, 0.20),
  gazeY: new OneEuroFilter(3.0, 0.20),
  browInner: new OneEuroFilter(2.4, 0.14),
  browOutL: new OneEuroFilter(2.4, 0.14),
  browOutR: new OneEuroFilter(2.4, 0.14),
  browDownL: new OneEuroFilter(2.4, 0.14),
  browDownR: new OneEuroFilter(2.4, 0.14),
  jaw: new OneEuroFilter(4.8, 0.32),
  smileL: new OneEuroFilter(3.0, 0.16),
  smileR: new OneEuroFilter(3.0, 0.16),
  frownL: new OneEuroFilter(2.5, 0.14),
  frownR: new OneEuroFilter(2.5, 0.14),
  funnel: new OneEuroFilter(3.5, 0.22),
  pucker: new OneEuroFilter(3.5, 0.22),
  stretchL: new OneEuroFilter(3.0, 0.16),
  stretchR: new OneEuroFilter(3.0, 0.16),
  mouthX: new OneEuroFilter(2.8, 0.15),
  mouthPress: new OneEuroFilter(2.8, 0.14),
  tongue: new OneEuroFilter(4.0, 0.26),
  cheekPuff: new OneEuroFilter(2.2, 0.10),
};

const blinkFiltL = new FastBlinkFilter();
const blinkFiltR = new FastBlinkFilter();

const track = {
  roll: 0, yaw: 0, pitch: 0, posX: 0, posY: 0, posZ: 0,
  blinkL: 0, blinkR: 0, wideL: 0, wideR: 0, squintL: 0, squintR: 0,
  cheekSqL: 0, cheekSqR: 0, gazeX: 0, gazeY: 0,
  browInner: 0, browOutL: 0, browOutR: 0, browDownL: 0, browDownR: 0,
  jaw: 0, smileL: 0.22, smileR: 0.22, frownL: 0, frownR: 0,
  funnel: 0, pucker: 0, stretchL: 0, stretchR: 0, mouthX: 0,
  mouthPress: 0, tongue: 0, cheekPuff: 0,
};

// 부드러운 입 16종 크로스페이드 상태
const mouthBlend = {
  cur: "m00_smile",
  prev: "m00_smile",
  t: 1.0,
  lastSwitchMs: 0,
  cycleIdx: -1,
  cycleUntil: 0,
};

function makeSpring(stiff, damp) { return { x: 0, v: 0, stiff, damp }; }
function stepSpring(sp, target, dt) {
  const f = (target - sp.x) * sp.stiff;
  sp.v = (sp.v + f * dt) * Math.pow(sp.damp, dt * 60);
  sp.x += sp.v * dt;
  return sp.x;
}

const phys = {
  pony1: makeSpring(34, 0.85),
  pony2: makeSpring(22, 0.82),
  sideL: makeSpring(36, 0.82),
  sideR: makeSpring(36, 0.82),
  bangsX: makeSpring(58, 0.78),
  bangsY: makeSpring(52, 0.76),
  bustY: makeSpring(48, 0.76),
  bustX: makeSpring(38, 0.80),
  tie: makeSpring(28, 0.84),
  armL: makeSpring(20, 0.84),
  armR: makeSpring(20, 0.84),
  bodyLean: makeSpring(16, 0.84),
  hlLagX: makeSpring(75, 0.68), // 하이라이트 0.08초 지연 흔들림
  hlLagY: makeSpring(75, 0.68),
  prevPosY: 0,
  prevRoll: 0,
  headPat: 0,
  cheekPoke: 0,
  testBlep: 0,
  testMerong: 0,
  testWink: 0,
  testSmile: 0,
  testCat: 0,
  idleBlink: 0,
  nextBlinkAt: performance.now() + 2400,
};

const ui = {
  viewMode: "bust",
  viewT: 1.0,
  running: false,
  starting: false,
  bgIndex: 0,
  cameraMsg: "",
  toast: "",
  toastUntil: 0,
  fps: 0,
  dragActive: false,
  dragX: 0,
  dragY: 0,
  micEnabled: false,
  micLevel: 0,
};

const BG_THEMES = [
  { name: "다크", top: "#151924", bottom: "#21283d" },
  { name: "화이트", top: "#ffffff", bottom: "#f2f5fa" },
  { name: "파스텔", top: "#fff0f6", bottom: "#eaf2ff" },
  { name: "스튜디오", top: "#2d3250", bottom: "#161926" },
];

btnSettings.addEventListener("click", () => panel.classList.toggle("hidden"));
btnPanelClose.addEventListener("click", () => panel.classList.add("hidden"));
btnTestBlep.addEventListener("click", () => { phys.testBlep = 2.0; phys.testMerong = 0; });
btnTestMerong.addEventListener("click", () => { phys.testMerong = 2.2; phys.testBlep = 0; });
btnTestWink.addEventListener("click", () => { phys.testWink = 1.8; });
btnTestSmile.addEventListener("click", () => { phys.testSmile = 2.0; });
btnTestCat.addEventListener("click", () => { phys.testCat = 2.2; });
btnCycleMouth.addEventListener("click", () => {
  mouthBlend.cycleIdx = (mouthBlend.cycleIdx + 1) % MOUTH_KEYS.length;
  mouthBlend.cycleUntil = performance.now() + 2400;
  ui.toast = `입 테스트 (${mouthBlend.cycleIdx + 1}/16): ${MOUTH_KEYS[mouthBlend.cycleIdx]}`;
  ui.toastUntil = performance.now() + 2200;
});

// 선택적 마이크 보조 립싱크
let audioCtx = null, micAnalyser = null, micData = null, micStream = null;
async function toggleMic() {
  if (ui.micEnabled) {
    ui.micEnabled = false; ui.micLevel = 0;
    if (micStream) micStream.getTracks().forEach(t => t.stop());
    micStream = null; micAnalyser = null;
    btnMic.textContent = "마이크 보조: OFF";
    btnMic.classList.remove("active");
    return;
  }
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = audioCtx.createMediaStreamSource(micStream);
    micAnalyser = audioCtx.createAnalyser();
    micAnalyser.fftSize = 256;
    src.connect(micAnalyser);
    micData = new Uint8Array(micAnalyser.frequencyBinCount);
    ui.micEnabled = true;
    btnMic.textContent = "마이크 보조: ON";
    btnMic.classList.add("active");
  } catch (err) {
    ui.toast = "마이크 권한 오류: " + (err?.message || err);
    ui.toastUntil = performance.now() + 2500;
  }
}
btnMic.addEventListener("click", toggleMic);

function sampleMicLevel() {
  if (!ui.micEnabled || !micAnalyser || !micData) { ui.micLevel = 0; return 0; }
  micAnalyser.getByteTimeDomainData(micData);
  let sum = 0;
  for (let i = 0; i < micData.length; i++) {
    const v = (micData[i] - 128) / 128;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / micData.length);
  ui.micLevel = lerp(ui.micLevel, clamp((rms - 0.018) * 6.5, 0, 1), 0.35);
  return ui.micLevel;
}

// 터치/드래그 인터랙션 (반짝이 효과는 fx_sparkle.png 사용)
glCanvas.addEventListener("pointerdown", (e) => {
  ui.dragActive = true;
  updatePointerTarget(e);
  const relY = e.clientY / window.innerHeight;
  if (relY < 0.38) {
    phys.headPat = 1.0;
  } else if (relY < 0.54) {
    phys.cheekPoke = 1.0;
  } else {
    phys.bustY.v += 2.6;
    phys.bustX.v += (Math.random() - 0.5) * 1.8;
    phys.armL.v += 1.4;
    phys.armR.v -= 1.4;
  }
  phys.pony2.v += (Math.random() - 0.5) * 2.8;
  phys.tie.v += (Math.random() - 0.5) * 2.0;
});

function updatePointerTarget(e) {
  ui.dragX = clamp((e.clientX / window.innerWidth - 0.5) * 2, -1, 1);
  ui.dragY = clamp((e.clientY / window.innerHeight - 0.45) * 2, -1, 1);
}
window.addEventListener("pointermove", (e) => { if (ui.dragActive) updatePointerTarget(e); });
window.addEventListener("pointerup", () => { ui.dragActive = false; });
window.addEventListener("pointercancel", () => { ui.dragActive = false; });

// =========================================================
// 5. 무왜곡 강체 얼굴 + 3단계 분산 6DoF 연속 메쉬 변형
//    (v5의 눈 찢어짐/턱 늘어남 원인이던 비선형 원근식 0% 삭제!)
// =========================================================
const deformCtx = {
  roll: 0, yaw: 0, pitch: 0,
  breath: 0, lean: 0,
  pony1: 0, pony2: 0,
  sideL: 0, sideR: 0,
  bangsX: 0, bangsY: 0,
  bustX: 0, bustY: 0,
  tie: 0, armL: 0, armR: 0,
  jawOpen: 0, cheekPuff: 0,
  headScale: 1.0, physScale: 1.0,
};

function deformPoint(u, v, w) {
  const aspect = TEX_W / TEX_H;
  const hs = deformCtx.headScale;
  const ps = deformCtx.physScale;
  let x = u;
  let y = v;

  // 안전 클램핑된 6DoF 회전값 (어떤 각도에서도 얼굴 원형 유지!)
  const yaw   = clamp(deformCtx.yaw * hs, -0.68, 0.68);
  const pitch = clamp(deformCtx.pitch * hs, -0.52, 0.52);
  const roll  = clamp(deformCtx.roll * Math.min(1.20, hs), -0.52, 0.52);

  // 1) 전신 무게중심 이동 + 상체 상단 추종 (가동 범위 분산)
  const bodyBend = w.wBody * w.wBody;
  x += (deformCtx.lean * 0.044 + yaw * 0.018) * bodyBend;
  y += Math.abs(deformCtx.lean) * 0.004 * bodyBend;

  if (w.wUpper > 0.002) {
    const upperRot = (roll * 0.14 + deformCtx.lean * 0.06) * w.wUpper;
    const dx = (x - 0.500) * aspect;
    const dy = (y - 0.560);
    const ca = Math.cos(upperRot), sa = Math.sin(upperRot);
    x = (dx * ca - dy * sa) / aspect + 0.500;
    y = (dx * sa + dy * ca) + 0.560;
    y += pitch * 0.011 * w.wUpper;
  }

  // 2) 호흡 (흉부 팽창 + 미세 상하)
  if (w.wChest > 0.002) {
    const b = deformCtx.breath;
    x += (u - 0.50) * b * 0.016 * w.wChest;
    y -= b * 0.0038 * w.wChest;
  }

  // 3) 가슴 탄성 바운스
  const wBust = w.wBustL + w.wBustR;
  if (wBust > 0.002) {
    y += deformCtx.bustY * 0.012 * ps * wBust;
    x += deformCtx.bustX * 0.010 * ps * wBust;
    x += (u - 0.50) * (-deformCtx.bustY * 0.024 * ps) * wBust;
  }

  // 4) 넥타이 출렁임
  if (w.wTie > 0.002) {
    const tFrac = clamp((v - 0.28) / 0.19, 0, 1);
    x += deformCtx.tie * 0.028 * ps * tFrac * w.wTie;
  }

  // 5) 양팔 연속 회전
  if (w.wArmL > 0.002) {
    const aL = (deformCtx.armL * 0.10 * ps) - deformCtx.breath * 0.018;
    const dx = (x - 0.340) * aspect;
    const dy = (y - 0.278);
    const ca = Math.cos(aL), sa = Math.sin(aL);
    x += (((dx * ca - dy * sa) / aspect + 0.340) - x) * w.wArmL;
    y += (((dx * sa + dy * ca) + 0.278) - y) * w.wArmL;
  }
  if (w.wArmR > 0.002) {
    const aR = (deformCtx.armR * 0.10 * ps) + deformCtx.breath * 0.018;
    const dx = (x - 0.660) * aspect;
    const dy = (y - 0.278);
    const ca = Math.cos(aR), sa = Math.sin(aR);
    x += (((dx * ca - dy * sa) / aspect + 0.660) - x) * w.wArmR;
    y += (((dx * sa + dy * ca) + 0.278) - y) * w.wArmR;
  }

  // 6) 목 중간 완충 추종
  if (w.wNeck > 0.002) {
    x += yaw * 0.022 * w.wNeck;
    y += pitch * 0.012 * w.wNeck;
  }

  // 7) 머리 강체 회전 + 무왜곡 2.5D 시차 (눈 수평/턱 비율 100% 보존!)
  if (w.wHead > 0.002) {
    const hRoll = roll * 0.72 * w.wHead;
    const dx = (x - 0.499) * aspect;
    const dy = (y - 0.238);
    const ca = Math.cos(hRoll), sa = Math.sin(hRoll);
    x = (dx * ca - dy * sa) / aspect + 0.499;
    y = (dx * sa + dy * ca) + 0.238;

    // 머리 전체 평행 이동(안정적 가동 폭 확대) + 얼굴 2.5D 입체 시차
    const fW = w.wFace;
    x += (yaw * 0.028 + yaw * 0.052 * fW - yaw * 0.014 * (1.0 - fW)) * w.wHead;
    y += (pitch * 0.018 + pitch * 0.030 * fW - pitch * 0.008 * (1.0 - fW)) * w.wHead;

    // 가벼운 수평 원근 압축만 적용 (비선형 relX*relY 왜곡 완전 배제!)
    x -= (u - 0.499) * Math.abs(yaw) * 0.10 * fW;
    y -= deformCtx.breath * 0.0025 * w.wHead;
  }

  // 8) 미세 턱선 연동 (최대 4px 안전 상한)
  if (w.wJaw > 0.002) {
    y += deformCtx.jawOpen * 0.0038 * w.wJaw;
  }

  // 9) 볼 빵빵
  if (deformCtx.cheekPuff > 0.005) {
    if (w.wCheekL > 0.008) x -= deformCtx.cheekPuff * 0.018 * w.wCheekL;
    if (w.wCheekR > 0.008) x += deformCtx.cheekPuff * 0.018 * w.wCheekR;
  }

  // 10) 머리카락 연속 스프링 물리
  if (w.wPony > 0.002) {
    const d = w.dPony;
    x += (deformCtx.pony1 * 0.058 * d + deformCtx.pony2 * 0.118 * d * d) * ps * w.wPony;
    y -= Math.abs(deformCtx.pony2) * 0.028 * d * d * ps * w.wPony;
  }
  if (w.wSideL > 0.002) {
    const dL = clamp((v - 0.175) / 0.165, 0, 1);
    x += deformCtx.sideL * 0.044 * dL * dL * ps * w.wSideL;
  }
  if (w.wSideR > 0.002) {
    const dR = clamp((v - 0.175) / 0.160, 0, 1);
    x += deformCtx.sideR * 0.044 * dR * dR * ps * w.wSideR;
  }
  if (w.wBangs > 0.002) {
    x += deformCtx.bangsX * 0.015 * ps * w.wBangs;
    y += deformCtx.bangsY * 0.009 * ps * w.wBangs;
  }

  return [x, y];
}

function evalDeformAt(u, v) {
  return deformPoint(u, v, computeWeights(u, v));
}

// =========================================================
// 6. MediaPipe 안정화 CPU 단일 파이프라인 (안경·카톡 WebView 완벽 대응)
// =========================================================
let faceLandmarker = null;
let lastVideoTime = -1;
let lastDetectMs = 0;
const DETECT_INTERVAL = 1000 / 32;

async function loadVisionModule() {
  const cdns = [
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs",
    "https://unpkg.com/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs",
  ];
  let lastErr = null;
  for (const url of cdns) {
    try { return await import(url); }
    catch (err) { lastErr = err; }
  }
  throw lastErr || new Error("MediaPipe 로드 실패");
}

async function initMediaPipe() {
  ui.cameraMsg = "얼굴 인식 모델(CPU 안정모드) 로딩 중...";
  const mod = await loadVisionModule();
  const vision = await mod.FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
  );
  faceLandmarker = await mod.FaceLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath: "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
      delegate: "CPU",
    },
    runningMode: "VIDEO",
    numFaces: 1,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
  });
  ui.cameraMsg = "";
}

async function startCamera() {
  if (ui.starting || ui.running) return;
  ui.starting = true;
  btnStart.textContent = "연결 중...";
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("HTTPS 환경(GitHub Pages 등)에서 실행해야 합니다.");
    }
    if (!faceLandmarker) await initMediaPipe();
    ui.cameraMsg = "카메라 연결 중...";
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
    ui.running = true;
    ui.cameraMsg = "";
    calib.autoDone = false;
    calib.stableFrames = 0;
    calib.blinkBaseL = 0.06;
    calib.blinkBaseR = 0.06;
    video.style.display = "block";
    btnCam.textContent = "셀카창 숨김";
    btnStart.textContent = "실행 중";
  } catch (err) {
    btnStart.textContent = "카메라 시작";
    ui.cameraMsg = "카메라 오류: " + (err?.message || err);
  } finally {
    ui.starting = false;
  }
}

btnStart.addEventListener("click", startCamera);
btnView.addEventListener("click", () => {
  ui.viewMode = ui.viewMode === "bust" ? "full" : "bust";
  btnView.textContent = ui.viewMode === "bust" ? "상반신" : "전신";
});
btnBg.addEventListener("click", () => {
  ui.bgIndex = (ui.bgIndex + 1) % BG_THEMES.length;
  btnBg.textContent = "배경: " + BG_THEMES[ui.bgIndex].name;
});
btnHud.addEventListener("click", () => {
  const hide = hud.style.display !== "none";
  hud.style.display = hide ? "none" : "block";
  btnHud.textContent = hide ? "수치 보기" : "수치 숨김";
});
btnCam.addEventListener("click", () => {
  const hide = video.style.display !== "none";
  video.style.display = hide ? "none" : "block";
  btnCam.textContent = hide ? "셀카창 보기" : "셀카창 숨김";
});

// 안경 착용자 대응 개인 기준선 자동 보정 Blink 매핑 (EAR 강제 혼합 완전 배제)
function normalizeBlink(rawScore, side) {
  const baseKey = side === "L" ? "blinkBaseL" : "blinkBaseR";
  // 평소 눈 뜬 상태의 잔여 베이스라인(예: 안경테/속눈썹으로 인한 0.08~0.18)을 천천히 추적
  if (rawScore < 0.28) {
    calib[baseKey] = lerp(calib[baseKey], rawScore, 0.025);
  }
  const floor = clamp(calib[baseKey] + 0.04, 0.05, 0.26);
  const span = clamp(0.46 / cfg.blinkSens, 0.22, 0.62);
  const norm = clamp((rawScore - floor) / span, 0, 1);
  return smoothstep(0.0, 1.0, norm);
}

function updateIdleMotion(nowMs, dt) {
  const t = nowMs * 0.001;
  const targetYaw   = ui.dragActive ? ui.dragX * 0.48 : Math.sin(t * 0.55) * 0.10;
  const targetPitch = ui.dragActive ? ui.dragY * 0.35 : Math.sin(t * 0.85) * 0.04;
  const targetRoll  = ui.dragActive ? ui.dragX * 0.25 : Math.sin(t * 0.70) * 0.05;
  const targetPosX  = ui.dragActive ? ui.dragX * 0.44 : Math.sin(t * 0.42) * 0.07;

  track.yaw   = lerp(track.yaw, targetYaw, 0.13);
  track.pitch = lerp(track.pitch, targetPitch, 0.13);
  track.roll  = lerp(track.roll, targetRoll, 0.13);
  track.posX  = lerp(track.posX, targetPosX, 0.10);
  track.posY  = lerp(track.posY, ui.dragActive ? ui.dragY * 0.26 : 0, 0.10);
  track.gazeX = lerp(track.gazeX, ui.dragActive ? ui.dragX * 0.80 : Math.sin(t * 0.6) * 0.22, 0.18);
  track.gazeY = lerp(track.gazeY, ui.dragActive ? ui.dragY * 0.68 : Math.cos(t * 0.45) * 0.10, 0.18);

  if (nowMs >= phys.nextBlinkAt) {
    const dtBlink = (nowMs - phys.nextBlinkAt) / 165;
    if (dtBlink < 1) {
      phys.idleBlink = Math.sin(dtBlink * Math.PI);
    } else {
      phys.idleBlink = 0;
      phys.nextBlinkAt = nowMs + 2200 + Math.random() * 2500;
    }
  }

  const tBlep   = clamp(phys.testBlep, 0, 1);
  const tMerong = clamp(phys.testMerong, 0, 1);
  const tWink   = clamp(phys.testWink, 0, 1);
  const tSmile  = clamp(phys.testSmile, 0, 1);
  const micOpen = sampleMicLevel();

  track.blinkL = blinkFiltL.step(clamp(phys.idleBlink + tWink * 0.98 + tSmile * 0.98, 0, 1), dt);
  track.blinkR = blinkFiltR.step(clamp(phys.idleBlink + tSmile * 0.98, 0, 1), dt);
  track.smileL = lerp(track.smileL, clamp(0.24 + tWink * 0.45 + tSmile * 0.72 + tBlep * 0.25, 0, 1), 0.18);
  track.smileR = lerp(track.smileR, clamp(0.24 + tWink * 0.35 + tSmile * 0.72 + tBlep * 0.25, 0, 1), 0.18);
  track.jaw    = lerp(track.jaw, Math.max(tMerong * 0.60, tBlep * 0.28, micOpen * 0.85), 0.24);
  track.tongue = lerp(track.tongue, Math.max(tBlep * 0.35, tMerong * 0.92), 0.22);
  track.browOutL = lerp(track.browOutL, tWink * 0.22 + tSmile * 0.25, 0.15);
  track.browOutR = lerp(track.browOutR, tWink * 0.48 + tSmile * 0.25, 0.15);
}

function updateTracking(nowMs, dt) {
  if (!ui.running) {
    updateIdleMotion(nowMs, dt);
    return;
  }
  if (!faceLandmarker || video.readyState < 2 || !video.videoWidth) return;
  if (nowMs - lastDetectMs < DETECT_INTERVAL) return;
  if (video.currentTime === lastVideoTime) return;

  lastDetectMs = nowMs;
  lastVideoTime = video.currentTime;
  const tSec = nowMs * 0.001;

  let res;
  try { res = faceLandmarker.detectForVideo(video, nowMs); }
  catch { return; }

  // 1) 4x4 행렬 3D 회전 (이상치 스파이크 가드)
  const mat = res.facialTransformationMatrixes?.[0]?.data;
  if (mat && mat.length >= 16 && [mat[0], mat[1], mat[4], mat[8], mat[9], mat[10]].every(Number.isFinite)) {
    const rawPitch = Math.atan2(-mat[9], Math.hypot(mat[8], mat[10]));
    const rawYaw   = -Math.atan2(mat[8], mat[10]);
    const rawRoll  = -Math.atan2(mat[4], mat[0]);
    if (Math.abs(rawPitch) < 1.25 && Math.abs(rawYaw) < 1.35 && Math.abs(rawRoll) < 1.25) {
      calib.rawPitch = rawPitch;
      calib.rawYaw   = rawYaw;
      calib.rawRoll  = rawRoll;

      if (!calib.autoDone) {
        calib.stableFrames++;
        if (calib.stableFrames === 20) {
          calib.pitch = rawPitch;
          calib.yaw   = rawYaw * 0.5;
          calib.roll  = rawRoll * 0.4;
          calib.autoDone = true;
        }
      }
      track.roll  = filters.roll.filter(clamp(rawRoll - calib.roll, -0.58, 0.58), tSec);
      track.yaw   = filters.yaw.filter(clamp(rawYaw - calib.yaw, -0.68, 0.68), tSec);
      track.pitch = filters.pitch.filter(clamp(rawPitch - calib.pitch, -0.52, 0.52), tSec);
    }
  }

  // 2) 랜드마크 위치 & 홍채 시선
  const lm = res.faceLandmarks?.[0];
  let irisBiasX = 0, irisBiasY = 0;
  if (lm && lm.length > 473) {
    const eyeL = lm[33], eyeR = lm[263], nose = lm[1];
    if ([eyeL.x, eyeR.x, nose.x, nose.y].every(Number.isFinite)) {
      const faceSpan = Math.hypot(eyeR.x - eyeL.x, eyeR.y - eyeL.y);
      const rPosX = -(nose.x - 0.5) * 2.0;
      const rPosY = (nose.y - 0.48) * 2.0;
      const rPosZ = (faceSpan - 0.24) * 3.0;
      calib.rawPosX = rPosX; calib.rawPosY = rPosY; calib.rawPosZ = rPosZ;
      if (!calib.autoDone && calib.stableFrames === 20) {
        calib.posX = rPosX; calib.posY = rPosY; calib.posZ = rPosZ;
      }
      track.posX = filters.posX.filter(clamp(rPosX - calib.posX, -1, 1), tSec);
      track.posY = filters.posY.filter(clamp(rPosY - calib.posY, -1, 1), tSec);
      track.posZ = filters.posZ.filter(clamp(rPosZ - calib.posZ, -0.32, 0.42), tSec);
    }
    const lIn = lm[133], lOut = lm[33], lIris = lm[468];
    const rIn = lm[362], rOut = lm[263], rIris = lm[473];
    if ([lIn.x, lOut.x, lIris.x, rIn.x, rOut.x, rIris.x].every(Number.isFinite)) {
      const lx = (lIris.x - (lIn.x + lOut.x) * 0.5) / Math.max(Math.abs(lIn.x - lOut.x), 0.01);
      const rx = (rIris.x - (rIn.x + rOut.x) * 0.5) / Math.max(Math.abs(rIn.x - rOut.x), 0.01);
      irisBiasX = clamp(-(lx + rx) * 1.65, -1, 1);
      const ly = (lIris.y - (lm[159].y + lm[145].y) * 0.5) / Math.max(Math.abs(lm[159].y - lm[145].y), 0.005);
      irisBiasY = clamp(ly * 1.15, -1, 1);
    }
  }

  // 3) 52 Blendshapes 정밀 매핑
  if (res.faceBlendshapes?.length) {
    const m = Object.fromEntries(res.faceBlendshapes[0].categories.map(c => [c.categoryName, safeNum(c.score, 0)]));
    const ms = cfg.mouthSens;

    const bL = normalizeBlink(m.eyeBlinkRight ?? 0, "L");
    const bR = normalizeBlink(m.eyeBlinkLeft ?? 0, "R");
    track.blinkL = blinkFiltL.step(clamp(bL + clamp(phys.testWink, 0, 1) + clamp(phys.testSmile, 0, 1), 0, 1), dt);
    track.blinkR = blinkFiltR.step(clamp(bR + clamp(phys.testSmile, 0, 1), 0, 1), dt);

    track.wideL    = filters.wideL.filter(m.eyeWideRight ?? 0, tSec);
    track.wideR    = filters.wideR.filter(m.eyeWideLeft ?? 0, tSec);
    track.squintL  = filters.squintL.filter(m.eyeSquintRight ?? 0, tSec);
    track.squintR  = filters.squintR.filter(m.eyeSquintLeft ?? 0, tSec);
    track.cheekSqL = filters.cheekSqL.filter(m.cheekSquintRight ?? 0, tSec);
    track.cheekSqR = filters.cheekSqR.filter(m.cheekSquintLeft ?? 0, tSec);

    const bsGazeX = ((m.eyeLookOutLeft ?? 0) + (m.eyeLookInRight ?? 0)) - ((m.eyeLookInLeft ?? 0) + (m.eyeLookOutRight ?? 0));
    const bsGazeY = ((m.eyeLookDownLeft ?? 0) + (m.eyeLookDownRight ?? 0)) - ((m.eyeLookUpLeft ?? 0) + (m.eyeLookUpRight ?? 0));
    track.gazeX    = filters.gazeX.filter(clamp(bsGazeX * 0.55 + irisBiasX * 0.45, -1, 1), tSec);
    track.gazeY    = filters.gazeY.filter(clamp(bsGazeY * 0.55 + irisBiasY * 0.45, -1, 1), tSec);

    track.browInner = filters.browInner.filter(m.browInnerUp ?? 0, tSec);
    track.browOutL  = filters.browOutL.filter(m.browOuterUpRight ?? 0, tSec);
    track.browOutR  = filters.browOutR.filter(m.browOuterUpLeft ?? 0, tSec);
    track.browDownL = filters.browDownL.filter(m.browDownRight ?? 0, tSec);
    track.browDownR = filters.browDownR.filter(m.browDownLeft ?? 0, tSec);

    const micOpen = sampleMicLevel();
    const rawJaw = Math.max((m.jawOpen ?? 0) * ms, micOpen * 0.78);
    track.jaw        = filters.jaw.filter(clamp(rawJaw, 0, 1.15), tSec);
    track.smileL     = filters.smileL.filter(clamp((m.mouthSmileRight ?? 0) * ms, 0, 1), tSec);
    track.smileR     = filters.smileR.filter(clamp((m.mouthSmileLeft ?? 0) * ms, 0, 1), tSec);
    track.frownL     = filters.frownL.filter(clamp((m.mouthFrownRight ?? 0) * ms, 0, 1), tSec);
    track.frownR     = filters.frownR.filter(clamp((m.mouthFrownLeft ?? 0) * ms, 0, 1), tSec);
    track.funnel     = filters.funnel.filter(clamp((m.mouthFunnel ?? 0) * ms, 0, 1), tSec);
    track.pucker     = filters.pucker.filter(clamp((m.mouthPucker ?? 0) * ms, 0, 1), tSec);
    track.stretchL   = filters.stretchL.filter(clamp((m.mouthStretchRight ?? 0) * ms, 0, 1), tSec);
    track.stretchR   = filters.stretchR.filter(clamp((m.mouthStretchLeft ?? 0) * ms, 0, 1), tSec);
    track.mouthX     = filters.mouthX.filter(clamp(((m.mouthLeft ?? 0) - (m.mouthRight ?? 0)) * 1.3, -1, 1), tSec);
    track.mouthPress = filters.mouthPress.filter(((m.mouthPressLeft ?? 0) + (m.mouthPressRight ?? 0)) * 0.5, tSec);
    const rawTongue  = clamp(((m.tongueOut ?? 0) - 0.04) * 1.45 * ms, 0, 1);
    track.tongue     = filters.tongue.filter(Math.max(rawTongue, clamp(phys.testBlep * 0.35, 0, 1), clamp(phys.testMerong * 0.92, 0, 1)), tSec);
    track.cheekPuff  = filters.cheekPuff.filter(clamp((m.cheekPuff ?? 0) * 1.25, 0, 1), tSec);
  }
}

// =========================================================
// 7. 100% 고화질 PNG 파츠 표정 렌더러 (WebGL 메쉬 자코비안 동기화)
// =========================================================
function applyMeshTangentTransform(ctx, tx, ty, dx, dy, drawW, drawH) {
  const u0 = tx / TEX_W;
  const v0 = ty / TEX_H;
  const du = 0.014;
  const dv = 0.008;
  const p0 = evalDeformAt(u0, v0);
  const pu = evalDeformAt(u0 + du, v0);
  const pv = evalDeformAt(u0, v0 + dv);

  const s0x = dx + p0[0] * drawW;
  const s0y = dy + p0[1] * drawH;
  const a = ((pu[0] - p0[0]) * drawW) / (du * TEX_W);
  const b = ((pu[1] - p0[1]) * drawH) / (du * TEX_W);
  const c = ((pv[0] - p0[0]) * drawW) / (dv * TEX_H);
  const d = ((pv[1] - p0[1]) * drawH) / (dv * TEX_H);
  ctx.transform(a, b, c, d, s0x, s0y);
}

// ① 눈 (원본 흰자/홍채 + 분리 하이라이트 탄성 + A+ 5단계 윗속눈썹 PNG 크로스페이드)
function drawEyePNG(ctx, side, fp, dx, dy, drawW, drawH) {
  const isL = side === "L";
  const sfx = isL ? "l" : "r";
  const blink  = clamp((isL ? track.blinkL : track.blinkR) + phys.headPat * 0.92, 0, 1);
  const wide   = clamp((isL ? track.wideL : track.wideR) + phys.cheekPoke * 0.65, 0, 1);
  const squint = clamp((isL ? track.squintL : track.squintR) + (isL ? track.cheekSqL : track.cheekSqR) * 0.45, 0, 1);
  const smile  = clamp((track.smileL + track.smileR) * 0.5 + phys.headPat + phys.testSmile * 0.85, 0, 1);
  const openRatio = clamp(1.0 - blink * 1.04, 0, 1);

  const sclImg  = imgs[isL ? "eyeLSclera" : "eyeRSclera"];
  const irisImg = imgs[isL ? "eyeLIris"   : "eyeRIris"];
  const hlNorm  = imgs.eyeHlNormal;
  const hlSpark = imgs.eyeHlSparkle;

  ctx.save();
  applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);

  // 1) 눈 개방 영역 클리핑 (흰자 + 원본 눈동자 + 분리 하이라이트 탄성)
  if (openRatio > 0.08) {
    const rx = fp.rx;
    const ry = fp.ry * (1.0 + wide * 0.14);
    const topClip = lerp(ry * 0.25, -ry * 1.15, openRatio);
    const botClip = ry * (1.0 - squint * 0.20);

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(-rx * 1.12, botClip * 0.08);
    ctx.quadraticCurveTo(0, topClip * 1.32, rx * 1.12, botClip * 0.08);
    ctx.quadraticCurveTo(0, botClip * 1.28, -rx * 1.12, botClip * 0.08);
    ctx.closePath();
    ctx.clip();

    const offX = fp.sclX - fp.cx;
    const offY = fp.sclY - fp.cy;
    if (sclImg) ctx.drawImage(sclImg, offX, offY, fp.sclW, fp.sclH);

    if (irisImg) {
      const gx = clamp(track.gazeX * 9.5 + track.yaw * 5.5, -10.5, 10.5);
      const gy = clamp(track.gazeY * 6.0 + track.pitch * 4.5, -7.0, 7.0);
      const irisSc = 1.0 - wide * 0.07;
      ctx.save();
      ctx.translate(gx, gy);
      ctx.scale(irisSc, irisSc);
      ctx.drawImage(irisImg, offX, offY, fp.sclW, fp.sclH);

      // 분리 하이라이트 PNG (시선 이동 시 0.08초 스프링 지연 흔들림!)
      const hlShiftX = (isL ? 4.5 : -4.5) + phys.hlLagX.x * 2.2;
      const hlShiftY = phys.hlLagY.x * 1.8;
      if (hlNorm) {
        ctx.globalAlpha = 0.65;
        ctx.drawImage(hlNorm, hlShiftX - 18, hlShiftY - 18, 36, 36);
      }
      if (hlSpark && (smile > 0.35 || phys.headPat > 0.1)) {
        ctx.globalAlpha = clamp((smile - 0.35) * 1.1 + phys.headPat * 0.85, 0, 0.90);
        ctx.drawImage(hlSpark, hlShiftX - 19, hlShiftY - 19, 38, 38);
      }
      ctx.restore();
    }
    ctx.restore();
  }

  // 2) A+ 5단계 윗속눈썹·감김 PNG 가중 블렌딩 (눈 밑 검정 라인 0%!)
  const wClosed = 1.0 - smoothstep(0.10, 0.36, openRatio);
  const happyMix = clamp((smile - 0.36) * 2.1 + phys.headPat * 1.2 + phys.testSmile * 1.2, 0, 1);
  const wSmileClosed = wClosed * happyMix;
  const wCalmClosed  = wClosed * (1.0 - happyMix);

  const wHalf = Math.exp(-Math.pow((openRatio - 0.50) / 0.24, 2)) * (1.0 - wClosed * 0.85);
  const openPeak = smoothstep(0.42, 0.86, openRatio);
  const wideMix = clamp((wide - 0.22) * 1.9, 0, 1);
  const wWide = openPeak * wideMix;
  const wOpen = openPeak * (1.0 - wideMix);

  // 정규화 후 2x 레티나 176x120 PNG를 88x60 크기로 깔끔하게 합성
  const weights = [
    ["eye_" + sfx + "_0_open",   wOpen,        0],
    ["eye_" + sfx + "_1_wide",   wWide,       -1.2],
    ["eye_" + sfx + "_2_half",   wHalf,        (0.50 - openRatio) * 6.0],
    ["eye_" + sfx + "_3_closed", wCalmClosed,  0],
    ["eye_" + sfx + "_4_smile",  wSmileClosed, 0],
  ];
  let wSum = 0;
  for (const item of weights) wSum += item[1];
  if (wSum > 0.001) {
    const drawW2 = 88.0, drawH2 = 60.0;
    for (const [key, wt, dyAdj] of weights) {
      const a = wt / wSum;
      const im = imgs[key];
      if (im && a > 0.015) {
        ctx.save();
        ctx.globalAlpha = clamp(a * 1.05, 0, 1);
        ctx.drawImage(im, -drawW2 * 0.5, -drawH2 * 0.5 + dyAdj, drawW2, drawH2);
        ctx.restore();
      }
    }
  }
  ctx.restore();
}

// ② 눈썹 5종 PNG (좌/우 독립 감정 크로스페이드 + 앞머리 투과감 + 안전 클램핑)
function drawBrowPNG(ctx, side, fp, dx, dy, drawW, drawH) {
  const isL = side === "L";
  const sfx = isL ? "l" : "r";
  const innerUp = track.browInner;
  const outerUp = isL ? track.browOutL : track.browOutR;
  const down    = isL ? track.browDownL : track.browDownR;

  const wSurprise = clamp((outerUp * 0.8 + innerUp * 0.5 - 0.16) * 1.8, 0, 1);
  const wAngry    = clamp((down - 0.22) * 1.9, 0, 1);
  const wSad      = clamp((innerUp - outerUp * 0.7 - 0.20) * 1.9, 0, 1);
  const wFocus    = clamp((down * 0.6 + (isL ? track.squintL : track.squintR) * 0.5 - 0.18) * 1.5, 0, 0.7) * (1.0 - wAngry);
  const wNeutral  = clamp(1.0 - Math.max(wSurprise, wAngry, wSad, wFocus * 0.7), 0.08, 1.0);

  const shiftY = clamp(-outerUp * 6.5 - innerUp * 3.5 + down * 5.0, -7.5, 6.0);
  const dir = isL ? 1 : -1;
  const rot = clamp(dir * (innerUp - outerUp) * 0.10, -0.14, 0.14);

  ctx.save();
  applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);
  ctx.translate(0, shiftY);
  ctx.rotate(rot);

  // 148x72 레티나 PNG -> 74x36 (원본 앞머리 투과감: 세로 0.86, 불투명도 0.88)
  const bw = 74.0, bh = 36.0 * 0.86;
  const items = [
    ["brow_" + sfx + "_0_neutral",  wNeutral],
    ["brow_" + sfx + "_1_surprise", wSurprise],
    ["brow_" + sfx + "_2_angry",    wAngry],
    ["brow_" + sfx + "_3_sad",      wSad],
    ["brow_" + sfx + "_4_focus",    wFocus],
  ];
  let sum = 0;
  for (const it of items) sum += it[1];
  if (sum > 0.001) {
    for (const [k, wt] of items) {
      const a = (wt / sum) * 0.88;
      const im = imgs[k];
      if (im && a > 0.02) {
        ctx.save();
        ctx.globalAlpha = a;
        ctx.drawImage(im, -bw * 0.5, -bh * 0.5, bw, bh);
        ctx.restore();
      }
    }
  }
  ctx.restore();
}

// ③ 입 16종 지능형 음소·표정 분류기 + 80ms 부드러운 크로스페이드
function selectMouthKey(nowMs) {
  if (nowMs < mouthBlend.cycleUntil && mouthBlend.cycleIdx >= 0) {
    return MOUTH_KEYS[mouthBlend.cycleIdx];
  }
  if (phys.testCat > 0.1) return "m12_cat";

  const tongue  = clamp(track.tongue, 0, 1);
  const jaw     = clamp(track.jaw + phys.cheekPoke * 0.30, 0, 1.15);
  const smileL  = clamp(track.smileL + phys.headPat * 0.55 + phys.testSmile * 0.70, 0, 1);
  const smileR  = clamp(track.smileR + phys.headPat * 0.55 + phys.testSmile * 0.70, 0, 1);
  const smile   = (smileL + smileR) * 0.5;
  const smirk   = Math.abs(smileL - smileR);
  const frown   = (track.frownL + track.frownR) * 0.5;
  const stretch = (track.stretchL + track.stretchR) * 0.5;
  const funnel  = track.funnel;
  const pucker  = track.pucker;
  const wideEye = (track.wideL + track.wideR) * 0.5;

  // 1) 메롱 최우선 (2단계: 살짝 메롱 vs 큰 메롱)
  if (tongue > 0.52) return "m15_merong";
  if (tongue > 0.16) return "m14_blep";

  // 2) 열린 입 음소 & 표정 분류
  if (jaw > 0.11) {
    // 둥근 입 ('우' / '오' / 놀람)
    if (pucker > 0.44 && jaw < 0.34) return "m09_u";
    if ((funnel > 0.34 || pucker > 0.36) && jaw >= 0.24) {
      return (wideEye > 0.32 && jaw < 0.48) ? "m11_gasp" : "m08_o";
    }
    if (wideEye > 0.42 && smile < 0.25 && jaw > 0.22 && jaw < 0.50) return "m11_gasp";
    // 가로로 벌린 '이' / '에'
    if (stretch > 0.36 && jaw < 0.34) return "m07_i";
    if (smile > 0.52 && jaw > 0.38) return "m10_laugh";
    if (jaw > 0.54) return "m05_a_wide";
    if (stretch > 0.26 || (smile > 0.32 && jaw > 0.24)) return "m06_e";
    return "m04_a_small";
  }

  // 3) 닫힌 입 표정 분류
  if (pucker > 0.46) return "m09_u";
  if (frown > 0.26 || track.mouthPress > 0.48) return "m03_pout";
  if (smirk > 0.28 && smile > 0.20) return "m13_smirk";
  if (smile > 0.56) return "m01_smile_wide";
  if (smile > 0.16) return "m00_smile";
  return "m02_neutral";
}

function drawMouthPNG(ctx, nowMs, dt, dx, dy, drawW, drawH) {
  const targetKey = selectMouthKey(nowMs);
  if (targetKey !== mouthBlend.cur && (nowMs - mouthBlend.lastSwitchMs > 55 || targetKey === "m15_merong")) {
    mouthBlend.prev = mouthBlend.cur;
    mouthBlend.cur = targetKey;
    mouthBlend.t = 0.0;
    mouthBlend.lastSwitchMs = nowMs;
  }
  // 80ms 고속 부드러운 크로스페이드
  mouthBlend.t = Math.min(1.0, mouthBlend.t + dt * 12.5);

  const fp = FACE_PT.mouth;
  const shiftX = clamp(track.mouthX * 5.5, -6, 6);
  const smile = (track.smileL + track.smileR) * 0.5;
  // 연속 스케일링 보간으로 16종 파츠 사이를 자연스럽게 연결
  const scaleX = clamp(1.0 + (track.stretchL + track.stretchR) * 0.08 + smile * 0.05 - track.pucker * 0.08, 0.88, 1.14);
  const scaleY = clamp(1.0 + (track.jaw > 0.11 ? (track.jaw - 0.35) * 0.16 : 0), 0.88, 1.16);
  // 180x160 2x 레티나 PNG -> 90x80 (윗입술 앵커 pivot_y=52 -> 26)
  const mw = 90.0, mh = 80.0, pivotY = 26.0;

  ctx.save();
  applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);
  ctx.translate(shiftX, 0);
  ctx.scale(scaleX, scaleY);

  const flipSmirk = (mouthBlend.cur === "m13_smirk" && track.smileL > track.smileR) ? -1 : 1;
  const drawOne = (key, alpha) => {
    const im = imgs[key];
    if (!im || alpha <= 0.015) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    if (key === "m13_smirk" && flipSmirk < 0) ctx.scale(-1, 1);
    ctx.drawImage(im, -mw * 0.5, -pivotY, mw, mh);
    ctx.restore();
  };

  if (mouthBlend.t < 0.99 && mouthBlend.prev !== mouthBlend.cur) {
    drawOne(mouthBlend.prev, 1.0 - mouthBlend.t);
    drawOne(mouthBlend.cur, mouthBlend.t);
  } else {
    drawOne(mouthBlend.cur, 1.0);
  }
  ctx.restore();
}

// ④ 볼터치(기본/사선) · 미간 주름 · 반짝이/하트 감정 효과 4종 PNG
function drawFxPNG(ctx, nowMs, dx, dy, drawW, drawH) {
  const smile = (track.smileL + track.smileR) * 0.5;
  const shyLevel = clamp(smile * 0.65 + track.cheekPuff * 0.45 + phys.headPat * 0.95 + phys.testSmile * 0.85, 0, 1);

  // 1) 기본/수줍은 사선 볼터치 PNG
  if (imgs.fxBlushBase || imgs.fxBlushShy) {
    const fp = FACE_PT.blush;
    const bw = 204.0, bh = 71.4; // 240x84 * 0.85
    ctx.save();
    applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);
    if (imgs.fxBlushBase) {
      ctx.globalAlpha = clamp(0.18 + shyLevel * 0.36, 0.14, 0.56);
      ctx.drawImage(imgs.fxBlushBase, -bw * 0.5, -bh * 0.5, bw, bh);
    }
    if (imgs.fxBlushShy && shyLevel > 0.30) {
      ctx.globalAlpha = clamp((shyLevel - 0.30) * 1.15, 0, 0.82);
      ctx.drawImage(imgs.fxBlushShy, -bw * 0.5, -bh * 0.5, bw, bh);
    }
    ctx.restore();
  }

  // 2) 미간 찡그림 주름 PNG (화남/찡그림 시에만 페이드인)
  const furrow = clamp(((track.browDownL + track.browDownR) * 0.5 - 0.30) * 1.9, 0, 1);
  if (imgs.fxFurrow && furrow > 0.04) {
    const fp = FACE_PT.furrow;
    const fw = 43.2, fh = 28.8; // 96x64 * 0.45
    ctx.save();
    applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);
    ctx.globalAlpha = furrow * 0.82;
    ctx.drawImage(imgs.fxFurrow, -fw * 0.5, -fh * 0.5, fw, fh);
    ctx.restore();
  }

  // 3) 반짝이·하트 감정 효과 PNG (머리 쓰다듬기 / 환한 웃음 / 눈웃음 시 우아하게 떠다님)
  const sparkLvl = clamp(phys.headPat * 1.15 + phys.testSmile * 0.95 + Math.max(0, smile - 0.62) * 1.6, 0, 1);
  if (imgs.fxSparkle && sparkLvl > 0.05) {
    const fp = FACE_PT.headFx;
    const sw = 340.0, sh = 297.5;
    const floatY = Math.sin(nowMs * 0.005) * 6.0;
    const pulse = 0.96 + Math.sin(nowMs * 0.007) * 0.05;
    ctx.save();
    applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);
    ctx.translate(0, floatY);
    ctx.scale(pulse, pulse);
    ctx.globalAlpha = sparkLvl * 0.92;
    ctx.drawImage(imgs.fxSparkle, -sw * 0.5, -sh * 0.5, sw, sh);
    ctx.restore();
  }
}

// =========================================================
// 8. 리사이즈 & 메인 60fps 렌더 루프
// =========================================================
let vw = window.innerWidth, vh = window.innerHeight, dpr = 1;
function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  vw = window.innerWidth;
  vh = window.innerHeight;
  for (const c of [bgCanvas, glCanvas, fxCanvas]) {
    c.width = Math.round(vw * dpr);
    c.height = Math.round(vh * dpr);
  }
  bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  fxCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (gl) gl.viewport(0, 0, glCanvas.width, glCanvas.height);
}
window.addEventListener("resize", resize);
resize();

let prevMs = performance.now();
let fpsCount = 0, fpsLast = performance.now();

function render(nowMs) {
  const dt = clamp((nowMs - prevMs) * 0.001, 0.004, 0.05);
  prevMs = nowMs;

  fpsCount++;
  if (nowMs - fpsLast >= 500) {
    ui.fps = Math.round((fpsCount * 1000) / (nowMs - fpsLast));
    fpsCount = 0; fpsLast = nowMs;
  }

  phys.headPat    = Math.max(0, phys.headPat - dt * 0.72);
  phys.cheekPoke  = Math.max(0, phys.cheekPoke - dt * 1.25);
  phys.testBlep   = Math.max(0, phys.testBlep - dt * 0.85);
  phys.testMerong = Math.max(0, phys.testMerong - dt * 0.85);
  phys.testWink   = Math.max(0, phys.testWink - dt * 0.95);
  phys.testSmile  = Math.max(0, phys.testSmile - dt * 0.85);
  phys.testCat    = Math.max(0, phys.testCat - dt * 0.85);

  updateTracking(nowMs, dt);

  const targetViewT = ui.viewMode === "bust" ? 1.0 : 0.0;
  ui.viewT += (targetViewT - ui.viewT) * Math.min(1, dt * 8.5);

  const breath = Math.sin(nowMs * 0.0023);
  const velPosY = clamp((track.posY - phys.prevPosY) / dt, -4, 4);
  const velRoll = clamp((track.roll - phys.prevRoll) / dt, -4, 4);
  phys.prevPosY = track.posY;
  phys.prevRoll = track.roll;

  const hairDrive = -track.roll * 1.20 - track.yaw * 0.80 - track.posX * 0.45;
  stepSpring(phys.bodyLean, track.posX * 0.68 + track.yaw * 0.38, dt);
  stepSpring(phys.pony1, hairDrive, dt);
  stepSpring(phys.pony2, phys.pony1.x * 1.20, dt);
  stepSpring(phys.sideL, -track.roll * 0.90 - track.yaw * 0.42, dt);
  stepSpring(phys.sideR, -track.roll * 0.90 - track.yaw * 0.42, dt);
  stepSpring(phys.bangsX, -track.roll * 0.48 - track.yaw * 0.34, dt);
  stepSpring(phys.bangsY, track.pitch * 0.48, dt);
  stepSpring(phys.bustY, -breath * 0.25 + clamp(velPosY * 0.30, -0.8, 0.8), dt);
  stepSpring(phys.bustX, -phys.bodyLean.x * 0.40 - clamp(velRoll * 0.18, -0.6, 0.6), dt);
  stepSpring(phys.tie, -phys.bodyLean.x * 0.78 - track.roll * 0.46, dt);
  stepSpring(phys.armL, -phys.bodyLean.x * 0.46 - track.roll * 0.22, dt);
  stepSpring(phys.armR, -phys.bodyLean.x * 0.46 - track.roll * 0.22, dt);
  stepSpring(phys.hlLagX, track.gazeX * 0.65 + track.yaw * 0.35, dt);
  stepSpring(phys.hlLagY, track.gazeY * 0.65 + track.pitch * 0.35, dt);

  deformCtx.roll = track.roll;
  deformCtx.yaw = track.yaw;
  deformCtx.pitch = track.pitch;
  deformCtx.breath = breath;
  deformCtx.lean = phys.bodyLean.x;
  deformCtx.pony1 = phys.pony1.x;
  deformCtx.pony2 = phys.pony2.x;
  deformCtx.sideL = phys.sideL.x;
  deformCtx.sideR = phys.sideR.x;
  deformCtx.bangsX = phys.bangsX.x;
  deformCtx.bangsY = phys.bangsY.x;
  deformCtx.bustX = phys.bustX.x;
  deformCtx.bustY = phys.bustY.x;
  deformCtx.tie = phys.tie.x;
  deformCtx.armL = phys.armL.x;
  deformCtx.armR = phys.armR.x;
  deformCtx.jawOpen = clamp(track.jaw, 0, 1);
  deformCtx.cheekPuff = track.cheekPuff;
  deformCtx.headScale = cfg.headScale;
  deformCtx.physScale = cfg.physScale;

  // 1) 배경 렌더링
  const theme = BG_THEMES[ui.bgIndex];
  const grad = bgCtx.createLinearGradient(0, 0, 0, vh);
  grad.addColorStop(0, theme.top);
  grad.addColorStop(1, theme.bottom);
  bgCtx.fillStyle = grad;
  bgCtx.fillRect(0, 0, vw, vh);

  const ratio = TEX_W / TEX_H;
  const bustH = vh * 2.02;
  const fullH = Math.min(vh * 0.94, (vw * 0.98) / ratio);
  const zoom = 1.0 + track.posZ * 0.16;
  const drawH = (fullH + (bustH - fullH) * ui.viewT) * zoom;
  const drawW = drawH * ratio;

  const bustDy = vh * 0.015 + track.posY * 18 * cfg.headScale;
  const fullDy = (vh - drawH) * 0.50;
  const dx = (vw - drawW) * 0.50 + phys.bodyLean.x * vw * 0.034;
  const dy = fullDy + (bustDy - fullDy) * ui.viewT;

  if (gl) {
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  fxCtx.clearRect(0, 0, vw, vh);

  if (baseReady && hasWebGL) {
    const invW = 2.0 / vw;
    const invH = 2.0 / vh;
    for (let i = 0; i < NUM_VERTS; i++) {
      const u = uvBase[i * 2];
      const v = uvBase[i * 2 + 1];
      const pt = deformPoint(u, v, {
        wHead: wHeadArr[i], wNeck: wNeckArr[i], wUpper: wUpperArr[i],
        wFace: wFaceArr[i], wJaw: wJawArr[i],
        wPony: wPonyArr[i], dPony: wPonyDist[i],
        wSideL: wSideLArr[i], wSideR: wSideRArr[i], wBangs: wBangsArr[i],
        wArmL: wArmLArr[i], wArmR: wArmRArr[i],
        wBustL: wBustLArr[i], wBustR: wBustRArr[i],
        wTie: wTieArr[i], wChest: wChestArr[i], wBody: wBodyArr[i],
        wCheekL: wCheekLArr[i], wCheekR: wCheekRArr[i],
      });
      const sx = dx + pt[0] * drawW;
      const sy = dy + pt[1] * drawH;
      posBuf[i * 2]     = sx * invW - 1.0;
      posBuf[i * 2 + 1] = 1.0 - sy * invH;
    }

    gl.useProgram(glProg);
    gl.bindTexture(gl.TEXTURE_2D, glTex);
    gl.bindBuffer(gl.ARRAY_BUFFER, glPosBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, posBuf);
    gl.enableVertexAttribArray(aPosLoc);
    gl.vertexAttribPointer(aPosLoc, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, glUvBuffer);
    gl.enableVertexAttribArray(aUvLoc);
    gl.vertexAttribPointer(aUvLoc, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, glIdxBuffer);
    gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);

    // 2D 100% PNG 표정 파츠 레이어 (자코비안 동기화)
    drawFxPNG(fxCtx, nowMs, dx, dy, drawW, drawH);
    drawEyePNG(fxCtx, "L", FACE_PT.eyeL, dx, dy, drawW, drawH);
    drawEyePNG(fxCtx, "R", FACE_PT.eyeR, dx, dy, drawW, drawH);
    drawBrowPNG(fxCtx, "L", FACE_PT.browL, dx, dy, drawW, drawH);
    drawBrowPNG(fxCtx, "R", FACE_PT.browR, dx, dy, drawW, drawH);
    drawMouthPNG(fxCtx, nowMs, dt, dx, dy, drawW, drawH);
  }

  let status;
  if (!hasWebGL) {
    status = "WebGL을 지원하지 않는 브라우저입니다.";
  } else if (ui.toast && nowMs < ui.toastUntil) {
    status = ui.toast;
  } else if (ui.cameraMsg) {
    status = ui.cameraMsg;
  } else if (!baseReady) {
    status = failedAssets.length > 0
      ? `에셋 로드 실패 (${loadedAssets}/${totalAssets})\nassets/ 폴더 확인: ${failedAssets[0]}`
      : `고화질 47파츠 로딩 중 (${loadedAssets}/${totalAssets})...`;
  } else if (ui.running) {
    status = `WebGL v6 · 47 PNG (CPU 안정모드) ${ui.fps}fps`;
  } else {
    status = `WebGL v6 준비 완료 (${loadedAssets}/${totalAssets} PNG) · 드래그/설정 테스트`;
  }

  hud.textContent =
    `${status}\n` +
    `6DoF Roll:${(track.roll*57.3).toFixed(0)}° Yaw:${(track.yaw*57.3).toFixed(0)}° Pitch:${(track.pitch*57.3).toFixed(0)}° Z:${track.posZ.toFixed(2)}\n` +
    `눈 L:${track.blinkL.toFixed(2)} R:${track.blinkR.toFixed(2)} | 시선 X:${track.gazeX.toFixed(2)} Y:${track.gazeY.toFixed(2)}\n` +
    `입:${mouthBlend.cur} (${track.jaw.toFixed(2)}) 메롱:${track.tongue.toFixed(2)} 볼:${track.cheekPuff.toFixed(2)}`;

  requestAnimationFrame(render);
}

requestAnimationFrame(render);
})();
