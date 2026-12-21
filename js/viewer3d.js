// Cutfit 3D head simulator.
// Three.js is imported only when the 3D tab is opened (that is the whole point
// of the lazy split). The head is built from the user's MediaPipe face mesh and
// their photo; the back of the skull is a fitted base mesh filled with a skin
// colour sampled from the photo, so it is not a cartoon mannequin.
//
// Hair comes from /assets/hair/manifest.json. If no licensed GLB is installed
// we say so in the UI instead of pretending a flat shape is hair.

import { meshConnections } from "./scan.js";
import { t } from "./i18n.js";

const THREE_VERSION = "0.187.0";
const MANIFEST_URL = new URL("../assets/hair/manifest.json", import.meta.url).href;

export function viewerSupported() {
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl2") || c.getContext("webgl");
    if (!gl) return { ok: false, reason: "webgl" };
    const weak =
      (navigator.deviceMemory && navigator.deviceMemory < 2) ||
      (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 2);
    return { ok: !weak, reason: weak ? "weak" : null };
  } catch {
    return { ok: false, reason: "webgl" };
  }
}

/**
 * Soft alpha mask for the face patch, drawn from the MediaPipe face-oval edges.
 * The alpha fades to zero inside the oval, so the photo blends into the skull
 * tone over a soft band and never pulls photo background onto the head. It is
 * mapped in photo UV space so the patch has an organic edge.
 */
function ovalAlphaTexture(landmarks, oval, box, T) {
  const S = 512;
  const c = document.createElement("canvas");
  c.width = S;
  c.height = S;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, S, S);
  const pts = (oval || []).map((cn) => landmarks[cn.start]).filter(Boolean);
  const usePoly = pts.length > 8;
  const cx = usePoly
    ? pts.reduce((s, p) => s + p.x * S, 0) / pts.length
    : ((box.left + box.right) / 2) * S;
  const cy = usePoly
    ? pts.reduce((s, p) => s + p.y * S, 0) / pts.length
    : ((box.top + box.bottom) / 2) * S;
  // The face-oval ring reaches into the hairline at the top and onto the ear
  // edge at the sides, so pull those parts further in than the jaw: the patch
  // then stays on skin and leaves out the photo background and ears.
  const ys = pts.map((p) => p.y * S);
  const topY = usePoly ? Math.min(...ys) : box.top * S;
  const botY = usePoly ? Math.max(...ys) : box.bottom * S;
  const smooth = (u) => u * u * (3 - 2 * u);
  const clamp01 = (u) => Math.max(0, Math.min(1, u));
  const inset = (p) => {
    const px = p.x * S;
    const py = p.y * S;
    const t = clamp01((py - topY) / Math.max(1, botY - topY));
    const sy = 0.74 + (0.84 - 0.74) * smooth(t);
    const sx = 0.78 + (0.84 - 0.78) * smooth(clamp01((t - 0.5) / 0.5));
    return [cx + (px - cx) * sx, cy + (py - cy) * sy];
  };
  // Clip to the tightened oval, then fill a blurred copy of it. Alpha is solid
  // in the centre and fades to zero just past the tightened edge.
  const traceOval = (scale) => {
    ctx.beginPath();
    if (usePoly) {
      pts.forEach((p, i) => {
        const [x0, y0] = inset(p);
        const x = cx + (x0 - cx) * scale;
        const y = cy + (y0 - cy) * scale;
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      });
      ctx.closePath();
    } else {
      ctx.ellipse(
        cx,
        cy,
        ((box.right - box.left) / 2) * S * 1.15 * 0.84 * scale,
        ((box.bottom - box.top) / 2) * S * 1.12 * 0.8 * scale,
        0, 0, Math.PI * 2
      );
    }
  };
  ctx.save();
  traceOval(1.06);
  ctx.clip();
  ctx.filter = "blur(10px)";
  ctx.fillStyle = "#fff";
  traceOval(1);
  ctx.fill();
  ctx.restore();
  const tex = new T.CanvasTexture(c);
  tex.colorSpace = T.NoColorSpace;
  return tex;
}

let THREE = null;
let GLTFLoader = null;
let OrbitControls = null;

