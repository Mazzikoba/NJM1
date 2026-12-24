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
const btnTestTongue = document.getElementById("btnTestTongue");
const btnTestWink = document.getElementById("btnTestWink");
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
// 1. One-Euro 적응형 필터 + 눈 깜빡임 전용 비대칭 고속 필터
// =========================================================
class OneEuroFilter {
  constructor(minCutoff = 1.8, beta = 0.12, dCutoff = 1.0) {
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

// 빠른 깜빡임 피크를 절대 깎지 않는 비대칭 감쇠 필터 (닫힘 초고속 / 열림 부드러움)
class FastBlinkFilter {
  constructor() { this.val = 0; }
  step(target, dt) {
    const x = clamp(safeNum(target, 0), 0, 1);
    const rate = x > this.val ? 42.0 : 20.0;
    const a = 1.0 - Math.exp(-rate * clamp(dt, 0.004, 0.05));
    this.val += (x - this.val) * a;
    return this.val;
  }
}

// =========================================================
// 2. 고해상도 무손실 에셋 메타데이터 (1024x2240)
//    - 속눈썹/눈썹은 아티팩트 0% 통합 벡터 모핑으로 대체
// =========================================================
const TEX_W = 1024;
const TEX_H = 2240;

const ASSET_SPEC = {
  baseBody:   { file: "./assets/base_body.png",    x: 0,   y: 0,   w: 1024, h: 2240 },
  blush:      { file: "./assets/blush.png",        x: 408, y: 358, w: 208,  h: 56 },
  eyeLSclera: { file: "./assets/eye_l_sclera.png", x: 410, y: 320, w: 82,   h: 54 },
  eyeRSclera: { file: "./assets/eye_r_sclera.png", x: 532, y: 320, w: 82,   h: 54 },
  eyeLIris:   { file: "./assets/eye_l_iris.png",   x: 410, y: 320, w: 82,   h: 54 },
  eyeRIris:   { file: "./assets/eye_r_iris.png",   x: 532, y: 320, w: 82,   h: 54 },
};

const FACE_PT = {
  eyeL:  { cx: 454.0, cy: 349.5, rx: 26.5, ry: 15.2 },
  eyeR:  { cx: 569.0, cy: 349.0, rx: 26.5, ry: 15.2 },
  browL: { cx: 456.0, cy: 306.0 },
  browR: { cx: 566.0, cy: 306.0 },
  nose:  { cx: 511.5, cy: 379.0 },
  blush: { cx: 512.0, cy: 386.0 },
  mouth: { cx: 511.0, cy: 422.5 },
};

const imgs = {};
const totalAssets = Object.keys(ASSET_SPEC).length;
let loadedAssets = 0;
let failedAssets = [];
let baseReady = false;

// =========================================================
// 3. 고밀도 WebGL 연속 메쉬 (56x84 = 4,704 쿼드 / 9,408 삼각형)
// =========================================================
const gl = glCanvas.getContext("webgl", { alpha: true, premultipliedAlpha: true, antialias: true })
        || glCanvas.getContext("experimental-webgl", { alpha: true, premultipliedAlpha: true, antialias: true });

const GRID_X = 56;
const GRID_Y = 84;
const NUM_VERTS = (GRID_X + 1) * (GRID_Y + 1);
const uvBase = new Float32Array(NUM_VERTS * 2);
const posBuf = new Float32Array(NUM_VERTS * 2);
const indices = new Uint16Array(GRID_X * GRID_Y * 6);

// 정점별 가중치 프리컴퓨트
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
  // 1) 전신 무게중심 이동 (발 고정 v > 0.90)
  const wBody = smoothstep(0.92, 0.24, v);
  // 상체 상단 추종 (고개 크게 돌릴 때 어깨·쇄골·상체 부드럽게 따라감)
  const wUpper = smoothstep(0.56, 0.24, v);

  // 2) 머리 회전 마스크 + 목 중간 추종 마스크 (찢어짐 없이 큰 각도 지원)
  const wHeadV = smoothstep(0.256, 0.210, v);
  const wHeadX = 1.0 - smoothstep(0.19, 0.36, Math.abs(u - 0.50));
  const wHead = clamp(wHeadV * (0.50 + 0.50 * wHeadX), 0, 1);
  const wNeck = smoothstep(0.295, 0.232, v) * (1.0 - smoothstep(0.14, 0.28, Math.abs(u - 0.50)));

  // 3) 얼굴 2.5D 구면 투영 마스크 (이마~턱 전체를 넓고 부드럽게 포함)
  const wFace = gauss2D(u, v, 0.500, 0.165, 0.135, 0.064);

  // 4) 하관·턱(Jaw) 메쉬 마스크 (입 크게 벌리면 턱선 자체가 아래로 내려감!)
  const wJaw = gauss2D(u, v, 0.500, 0.205, 0.088, 0.028) * smoothstep(0.172, 0.195, v) * smoothstep(0.242, 0.218, v);

  // 5) 양 볼 (볼 부풀리기 + 웃을 때 볼 올라감)
  const wCheekL = gauss2D(u, v, 0.434, 0.174, 0.042, 0.026);
  const wCheekR = gauss2D(u, v, 0.566, 0.174, 0.042, 0.026);

  // 6) 포니테일 (우측 어깨/팔 보호)
  const ponyRight = smoothstep(0.575, 0.655, u) * smoothstep(0.398, 0.308, v) * smoothstep(0.045, 0.105, v);
  const shoulderGuard = 1.0 - smoothstep(0.245, 0.285, v) * (1.0 - smoothstep(0.655, 0.720, u));
  const wPony = clamp(ponyRight * shoulderGuard, 0, 1);
  const dPony = Math.hypot((u - 0.605) * 0.46, Math.max(0, v - 0.115));

  // 7) 좌/우 긴 옆머리 & 앞머리
  const wSideL = gauss2D(u, v, 0.362, 0.260, 0.042, 0.068) * smoothstep(0.17, 0.22, v);
  const wSideR = gauss2D(u, v, 0.636, 0.255, 0.042, 0.065) * smoothstep(0.17, 0.22, v);
  const wBangs = gauss2D(u, v, 0.500, 0.115, 0.115, 0.040);

  // 8) 양팔
  const armLOuter = 1.0 - smoothstep(0.315, 0.368, u);
  const armROuter = smoothstep(0.632, 0.685, u);
  const armBandV = smoothstep(0.258, 0.310, v) * (1.0 - smoothstep(0.585, 0.630, v));
  const wArmL = armLOuter * armBandV;
  const wArmR = armROuter * armBandV * (1.0 - wPony * 0.85);

  // 9) 가슴 탄성 & 호흡 팽창 & 넥타이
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

Object.entries(ASSET_SPEC).forEach(([k, spec]) => {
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
      failedAssets.push(spec.file);
    }
  };
  img.onload = () => finish(true);
  img.onerror = () => finish(false);
  img.src = spec.file;
  if (img.complete && img.naturalWidth > 0) finish(true);
});

// =========================================================
// 4. 감도 설정 · 영점 보정 · 52 Blendshape + EAR 하이브리드 상태
// =========================================================
const cfg = {
  headScale: 1.30,
  blinkSens: 1.25,
  mouthSens: 1.20,
  physScale: 1.15,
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
  slHead.value = "1.30"; slBlink.value = "1.25"; slMouth.value = "1.20"; slPhys.value = "1.15";
  syncSliders();
});
syncSliders();

// 정면 영점(캘리브레이션) 및 EAR 자동 기준선
const calib = {
  roll: 0, yaw: 0, pitch: 0, posX: 0, posY: 0, posZ: 0,
  earOpenL: 0.29, earOpenR: 0.29,
  rawRoll: 0, rawYaw: 0, rawPitch: 0, rawPosX: 0, rawPosY: 0, rawPosZ: 0,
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
  roll: new OneEuroFilter(2.0, 0.14),
  yaw: new OneEuroFilter(2.0, 0.14),
  pitch: new OneEuroFilter(2.0, 0.14),
  posX: new OneEuroFilter(1.6, 0.08),
  posY: new OneEuroFilter(1.6, 0.08),
  posZ: new OneEuroFilter(1.3, 0.06),
  wideL: new OneEuroFilter(2.8, 0.15),
  wideR: new OneEuroFilter(2.8, 0.15),
  squintL: new OneEuroFilter(2.5, 0.14),
  squintR: new OneEuroFilter(2.5, 0.14),
  cheekSqL: new OneEuroFilter(2.4, 0.12),
  cheekSqR: new OneEuroFilter(2.4, 0.12),
  gazeX: new OneEuroFilter(3.2, 0.22),
  gazeY: new OneEuroFilter(3.2, 0.22),
  browInner: new OneEuroFilter(2.6, 0.16),
  browOutL: new OneEuroFilter(2.6, 0.16),
  browOutR: new OneEuroFilter(2.6, 0.16),
  browDownL: new OneEuroFilter(2.6, 0.16),
  browDownR: new OneEuroFilter(2.6, 0.16),
  noseSneer: new OneEuroFilter(2.4, 0.12),
  jaw: new OneEuroFilter(5.0, 0.35),
  jawX: new OneEuroFilter(3.0, 0.18),
  smileL: new OneEuroFilter(3.2, 0.18),
  smileR: new OneEuroFilter(3.2, 0.18),
  frownL: new OneEuroFilter(2.6, 0.14),
  frownR: new OneEuroFilter(2.6, 0.14),
  funnel: new OneEuroFilter(3.8, 0.24),
  pucker: new OneEuroFilter(3.8, 0.24),
  stretchL: new OneEuroFilter(3.2, 0.18),
  stretchR: new OneEuroFilter(3.2, 0.18),
  mouthX: new OneEuroFilter(3.2, 0.18),
  mouthPress: new OneEuroFilter(3.0, 0.15),
  mouthShrug: new OneEuroFilter(2.8, 0.14),
  tongue: new OneEuroFilter(4.2, 0.30),
  cheekPuff: new OneEuroFilter(2.4, 0.12),
};

