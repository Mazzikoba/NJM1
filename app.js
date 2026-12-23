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
const btnView = document.getElementById("btnView");
const btnBg = document.getElementById("btnBg");
const btnHud = document.getElementById("btnHud");
const btnCam = document.getElementById("btnCam");

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const safeNum = (v, fb = 0) => (Number.isFinite(v) ? v : fb);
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
// 1. One-Euro 적응형 필터 (정지 무떨림 · 빠른 동작 무지연)
// =========================================================
class OneEuroFilter {
  constructor(minCutoff = 1.6, beta = 0.08, dCutoff = 1.0) {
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

// =========================================================
// 2. 고해상도 최소 파츠 에셋 메타데이터 (1024x2240 무손실)
// =========================================================
const TEX_W = 1024;
const TEX_H = 2240;

const ASSET_SPEC = {
  baseBody:   { file: "./assets/base_body.png",    x: 0,   y: 0,   w: 1024, h: 2240 },
  blush:      { file: "./assets/blush.png",        x: 410, y: 360, w: 204,  h: 52 },
  eyeLSclera: { file: "./assets/eye_l_sclera.png", x: 410, y: 320, w: 82,   h: 54 },
  eyeRSclera: { file: "./assets/eye_r_sclera.png", x: 532, y: 320, w: 82,   h: 54 },
  eyeLIris:   { file: "./assets/eye_l_iris.png",   x: 410, y: 320, w: 82,   h: 54 },
  eyeRIris:   { file: "./assets/eye_r_iris.png",   x: 532, y: 320, w: 82,   h: 54 },
  eyeLLash:   { file: "./assets/eye_l_lash.png",   x: 410, y: 320, w: 82,   h: 54 },
  eyeRLash:   { file: "./assets/eye_r_lash.png",   x: 532, y: 320, w: 82,   h: 54 },
  browL:      { file: "./assets/brow_l.png",       x: 422, y: 294, w: 66,   h: 26 },
  browR:      { file: "./assets/brow_r.png",       x: 534, y: 294, w: 66,   h: 26 },
};

const FACE_PT = {
  eyeL:  { cx: 454.0, cy: 349.5, rx: 25.0, ry: 14.5 },
  eyeR:  { cx: 569.0, cy: 349.0, rx: 25.0, ry: 14.5 },
  browL: { cx: 456.0, cy: 306.0 },
  browR: { cx: 566.0, cy: 306.0 },
  blush: { cx: 512.0, cy: 386.0 },
  mouth: { cx: 511.0, cy: 422.5 },
};

const imgs = {};
const totalAssets = Object.keys(ASSET_SPEC).length;
let loadedAssets = 0;
let failedAssets = [];
let baseReady = false;

// =========================================================
// 3. WebGL 1.0 연속 메쉬 렌더러 (48x72 = 3,577 정점, 6,912 삼각형)
// =========================================================
const gl = glCanvas.getContext("webgl", { alpha: true, premultipliedAlpha: true, antialias: true })
        || glCanvas.getContext("experimental-webgl", { alpha: true, premultipliedAlpha: true, antialias: true });

const GRID_X = 48;
const GRID_Y = 72;
const NUM_VERTS = (GRID_X + 1) * (GRID_Y + 1);
const uvBase = new Float32Array(NUM_VERTS * 2);
const posBuf = new Float32Array(NUM_VERTS * 2);
const indices = new Uint16Array(GRID_X * GRID_Y * 6);

// 고정 가중치 프리컴퓨트 (매 프레임 0.15ms 고속 연산)
const wHeadArr   = new Float32Array(NUM_VERTS);
const wFaceArr   = new Float32Array(NUM_VERTS);
const wPonyArr   = new Float32Array(NUM_VERTS);
const wPonyDist  = new Float32Array(NUM_VERTS);
const wSideLArr  = new Float32Array(NUM_VERTS);
const wSideRArr  = new Float32Array(NUM_VERTS);
const wBangsArr  = new Float32Array(NUM_VERTS);
const wArmLArr   = new Float32Array(NUM_VERTS);
const wArmRArr   = new Float32Array(NUM_VERTS);
const wBustLArr  = new Float32Array(NUM_VERTS);
const wBustRArr  = new Float32Array(NUM_VERTS);
const wTieArr    = new Float32Array(NUM_VERTS);
const wChestArr  = new Float32Array(NUM_VERTS);
const wBodyArr   = new Float32Array(NUM_VERTS);
const wCheekLArr = new Float32Array(NUM_VERTS);
const wCheekRArr = new Float32Array(NUM_VERTS);

function computeWeights(u, v) {
  // 1) 전신 무게중심 이동 (발 고정 v > 0.90)
  const wBody = smoothstep(0.92, 0.25, v);

  // 2) 머리 회전 마스크 (목 v=0.220..0.252에서 매끄럽게 블렌딩, 어깨/가슴 제외)
  const wHeadV = smoothstep(0.252, 0.214, v);
  const wHeadX = 1.0 - smoothstep(0.18, 0.34, Math.abs(u - 0.50));
  const wHead = clamp(wHeadV * (0.45 + 0.55 * wHeadX), 0, 1);

  // 3) 얼굴 입체 2.5D 구면 왜곡 마스크
  const wFace = gauss2D(u, v, 0.500, 0.163, 0.115, 0.052);

  // 4) 볼 부풀리기
  const wCheekL = gauss2D(u, v, 0.436, 0.174, 0.036, 0.022);
  const wCheekR = gauss2D(u, v, 0.564, 0.174, 0.036, 0.022);

  // 5) 포니테일 (우측 뒤쪽 u > 0.585, v: 0.05..0.38, 우측 어깨/팔 제외)
  const ponyRight = smoothstep(0.575, 0.655, u) * smoothstep(0.395, 0.310, v) * smoothstep(0.045, 0.105, v);
  // 우측 어깨/팔 보호 (v > 0.255, u < 0.690 구간 부드럽게 감쇠)
  const shoulderGuard = 1.0 - smoothstep(0.245, 0.285, v) * (1.0 - smoothstep(0.655, 0.720, u));
  const wPony = clamp(ponyRight * shoulderGuard, 0, 1);
  const dPony = Math.hypot((u - 0.605) * 0.46, Math.max(0, v - 0.115));

  // 6) 좌/우 긴 옆머리 (볼 옆 ~ 쇄골 위, 어깨 몸통은 최소 간섭)
  const wSideL = gauss2D(u, v, 0.362, 0.260, 0.042, 0.068) * smoothstep(0.17, 0.22, v);
  const wSideR = gauss2D(u, v, 0.636, 0.255, 0.042, 0.065) * smoothstep(0.17, 0.22, v);

  // 7) 앞머리
  const wBangs = gauss2D(u, v, 0.500, 0.115, 0.110, 0.038);

  // 8) 왼팔 & 오른팔 (어깨 관절 아래, 상체와 연속 연결)
  const armLOuter = 1.0 - smoothstep(0.315, 0.368, u);
  const armROuter = smoothstep(0.632, 0.685, u);
  const armBandV = smoothstep(0.258, 0.310, v) * (1.0 - smoothstep(0.585, 0.630, v));
  const wArmL = armLOuter * armBandV;
  const wArmR = armROuter * armBandV * (1.0 - wPony * 0.85);

  // 9) 가슴 탄성 & 호흡 팽창
  const wBustL = gauss2D(u, v, 0.422, 0.354, 0.072, 0.044);
  const wBustR = gauss2D(u, v, 0.578, 0.354, 0.072, 0.044);
  const wChest = gauss2D(u, v, 0.500, 0.365, 0.170, 0.095);

  // 10) 넥타이 미세 출렁임
  const wTie = gauss2D(u, v, 0.500, 0.395, 0.036, 0.075) * smoothstep(0.285, 0.335, v);

  return {
    wHead, wFace, wPony, dPony, wSideL, wSideR, wBangs,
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
      wFaceArr[vi]   = w.wFace;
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
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(sh));
    }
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

// 에셋 로드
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
// 4. 정밀 트래킹 + 다관절 2차 스프링 물리 상태
// =========================================================
const filters = {
  roll: new OneEuroFilter(1.5, 0.08),
  yaw: new OneEuroFilter(1.5, 0.08),
  pitch: new OneEuroFilter(1.5, 0.08),
  posX: new OneEuroFilter(1.2, 0.05),
  posY: new OneEuroFilter(1.2, 0.05),
  posZ: new OneEuroFilter(1.0, 0.04),
  blinkL: new OneEuroFilter(3.5, 0.25),
  blinkR: new OneEuroFilter(3.5, 0.25),
  wideL: new OneEuroFilter(2.5, 0.12),
  wideR: new OneEuroFilter(2.5, 0.12),
  squintL: new OneEuroFilter(2.2, 0.10),
  squintR: new OneEuroFilter(2.2, 0.10),
  gazeX: new OneEuroFilter(2.8, 0.18),
  gazeY: new OneEuroFilter(2.8, 0.18),
  browInner: new OneEuroFilter(2.2, 0.12),
  browOutL: new OneEuroFilter(2.2, 0.12),
  browOutR: new OneEuroFilter(2.2, 0.12),
  browDownL: new OneEuroFilter(2.2, 0.12),
  browDownR: new OneEuroFilter(2.2, 0.12),
  jaw: new OneEuroFilter(4.0, 0.30),
  smileL: new OneEuroFilter(2.5, 0.15),
  smileR: new OneEuroFilter(2.5, 0.15),
  frown: new OneEuroFilter(2.2, 0.12),
  funnel: new OneEuroFilter(3.2, 0.20),
  pucker: new OneEuroFilter(3.2, 0.20),
  stretch: new OneEuroFilter(2.8, 0.15),
  cheekPuff: new OneEuroFilter(2.0, 0.10),
};

const track = {
  roll: 0, yaw: 0, pitch: 0, posX: 0, posY: 0, posZ: 0,
  blinkL: 0, blinkR: 0, wideL: 0, wideR: 0, squintL: 0, squintR: 0,
  gazeX: 0, gazeY: 0,
  browInner: 0, browOutL: 0, browOutR: 0, browDownL: 0, browDownR: 0,
  jaw: 0, smileL: 0.22, smileR: 0.22, frown: 0, funnel: 0, pucker: 0, stretch: 0, cheekPuff: 0,
};

function makeSpring(stiff, damp) { return { x: 0, v: 0, stiff, damp }; }
function stepSpring(sp, target, dt) {
  const f = (target - sp.x) * sp.stiff;
  sp.v = (sp.v + f * dt) * Math.pow(sp.damp, dt * 60);
  sp.x += sp.v * dt;
  return sp.x;
}

const phys = {
  pony1: makeSpring(32, 0.85),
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
  irisBounce: makeSpring(90, 0.72),
  prevPosY: 0,
  prevRoll: 0,
  headPat: 0,
  cheekPoke: 0,
  idleBlink: 0,
  nextBlinkAt: performance.now() + 2400,
};

const ui = {
  viewMode: "bust", // "bust" | "full"
  viewT: 1.0,       // 1 = bust, 0 = full (부드러운 전환)
  running: false,
  starting: false,
  bgIndex: 0,
  cameraMsg: "",
  dragActive: false,
  dragX: 0,
  dragY: 0,
};

const BG_THEMES = [
  { name: "다크", top: "#151924", bottom: "#21283d" },
  { name: "화이트", top: "#ffffff", bottom: "#f2f5fa" },
  { name: "파스텔", top: "#fff0f6", bottom: "#eaf2ff" },
  { name: "스튜디오", top: "#2d3250", bottom: "#161926" },
];
const particles = [];

// 터치/드래그 인터랙션:
// - 드래그 시 카메라 전에도 시선·고개·몸통·머리카락·가슴·팔 실시간 테스트 가능
// - 탭 시 머리(눈웃음+하트), 볼(깜짝), 상체(가슴·머리카락 탄성 바운스)
glCanvas.addEventListener("pointerdown", (e) => {
  ui.dragActive = true;
  updatePointerTarget(e);

  const relY = e.clientY / window.innerHeight;
  const isHead = relY < 0.38;
  const isCheek = relY >= 0.38 && relY < 0.54;
  if (isHead) phys.headPat = 1.0;
  else if (isCheek) phys.cheekPoke = 1.0;
  else {
    // 상체/가슴/팔 터치 시 부드러운 탄성 임펄스
    phys.bustY.v += 2.6;
    phys.bustX.v += (Math.random() - 0.5) * 1.8;
    phys.armL.v += 1.4;
    phys.armR.v -= 1.4;
  }
  phys.pony2.v += (Math.random() - 0.5) * 2.8;
  phys.tie.v += (Math.random() - 0.5) * 2.0;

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
// 5. 핵심 연속 변형 함수 (WebGL 메쉬 & 2D 표정 레이어 100% 공용)
// =========================================================
const deformCtx = {
  roll: 0, yaw: 0, pitch: 0,
  breath: 0,
  lean: 0,
  pony1: 0, pony2: 0,
  sideL: 0, sideR: 0,
  bangsX: 0, bangsY: 0,
  bustX: 0, bustY: 0,
  tie: 0, armL: 0, armR: 0,
  cheekPuff: 0,
};

function deformPoint(u, v, w) {
  const aspect = TEX_W / TEX_H; // 0.45714 (x 회전 비율 보정용)
  let x = u;
  let y = v;

  // 1) 전신 무게중심 기울임 (발 고정)
  const bodyBend = w.wBody * w.wBody;
  x += deformCtx.lean * 0.036 * bodyBend;
  y += Math.abs(deformCtx.lean) * 0.004 * bodyBend;

  // 2) 호흡 (흉부 팽창 + 미세 상하)
  if (w.wChest > 0.002) {
    const b = deformCtx.breath;
    x += (u - 0.50) * b * 0.016 * w.wChest;
    y -= b * 0.0038 * w.wChest;
  }

  // 3) 가슴 탄성 바운스 (좌/우 독립 미세 탄성)
  const wBust = w.wBustL + w.wBustR;
  if (wBust > 0.002) {
    y += deformCtx.bustY * 0.0115 * wBust;
    x += deformCtx.bustX * 0.010 * wBust;
    // 탄성 시 미세 팽창감
    x += (u - 0.50) * (-deformCtx.bustY * 0.025) * wBust;
  }

  // 4) 넥타이 미세 흔들림
  if (w.wTie > 0.002) {
    const tFrac = clamp((v - 0.28) / 0.19, 0, 1);
    x += deformCtx.tie * 0.028 * tFrac * w.wTie;
  }

  // 5) 양팔 어깨 피벗 회전 (연속 메쉬라 어깨 구멍 0%)
  if (w.wArmL > 0.002) {
    const aL = deformCtx.armL * 0.095 - deformCtx.breath * 0.018;
    const dx = (x - 0.340) * aspect;
    const dy = (y - 0.278);
    const ca = Math.cos(aL), sa = Math.sin(aL);
    const rx = dx * ca - dy * sa;
    const ry = dx * sa + dy * ca;
    x += ((rx / aspect + 0.340) - x) * w.wArmL;
    y += ((ry + 0.278) - y) * w.wArmL;
  }
  if (w.wArmR > 0.002) {
    const aR = deformCtx.armR * 0.095 + deformCtx.breath * 0.018;
    const dx = (x - 0.660) * aspect;
    const dy = (y - 0.278);
    const ca = Math.cos(aR), sa = Math.sin(aR);
    const rx = dx * ca - dy * sa;
    const ry = dx * sa + dy * ca;
    x += ((rx / aspect + 0.660) - x) * w.wArmR;
    y += ((ry + 0.278) - y) * w.wArmR;
  }

  // 6) 머리 3D 회전 (Roll + 2.5D Yaw/Pitch 입체 투영 + 볼 부풀리기)
  if (w.wHead > 0.002) {
    const roll = deformCtx.roll * 0.72 * w.wHead; // 최대 약 ±24° 부드러운 회전
    const dx = (x - 0.499) * aspect;
    const dy = (y - 0.236);
    const ca = Math.cos(roll), sa = Math.sin(roll);
    x = (dx * ca - dy * sa) / aspect + 0.499;
    y = (dx * sa + dy * ca) + 0.236;

    // 2.5D 구면 투영: 얼굴 중앙은 회전 방향으로, 외곽 머리는 반대 시차로 이동
    const yaw = deformCtx.yaw;
    const pitch = deformCtx.pitch;
    const fW = w.wFace;
    x += (yaw * 0.044 * fW - yaw * 0.012 * (1.0 - fW)) * w.wHead;
    y += (pitch * 0.022 * fW - pitch * 0.006 * (1.0 - fW)) * w.wHead;

    // 2.5D 좌우 원근 압축 (돌아가는 쪽 뺨이 자연스럽게 좁아짐)
    const relX = (u - 0.499);
    x -= relX * Math.abs(yaw) * 0.14 * fW;
    // 미세 호흡 수직 연동
    y -= deformCtx.breath * 0.0025 * w.wHead;
  }

  // 볼 빵빵 (cheekPuff)
  if (deformCtx.cheekPuff > 0.005) {
    if (w.wCheekL > 0.01) x -= deformCtx.cheekPuff * 0.018 * w.wCheekL;
    if (w.wCheekR > 0.01) x += deformCtx.cheekPuff * 0.018 * w.wCheekR;
  }

  // 7) 머리카락 연속 스프링 물리 (포니테일 · 옆머리 · 앞머리)
  if (w.wPony > 0.002) {
    const d = w.dPony;
    const bendX = (deformCtx.pony1 * 0.055 * d + deformCtx.pony2 * 0.115 * d * d);
    const bendY = Math.abs(deformCtx.pony2) * 0.028 * d * d;
    x += bendX * w.wPony;
    y -= bendY * w.wPony;
  }
  if (w.wSideL > 0.002) {
    const dL = clamp((v - 0.175) / 0.165, 0, 1);
    x += deformCtx.sideL * 0.042 * dL * dL * w.wSideL;
  }
  if (w.wSideR > 0.002) {
    const dR = clamp((v - 0.175) / 0.160, 0, 1);
    x += deformCtx.sideR * 0.042 * dR * dR * w.wSideR;
  }
  if (w.wBangs > 0.002) {
    x += deformCtx.bangsX * 0.014 * w.wBangs;
    y += deformCtx.bangsY * 0.008 * w.wBangs;
  }

  return [x, y];
}

// 2D 표정 레이어용 실시간 변형 평가
function evalDeformAt(u, v) {
  return deformPoint(u, v, computeWeights(u, v));
}

// =========================================================
// 6. MediaPipe Face Landmarker 지연 동적 로드
// =========================================================
let faceLandmarker = null;
let lastVideoTime = -1;
let lastDetectMs = 0;
const DETECT_INTERVAL = 1000 / 30;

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
  ui.cameraMsg = "얼굴 인식 모델 로딩 중...";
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
    ui.cameraMsg = "카메라 권한 요청 중...";
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
    ui.running = true;
    ui.cameraMsg = "";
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

function updateIdleMotion(nowMs) {
  const t = nowMs * 0.001;
  const targetYaw   = ui.dragActive ? ui.dragX * 0.42 : Math.sin(t * 0.55) * 0.08;
  const targetPitch = ui.dragActive ? ui.dragY * 0.30 : Math.sin(t * 0.85) * 0.035;
  const targetRoll  = ui.dragActive ? ui.dragX * 0.26 : Math.sin(t * 0.70) * 0.045;
  const targetPosX  = ui.dragActive ? ui.dragX * 0.45 : Math.sin(t * 0.42) * 0.06;

  track.yaw   += (targetYaw - track.yaw) * 0.12;
  track.pitch += (targetPitch - track.pitch) * 0.12;
  track.roll  += (targetRoll - track.roll) * 0.12;
  track.posX  += (targetPosX - track.posX) * 0.10;
  track.posY  += ((ui.dragActive ? ui.dragY * 0.25 : 0) - track.posY) * 0.10;
  track.gazeX += ((ui.dragActive ? ui.dragX * 0.75 : Math.sin(t * 0.6) * 0.22) - track.gazeX) * 0.16;
  track.gazeY += ((ui.dragActive ? ui.dragY * 0.65 : Math.cos(t * 0.45) * 0.10) - track.gazeY) * 0.16;
  track.smileL = 0.24;
  track.smileR = 0.24;
  track.jaw = 0;

  if (nowMs >= phys.nextBlinkAt) {
    const dtBlink = (nowMs - phys.nextBlinkAt) / 170;
    if (dtBlink < 1) {
      phys.idleBlink = Math.sin(dtBlink * Math.PI);
    } else {
      phys.idleBlink = 0;
      phys.nextBlinkAt = nowMs + 2200 + Math.random() * 2600;
    }
  }
  track.blinkL = phys.idleBlink;
  track.blinkR = phys.idleBlink;
}

function updateTracking(nowMs) {
  if (!ui.running) {
    updateIdleMotion(nowMs);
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

  const mat = res.facialTransformationMatrixes?.[0]?.data;
  if (mat && mat.length >= 16 && [mat[0],mat[1],mat[4],mat[8],mat[9],mat[10]].every(Number.isFinite)) {
    const pitch = Math.atan2(-mat[9], Math.hypot(mat[8], mat[10]));
    const yaw   = Math.atan2(mat[8], mat[10]);
    const roll  = Math.atan2(mat[4], mat[0]);
    track.roll  = filters.roll.filter(clamp(-roll, -0.52, 0.52), tSec);
    track.yaw   = filters.yaw.filter(clamp(-yaw, -0.55, 0.55), tSec);
    track.pitch = filters.pitch.filter(clamp(pitch, -0.42, 0.42), tSec);
  }

  const lm = res.faceLandmarks?.[0];
  let irisBiasX = 0, irisBiasY = 0;
  if (lm && lm.length > 473) {
    const eyeL = lm[33], eyeR = lm[263], nose = lm[1];
    if ([eyeL.x, eyeR.x, nose.x, nose.y].every(Number.isFinite)) {
      const faceSpan = Math.hypot(eyeR.x - eyeL.x, eyeR.y - eyeL.y);
      track.posX = filters.posX.filter(clamp(-(nose.x - 0.5) * 2.0, -1, 1), tSec);
      track.posY = filters.posY.filter(clamp((nose.y - 0.48) * 2.0, -1, 1), tSec);
      track.posZ = filters.posZ.filter(clamp((faceSpan - 0.24) * 3.0, -0.32, 0.42), tSec);
    }
    const lIn = lm[133], lOut = lm[33], lIris = lm[468];
    const rIn = lm[362], rOut = lm[263], rIris = lm[473];
    if ([lIn.x, lOut.x, lIris.x, rIn.x, rOut.x, rIris.x].every(Number.isFinite)) {
      const lx = (lIris.x - (lIn.x + lOut.x) * 0.5) / Math.max(Math.abs(lIn.x - lOut.x), 0.01);
      const rx = (rIris.x - (rIn.x + rOut.x) * 0.5) / Math.max(Math.abs(rIn.x - rOut.x), 0.01);
      irisBiasX = clamp(-(lx + rx) * 1.5, -1, 1);
      const ly = (lIris.y - (lm[159].y + lm[145].y) * 0.5) / Math.max(Math.abs(lm[159].y - lm[145].y), 0.005);
      irisBiasY = clamp(ly * 1.0, -1, 1);
    }
  }

  if (res.faceBlendshapes?.length) {
    const m = Object.fromEntries(res.faceBlendshapes[0].categories.map(c => [c.categoryName, safeNum(c.score, 0)]));
    const prevBlink = (track.blinkL + track.blinkR) * 0.5;
    track.blinkL   = filters.blinkL.filter(m.eyeBlinkRight ?? 0, tSec);
    track.blinkR   = filters.blinkR.filter(m.eyeBlinkLeft ?? 0, tSec);
    if (prevBlink > 0.5 && (track.blinkL + track.blinkR) * 0.5 < 0.25) phys.irisBounce.v += 2.0;

    track.wideL    = filters.wideL.filter(m.eyeWideRight ?? 0, tSec);
    track.wideR    = filters.wideR.filter(m.eyeWideLeft ?? 0, tSec);
    track.squintL  = filters.squintL.filter(m.eyeSquintRight ?? 0, tSec);
    track.squintR  = filters.squintR.filter(m.eyeSquintLeft ?? 0, tSec);

    const bsGazeX = ((m.eyeLookOutLeft ?? 0) + (m.eyeLookInRight ?? 0)) - ((m.eyeLookInLeft ?? 0) + (m.eyeLookOutRight ?? 0));
    const bsGazeY = ((m.eyeLookDownLeft ?? 0) + (m.eyeLookDownRight ?? 0)) - ((m.eyeLookUpLeft ?? 0) + (m.eyeLookUpRight ?? 0));
    track.gazeX    = filters.gazeX.filter(clamp(bsGazeX * 0.55 + irisBiasX * 0.45, -1, 1), tSec);
    track.gazeY    = filters.gazeY.filter(clamp(bsGazeY * 0.55 + irisBiasY * 0.45, -1, 1), tSec);

    track.browInner = filters.browInner.filter(m.browInnerUp ?? 0, tSec);
    track.browOutL  = filters.browOutL.filter(m.browOuterUpRight ?? 0, tSec);
    track.browOutR  = filters.browOutR.filter(m.browOuterUpLeft ?? 0, tSec);
    track.browDownL = filters.browDownL.filter(m.browDownRight ?? 0, tSec);
    track.browDownR = filters.browDownR.filter(m.browDownLeft ?? 0, tSec);

    track.jaw       = filters.jaw.filter(m.jawOpen ?? 0, tSec);
    track.smileL    = filters.smileL.filter(m.mouthSmileRight ?? 0, tSec);
    track.smileR    = filters.smileR.filter(m.mouthSmileLeft ?? 0, tSec);
    track.frown     = filters.frown.filter(((m.mouthFrownLeft ?? 0) + (m.mouthFrownRight ?? 0)) * 0.5, tSec);
    track.funnel    = filters.funnel.filter(m.mouthFunnel ?? 0, tSec);
    track.pucker    = filters.pucker.filter(m.mouthPucker ?? 0, tSec);
    track.stretch   = filters.stretch.filter(((m.mouthStretchLeft ?? 0) + (m.mouthStretchRight ?? 0)) * 0.5, tSec);
    track.cheekPuff = filters.cheekPuff.filter(m.cheekPuff ?? 0, tSec);
  }
}

// =========================================================
// 7. 2D 표정 오버레이 (WebGL 표면 자코비안 100% 정밀 동기화)
// =========================================================
function applyMeshTangentTransform(ctx, tx, ty, dx, dy, drawW, drawH) {
  const u0 = tx / TEX_W;
  const v0 = ty / TEX_H;
  const du = 0.015;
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
  // 로컬 원점 (0, 0)이 텍스처 픽셀 (tx, ty)에 정확히 매핑됨
  ctx.transform(a, b, c, d, s0x, s0y);
}

function drawEyeSynced(ctx, side, specKeyScl, specKeyIris, specKeyLash, fp, dx, dy, drawW, drawH) {
  const blink  = clamp((side === "L" ? track.blinkL : track.blinkR) + phys.headPat * 0.90, 0, 1);
  const wide   = clamp((side === "L" ? track.wideL : track.wideR) + phys.cheekPoke * 0.55, 0, 1);
  const squint = clamp((side === "L" ? track.squintL : track.squintR) + phys.headPat * 0.55, 0, 1);
  const openRatio = clamp(1.0 - blink * 1.15, 0, 1);

  const sclImg  = imgs[specKeyScl];
  const irisImg = imgs[specKeyIris];
  const lashImg = imgs[specKeyLash];
  const sp      = ASSET_SPEC[specKeyScl];

  ctx.save();
  applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);

  const offX = sp.x - fp.cx;
  const offY = sp.y - fp.cy;
  const rx = fp.rx;
  const ry = fp.ry * (1 + wide * 0.16 - squint * 0.15);

  // 1) 눈 개방 클리핑 (윗눈꺼풀이 자연스럽게 내려오며 흰자+눈동자 가림)
  if (openRatio > 0.06) {
    const topY = -ry * (1.0 - (1.0 - openRatio) * 1.75);
    const botY = ry * (1.0 - squint * 0.22);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(-rx * 1.15, botY * 0.1);
    ctx.quadraticCurveTo(0, topY * 1.35, rx * 1.15, botY * 0.1);
    ctx.quadraticCurveTo(0, botY * 1.35, -rx * 1.15, botY * 0.1);
    ctx.closePath();
    ctx.clip();

    if (sclImg) ctx.drawImage(sclImg, offX, offY, sp.w, sp.h);
    if (irisImg) {
      const gx = clamp(track.gazeX * 8.5 + track.yaw * 5.0, -9.5, 9.5);
      const gy = clamp(track.gazeY * 5.5 + track.pitch * 4.0 + phys.irisBounce.x * 1.8, -6.5, 6.5);
      ctx.drawImage(irisImg, offX + gx, offY + gy, sp.w, sp.h);
    }
    ctx.restore();
  }

  // 2) 속눈썹 아치 (열림->감김 부드러운 전환)
  if (lashImg && openRatio > 0.22) {
    ctx.save();
    ctx.globalAlpha = smoothstep(0.20, 0.42, openRatio);
    const lidDrop = (1.0 - openRatio) * ry * 0.85;
    ctx.translate(0, lidDrop);
    ctx.scale(1, 0.45 + openRatio * 0.55);
    ctx.drawImage(lashImg, offX, offY, sp.w, sp.h);
    ctx.restore();
  }

  // 3) 감은 눈 / 웃는 눈 아치 크로스페이드
  if (openRatio < 0.38) {
    const closeAlpha = 1.0 - smoothstep(0.16, 0.38, openRatio);
    const happy = clamp((track.smileL + track.smileR) * 0.55 + squint * 0.65 + phys.headPat, 0, 1);
    ctx.save();
    ctx.globalAlpha = closeAlpha;
    ctx.strokeStyle = "#351f16";
    ctx.lineWidth = 4.2;
    ctx.lineCap = "round";
    ctx.beginPath();
    const yBase = ry * 0.32;
    const ctrlY = yBase + (happy > 0.45 ? -ry * 1.15 : ry * 0.55);
    ctx.moveTo(-rx * 1.05, yBase);
    ctx.quadraticCurveTo(0, ctrlY, rx * 1.05, yBase);
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
}

function drawBrowSynced(ctx, side, specKey, fp, dx, dy, drawW, drawH) {
  const img = imgs[specKey];
  if (!img) return;
  const sp = ASSET_SPEC[specKey];
  const up = (side === "L" ? track.browOutL : track.browOutR) + track.browInner * 0.65;
  const down = side === "L" ? track.browDownL : track.browDownR;
  const dir = side === "L" ? 1 : -1;
  const tilt = dir * (track.browInner - (side === "L" ? track.browOutL : track.browOutR)) * 0.22;

  ctx.save();
  applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);
  ctx.translate(0, -up * 11.0 + down * 7.5);
  ctx.rotate(tilt);
  ctx.drawImage(img, sp.x - fp.cx, sp.y - fp.cy, sp.w, sp.h);
  ctx.restore();
}

function drawMouthSynced(ctx, dx, dy, drawW, drawH) {
  const fp = FACE_PT.mouth;
  const smile = clamp((track.smileL + track.smileR) * 0.5 + phys.headPat * 0.70, 0, 1);
  const open  = clamp(track.jaw * 1.35 + phys.cheekPoke * 0.35, 0, 1);
  const round = clamp(track.funnel * 0.90 + track.pucker * 0.85, 0, 1);
  const wide  = clamp(track.stretch * 0.85 + smile * 0.55 - round * 0.55, -0.35, 1);
  const frown = clamp(track.frown * 1.1, 0, 1);

  const halfW = 19.0 + wide * 10.0 - round * 7.2;
  const openH = open * 25.0;
  const cornerY = -smile * 7.2 + frown * 7.5;

  ctx.save();
  applyMeshTangentTransform(ctx, fp.cx, fp.cy, dx, dy, drawW, drawH);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (open < 0.08) {
    // 은은한 아랫입술 분홍 그림자 + 섬세한 애니풍 미소 선화
    ctx.strokeStyle = "rgba(220, 145, 138, 0.38)";
    ctx.lineWidth = 4.5;
    ctx.beginPath();
    ctx.moveTo(-halfW * 0.55, 4.5);
    ctx.quadraticCurveTo(0, 7.2, halfW * 0.55, 4.5);
    ctx.stroke();

    ctx.strokeStyle = "#8a5248";
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    ctx.moveTo(-halfW, cornerY);
    ctx.quadraticCurveTo(0, 4.2 + smile * 3.8 - frown * 7.5, halfW, cornerY);
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.moveTo(-halfW, cornerY * 0.55);
    ctx.quadraticCurveTo(0, -3.5 - smile * 2.0, halfW, cornerY * 0.55);
    ctx.quadraticCurveTo(halfW * 0.74, openH + 4.0, 0, openH + 5.0);
    ctx.quadraticCurveTo(-halfW * 0.74, openH + 4.0, -halfW, cornerY * 0.55);
    ctx.closePath();

    ctx.save();
    ctx.clip();
    const g = ctx.createLinearGradient(0, -5, 0, openH + 6);
    g.addColorStop(0, "#7a303a");
    g.addColorStop(1, "#c85d6b");
    ctx.fillStyle = g;
    ctx.fill();

    // 혀
    ctx.fillStyle = "#ec8e9a";
    ctx.beginPath();
    ctx.ellipse(0, openH + 3.0, halfW * 0.72, openH * 0.55, 0, 0, Math.PI * 2);
    ctx.fill();

    // 은은한 윗니
    if (open > 0.22 && round < 0.58) {
      ctx.fillStyle = "rgba(255,252,250,0.92)";
      ctx.fillRect(-halfW * 0.75, -5.5, halfW * 1.5, Math.min(6.0, openH * 0.35));
    }
    ctx.restore();

    ctx.strokeStyle = "#7a443c";
    ctx.lineWidth = 2.7;
    ctx.stroke();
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
  const dt = clamp((nowMs - prevMs) * 0.001, 0.005, 0.05);
  prevMs = nowMs;

  updateTracking(nowMs);

  // 부드러운 상반신 <-> 전신 카메라 줌 전환
  const targetViewT = ui.viewMode === "bust" ? 1.0 : 0.0;
  ui.viewT += (targetViewT - ui.viewT) * Math.min(1, dt * 8.5);

  phys.headPat = Math.max(0, phys.headPat - dt * 0.75);
  phys.cheekPoke = Math.max(0, phys.cheekPoke - dt * 1.3);

  const breath = Math.sin(nowMs * 0.0023);
  const velPosY = clamp((track.posY - phys.prevPosY) / dt, -4, 4);
  const velRoll = clamp((track.roll - phys.prevRoll) / dt, -4, 4);
  phys.prevPosY = track.posY;
  phys.prevRoll = track.roll;

  // 2차 감쇠 스프링 물리 업데이트
  const hairDrive = -track.roll * 1.15 - track.yaw * 0.75 - track.posX * 0.45;
  stepSpring(phys.bodyLean, track.posX * 0.65 + track.yaw * 0.35, dt);
  stepSpring(phys.pony1, hairDrive, dt);
  stepSpring(phys.pony2, phys.pony1.x * 1.20, dt);
  stepSpring(phys.sideL, -track.roll * 0.90 - track.yaw * 0.40, dt);
  stepSpring(phys.sideR, -track.roll * 0.90 - track.yaw * 0.40, dt);
  stepSpring(phys.bangsX, -track.roll * 0.45 - track.yaw * 0.30, dt);
  stepSpring(phys.bangsY, track.pitch * 0.45, dt);
  // 가슴 탄성: 호흡 + 상하 움직임 + 고개 기울임 관성
  stepSpring(phys.bustY, -breath * 0.25 + clamp(velPosY * 0.30, -0.8, 0.8), dt);
  stepSpring(phys.bustX, -phys.bodyLean.x * 0.40 - clamp(velRoll * 0.18, -0.6, 0.6), dt);
  stepSpring(phys.tie, -phys.bodyLean.x * 0.75 - track.roll * 0.45, dt);
  stepSpring(phys.armL, -phys.bodyLean.x * 0.45 - track.roll * 0.22, dt);
  stepSpring(phys.armR, -phys.bodyLean.x * 0.45 - track.roll * 0.22, dt);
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
  deformCtx.cheekPuff = track.cheekPuff;

  // 1) 배경 렌더링
  const theme = BG_THEMES[ui.bgIndex];
  const grad = bgCtx.createLinearGradient(0, 0, 0, vh);
  grad.addColorStop(0, theme.top);
  grad.addColorStop(1, theme.bottom);
  bgCtx.fillStyle = grad;
  bgCtx.fillRect(0, 0, vw, vh);

  // 캐릭터 화면 배치 계산 (상반신 vs 전신 부드러운 보간)
  const ratio = TEX_W / TEX_H;
  const bustH = vh * 2.02;
  const fullH = Math.min(vh * 0.94, (vw * 0.98) / ratio);
  const zoom = 1.0 + track.posZ * 0.15;
  const drawH = (fullH + (bustH - fullH) * ui.viewT) * zoom;
  const drawW = drawH * ratio;

  const bustDy = vh * 0.015 + track.posY * 14;
  const fullDy = (vh - drawH) * 0.50;
  const dx = (vw - drawW) * 0.50 + phys.bodyLean.x * vw * 0.028;
  const dy = fullDy + (bustDy - fullDy) * ui.viewT;

  // 2) WebGL 연속 메쉬 업데이트 & 드로우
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
        wHead: wHeadArr[i], wFace: wFaceArr[i], wPony: wPonyArr[i], dPony: wPonyDist[i],
        wSideL: wSideLArr[i], wSideR: wSideRArr[i], wBangs: wBangsArr[i],
        wArmL: wArmLArr[i], wArmR: wArmRArr[i], wBustL: wBustLArr[i], wBustR: wBustRArr[i],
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

    // 3) 2D 표정 레이어 (WebGL 메쉬 표면과 서브픽셀 동기화)
    if (imgs.blush) {
      const sp = ASSET_SPEC.blush;
      const fp = FACE_PT.blush;
      fxCtx.save();
      applyMeshTangentTransform(fxCtx, fp.cx, fp.cy, dx, dy, drawW, drawH);
      fxCtx.globalAlpha = clamp(0.18 + (track.smileL + track.smileR) * 0.45 + track.cheekPuff * 0.45 + phys.headPat * 0.65, 0.12, 0.95);
      fxCtx.drawImage(imgs.blush, sp.x - fp.cx, sp.y - fp.cy, sp.w, sp.h);
      fxCtx.restore();
    }

    drawEyeSynced(fxCtx, "L", "eyeLSclera", "eyeLIris", "eyeLLash", FACE_PT.eyeL, dx, dy, drawW, drawH);
    drawEyeSynced(fxCtx, "R", "eyeRSclera", "eyeRIris", "eyeRLash", FACE_PT.eyeR, dx, dy, drawW, drawH);
    drawBrowSynced(fxCtx, "L", "browL", FACE_PT.browL, dx, dy, drawW, drawH);
    drawBrowSynced(fxCtx, "R", "browR", FACE_PT.browR, dx, dy, drawW, drawH);
    drawMouthSynced(fxCtx, dx, dy, drawW, drawH);
  }

  // 4) 터치 파티클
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
  } else if (ui.cameraMsg) {
    status = ui.cameraMsg;
  } else if (!baseReady) {
    status = failedAssets.length > 0
      ? `에셋 로드 실패 (${loadedAssets}/${totalAssets})\nassets/ 폴더 위치 확인: ${failedAssets[0]}`
      : `고해상도 메쉬 로딩 중 (${loadedAssets}/${totalAssets})...`;
  } else if (ui.running) {
    status = `WebGL v4 연속 메쉬 추적 (${ui.viewMode})`;
  } else {
    status = `WebGL v4 준비 완료 · 드래그 테스트 / 카메라 시작`;
  }

  hud.textContent =
    `${status}\n` +
    `6DoF Roll:${(track.roll*57.3).toFixed(0)}° Yaw:${(track.yaw*57.3).toFixed(0)}° Pitch:${(track.pitch*57.3).toFixed(0)}° Z:${track.posZ.toFixed(2)}\n` +
    `눈 L:${track.blinkL.toFixed(2)} R:${track.blinkR.toFixed(2)} | 시선 X:${track.gazeX.toFixed(2)} Y:${track.gazeY.toFixed(2)}\n` +
    `입 열림:${track.jaw.toFixed(2)} 미소:${((track.smileL+track.smileR)*0.5).toFixed(2)} 볼:${track.cheekPuff.toFixed(2)}`;

  requestAnimationFrame(render);
}

requestAnimationFrame(render);
})();