// Pinned ES-module builds. jsDelivr's +esm output rewrites the addons' own
// `three` import to the same URL, so there is exactly one three.js instance.
const THREE_URL = `https://cdn.jsdelivr.net/npm/three@${THREE_VERSION}/+esm`;
const ADDONS = `https://cdn.jsdelivr.net/npm/three@${THREE_VERSION}/examples/jsm`;

async function loadThree() {
  if (THREE) return THREE;
  try {
    THREE = await import(/* @vite-ignore */ THREE_URL);
    const [gltf, orbit] = await Promise.all([
      import(/* @vite-ignore */ `${ADDONS}/loaders/GLTFLoader.js/+esm`),
      import(/* @vite-ignore */ `${ADDONS}/controls/OrbitControls.js/+esm`)
    ]);
    GLTFLoader = gltf.GLTFLoader;
    OrbitControls = orbit.OrbitControls;
    return THREE;
  } catch (err) {
    THREE = null;
    throw new Error("The 3D library could not be downloaded. Check your connection and try again.");
  }
}

// ------------------------------------------------------------------ helpers

function averageSkin(canvas, landmarks, oval) {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const points = [234, 454, 50, 280, 120, 350].map((id) => landmarks[id]).filter(Boolean);
  // Also sample just inside the oval edge, so the skull tone matches the photo
  // at the seam and the feathered edge fades into a similar colour.
  const ring = (oval || []).map((cn) => landmarks[cn.start]).filter(Boolean);
  if (ring.length > 8) {
    const cx = ring.reduce((s, p) => s + p.x, 0) / ring.length;
    const cy = ring.reduce((s, p) => s + p.y, 0) / ring.length;
    const ys = ring.map((p) => p.y);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    for (const p of ring) {
      // Skip the forehead: hair often shades it, and the side seam sits lower.
      if (p.y < minY + (maxY - minY) * 0.3) continue;
      points.push({ x: p.x + (cx - p.x) * 0.16, y: p.y + (cy - p.y) * 0.16 });
    }
  }
  let r = 0, g = 0, b = 0, n = 0;
  for (const p of points) {
    const d = ctx.getImageData(
      Math.max(0, Math.min(canvas.width - 4, Math.round(p.x * canvas.width) - 3)),
      Math.max(0, Math.min(canvas.height - 4, Math.round(p.y * canvas.height) - 3)),
      6, 6
    ).data;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n += 1; }
  }
  if (!n) return 0xd9b49a;
  return (Math.round(r / n) << 16) | (Math.round(g / n) << 8) | Math.round(b / n);
}

// Copy the photo and pull bright texels on the forehead and upper nose bridge
// (from the hairline down to between the eyes) toward the sampled skin tone,
// so the photo highlight under the fringe does not show as a pale strip on the
// 3D face. The lower edge fades out slowly, so there is no tone step. The rest
// of the photo keeps its detail. The maths runs in linear light.
function tameForeheadHighlight(canvas, landmarks, skin) {
  const out = document.createElement("canvas");
  out.width = canvas.width;
  out.height = canvas.height;
  const ctx = out.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(canvas, 0, 0);
  const top = landmarks[10] ? 1 - landmarks[10].y : 0;
  const bridge = landmarks[168] || landmarks[9];
  const bottom = bridge ? 1 - bridge.y : 0;
  const v0 = top > bottom + 0.02 ? bottom : 0.61;
  const v1 = top > bottom + 0.02 ? top : 0.8;
  // Photo UV v is 1 - normalised photo y, so the band sits at the top.
  const y0 = Math.max(0, Math.floor((1 - v1) * out.height));
  const y1 = Math.min(out.height, Math.ceil((1 - (v0 - 0.06)) * out.height));
  if (y1 <= y0) return out;
  const img = ctx.getImageData(0, y0, out.width, y1 - y0);
  const d = img.data;
  const toLin = (u) => (u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4);
  const toSrgb = (u) => (u <= 0.0031308 ? u * 12.92 : 1.055 * u ** (1 / 2.4) - 0.055);
  const skinLin = [(skin >> 16) & 255, (skin >> 8) & 255, skin & 255].map((c) => toLin(c / 255) * 0.94);
  const smooth = (a, b, x) => {
    const u = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return u * u * (3 - 2 * u);
  };
  for (let row = 0; row < y1 - y0; row += 1) {
    const v = 1 - (y0 + row + 0.5) / out.height;
    const band = smooth(v0 - 0.06, v0, v);
    if (band <= 0) continue;
    for (let i = row * out.width * 4; i < (row + 1) * out.width * 4; i += 4) {
      const r = toLin(d[i] / 255);
      const g = toLin(d[i + 1] / 255);
      const b = toLin(d[i + 2] / 255);
      const hot = smooth(0.26, 0.58, 0.2126 * r + 0.7152 * g + 0.0722 * b);
      const k = 0.96 * hot * band;
      if (k <= 0) continue;
      d[i] = Math.round(toSrgb(r + (skinLin[0] - r) * k) * 255);
      d[i + 1] = Math.round(toSrgb(g + (skinLin[1] - g) * k) * 255);
      d[i + 2] = Math.round(toSrgb(b + (skinLin[2] - b) * k) * 255);
    }
  }
  ctx.putImageData(img, 0, y0);
  return out;
}