const blinkFiltL = new FastBlinkFilter();
const blinkFiltR = new FastBlinkFilter();

const track = {
  roll: 0, yaw: 0, pitch: 0, posX: 0, posY: 0, posZ: 0,
  blinkL: 0, blinkR: 0, wideL: 0, wideR: 0, squintL: 0, squintR: 0,
  cheekSqL: 0, cheekSqR: 0, gazeX: 0, gazeY: 0,
  browInner: 0, browOutL: 0, browOutR: 0, browDownL: 0, browDownR: 0,
  noseSneer: 0,
  jaw: 0, jawX: 0, smileL: 0.22, smileR: 0.22, frownL: 0, frownR: 0,
  funnel: 0, pucker: 0, stretchL: 0, stretchR: 0, mouthX: 0,
  mouthPress: 0, mouthShrug: 0, tongue: 0, cheekPuff: 0,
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
  sideL: makeSpring(38, 0.82),
  sideR: makeSpring(38, 0.82),
  bangsX: makeSpring(58, 0.78),
  bangsY: makeSpring(52, 0.76),
  bustY: makeSpring(48, 0.76),
  bustX: makeSpring(38, 0.80),
  tie: makeSpring(28, 0.84),
  armL: makeSpring(20, 0.84),
  armR: makeSpring(20, 0.84),
  bodyLean: makeSpring(16, 0.84),
  irisBounce: makeSpring(92, 0.72),
  prevPosY: 0,
  prevRoll: 0,
  headPat: 0,
  cheekPoke: 0,
  testTongue: 0,
  testWink: 0,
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
  delegateMode: "GPU",
  lowLightBoost: false,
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
const particles = [];

btnSettings.addEventListener("click", () => panel.classList.toggle("hidden"));
btnPanelClose.addEventListener("click", () => panel.classList.add("hidden"));
btnTestTongue.addEventListener("click", () => { phys.testTongue = 2.2; });
btnTestWink.addEventListener("click", () => { phys.testWink = 1.6; });

// 선택적 마이크 보조 립싱크 (Web Audio API)
let audioCtx = null, micAnalyser = null, micData = null, micStream = null;
async function toggleMic() {
  if (ui.micEnabled) {
    ui.micEnabled = false;
    ui.micLevel = 0;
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
  const norm = clamp((rms - 0.018) * 6.5, 0, 1);
  ui.micLevel = lerp(ui.micLevel, norm, 0.35);
  return ui.micLevel;
}

// 터치/드래그 인터랙션
glCanvas.addEventListener("pointerdown", (e) => {
  ui.dragActive = true;
  updatePointerTarget(e);
  const relY = e.clientY / window.innerHeight;
  const isHead = relY < 0.38;
  const isCheek = relY >= 0.38 && relY < 0.54;
  if (isHead) phys.headPat = 1.0;
  else if (isCheek) phys.cheekPoke = 1.0;
  else {
    phys.bustY.v += 2.8;
    phys.bustX.v += (Math.random() - 0.5) * 2.0;
    phys.armL.v += 1.5;
    phys.armR.v -= 1.5;
  }
  phys.pony2.v += (Math.random() - 0.5) * 3.0;
  phys.tie.v += (Math.random() - 0.5) * 2.2;

  for (let i = 0; i < 8; i++) {
    const a = (Math.PI * 2 * i) / 8 + Math.random() * 0.35;
    const spd = 1.4 + Math.random() * 2.2;
    particles.push({
      x: e.clientX, y: e.clientY,
      vx: Math.cos(a) * spd, vy: Math.sin(a) * spd - 1.4,
      life: 1, size: 7 + Math.random() * 6,
      heart: isHead && i % 2 === 0,
      color: isHead ? "#ff77a8" : "#ffd166",
    });
  }
});

function updatePointerTarget(e) {
  ui.dragX = clamp((e.clientX / window.innerWidth - 0.5) * 2, -1, 1);
  ui.dragY = clamp((e.clientY / window.innerHeight - 0.45) * 2, -1, 1);
}
window.addEventListener("pointermove", (e) => { if (ui.dragActive) updatePointerTarget(e); });
window.addEventListener("pointerup", () => { ui.dragActive = false; });
window.addEventListener("pointercancel", () => { ui.dragActive = false; });

// =========================================================
// 5. 확장형 6DoF 연속 메쉬 변형 (WebGL + 2D 표정 100% 동기화)
// =========================================================
const deformCtx = {
  roll: 0, yaw: 0, pitch: 0,
  breath: 0, lean: 0,
  pony1: 0, pony2: 0,
  sideL: 0, sideR: 0,
  bangsX: 0, bangsY: 0,
  bustX: 0, bustY: 0,
  tie: 0, armL: 0, armR: 0,
  jawOpen: 0, jawX: 0,
  cheekPuff: 0, cheekSqL: 0, cheekSqR: 0,
  headScale: 1.30, physScale: 1.15,
};

function deformPoint(u, v, w) {
  const aspect = TEX_W / TEX_H;
  const hs = deformCtx.headScale;
  const ps = deformCtx.physScale;
  let x = u;
  let y = v;

  const yaw = clamp(deformCtx.yaw * hs, -0.95, 0.95);
  const pitch = clamp(deformCtx.pitch * hs, -0.78, 0.78);
  const roll = clamp(deformCtx.roll * Math.min(1.35, hs), -0.72, 0.72);

  // 1) 전신 무게중심 기울임 (발 고정) + 상체 회전 추종
  const bodyBend = w.wBody * w.wBody;
  x += (deformCtx.lean * 0.048 + yaw * 0.016) * bodyBend;
  y += Math.abs(deformCtx.lean) * 0.005 * bodyBend;

  // 상체 상단(어깨/흉부) 미세 기울기 추종 (큰 고개 회전 시 자연스러움 극대화)
  if (w.wUpper > 0.002) {
    const upperRot = (roll * 0.16 + deformCtx.lean * 0.08) * w.wUpper;
    const dx = (x - 0.500) * aspect;
    const dy = (y - 0.560);
    const ca = Math.cos(upperRot), sa = Math.sin(upperRot);
    x = (dx * ca - dy * sa) / aspect + 0.500;
    y = (dx * sa + dy * ca) + 0.560;
    // 고개 위아래 숙임 시 상체 상단 미세 추종
    y += pitch * 0.009 * w.wUpper;
  }

  // 2) 호흡 (흉부 팽창 + 미세 상하)
  if (w.wChest > 0.002) {
    const b = deformCtx.breath;
    x += (u - 0.50) * b * 0.018 * w.wChest;
    y -= b * 0.0042 * w.wChest;
  }

  // 3) 가슴 탄성 바운스
  const wBust = w.wBustL + w.wBustR;
  if (wBust > 0.002) {
    y += deformCtx.bustY * 0.013 * ps * wBust;
    x += deformCtx.bustX * 0.011 * ps * wBust;
    x += (u - 0.50) * (-deformCtx.bustY * 0.028 * ps) * wBust;
  }

  // 4) 넥타이 출렁임
  if (w.wTie > 0.002) {
    const tFrac = clamp((v - 0.28) / 0.19, 0, 1);
    x += deformCtx.tie * 0.032 * ps * tFrac * w.wTie;
  }

  // 5) 양팔 어깨 피벗 연속 회전 (어깨 구멍 0%)
  if (w.wArmL > 0.002) {
    const aL = (deformCtx.armL * 0.11 * ps) - deformCtx.breath * 0.018;
    const dx = (x - 0.340) * aspect;
    const dy = (y - 0.278);
    const ca = Math.cos(aL), sa = Math.sin(aL);
    x += (((dx * ca - dy * sa) / aspect + 0.340) - x) * w.wArmL;
    y += (((dx * sa + dy * ca) + 0.278) - y) * w.wArmL;
  }
  if (w.wArmR > 0.002) {
    const aR = (deformCtx.armR * 0.11 * ps) + deformCtx.breath * 0.018;
    const dx = (x - 0.660) * aspect;
    const dy = (y - 0.278);
    const ca = Math.cos(aR), sa = Math.sin(aR);
    x += (((dx * ca - dy * sa) / aspect + 0.660) - x) * w.wArmR;
    y += (((dx * sa + dy * ca) + 0.278) - y) * w.wArmR;
  }

  // 6) 목 중간 추종 (어깨와 머리 사이 자연스러운 완충)
  if (w.wNeck > 0.002) {
    x += yaw * 0.018 * w.wNeck;
    y += pitch * 0.010 * w.wNeck;
  }

  // 7) 머리 3D 회전 (대폭 확장된 Yaw / Pitch / Roll + 2.5D 구면 투영)
  if (w.wHead > 0.002) {
    const hRoll = roll * 0.78 * w.wHead;
    const dx = (x - 0.499) * aspect;
    const dy = (y - 0.238);
    const ca = Math.cos(hRoll), sa = Math.sin(hRoll);
    x = (dx * ca - dy * sa) / aspect + 0.499;
    y = (dx * sa + dy * ca) + 0.238;

    // 대폭 확장된 2.5D 구면 시차: 얼굴 중앙은 크게 회전, 외곽 머리는 반대 시차로 3D 입체감!
    const fW = w.wFace;
    x += (yaw * 0.092 * fW - yaw * 0.024 * (1.0 - fW)) * w.wHead;
    y += (pitch * 0.052 * fW - pitch * 0.012 * (1.0 - fW)) * w.wHead;

    // 2.5D 원근 비대칭 압축 (좌우 회전 시 돌아간 쪽 뺨 축소, 상하 회전 시 이마/턱 원근)
    const relX = (u - 0.499);
    const relY = (v - 0.165);
    x -= relX * Math.abs(yaw) * 0.18 * fW;
    // 고개 숙일 때(pitch > 0) 이마 넓어지고 턱 좁아짐; 들 때 반대
    x -= relX * relY * pitch * 1.45 * fW;
    y -= relY * Math.abs(pitch) * 0.14 * fW;
    // 고개 좌우 이동 시 미세 호(Arc)
    y += Math.abs(yaw) * 0.005 * fW * w.wHead;
    y -= deformCtx.breath * 0.0026 * w.wHead;
  }

  // 8) 턱선(Jaw) 연동 (입을 크게 벌리거나 턱을 옆으로 밀면 턱 윤곽이 실제로 움직임!)
  if (w.wJaw > 0.002) {
    y += deformCtx.jawOpen * 0.011 * w.wJaw;
    x += deformCtx.jawX * 0.016 * w.wJaw;
  }

  // 9) 볼 부풀리기(cheekPuff) + 웃을 때 볼 올라감(cheekSquint)
  if (w.wCheekL > 0.005) {
    x -= deformCtx.cheekPuff * 0.024 * w.wCheekL;
    y -= deformCtx.cheekSqL * 0.006 * w.wCheekL;
    x -= deformCtx.cheekSqL * 0.006 * w.wCheekL;
  }
  if (w.wCheekR > 0.005) {
    x += deformCtx.cheekPuff * 0.024 * w.wCheekR;
    y -= deformCtx.cheekSqR * 0.006 * w.wCheekR;
    x += deformCtx.cheekSqR * 0.006 * w.wCheekR;
  }

  // 10) 머리카락 연속 스프링 물리 (포니테일 · 옆머리 · 앞머리)
  if (w.wPony > 0.002) {
    const d = w.dPony;
    x += (deformCtx.pony1 * 0.062 * d + deformCtx.pony2 * 0.125 * d * d) * ps * w.wPony;
    y -= Math.abs(deformCtx.pony2) * 0.030 * d * d * ps * w.wPony;
  }
  if (w.wSideL > 0.002) {
    const dL = clamp((v - 0.175) / 0.165, 0, 1);
    x += deformCtx.sideL * 0.048 * dL * dL * ps * w.wSideL;
  }
  if (w.wSideR > 0.002) {
    const dR = clamp((v - 0.175) / 0.160, 0, 1);
    x += deformCtx.sideR * 0.048 * dR * dR * ps * w.wSideR;
  }
  if (w.wBangs > 0.002) {
    x += deformCtx.bangsX * 0.016 * ps * w.wBangs;
    y += deformCtx.bangsY * 0.010 * ps * w.wBangs;
  }

  return [x, y];
}

function evalDeformAt(u, v) {
  return deformPoint(u, v, computeWeights(u, v));
}

// =========================================================
// 6. MediaPipe 센서 파이프라인 (GPU->CPU 자동 폴백 + 저조도 보정 + EAR 융합)
// =========================================================
let mpMod = null;
let mpVision = null;
let faceLandmarker = null;
let lastVideoTime = -1;
let gpuCheckCount = 0;
let gpuSwitching = false;

// 저조도 감지 및 감마/대비 보정 오프스크린 캔버스
const lumaCanvas = document.createElement("canvas");
lumaCanvas.width = 32; lumaCanvas.height = 24;
const lumaCtx = lumaCanvas.getContext("2d", { willReadFrequently: true });

const boostCanvas = document.createElement("canvas");
boostCanvas.width = 360; boostCanvas.height = 270;
const boostCtx = boostCanvas.getContext("2d");
let lastLumaCheck = 0;

function checkLowLight(nowMs) {
  if (nowMs - lastLumaCheck < 600) return;
  lastLumaCheck = nowMs;
  try {
    lumaCtx.drawImage(video, 0, 0, 32, 24);
    const d = lumaCtx.getImageData(0, 0, 32, 24).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) {
      sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    }
    const avg = sum / (32 * 24);
    ui.lowLightBoost = avg < 82;
  } catch {}
}

async function loadVisionModule() {
  if (mpMod) return mpMod;
  const cdns = [
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs",
    "https://unpkg.com/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs",
  ];
  let lastErr = null;
  for (const url of cdns) {
    try { mpMod = await import(url); return mpMod; }
    catch (err) { lastErr = err; }
  }
  throw lastErr || new Error("MediaPipe 로드 실패");
}

async function createLandmarker(delegate) {
  const mod = await loadVisionModule();
  if (!mpVision) {
    mpVision = await mod.FilesetResolver.forVisionTasks(
      "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm"
    );
  }
  const modelUrl = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
  const fl = await mod.FaceLandmarker.createFromOptions(mpVision, {
    baseOptions: { modelAssetPath: modelUrl, delegate },
    runningMode: "VIDEO",
    numFaces: 1,
    minFaceDetectionConfidence: 0.45,
    minFacePresenceConfidence: 0.45,
    minTrackingConfidence: 0.45,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
  });
  ui.delegateMode = delegate;
  return fl;
}

async function initMediaPipe() {
  ui.cameraMsg = "고속 얼굴 인식 모델 로딩 중...";
  try {
    faceLandmarker = await createLandmarker("GPU");
  } catch {
    faceLandmarker = await createLandmarker("CPU");
  }
  ui.cameraMsg = "";
}

async function fallbackToCPU() {
  if (gpuSwitching || ui.delegateMode === "CPU") return;
  gpuSwitching = true;
  ui.cameraMsg = "안정화 모드(CPU) 전환 중...";
  try {
    if (faceLandmarker && faceLandmarker.close) faceLandmarker.close();
    faceLandmarker = await createLandmarker("CPU");
  } catch {}
  ui.cameraMsg = "";
  gpuSwitching = false;
}

async function startCamera() {
  if (ui.starting || ui.running) return;
  ui.starting = true;
  btnStart.textContent = "연결 중...";
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("HTTPS 환경(GitHub Pages 등)에서 열어야 카메라가 작동합니다.");
    }
    if (!faceLandmarker) await initMediaPipe();
    ui.cameraMsg = "고프레임 카메라 연결 중...";
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60, min: 24 } },
        audio: false,
      });
    } catch {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
    }
    video.srcObject = stream;
    await video.play();
    ui.running = true;
    ui.cameraMsg = "";
    calib.autoDone = false;
    calib.stableFrames = 0;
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

// 478 랜드마크 눈 비율(EAR) 계산 (정밀 눈 깜빡임 보조)
function computeEAR(lm, outIdx, inIdx, up1, up2, lo1, lo2) {
  const pOut = lm[outIdx], pIn = lm[inIdx];
  const pU1 = lm[up1], pU2 = lm[up2], pL1 = lm[lo1], pL2 = lm[lo2];
  if (!pOut || !pIn || !pU1 || !pU2 || !pL1 || !pL2) return null;
  const w = Math.hypot(pIn.x - pOut.x, pIn.y - pOut.y);
  if (w < 0.005) return null;
  const h1 = Math.hypot(pU1.x - pL1.x, pU1.y - pL1.y);
  const h2 = Math.hypot(pU2.x - pL2.x, pU2.y - pL2.y);
  return (h1 + h2) / (2.0 * w);
}

function remapBlink(bsScore, earClosure) {
  // Blendshape(65%) + 랜드마크 EAR(35%) 융합 후 감도 정규화 커브 적용
  const fused = clamp(bsScore * 0.65 + earClosure * 0.35, 0, 1);
  // 실제 셀카 각도에서 0.08 이하는 완전 뜸, 0.52 이상은 완전 감김으로 매핑
  const norm = clamp((fused - 0.07) / (0.48 / cfg.blinkSens), 0, 1);
  // 부드러운 S-커브로 반눈·윙크·완전 감김 모두 뚜렷하게
  return norm * norm * (3.0 - 2.0 * norm);
}