function hairlinePhi(theta, fade) {
  // Front hairline sits on the forehead with a rounded temple drop, sides are
  // trimmed above the ears (higher when the fade is short), and the back
  // covers the occipital area. Small waves avoid a ruler-straight edge.
  const wrapped = Math.atan2(Math.sin(theta), Math.cos(theta));
  const a = Math.abs(wrapped);
  const smooth = (u) => u * u * (3 - 2 * u);
  const sidePhi = 1.24 + (1 - fade) * 0.42;
  let phi;
  if (a <= Math.PI / 2) {
    const u = a / (Math.PI / 2);
    if (u < 0.5) phi = 0.8 + (0.98 - 0.8) * smooth(u / 0.5);
    else phi = 0.98 + (sidePhi - 0.98) * smooth((u - 0.5) / 0.5);
  } else {
    const u = (a - Math.PI / 2) / (Math.PI / 2);
    phi = sidePhi + (1.78 - sidePhi) * smooth(u);
  }
  return phi + 0.02 * Math.sin(5 * wrapped) + 0.012 * Math.sin(11 * wrapped);
}

function hairCardTexture() {
  const c = document.createElement("canvas");
  c.width = 128;
  c.height = 256;
  const ctx = c.getContext("2d");
  ctx.clearRect(0, 0, c.width, c.height);
  // Many strands with soft alpha — a card that reads as hair, not a thin line.
  for (let i = 0; i < 190; i += 1) {
    const x = Math.random() * c.width;
    const w = 0.7 + Math.random() * 1.8;
    const bend = (Math.random() - 0.5) * 14;
    const alpha = 0.5 + Math.random() * 0.5;
    for (const dx of [0, -c.width, c.width]) {
      ctx.strokeStyle = `rgba(255,255,255,${alpha})`;
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.moveTo(x + dx, -2);
      ctx.quadraticCurveTo(x + dx + bend, c.height * 0.5, x + dx + bend * 1.5, c.height + 2);
      ctx.stroke();
    }
  }
  // Soft side edges so neighbouring cards blend, and softer tips.
  ctx.globalCompositeOperation = "destination-in";
  const side = ctx.createLinearGradient(0, 0, c.width, 0);
  side.addColorStop(0, "rgba(0,0,0,0)");
  side.addColorStop(0.16, "rgba(0,0,0,1)");
  side.addColorStop(0.84, "rgba(0,0,0,1)");
  side.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = side;
  ctx.fillRect(0, 0, c.width, c.height);
  const tips = ctx.createLinearGradient(0, 0, 0, c.height);
  tips.addColorStop(0, "rgba(0,0,0,1)");
  tips.addColorStop(0.8, "rgba(0,0,0,0.92)");
  tips.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = tips;
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.globalCompositeOperation = "source-over";
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

function hairCapTexture() {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#d2d2d2";
  ctx.fillRect(0, 0, c.width, c.height);
  // Streaky greyscale grain: the material colour tints it to hair colour.
  // Keep it light so the cap tone matches the strand cards.
  for (let i = 0; i < 2600; i += 1) {
    const x = Math.random() * c.width;
    const y0 = Math.random() * c.height;
    const h = 40 + Math.random() * 110;
    const shade = 160 + Math.floor(Math.random() * 95);
    const drift = (Math.random() - 0.5) * 8;
    ctx.strokeStyle = `rgba(${shade},${shade},${shade},${0.25 + Math.random() * 0.45})`;
    ctx.lineWidth = 0.6 + Math.random() * 1.4;
    for (const dx of [0, -c.width, c.width]) {
      ctx.beginPath();
      ctx.moveTo(x + dx, y0);
      ctx.quadraticCurveTo(x + dx + drift, y0 + h / 2, x + dx + drift * 1.5, y0 + h);
      ctx.stroke();
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

/** Shaped scalp cap with hairline, so the top is solid hair and not see-through. */
function buildHairCap({ color, length = 0.5, fade = 0.5, rig }) {
  const R = [rig.rx, rig.ry, rig.rz];
  const basePhi = 1.85;
  // Start from a sphere segment: its pole fan and UV seam are already clean.
  // Then reshape every vertex so the lower edge follows the hairline.
  const geo = new THREE.SphereGeometry(1, 96, 28, 0, Math.PI * 2, 0, basePhi);
  const pos = geo.attributes.position;
  const norm = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i += 1) {
    const ox = pos.getX(i);
    const oy = pos.getY(i);
    const oz = pos.getZ(i);
    const phi0 = Math.acos(Math.max(-1, Math.min(1, oy)));
    const t = Math.min(1, phi0 / basePhi);
    const theta = Math.atan2(ox, oz);
    const phi = t * hairlinePhi(theta, fade);
    // Extra volume on top; the edge meets the skull at the hairline.
    const bulge = 1.012 + 0.075 * (1 - t) * (1 - t) + length * 0.025 * (1 - t);
    const dx = Math.sin(phi) * Math.sin(theta);
    const dy = Math.cos(phi);
    const dz = Math.sin(phi) * Math.cos(theta);
    const x = dx * R[0] * bulge;
    const y = dy * R[1] * bulge;
    const z = dz * R[2] * bulge;
    pos.setXYZ(i, x, y + rig.cy, z);
    // Analytic ellipsoid normal: stable at the crown pole.
    const nx = x / (R[0] * R[0]);
    const ny = y / (R[1] * R[1]);
    const nz = z / (R[2] * R[2]);
    const nl = Math.hypot(nx, ny, nz) || 1;
    norm[i * 3] = nx / nl;
    norm[i * 3 + 1] = ny / nl;
    norm[i * 3 + 2] = nz / nl;
  }
  geo.setAttribute("normal", new THREE.BufferAttribute(norm, 3));
  geo.computeBoundingSphere();
  const mat = new THREE.MeshPhysicalMaterial({
    // Lift the base tone so the cap matches the layered strand cards.
    color: new THREE.Color(color).multiplyScalar(1.75),
    map: hairCapTexture(),
    roughness: 0.82,
    metalness: 0,
    sheen: 0.22,
    sheenRoughness: 0.7,
    sheenColor: new THREE.Color(color).offsetHSL(0, 0, 0.2),
    side: THREE.DoubleSide
  });
  const cap = new THREE.Mesh(geo, mat);
  cap.castShadow = true;
  cap.receiveShadow = true;
  return cap;
}

/** Dense layered strand cards over the cap for texture and silhouette. */
function buildCards({ color, length = 0.5, fade = 0.5, rig }) {
  const R = [rig.rx, rig.ry, rig.rz];
  const group = new THREE.Group();
  const map = hairCardTexture();
  const mat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(color),
    map,
    alphaMap: map,
    transparent: true,
    alphaTest: 0.2,
    depthWrite: false,
    side: THREE.DoubleSide,
    roughness: 0.55,
    metalness: 0,
    sheen: 0.45,
    sheenColor: new THREE.Color(color).offsetHSL(0, 0, 0.24)
  });

  const cardGeo = new THREE.PlaneGeometry(1, 1, 1, 3);
  cardGeo.translate(0, -0.5, 0); // origin at the root, card hangs down -Y
  const rings = 9;
  const perRing = 60;
  const lengthScale = 0.35 + length * 0.95;
  const sideTrim = 0.55 + (1 - fade) * 0.5;
  const normal = new THREE.Vector3();
  const down = new THREE.Vector3();
  const dirCard = new THREE.Vector3();
  const yAxis = new THREE.Vector3();
  const xAxis = new THREE.Vector3();
  const root = new THREE.Vector3();
  const m = new THREE.Matrix4();

  const smooth = (u) => u * u * (3 - 2 * u);
  for (let ring = 0; ring < rings; ring += 1) {
    // Ring 0 roots right at the crown pole and fans out, so it covers the
    // bare cap pole instead of leaving a dot in the whorl; the rest step out
    // to the hairline.
    const isCrown = ring === 0;
    const ringT = isCrown ? 0 : 0.085 + ((ring - 1) / (rings - 2)) * 0.895;
    const count = isCrown ? 12 : perRing;
    // Keep the crown tidy: short cards on top, full length from mid-scalp on.
    const crown = 0.4 + 0.6 * smooth(Math.min(1, (ringT - 0.085) / 0.35));
    for (let i = 0; i < count; i += 1) {
      const theta = (i / count) * Math.PI * 2 + (ring % 2 ? Math.PI / count : 0);
      const phi = ringT * (hairlinePhi(theta, fade) - 0.05);
      // Sit just above the cap so the cards add texture, not a halo.
      const bulge = 1.014 + 0.072 * (1 - ringT) * (1 - ringT) + length * 0.02 * (1 - ringT);
      const dx = Math.sin(phi) * Math.sin(theta);
      const dy = Math.cos(phi);
      const dz = Math.sin(phi) * Math.cos(theta);

      normal.set(dx / R[0], dy / R[1], dz / R[2]).normalize();
      down
        .set(Math.cos(phi) * Math.sin(theta) * R[0], -Math.sin(phi) * R[1], Math.cos(phi) * Math.cos(theta) * R[2])
        .normalize();
      root.set(dx * R[0] * bulge, dy * R[1] * bulge + rig.cy, dz * R[2] * bulge);

      const isSide = Math.abs(dx) > 0.55;
      const len =
        (0.36 + 0.14 * (1 - ringT)) *
        crown *
        lengthScale *
        (isSide ? sideTrim : 1) *
        (0.85 + Math.random() * 0.3);
      const width = (ringT < 0.06 ? 0.09 : ringT < 0.22 ? 0.13 : 0.17) + Math.random() * (ringT < 0.22 ? 0.05 : 0.07);

      // Card hangs along the scalp tangent, hugging the cap.
      dirCard.copy(down).addScaledVector(normal, 0.02).normalize();
      yAxis.copy(dirCard).negate();
      xAxis.crossVectors(yAxis, normal).normalize();
      m.makeBasis(xAxis, yAxis, normal);

      const mesh = new THREE.Mesh(cardGeo, mat);
      mesh.quaternion.setFromRotationMatrix(m);
      mesh.rotateZ((Math.random() - 0.5) * 0.35);
      mesh.position.copy(root).addScaledVector(normal, 0.004);
      mesh.scale.set(width, len, 1);
      mesh.castShadow = false;
      group.add(mesh);
    }
  }
  group.userData.builtin = true;
  return group;
}

// --------------------------------------------------------------- main viewer

/**
 * Create the viewer inside `canvas`.
 * @returns {Promise<{ok:boolean, reason?:string, api?:object}>}
 */
export async function createViewer({ canvas, scan, hairStyle = null, onStatus = () => {} }) {
  const support = viewerSupported();
  if (!support.ok) return { ok: false, reason: support.reason };
  if (!scan?.landmarks) return { ok: false, reason: "no-photo" };

  onStatus(t("viewer.loading"));
  const T = await loadThree();

  // Head rig derived from the face oval. The skull ellipsoid is sized to the
  // detected face so the photo patch sits on its surface instead of floating
  // in front of it.
  const lm = scan.landmarks;
  const box = scan.faceBox;
  const { oval } = meshConnections();
  const planeW = Math.max(0.4, (box.right - box.left) * 2.0) * 1.05;
  const planeH = Math.max(0.5, (box.bottom - box.top) * 2.2) * 1.05;
  const faceY = (0.5 - (box.top + box.bottom) / 2) * 2.2;
  const boxCx = (box.left + box.right) / 2;
  const boxCy = (box.top + box.bottom) / 2;
  const toWorldX = (px) => (px - boxCx) * 2.0 * 1.05;
  const toWorldY = (py) => faceY + (boxCy - py) * 2.2 * 1.05;
  const ovalPts = (oval || []).map((cn) => lm[cn.start]).filter(Boolean);
  const ovalXs = ovalPts.map((p) => toWorldX(p.x));
  const ovalYs = ovalPts.map((p) => toWorldY(p.y));
  const ovalCx = ovalXs.length ? (Math.min(...ovalXs) + Math.max(...ovalXs)) / 2 : 0;
  const ovalCy = ovalYs.length ? (Math.min(...ovalYs) + Math.max(...ovalYs)) / 2 : faceY;
  const rx = ovalXs.length ? Math.max(0.2, (Math.max(...ovalXs) - Math.min(...ovalXs)) / 2) : planeW * 0.4;
  const ry = ovalYs.length ? Math.max(0.25, (Math.max(...ovalYs) - Math.min(...ovalYs)) / 2) : planeH * 0.4;
  const rX = rx * 1.16;
  const rY = ry * 1.28;
  const rZ = rx * 1.3;
  const skullCY = ovalCy + ry * 0.16;
  const rig = { rx: rX, ry: rY, rz: rZ, cy: skullCY };
  const camDist = Math.max(3.4, 6.3 * rY);

  const renderer = new T.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    preserveDrawingBuffer: true
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  renderer.outputColorSpace = T.SRGBColorSpace;
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new T.Scene();
  scene.background = new T.Color(0x111111);

  const camera = new T.PerspectiveCamera(32, 1, 0.1, 100);
  camera.position.set(0, skullCY + 0.05, camDist);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minDistance = camDist * 0.55;
  controls.maxDistance = camDist * 1.7;
  controls.target.set(0, skullCY - 0.12 * rY, 0);
  // The loop only renders on demand, so a drag must mark the frame dirty.
  controls.addEventListener("change", () => renderOnce());

  // Render scheduling. Declared before applyLight/resize can call renderOnce().
  let raf = 0;
  let needsRender = true;
  function renderOnce() {
    needsRender = true;
  }

  // Lighting presets -------------------------------------------------------
  const hemi = new T.HemisphereLight(0xffffff, 0x333333, 1.1);
  const key = new T.DirectionalLight(0xffffff, 2.1);
  key.position.set(2.2, 3.2, 3);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.bias = -0.0006;
  key.shadow.radius = 4;
  const rim = new T.DirectionalLight(0xaabbff, 0.5);
  rim.position.set(-3, 1.5, -2.5);
  scene.add(hemi, key, rim);

  const LIGHTS = {
    studio: { hemi: 1.1, key: 2.1, rim: 0.5, bg: 0x111111, keyColor: 0xffffff },
    warm: { hemi: 0.9, key: 2.0, rim: 0.35, bg: 0x1a1310, keyColor: 0xffd9b0 },
    barbershop: { hemi: 0.7, key: 2.6, rim: 0.8, bg: 0x0d0d10, keyColor: 0xfff2e0 },
    soft: { hemi: 1.6, key: 1.1, rim: 0.25, bg: 0x151515, keyColor: 0xffffff }
  };
  function applyLight(name) {
    const l = LIGHTS[name] || LIGHTS.studio;
    hemi.intensity = l.hemi;
    key.intensity = l.key;
    key.color.setHex(l.keyColor);
    rim.intensity = l.rim;
    scene.background = new T.Color(l.bg);
    renderOnce();
  }

  // Head -------------------------------------------------------------------
  const skin = averageSkin(scan.canvas, scan.landmarks, oval);
  const skinMat = new T.MeshStandardMaterial({ color: skin, roughness: 0.78, metalness: 0.02 });

  const head = new T.Group();
  scene.add(head);

  // Base skull: an ellipsoid fitted to the face oval, so the photo edge and the
  // scalp meet along the same surface from every angle.
  const skullGeo = new T.SphereGeometry(1, 64, 48);
  skullGeo.scale(rX, rY, rZ);
  const skull = new T.Mesh(skullGeo, skinMat);
  skull.position.set(0, skullCY, 0);
  skull.castShadow = true;
  skull.receiveShadow = true;
  head.add(skull);

  // Face surface: a curved, photo-textured patch wrapped onto the front of the
  // skull ellipsoid, with a small nose relief. The face-oval connections are an
  // alpha mask, and the outer ring is blended onto the skull so no gap shows.
  if (scan.landmarks) {
    const faceGeo = new T.PlaneGeometry(planeW, planeH, 48, 64);
    const pos = faceGeo.attributes.position;
    const uv = faceGeo.attributes.uv;
    const nose = lm[1] ? { x: toWorldX(lm[1].x), y: toWorldY(lm[1].y) } : null;
    const smooth = (u) => u * u * (3 - 2 * u);
    const skullZ = (x, worldY) => {
      const u = x / rX;
      const v = (worldY - skullCY) / rY;
      const inside = Math.max(0, 1 - u * u - v * v);
      return rZ * Math.sqrt(inside);
    };

    for (let i = 0; i < pos.count; i += 1) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const u = x / planeW + 0.5;
      const v = 0.5 - y / planeH;
      const px = box.left + u * (box.right - box.left);
      const py = box.top + v * (box.bottom - box.top);
      uv.setXY(i, px, 1 - py); // photo UV in image space

      const wx = x;
      const wy = faceY + y;
      // 0 in the middle of the oval, 1 at its edge.
      const uo = (wx - ovalCx) / rx;
      const vo = (wy - ovalCy) / ry;
      const r = Math.hypot(uo, vo);
      const edge = smooth(Math.max(0, Math.min(1, (r - 0.76) / 0.24)));

      let bump = 0;
      if (nose) {
        const dx = (wx - nose.x) / (0.26 * ry);
        const dy = (wy - nose.y) / (0.3 * ry);
        bump = 0.16 * ry * Math.exp(-(dx * dx + dy * dy));
      }
      const relief = (0.018 + bump) * (1 - edge) + 0.002;
      pos.setZ(i, skullZ(wx, wy) + relief);
    }
    faceGeo.computeVertexNormals();

    const tex = new T.CanvasTexture(tameForeheadHighlight(scan.canvas, lm, skin));
    tex.colorSpace = T.SRGBColorSpace;
    tex.needsUpdate = true;

    const faceMat = new T.MeshStandardMaterial({
      map: tex,
      roughness: 0.78,
      metalness: 0.02,
      alphaMap: ovalAlphaTexture(scan.landmarks, oval, box, T),
      transparent: true,
      alphaTest: 0.02,
      depthWrite: false,
      side: T.FrontSide
    });

    const face = new T.Mesh(faceGeo, faceMat);
    face.position.set(0, faceY, 0);
    face.castShadow = true;
    face.receiveShadow = true;
    head.add(face);
  }

  // Soft contact shadow under the chin (cheap AO-ish grounding).
  const shadowCanvas = document.createElement("canvas");
  shadowCanvas.width = shadowCanvas.height = 128;
  const sctx = shadowCanvas.getContext("2d");
  const grad = sctx.createRadialGradient(64, 64, 4, 64, 64, 62);
  grad.addColorStop(0, "rgba(0,0,0,.55)");
  grad.addColorStop(1, "rgba(0,0,0,0)");
  sctx.fillStyle = grad;
  sctx.fillRect(0, 0, 128, 128);
  const shadowTex = new T.CanvasTexture(shadowCanvas);
  const shadowPlane = new T.Mesh(
    new T.PlaneGeometry(rX * 3.0, ry * 1.5),
    new T.MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false })
  );
  shadowPlane.position.set(0, ovalCy - ry - ry * 0.35, 0.15);
  head.add(shadowPlane);

  // Hair -------------------------------------------------------------------
  const hairGroup = new T.Group();
  // The hair cap uses the same rig as the skull, so it sits on the scalp.
  head.add(hairGroup);
  let hairInfo = { loaded: false };

  async function applyHair(style) {
    while (hairGroup.children.length) {
      const child = hairGroup.children.pop();
      child.traverse?.((o) => {
        o.geometry?.dispose?.();
        if (o.material) {
          if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose?.());
          else o.material.dispose?.();
        }
      });
    }
    const specs = style?.defaults || {};
    const color = specs.color || "#2b2320";
    const length = Number.isFinite(state.length) ? state.length : specs.length ?? 0.5;
    const fade = Number.isFinite(state.fade) ? state.fade : specs.fade ?? 0.5;

    if (style?.file) {
      try {
        const loader = new GLTFLoader();
        const gltf = await loader.loadAsync(new URL(`../assets/hair/${style.file}`, import.meta.url).href);
        const root = gltf.scene;
        const anchors = style.anchors || {};
        root.scale.setScalar(anchors.scale || 1);
        if (anchors.position) root.position.fromArray(anchors.position);
        if (anchors.rotation) root.rotation.fromArray(anchors.rotation);
        root.traverse((o) => {
          if (o.isMesh) {
            o.castShadow = true;
            o.receiveShadow = true;
            const mats = Array.isArray(o.material) ? o.material : [o.material];
            for (const m of mats) {
              if (!m) continue;
              if (m.color) m.color.set(new T.Color(color));
              m.anisotropy = 0.8;
              m.needsUpdate = true;
            }
          }
        });
        hairGroup.add(root);
        hairInfo = { loaded: true, name: style.name, license: style.license };
        return hairInfo;
      } catch (err) {
        // Fall through to the built-in example rather than an empty head.
        hairInfo = { loaded: false, error: style.file };
      }
    }
    hairGroup.add(buildHairCap({ color, length, fade, rig }));
    hairGroup.add(buildCards({ color, length, fade, rig }));
    hairInfo = { loaded: false, builtin: Boolean(style?.builtin), name: style?.name };
    return hairInfo;
  }

  const state = { length: 0.5, fade: 0.5, color: "#2b2320", lighting: "studio" };
  await applyHair(hairStyle);
  applyLight("studio");

  // Resize / render ---------------------------------------------------------
  function resize() {
    const w = canvas.clientWidth || 320;
    const h = canvas.clientHeight || 420;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderOnce();
  }

  function loop() {
    raf = requestAnimationFrame(loop);
    controls.update();
    if (needsRender) {
      needsRender = false;
      renderer.render(scene, camera);
    }
  }

  const observer = new ResizeObserver(() => resize());
  observer.observe(canvas);
  resize();
  loop();

  // Public API --------------------------------------------------------------
  const api = {
    info: hairInfo,
    async setHair(style) {
      if (style?.defaults?.color) state.color = style.defaults.color;
      const info = await applyHair(style);
      renderOnce();
      return info;
    },
    async setLength(value) {
      state.length = Math.max(0, Math.min(1, value));
      const info = await applyHair(hairStyle || { builtin: true, defaults: { color: state.color } });
      renderOnce();
      return info;
    },
    async setFade(value) {
      state.fade = Math.max(0, Math.min(1, value));
      const info = await applyHair(hairStyle || { builtin: true, defaults: { color: state.color } });
      renderOnce();
      return info;
    },
    setColor(value) {
      state.color = value;
      hairGroup.traverse((o) => {
        if (o.isMesh && o.material && o.material.color) o.material.color.set(new T.Color(value));
      });
      renderOnce();
    },
    setLighting(name) {
      state.lighting = name;
      applyLight(name);
    },
    view(preset) {
      const ty = skullCY - 0.12 * rY;
      const views = {
        front: { pos: [0, ty + 0.05, camDist], target: [0, ty, 0] },
        side: { pos: [camDist, ty + 0.1, camDist * 0.08], target: [0, ty, 0] },
        back: { pos: [0, ty + 0.1, -camDist], target: [0, ty, 0] },
        top: { pos: [0, ty + camDist * 1.07, camDist * 0.21], target: [0, ty + 0.08, 0] }
      };
      const v = views[preset] || views.front;
      camera.position.set(...v.pos);
      controls.target.set(...v.target);
      controls.update();
      renderOnce();
    },
    snapshot() {
      renderer.render(scene, camera);
      return canvas.toDataURL("image/png");
    },
    dispose() {
      cancelAnimationFrame(raf);
      observer.disconnect();
      controls.dispose();
      renderer.dispose();
      scene.traverse((o) => {
        o.geometry?.dispose?.();
        const m = o.material;
        if (Array.isArray(m)) m.forEach((x) => x?.dispose?.());
        else m?.dispose?.();
      });
    }
  };

  return { ok: true, api };
}

/** Load the hair manifest (missing/broken manifest is not fatal). */
export async function loadHairManifest() {
  try {
    const res = await fetch(MANIFEST_URL, { cache: "no-cache" });
    if (!res.ok) return { version: 0, styles: [], error: `manifest ${res.status}` };
    const data = await res.json();
    const styles = Array.isArray(data.styles) ? data.styles.filter((s) => s && s.id) : [];
    return { version: data.version || 1, styles };
  } catch (err) {
    return { version: 0, styles: [], error: "manifest-unreachable" };
  }
}