function updateIdleMotion(nowMs, dt) {
  const t = nowMs * 0.001;
  const targetYaw   = ui.dragActive ? ui.dragX * 0.55 : Math.sin(t * 0.55) * 0.12;
  const targetPitch = ui.dragActive ? ui.dragY * 0.42 : Math.sin(t * 0.85) * 0.05;
  const targetRoll  = ui.dragActive ? ui.dragX * 0.30 : Math.sin(t * 0.70) * 0.06;
  const targetPosX  = ui.dragActive ? ui.dragX * 0.48 : Math.sin(t * 0.42) * 0.08;

  track.yaw   = lerp(track.yaw, targetYaw, 0.14);
  track.pitch = lerp(track.pitch, targetPitch, 0.14);
  track.roll  = lerp(track.roll, targetRoll, 0.14);
  track.posX  = lerp(track.posX, targetPosX, 0.10);
  track.posY  = lerp(track.posY, ui.dragActive ? ui.dragY * 0.28 : 0, 0.10);
  track.gazeX = lerp(track.gazeX, ui.dragActive ? ui.dragX * 0.80 : Math.sin(t * 0.6) * 0.24, 0.18);
  track.gazeY = lerp(track.gazeY, ui.dragActive ? ui.dragY * 0.70 : Math.cos(t * 0.45) * 0.12, 0.18);

  if (nowMs >= phys.nextBlinkAt) {
    const dtBlink = (nowMs - phys.nextBlinkAt) / 165;
    if (dtBlink < 1) {
      phys.idleBlink = Math.sin(dtBlink * Math.PI);
    } else {
      phys.idleBlink = 0;
      phys.nextBlinkAt = nowMs + 2100 + Math.random() * 2500;
    }
  }

  // 테스트 버튼 (메롱 · 윙크) 반영
  const tTongue = clamp(phys.testTongue, 0, 1);
  const tWink = clamp(phys.testWink, 0, 1);
  const micOpen = sampleMicLevel();

  track.blinkL = blinkFiltL.step(clamp(phys.idleBlink + tWink * 0.98, 0, 1), dt);
  track.blinkR = blinkFiltR.step(phys.idleBlink, dt);
  track.smileL = lerp(track.smileL, 0.26 + tWink * 0.45 + tTongue * 0.25, 0.18);
  track.smileR = lerp(track.smileR, 0.26 + tWink * 0.35 + tTongue * 0.25, 0.18);
  track.jaw    = lerp(track.jaw, Math.max(tTongue * 0.58, micOpen * 0.85), 0.25);
  track.tongue = lerp(track.tongue, tTongue * 0.95, 0.22);
  track.browOutL = lerp(track.browOutL, tWink * 0.20, 0.15);
  track.browOutR = lerp(track.browOutR, tWink * 0.45, 0.15);
}

let fpsCount = 0, fpsLast = performance.now();
function updateTracking(nowMs, dt) {
  if (!ui.running) {
    updateIdleMotion(nowMs, dt);
    return;
  }
  if (!faceLandmarker || gpuSwitching || video.readyState < 2 || !video.videoWidth) return;
  if (video.currentTime === lastVideoTime) return;

  lastVideoTime = video.currentTime;
  const tSec = nowMs * 0.001;
  checkLowLight(nowMs);

  let res;
  try {
    if (ui.lowLightBoost) {
      boostCtx.filter = "brightness(1.45) contrast(1.22)";
      boostCtx.drawImage(video, 0, 0, boostCanvas.width, boostCanvas.height);
      res = faceLandmarker.detectForVideo(boostCanvas, nowMs);
    } else {
      res = faceLandmarker.detectForVideo(video, nowMs);
    }
  } catch {
    if (ui.delegateMode === "GPU") fallbackToCPU();
    return;
  }

  // GPU NaN 감지 시 즉시 CPU 무중단 전환
  const mat = res.facialTransformationMatrixes?.[0]?.data;
  if (ui.delegateMode === "GPU" && gpuCheckCount < 12) {
    gpuCheckCount++;
    if (mat && mat.length >= 16 && ![mat[0], mat[4], mat[8], mat[9], mat[10]].every(Number.isFinite)) {
      fallbackToCPU();
      return;
    }
  }

  // 1) 4x4 행렬 3D 자세 (Roll / Yaw / Pitch)
  if (mat && mat.length >= 16 && [mat[0], mat[1], mat[4], mat[8], mat[9], mat[10]].every(Number.isFinite)) {
    const rawPitch = Math.atan2(-mat[9], Math.hypot(mat[8], mat[10]));
    const rawYaw   = -Math.atan2(mat[8], mat[10]);
    const rawRoll  = -Math.atan2(mat[4], mat[0]);
    calib.rawPitch = rawPitch;
    calib.rawYaw   = rawYaw;
    calib.rawRoll  = rawRoll;

    if (!calib.autoDone) {
      calib.stableFrames++;
      if (calib.stableFrames === 18) {
        calib.pitch = rawPitch;
        calib.yaw   = rawYaw * 0.5;
        calib.roll  = rawRoll * 0.5;
        calib.autoDone = true;
      }
    }

    track.roll  = filters.roll.filter(clamp(rawRoll - calib.roll, -0.68, 0.68), tSec);
    track.yaw   = filters.yaw.filter(clamp(rawYaw - calib.yaw, -0.78, 0.78), tSec);
    track.pitch = filters.pitch.filter(clamp(rawPitch - calib.pitch, -0.62, 0.62), tSec);
  }

  // 2) 478 랜드마크 위치(X/Y/Z) · 홍채 시선 · EAR(눈꺼풀 비율)
  const lm = res.faceLandmarks?.[0];
  let irisBiasX = 0, irisBiasY = 0;
  let earCloseL = 0, earCloseR = 0;
  if (lm && lm.length > 473) {
    const eyeL = lm[33], eyeR = lm[263], nose = lm[1];
    if ([eyeL.x, eyeR.x, nose.x, nose.y].every(Number.isFinite)) {
      const faceSpan = Math.hypot(eyeR.x - eyeL.x, eyeR.y - eyeL.y);
      const rPosX = -(nose.x - 0.5) * 2.0;
      const rPosY = (nose.y - 0.48) * 2.0;
      const rPosZ = (faceSpan - 0.24) * 3.0;
      calib.rawPosX = rPosX; calib.rawPosY = rPosY; calib.rawPosZ = rPosZ;
      if (!calib.autoDone && calib.stableFrames === 18) {
        calib.posX = rPosX; calib.posY = rPosY; calib.posZ = rPosZ;
      }
      track.posX = filters.posX.filter(clamp(rPosX - calib.posX, -1, 1), tSec);
      track.posY = filters.posY.filter(clamp(rPosY - calib.posY, -1, 1), tSec);
      track.posZ = filters.posZ.filter(clamp(rPosZ - calib.posZ, -0.35, 0.45), tSec);
    }

    // 홍채 정밀 시선
    const lIn = lm[133], lOut = lm[33], lIris = lm[468];
    const rIn = lm[362], rOut = lm[263], rIris = lm[473];
    if ([lIn.x, lOut.x, lIris.x, rIn.x, rOut.x, rIris.x].every(Number.isFinite)) {
      const lx = (lIris.x - (lIn.x + lOut.x) * 0.5) / Math.max(Math.abs(lIn.x - lOut.x), 0.01);
      const rx = (rIris.x - (rIn.x + rOut.x) * 0.5) / Math.max(Math.abs(rIn.x - rOut.x), 0.01);
      irisBiasX = clamp(-(lx + rx) * 1.8, -1, 1);
      const ly = (lIris.y - (lm[159].y + lm[145].y) * 0.5) / Math.max(Math.abs(lm[159].y - lm[145].y), 0.005);
      irisBiasY = clamp(ly * 1.25, -1, 1);
    }

    // 거울모드: 사용자 우안(263..362) -> 아바타 좌안(L), 사용자 좌안(33..133) -> 아바타 우안(R)
    const earUserR = computeEAR(lm, 263, 362, 386, 385, 374, 380);
    const earUserL = computeEAR(lm, 33,  133, 159, 160, 145, 144);
    if (earUserR !== null) {
      if (earUserR > calib.earOpenL * 0.85) calib.earOpenL = lerp(calib.earOpenL, clamp(earUserR, 0.22, 0.38), 0.04);
      earCloseL = clamp(1.0 - (earUserR - 0.065) / Math.max(0.10, calib.earOpenL - 0.065), 0, 1);
    }
    if (earUserL !== null) {
      if (earUserL > calib.earOpenR * 0.85) calib.earOpenR = lerp(calib.earOpenR, clamp(earUserL, 0.22, 0.38), 0.04);
      earCloseR = clamp(1.0 - (earUserL - 0.065) / Math.max(0.10, calib.earOpenR - 0.065), 0, 1);
    }
  }

  // 3) 52 Blendshapes 풀 매핑
  if (res.faceBlendshapes?.length) {
    const m = Object.fromEntries(res.faceBlendshapes[0].categories.map(c => [c.categoryName, safeNum(c.score, 0)]));
    const ms = cfg.mouthSens;

    // 하이브리드 눈 깜빡임 + 빠른 비대칭 필터
    const prevBlink = (track.blinkL + track.blinkR) * 0.5;
    const targetBlinkL = remapBlink(m.eyeBlinkRight ?? 0, earCloseL);
    const targetBlinkR = remapBlink(m.eyeBlinkLeft ?? 0, earCloseR);
    track.blinkL = blinkFiltL.step(targetBlinkL, dt);
    track.blinkR = blinkFiltR.step(targetBlinkR, dt);
    if (prevBlink > 0.55 && (track.blinkL + track.blinkR) * 0.5 < 0.28) phys.irisBounce.v += 2.2;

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
    track.noseSneer = filters.noseSneer.filter(((m.noseSneerLeft ?? 0) + (m.noseSneerRight ?? 0)) * 0.5, tSec);

    const micOpen = sampleMicLevel();
    const rawJaw = Math.max((m.jawOpen ?? 0) * ms, micOpen * 0.78);
    track.jaw        = filters.jaw.filter(clamp(rawJaw, 0, 1.15), tSec);
    track.jawX       = filters.jawX.filter(clamp(((m.jawLeft ?? 0) - (m.jawRight ?? 0)) * 1.4, -1, 1), tSec);
    track.smileL     = filters.smileL.filter(clamp((m.mouthSmileRight ?? 0) * ms, 0, 1), tSec);
    track.smileR     = filters.smileR.filter(clamp((m.mouthSmileLeft ?? 0) * ms, 0, 1), tSec);
    track.frownL     = filters.frownL.filter(clamp((m.mouthFrownRight ?? 0) * ms, 0, 1), tSec);
    track.frownR     = filters.frownR.filter(clamp((m.mouthFrownLeft ?? 0) * ms, 0, 1), tSec);
    track.funnel     = filters.funnel.filter(clamp((m.mouthFunnel ?? 0) * ms, 0, 1), tSec);
    track.pucker     = filters.pucker.filter(clamp((m.mouthPucker ?? 0) * ms, 0, 1), tSec);
    track.stretchL   = filters.stretchL.filter(clamp((m.mouthStretchRight ?? 0) * ms, 0, 1), tSec);
    track.stretchR   = filters.stretchR.filter(clamp((m.mouthStretchLeft ?? 0) * ms, 0, 1), tSec);
    track.mouthX     = filters.mouthX.filter(clamp(((m.mouthLeft ?? 0) - (m.mouthRight ?? 0)) * 1.4, -1, 1), tSec);
    track.mouthPress = filters.mouthPress.filter(((m.mouthPressLeft ?? 0) + (m.mouthPressRight ?? 0)) * 0.5, tSec);
    track.mouthShrug = filters.mouthShrug.filter(((m.mouthShrugLower ?? 0) + (m.mouthShrugUpper ?? 0)) * 0.5, tSec);
    // 메롱 (tongueOut) 정식 매핑 + 테스트 버튼
    const rawTongue  = clamp(((m.tongueOut ?? 0) - 0.04) * 1.45 * ms, 0, 1);
    track.tongue     = filters.tongue.filter(Math.max(rawTongue, clamp(phys.testTongue, 0, 1)), tSec);
    track.cheekPuff  = filters.cheekPuff.filter(clamp((m.cheekPuff ?? 0) * 1.3, 0, 1), tSec);
  }
}

// =========================================================
// 7. 2D 고정밀 표정 렌더러 (WebGL 표면 자코비안 100% 동기화)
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

// ① 통합 모핑 애니메 눈 (이중선 0%, 눈 밑 검정 라인 0%, 윙크/반눈/눈웃음 완벽 구현)
function drawEyeV5(ctx, side, specScl, specIris, fp, dx, dy, drawW, drawH) {
  const isL = side === "L";
  const blink   = clamp((isL ? track.blinkL : track.blinkR) + phys.headPat * 0.92, 0, 1);
  const wide    = clamp((isL ? track.wideL : track.wideR) + phys.cheekPoke * 0.60, 0, 1);
  const squint  = clamp((isL ? track.squintL : track.squintR) + (isL ? track.cheekSqL : track.cheekSqR) * 0.5 + phys.headPat * 0.5, 0, 1);
  const smile   = clamp((track.smileL + track.smileR) * 0.5 + phys.headPat, 0, 1);
  const openRatio = clamp(1.0 - blink * 1.05, 0, 1);

  const sclImg  = imgs[specScl];
  const irisImg = imgs[specIris];
  const sp      = ASSET_SPEC[specScl];

  ctx.save();
  applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);

  // 좌우 대칭 좌표계: s = -1(좌안 바깥쪽이 왼쪽), +1(우안 바깥쪽이 오른쪽)
  const s = isL ? -1 : 1;
  const rx = fp.rx;
  const ry = fp.ry * (1.0 + wide * 0.16);

  // 하안검 위치 (웃거나 찡그릴 때만 살짝 올라감, 절대 아래로 떨어지지 않음!)
  const botLift = squint * 4.5 + smile * 2.2;
  const botY = ry * 0.92 - botLift;
  // 감김 시 눈꺼풀이 만나는 수직 기준선
  const meetY = lerp(ry * 0.30, -ry * 0.08, clamp(smile * 0.7 + squint * 0.4, 0, 1));
  // 상안검 중심 높이 (openRatio 1 -> -ry, openRatio 0 -> meetY)
  const happyBow = clamp((smile * 0.75 + squint * 0.45) * (1.0 - openRatio), 0, 1);
  const topY = lerp(meetY - happyBow * 11.5, -ry * 1.06, openRatio);

  // 눈 안쪽/바깥쪽 꼭짓점
  const outX = s * (rx * 1.04);
  const inX  = -s * (rx * 0.96);
  const outY = lerp(meetY + 1.5, -2.5, openRatio);
  const inY  = lerp(meetY + 2.2, 2.2, openRatio);

  // 1) 흰자 + 홍채 (개방 영역 클리핑)
  if (openRatio > 0.05) {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(outX, outY);
    ctx.bezierCurveTo(s * rx * 0.48, topY * 1.24, -s * rx * 0.45, topY * 1.20, inX, inY);
    ctx.bezierCurveTo(-s * rx * 0.45, botY * 1.18, s * rx * 0.50, botY * 1.22, outX, outY);
    ctx.closePath();
    ctx.clip();

    const offX = sp.x - fp.cx;
    const offY = sp.y - fp.cy;
    if (sclImg) ctx.drawImage(sclImg, offX, offY, sp.w, sp.h);

    if (irisImg) {
      const gx = clamp(track.gazeX * 10.5 + track.yaw * 6.5, -11.5, 11.5);
      const gy = clamp(track.gazeY * 6.5 + track.pitch * 5.0 + phys.irisBounce.x * 2.0, -7.5, 7.5);
      // 놀람(wide) 시 눈동자 미세 수축
      const irisScale = 1.0 - wide * 0.08;
      ctx.save();
      ctx.translate(gx, gy);
      ctx.scale(irisScale, irisScale);
      ctx.drawImage(irisImg, offX, offY, sp.w, sp.h);

      // 미소/쓰다듬기 시 눈동자 반짝임 하이라이트 강조
      if (smile > 0.35 || phys.headPat > 0.1) {
        const sparkA = clamp((smile - 0.35) * 0.9 + phys.headPat * 0.8, 0, 0.75);
        ctx.fillStyle = `rgba(255, 255, 255, ${sparkA})`;
        ctx.beginPath();
        ctx.arc(-s * 2.5 - 3.0, -5.5, 2.2 + sparkA * 1.0, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(s * 3.5 + 2.0, 4.5, 1.3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 윗눈꺼풀 안쪽 부드러운 그림자 (입체감)
    const lidShadow = ctx.createLinearGradient(0, topY, 0, topY + 10);
    lidShadow.addColorStop(0, "rgba(42, 22, 16, 0.36)");
    lidShadow.addColorStop(1, "rgba(42, 22, 16, 0.0)");
    ctx.fillStyle = lidShadow;
    ctx.fillRect(-rx * 1.2, topY - 4, rx * 2.4, 15);
    ctx.restore();
  }

  // 2) 하단 속눈썹 라인 (하안검에 고정 — 절대 아래로 떨어지지 않음, 눈 감으면 부드럽게 소멸)
  if (openRatio > 0.14) {
    ctx.save();
    ctx.globalAlpha = smoothstep(0.14, 0.55, openRatio) * 0.52;
    ctx.strokeStyle = "#4d2c1e";
    ctx.lineWidth = 1.7;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(s * rx * 0.52, botY * 0.95);
    ctx.quadraticCurveTo(0, botY * 1.12, -s * rx * 0.42, botY * 0.96);
    ctx.stroke();
    ctx.restore();
  }

  // 3) 통합 윗속눈썹 아치 + 바깥쪽 쌍날개(Wing) — 열림→반눈→감김→눈웃음 단일 곡선 연속 모핑!
  ctx.save();
  ctx.fillStyle = "#2b1710";
  const thickMid = lerp(3.8, 6.2, openRatio);
  const thickOut = lerp(3.4, 7.2, openRatio);

  ctx.beginPath();
  // 바깥쪽 위쪽 엣지
  ctx.moveTo(outX + s * 4.5, outY - 1.5 * openRatio);
  ctx.bezierCurveTo(s * rx * 0.52, topY * 1.28 - thickMid * 0.85, -s * rx * 0.44, topY * 1.24 - thickMid * 0.65, inX - s * 1.5, inY);
  // 안쪽 아래쪽 엣지
  ctx.bezierCurveTo(-s * rx * 0.44, topY * 1.18 + thickMid * 0.25, s * rx * 0.48, topY * 1.18 + thickOut * 0.35, outX, outY + 1.5 * openRatio);
  ctx.closePath();
  ctx.fill();

  // 바깥쪽 위쪽 속눈썹 팁 2가닥 (원본 아트워크 스타일 매칭)
  const wingLen = lerp(4.5, 9.5, openRatio);
  ctx.strokeStyle = "#2b1710";
  ctx.lineCap = "round";
  ctx.lineWidth = lerp(2.0, 3.0, openRatio);
  ctx.beginPath();
  ctx.moveTo(outX - s * 1.5, outY - 0.5);
  ctx.quadraticCurveTo(outX + s * wingLen * 0.6, outY - 2.2 * openRatio, outX + s * wingLen, outY - 4.8 * openRatio + (1 - openRatio) * 1.5);
  ctx.stroke();

  if (openRatio > 0.28) {
    ctx.lineWidth = 2.0;
    ctx.globalAlpha = smoothstep(0.28, 0.65, openRatio);
    ctx.beginPath();
    ctx.moveTo(outX - s * 5.0, topY * 0.72);
    ctx.quadraticCurveTo(outX + s * 1.5, topY * 0.95 - 3.5, outX + s * 5.2, topY * 1.05 - 5.2);
    ctx.stroke();
  }
  ctx.restore();

  // 4) 쌍꺼풀 라인 (윗눈꺼풀을 부드럽게 추종, 감김 시 자연스럽게 사라짐)
  if (openRatio > 0.22) {
    ctx.save();
    ctx.globalAlpha = smoothstep(0.22, 0.70, openRatio) * 0.62;
    ctx.strokeStyle = "#8a4b32";
    ctx.lineWidth = 1.65;
    ctx.lineCap = "round";
    const creaseY = topY - 7.8;
    ctx.beginPath();
    ctx.moveTo(s * rx * 0.78, creaseY + 4.5);
    ctx.quadraticCurveTo(0, creaseY - 1.5, -s * rx * 0.70, creaseY + 3.8);
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();
}

// ② 유연한 3점 제어 베지어 눈썹 (놀람/화남/슬픔/한쪽 올림/미간 주름)
function drawBrowsV5(ctx, dx, dy, drawW, drawH) {
  const drawOne = (side, fp) => {
    const isL = side === "L";
    const s = isL ? -1 : 1; // 바깥쪽 방향 부호
    const innerUp = track.browInner;
    const outerUp = isL ? track.browOutL : track.browOutR;
    const down    = isL ? track.browDownL : track.browDownR;

    // 3개 제어점 독립 변형 (안쪽 / 아치 중앙 / 바깥쪽)
    const inX  = -s * 24.5 + s * down * 2.5;
    const inY  = 1.5 - innerUp * 11.5 + down * 8.5;
    const midX = 0;
    const midY = -2.8 - (innerUp * 0.55 + outerUp * 0.75) * 10.0 + down * 5.5;
    const outX = s * 25.5;
    const outY = 2.2 - outerUp * 11.0 + down * 3.0 + innerUp * 1.5;

    ctx.save();
    applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);
    ctx.lineCap = "round";

    // 부드러운 브라운 그라데이션 테이퍼 눈썹 (2겹 스트로크)
    ctx.strokeStyle = "rgba(128, 84, 54, 0.88)";
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    ctx.moveTo(inX, inY);
    ctx.quadraticCurveTo(midX, midY, outX, outY);
    ctx.stroke();

    ctx.strokeStyle = "rgba(92, 56, 34, 0.75)";
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    ctx.moveTo(inX * 0.88, inY + 0.3);
    ctx.quadraticCurveTo(midX, midY + 0.2, outX * 0.85, outY + 0.2);
    ctx.stroke();
    ctx.restore();
  };

  drawOne("L", FACE_PT.browL);
  drawOne("R", FACE_PT.browR);

  // 강하게 찡그릴 때 미간 주름 & 코 찡긋 미세 음영
  const furrow = clamp(((track.browDownL + track.browDownR) * 0.5 - 0.32) * 1.8, 0, 1);
  if (furrow > 0.05) {
    ctx.save();
    applyMeshTangentTransform(ctx, 511.5, 316.0, dx, dy, drawW, drawH);
    ctx.strokeStyle = `rgba(148, 92, 72, ${furrow * 0.55})`;
    ctx.lineWidth = 1.7;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(-6, -5); ctx.quadraticCurveTo(-4, 0, -5, 5);
    ctx.moveTo( 6, -5); ctx.quadraticCurveTo( 4, 0,  5, 5);
    ctx.stroke();
    ctx.restore();
  }

  if (track.noseSneer > 0.25) {
    const sn = clamp((track.noseSneer - 0.25) * 1.5, 0, 1);
    ctx.save();
    applyMeshTangentTransform(ctx, FACE_PT.nose.cx, FACE_PT.nose.cy - 10, dx, dy, drawW, drawH);
    ctx.strokeStyle = `rgba(175, 115, 96, ${sn * 0.42})`;
    ctx.lineWidth = 1.5;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(-6, 0); ctx.quadraticCurveTo(0, -2.5, 6, 0);
    ctx.stroke();
    ctx.restore();
  }
}

// ③ 해부학적 애니메 입 · 곡선형 치아 · 구강 음영 · 정식 "메롱" 혀 렌더러
function drawMouthV5(ctx, dx, dy, drawW, drawH) {
  const fp = FACE_PT.mouth;
  const smileL = clamp(track.smileL + phys.headPat * 0.65, 0, 1);
  const smileR = clamp(track.smileR + phys.headPat * 0.65, 0, 1);
  const smile  = (smileL + smileR) * 0.5;
  const frownL = track.frownL;
  const frownR = track.frownR;
  const frown  = (frownL + frownR) * 0.5;
  const stretch = (track.stretchL + track.stretchR) * 0.5;
  const round  = clamp(track.funnel * 0.95 + track.pucker * 0.90, 0, 1);
  const tongue = clamp(track.tongue, 0, 1);
  // 메롱 시 입도 자연스럽게 최소 개방 확보
  const open   = clamp(Math.max(track.jaw * 1.28 + phys.cheekPoke * 0.35, tongue * 0.52), 0, 1.15);
  const press  = track.mouthPress;
  const shrug  = track.mouthShrug;

  // 좌우 비대칭 폭 및 입꼬리 높이
  const baseW = 19.5 + (stretch * 9.5 + smile * 7.5 - round * 9.5 - press * 2.5);
  const halfWL = clamp(baseW + (smileL - smileR) * 3.5, 9.5, 34.0);
  const halfWR = clamp(baseW + (smileR - smileL) * 3.5, 9.5, 34.0);
  const shiftX = track.mouthX * 9.0 + track.jawX * 4.5;

  const cornerYL = -smileL * 7.8 + frownL * 7.8 + round * 1.5;
  const cornerYR = -smileR * 7.8 + frownR * 7.8 + round * 1.5;
  const openH = open * 29.0 * (1.0 - press * 0.55);

  ctx.save();
  applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);
  ctx.translate(shiftX, -shrug * 3.0);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (open < 0.085 && tongue < 0.08) {
    // --- 닫힌 입 (미소 / 뾰로통 / 앙다물기 / 오므리기) ---
    const midY = 3.2 + smile * 2.4 - frown * 6.5 - shrug * 2.5;
    // 아랫입술 부드러운 입체 음영
    ctx.strokeStyle = "rgba(224, 138, 132, 0.42)";
    ctx.lineWidth = 4.6;
    ctx.beginPath();
    ctx.moveTo(-halfWL * 0.52, midY + 4.0);
    ctx.quadraticCurveTo(0, midY + 6.5 + round * 2.0, halfWR * 0.52, midY + 4.0);
    ctx.stroke();

    // 아랫입술 은은한 글로스 하이라이트
    ctx.fillStyle = "rgba(255, 244, 242, 0.55)";
    ctx.beginPath();
    ctx.ellipse(2.5, midY + 3.6, halfWR * 0.18, 1.3, 0, 0, Math.PI * 2);
    ctx.fill();

    // 섬세한 입술 선화 (큐피드 보우 미세 굴곡)
    ctx.strokeStyle = "#83483f";
    ctx.lineWidth = 2.6 + press * 0.6;
    ctx.beginPath();
    ctx.moveTo(-halfWL, cornerYL);
    ctx.bezierCurveTo(-halfWL * 0.42, midY + 0.8, -3.5, midY - 0.6, 0, midY + 0.4);
    ctx.bezierCurveTo(3.5, midY - 0.6, halfWR * 0.42, midY + 0.8, halfWR, cornerYR);
    ctx.stroke();
  } else {
    // --- 열린 입 (아/애/이/오/우/말하기/메롱) ---
    const topArchY = -3.8 - smile * 1.8 - round * 2.5;
    const botDipY  = openH + 3.5 + round * 2.5;
    const cupDip   = 1.4 * (1.0 - round * 0.7);

    // 입 내부 경계 패스 정의
    const traceMouthPath = () => {
      ctx.beginPath();
      ctx.moveTo(-halfWL, cornerYL * 0.65);
      // 윗입술 (좌 -> 큐피드 보우 -> 우)
      ctx.bezierCurveTo(-halfWL * 0.52, topArchY, -halfWL * 0.16, topArchY - 0.8, 0, topArchY + cupDip);
      ctx.bezierCurveTo(halfWR * 0.16, topArchY - 0.8, halfWR * 0.52, topArchY, halfWR, cornerYR * 0.65);
      // 아랫입술 (우 -> 하단 중앙 -> 좌)
      const botRound = lerp(0.76, 0.92, round);
      ctx.bezierCurveTo(halfWR * botRound, botDipY * 0.92, halfWR * 0.35, botDipY, 0, botDipY);
      ctx.bezierCurveTo(-halfWL * 0.35, botDipY, -halfWL * botRound, botDipY * 0.92, -halfWL, cornerYL * 0.65);
      ctx.closePath();
    };

    // 1) 구강 내부 (클리핑 영역)
    ctx.save();
    traceMouthPath();
    ctx.clip();

    // 깊은 구강 음영 그라데이션 (목구멍 다크 버건디 -> 안쪽 로즈)
    const cavGrad = ctx.createLinearGradient(0, topArchY - 2, 0, botDipY + 2);
    cavGrad.addColorStop(0.0, "#4c1721");
    cavGrad.addColorStop(0.45, "#7e2b38");
    cavGrad.addColorStop(1.0, "#b64858");
    ctx.fillStyle = cavGrad;
    ctx.fillRect(-42, topArchY - 10, 84, botDipY - topArchY + 24);

    // 2) 입안 혀 (이상한 동그라미 완전 폐기 -> 자연스러운 안장/U자 곡선형 혀!)
    if (openH > 5.0 && tongue < 0.15) {
      const tTop = botDipY - openH * 0.44;
      const tGrad = ctx.createLinearGradient(0, tTop, 0, botDipY + 4);
      tGrad.addColorStop(0.0, "#ea8696");
      tGrad.addColorStop(0.65, "#d86b7c");
      tGrad.addColorStop(1.0, "#bd5062");
      ctx.fillStyle = tGrad;
      ctx.beginPath();
      ctx.moveTo(-halfWL * 0.82, botDipY + 6);
      ctx.quadraticCurveTo(-halfWL * 0.48, tTop + 1.5, -4.5, tTop + 1.0);
      // 혀 중앙 살짝 패임(정중구)
      ctx.quadraticCurveTo(0, tTop + 3.2, 4.5, tTop + 1.0);
      ctx.quadraticCurveTo(halfWR * 0.48, tTop + 1.5, halfWR * 0.82, botDipY + 6);
      ctx.closePath();
      ctx.fill();

      // 혀 중앙 부드러운 음영선
      ctx.strokeStyle = "rgba(155, 58, 74, 0.35)";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(0, tTop + 2.8);
      ctx.lineTo(0, botDipY + 2);
      ctx.stroke();
    }

    // 3) 아랫니 아치 (크게 벌리거나 '이' 발음 시 은은하게 노출)
    const lowerTeethVis = clamp((open - 0.36) * 1.4 + stretch * 0.45 - round * 0.8 - tongue * 1.5, 0, 1);
    if (lowerTeethVis > 0.08 && openH > 10.0) {
      const ltH = Math.min(4.8, openH * 0.22) * lowerTeethVis;
      const ltW = Math.min(halfWL, halfWR) * 0.72;
      const ltGrad = ctx.createLinearGradient(0, botDipY - ltH - 1, 0, botDipY + 1);
      ltGrad.addColorStop(0, "rgba(246, 240, 238, 0.90)");
      ltGrad.addColorStop(1, "rgba(220, 206, 204, 0.92)");
      ctx.fillStyle = ltGrad;
      ctx.beginPath();
      ctx.moveTo(-ltW, botDipY + 2);
      ctx.quadraticCurveTo(0, botDipY - ltH - 1.5, ltW, botDipY + 2);
      ctx.closePath();
      ctx.fill();
    }

    // 4) 곡선형 윗니 아치 (앞니 굴곡 + 반투명 에나멜 음영, '오/우' 시 자연스럽게 숨김)
    const upperTeethVis = clamp(1.0 - round * 1.05, 0, 1);
    if (upperTeethVis > 0.12 && openH > 3.5) {
      const utH = Math.min(6.4, openH * 0.44 + smile * 2.2) * upperTeethVis;
      const utWL = halfWL * 0.84;
      const utWR = halfWR * 0.84;
      const utGrad = ctx.createLinearGradient(0, topArchY - 2, 0, topArchY + utH + 2);
      utGrad.addColorStop(0.0, "#efe8e6");
      utGrad.addColorStop(0.35, "#ffffff");
      utGrad.addColorStop(1.0, "#f5ecea");
      ctx.fillStyle = utGrad;

      ctx.beginPath();
      ctx.moveTo(-utWL, topArchY - 4);
      ctx.lineTo(utWR, topArchY - 4);
      ctx.lineTo(utWR, topArchY + utH * 0.65);
      // 부드러운 치열 아치 곡선 (중앙 앞니 살짝 도드라짐)
      ctx.bezierCurveTo(utWR * 0.48, topArchY + utH * 1.05, 2.5, topArchY + utH * 1.12, 0, topArchY + utH * 1.04);
      ctx.bezierCurveTo(-2.5, topArchY + utH * 1.12, -utWL * 0.48, topArchY + utH * 1.05, -utWL, topArchY + utH * 0.65);
      ctx.closePath();
      ctx.fill();

      // 미세한 치아 경계 힌트 (과하지 않게 은은한 애니메 스타일)
      ctx.strokeStyle = "rgba(185, 162, 160, 0.34)";
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(0, topArchY + 1.5); ctx.lineTo(0, topArchY + utH * 1.02);
      ctx.moveTo(-5.8, topArchY + 1.5); ctx.lineTo(-5.6, topArchY + utH * 0.92);
      ctx.moveTo( 5.8, topArchY + 1.5); ctx.lineTo( 5.6, topArchY + utH * 0.92);
      ctx.stroke();

      // 윗니 하단 미세 그림자
      ctx.strokeStyle = "rgba(120, 52, 62, 0.28)";
      ctx.lineWidth = 1.0;
      ctx.beginPath();
      ctx.moveTo(-utWL * 0.9, topArchY + utH * 0.78);
      ctx.quadraticCurveTo(0, topArchY + utH * 1.12, utWR * 0.9, topArchY + utH * 0.78);
      ctx.stroke();
    }

    // 5) 윗입술 캐스트 그림자
    const lipShadow = ctx.createLinearGradient(0, topArchY - 1, 0, topArchY + 5);
    lipShadow.addColorStop(0, "rgba(70, 22, 30, 0.38)");
    lipShadow.addColorStop(1, "rgba(70, 22, 30, 0.0)");
    ctx.fillStyle = lipShadow;
    ctx.fillRect(-38, topArchY - 2, 76, 7);

    ctx.restore(); // 구강 클립 해제

    // 6) 아랫입술 입체 핑크 림 + 글로스
    ctx.strokeStyle = "rgba(225, 132, 130, 0.45)";
    ctx.lineWidth = 3.8;
    ctx.beginPath();
    ctx.moveTo(-halfWL * 0.52, botDipY + 2.4);
    ctx.quadraticCurveTo(0, botDipY + 4.4, halfWR * 0.52, botDipY + 2.4);
    ctx.stroke();

    // 7) 입술 외곽 선화 (윗입술 진하게, 아랫입술 여리게)
    traceMouthPath();
    ctx.strokeStyle = "rgba(128, 66, 58, 0.72)";
    ctx.lineWidth = 1.9;
    ctx.stroke();

    ctx.strokeStyle = "#6e3832";
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(-halfWL, cornerYL * 0.65);
    ctx.bezierCurveTo(-halfWL * 0.52, topArchY, -halfWL * 0.16, topArchY - 0.8, 0, topArchY + cupDip);
    ctx.bezierCurveTo(halfWR * 0.16, topArchY - 0.8, halfWR * 0.52, topArchY, halfWR, cornerYR * 0.65);
    ctx.stroke();

    // 8) 정식 "메롱" 혀 내밀기 레이어 (입술 클립 바깥으로 자연스럽게 돌출!)
    if (tongue > 0.08) {
      const tExt = smoothstep(0.08, 0.95, tongue);
      const tStartY = topArchY + Math.min(openH * 0.48, 12.0);
      const tLen = 10.0 + tExt * 24.0;
      const tW = Math.min(halfWL, halfWR) * (0.58 + tExt * 0.14);
      const tipX = track.mouthX * 5.0 - track.roll * 7.0;
      const tipY = tStartY + tLen;

      // 아랫입술 위에 떨어지는 혀 그림자
      ctx.save();
      ctx.fillStyle = `rgba(110, 42, 54, ${0.32 * tExt})`;
      ctx.beginPath();
      ctx.ellipse(tipX * 0.5, botDipY + 4.5, tW * 0.95, 4.5 * tExt, 0, 0, Math.PI * 2);
      ctx.fill();

      // 혀 본체 (자연스럽게 끝이 둥글고 가늘어지는 애니메 혀)
      const tBodyGrad = ctx.createLinearGradient(0, tStartY, tipX, tipY);
      tBodyGrad.addColorStop(0.0, "#ce5c70");
      tBodyGrad.addColorStop(0.45, "#f08598");
      tBodyGrad.addColorStop(1.0, "#f9a4b4");
      ctx.fillStyle = tBodyGrad;

      ctx.beginPath();
      ctx.moveTo(-tW * 0.92, tStartY);
      ctx.bezierCurveTo(-tW * 1.05, tStartY + tLen * 0.55, tipX - tW * 0.72, tipY, tipX, tipY);
      ctx.bezierCurveTo(tipX + tW * 0.72, tipY, tW * 1.05, tStartY + tLen * 0.55, tW * 0.92, tStartY);
      ctx.closePath();
      ctx.fill();

      // 혀 중앙 세로 홈(정중구)
      ctx.strokeStyle = "rgba(168, 62, 82, 0.45)";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(0, tStartY + 2.0);
      ctx.quadraticCurveTo(tipX * 0.45, tStartY + tLen * 0.55, tipX * 0.82, tipY - 5.5);
      ctx.stroke();

      // 혀 촉촉한 광택 하이라이트
      ctx.fillStyle = "rgba(255, 232, 238, 0.55)";
      ctx.beginPath();
      ctx.ellipse(tipX * 0.45 - tW * 0.30, tStartY + tLen * 0.62, tW * 0.18, tLen * 0.14, 0.18, 0, Math.PI * 2);
      ctx.fill();

      // 섬세한 혀 윤곽선
      ctx.strokeStyle = "rgba(155, 62, 78, 0.78)";
      ctx.lineWidth = 1.7;
      ctx.beginPath();
      ctx.moveTo(-tW * 0.92, tStartY + 1.5);
      ctx.bezierCurveTo(-tW * 1.05, tStartY + tLen * 0.55, tipX - tW * 0.72, tipY, tipX, tipY);
      ctx.bezierCurveTo(tipX + tW * 0.72, tipY, tW * 1.05, tStartY + tLen * 0.55, tW * 0.92, tStartY + 1.5);
      ctx.stroke();
      ctx.restore();
    }
  }
  ctx.restore();
}

// ④ 볼터치 + 애니메 볼 사선(강한 미소/부끄러움)
function drawBlushV5(ctx, dx, dy, drawW, drawH) {
  const smile = (track.smileL + track.smileR) * 0.5;
  const intensity = clamp(0.18 + smile * 0.48 + track.cheekPuff * 0.42 + phys.headPat * 0.65, 0.12, 0.95);
  const sp = ASSET_SPEC.blush;
  const fp = FACE_PT.blush;
  ctx.save();
  applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);
  if (imgs.blush) {
    ctx.globalAlpha = intensity;
    ctx.drawImage(imgs.blush, sp.x - fp.cx, sp.y - fp.cy, sp.w, sp.h);
  }
  if (intensity > 0.52) {
    const hatchA = clamp((intensity - 0.52) * 1.35, 0, 0.55);
    ctx.globalAlpha = hatchA;
    ctx.strokeStyle = "#e86e82";
    ctx.lineWidth = 1.6;
    ctx.lineCap = "round";
    for (const side of [-1, 1]) {
      const bx = side * 66;
      for (let i = -1; i <= 1; i++) {
        ctx.beginPath();
        ctx.moveTo(bx + i * 7.5 + 2.5, -5.5);
        ctx.lineTo(bx + i * 7.5 - 2.5,  5.5);
        ctx.stroke();
      }
    }
  }
  ctx.restore();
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
function render(nowMs) {
  const dt = clamp((nowMs - prevMs) * 0.001, 0.004, 0.05);
  prevMs = nowMs;

  fpsCount++;
  if (nowMs - fpsLast >= 500) {
    ui.fps = Math.round((fpsCount * 1000) / (nowMs - fpsLast));
    fpsCount = 0;
    fpsLast = nowMs;
  }

  phys.headPat = Math.max(0, phys.headPat - dt * 0.75);
  phys.cheekPoke = Math.max(0, phys.cheekPoke - dt * 1.3);
  phys.testTongue = Math.max(0, phys.testTongue - dt * 0.9);
  phys.testWink = Math.max(0, phys.testWink - dt * 1.0);

  updateTracking(nowMs, dt);

  const targetViewT = ui.viewMode === "bust" ? 1.0 : 0.0;
  ui.viewT += (targetViewT - ui.viewT) * Math.min(1, dt * 8.5);

  const breath = Math.sin(nowMs * 0.0023);
  const velPosY = clamp((track.posY - phys.prevPosY) / dt, -4, 4);
  const velRoll = clamp((track.roll - phys.prevRoll) / dt, -4, 4);
  phys.prevPosY = track.posY;
  phys.prevRoll = track.roll;

  const hairDrive = -track.roll * 1.25 - track.yaw * 0.85 - track.posX * 0.50;
  stepSpring(phys.bodyLean, track.posX * 0.72 + track.yaw * 0.42, dt);
  stepSpring(phys.pony1, hairDrive, dt);
  stepSpring(phys.pony2, phys.pony1.x * 1.22, dt);
  stepSpring(phys.sideL, -track.roll * 0.95 - track.yaw * 0.45, dt);
  stepSpring(phys.sideR, -track.roll * 0.95 - track.yaw * 0.45, dt);
  stepSpring(phys.bangsX, -track.roll * 0.50 - track.yaw * 0.38, dt);
  stepSpring(phys.bangsY, track.pitch * 0.55, dt);
  stepSpring(phys.bustY, -breath * 0.25 + clamp(velPosY * 0.32, -0.85, 0.85), dt);
  stepSpring(phys.bustX, -phys.bodyLean.x * 0.42 - clamp(velRoll * 0.20, -0.65, 0.65), dt);
  stepSpring(phys.tie, -phys.bodyLean.x * 0.80 - track.roll * 0.50, dt);
  stepSpring(phys.armL, -phys.bodyLean.x * 0.50 - track.roll * 0.25, dt);
  stepSpring(phys.armR, -phys.bodyLean.x * 0.50 - track.roll * 0.25, dt);
  stepSpring(phys.irisBounce, 0, dt);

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
  deformCtx.jawX = track.jawX;
  deformCtx.cheekPuff = track.cheekPuff;
  deformCtx.cheekSqL = track.cheekSqL;
  deformCtx.cheekSqR = track.cheekSqR;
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
  const zoom = 1.0 + track.posZ * 0.18;
  const drawH = (fullH + (bustH - fullH) * ui.viewT) * zoom;
  const drawW = drawH * ratio;

  const bustDy = vh * 0.015 + track.posY * 22 * cfg.headScale;
  const fullDy = (vh - drawH) * 0.50;
  const dx = (vw - drawW) * 0.50 + phys.bodyLean.x * vw * 0.038;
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

    // 2D 고정밀 표정 오버레이
    drawBlushV5(fxCtx, dx, dy, drawW, drawH);
    drawEyeV5(fxCtx, "L", "eyeLSclera", "eyeLIris", FACE_PT.eyeL, dx, dy, drawW, drawH);
    drawEyeV5(fxCtx, "R", "eyeRSclera", "eyeRIris", FACE_PT.eyeR, dx, dy, drawW, drawH);
    drawBrowsV5(fxCtx, dx, dy, drawW, drawH);
    drawMouthV5(fxCtx, dx, dy, drawW, drawH);
  }

  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.x += p.vx; p.y += p.vy; p.vy += 0.07; p.life -= 0.025;
    if (p.life <= 0) { particles.splice(i, 1); continue; }
    fxCtx.save();
    fxCtx.globalAlpha = p.life;
    fxCtx.fillStyle = p.color;
    if (p.heart) {
      fxCtx.font = `${Math.round(p.size * 2.1)}px sans-serif`;
      fxCtx.fillText("♥", p.x, p.y);
    } else {
      fxCtx.beginPath(); fxCtx.arc(p.x, p.y, p.size * p.life * 0.55, 0, Math.PI * 2); fxCtx.fill();
    }
    fxCtx.restore();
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
      : `고해상도 메쉬 로딩 중 (${loadedAssets}/${totalAssets})...`;
  } else if (ui.running) {
    status = `WebGL v5 (${ui.delegateMode}${ui.lowLightBoost ? "·저조도보정" : ""}) ${ui.fps}fps`;
  } else {
    status = `WebGL v5 준비 완료 · 드래그/설정 테스트 또는 카메라 시작`;
  }

  hud.textContent =
    `${status}\n` +
    `6DoF Roll:${(track.roll*57.3).toFixed(0)}° Yaw:${(track.yaw*57.3).toFixed(0)}° Pitch:${(track.pitch*57.3).toFixed(0)}° Z:${track.posZ.toFixed(2)}\n` +
    `눈 L:${track.blinkL.toFixed(2)} R:${track.blinkR.toFixed(2)} | 시선 X:${track.gazeX.toFixed(2)} Y:${track.gazeY.toFixed(2)}\n` +
    `입:${track.jaw.toFixed(2)} 미소:${((track.smileL+track.smileR)*0.5).toFixed(2)} 메롱:${track.tongue.toFixed(2)} 볼:${track.cheekPuff.toFixed(2)}`;

  requestAnimationFrame(render);
}

requestAnimationFrame(render);
})();
