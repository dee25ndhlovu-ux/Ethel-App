import React, { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

/*
  Four boxes become Octavious.
  The logo is four squares and the app is about boxes of stock, so four real boxes drop in over
  the mountain, land on springs and lock into the logo, lit by the same sunset as the peak.
  They follow the pointer, spin when tapped, and drift apart as Home scrolls to the summary.

  Motion: underdamped springs (damping 0.7, ~0.45s response) for the landing, because the boxes
  arrive with momentum; critically damped smoothing for the pointer. Only the canvas draws;
  the loop stops drawing when the hero is scrolled away or the tab is hidden.
*/

const COLORS = ['#0078d4', '#2a9cff', '#2a9cff', '#0050a8']; // same order as the flat logo
const GAP = 1.1; // centre-to-centre distance; leaves a small seam like the logo

function makeSpring(x) { return { x, v: 0 }; }
function stepSpring(s, target, dt, omega, zeta) {
  // semi-implicit Euler on a damped harmonic oscillator
  const a = -2 * zeta * omega * s.v - omega * omega * (s.x - target);
  s.v += a * dt; s.x += s.v * dt;
}

function shadowTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g = c.getContext('2d');
  const r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  r.addColorStop(0, 'rgba(0,8,30,0.85)'); r.addColorStop(0.55, 'rgba(0,8,30,0.35)'); r.addColorStop(1, 'rgba(0,8,30,0)');
  g.fillStyle = r; g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

export default function Hero3D({ className = '' }) {
  const wrapRef = useRef(null);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return undefined;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    } catch (e) {
      return undefined; // no WebGL: the greeting stands on its own
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.domElement.setAttribute('aria-hidden', 'true');
    renderer.domElement.style.touchAction = 'pan-y';
    wrap.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;

    const camera = new THREE.PerspectiveCamera(28, 1, 0.1, 100);
    camera.position.set(0, 0, 10);

    // Sunset key from the right like the light on the peak, cool sky fill from the left.
    const sun = new THREE.DirectionalLight('#ffa95a', 1.7); sun.position.set(5, 3, 3); scene.add(sun);
    const sky = new THREE.DirectionalLight('#4f8dff', 0.7); sky.position.set(-5, -1, 4); scene.add(sky);
    const rim = new THREE.DirectionalLight('#ffc27a', 3.2); rim.position.set(3, 4, -6); scene.add(rim); // golden edge, like the peak
    scene.add(new THREE.HemisphereLight('#2a4f9e', '#020c2a', 0.35));

    const rig = new THREE.Group(); // pointer tilt + sway
    const logo = new THREE.Group(); // landing pulse + scroll
    rig.add(logo); scene.add(rig);

    const geo = new RoundedBoxGeometry(1, 1, 1, 6, 0.14);
    const mats = COLORS.map((c) => new THREE.MeshPhysicalMaterial({
      color: c, roughness: 0.34, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.08,
      envMapIntensity: 0.42,
    }));
    const homes = [[-1, 1], [1, 1], [-1, -1], [1, -1]].map(([x, y]) => new THREE.Vector3(x * GAP / 2, y * GAP / 2, 0));

    const boxes = homes.map((home, i) => {
      const mesh = new THREE.Mesh(geo, mats[i]);
      logo.add(mesh);
      const spin = (i % 2 ? 1 : -1) * (2.2 + i * 0.5);
      const st = {
        mesh, home, i,
        delay: still ? 0 : 0.35 + i * 0.14,
        px: makeSpring(home.x), py: makeSpring(still ? home.y : home.y + 1.25 + i * 0.12), pz: makeSpring(still ? 0 : -1.5),
        rx: makeSpring(still ? 0 : spin), ry: makeSpring(still ? 0 : -spin * 0.7), rz: makeSpring(still ? 0 : spin * 0.4),
        kick: 0, // extra target rotation added by a tap
      };
      mesh.position.set(st.px.x, st.py.x, st.pz.x);
      mesh.rotation.set(st.rx.x, st.ry.x, st.rz.x);
      mesh.visible = still;
      return st;
    });

    const shadow = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 1.6), new THREE.MeshBasicMaterial({ map: shadowTexture(), transparent: true, depthWrite: false, opacity: 0.0 }));
    shadow.rotation.x = -Math.PI / 2; shadow.position.y = -1.9;
    rig.add(shadow);

    const pulse = makeSpring(1);
    let landed = still;

    // Size the canvas to its box.
    const resize = () => {
      const w = wrap.clientWidth || 1; const h = wrap.clientHeight || 1;
      renderer.setSize(w, h, false);
      renderer.domElement.style.width = `${w}px`; renderer.domElement.style.height = `${h}px`;
      camera.aspect = w / h; camera.updateProjectionMatrix();
      dirty = true;
    };
    let dirty = true;
    const ro = new ResizeObserver(resize); ro.observe(wrap);

    // Pointer tilt, smoothed.
    const aim = { x: 0, y: 0 }; const tilt = { x: makeSpring(0), y: makeSpring(0) };
    const onMove = (e) => {
      aim.x = (e.clientX / window.innerWidth) * 2 - 1;
      aim.y = (e.clientY / window.innerHeight) * 2 - 1;
    };
    window.addEventListener('pointermove', onMove, { passive: true });

    // A barcode scanner types a burst of keys. Rest the 3D while keys come in so the till never misses one.
    let restUntil = 0;
    const onKey = () => { restUntil = performance.now() + 600; };
    window.addEventListener('keydown', onKey, true);

    // Tap a box: it jumps toward you and spins one full turn.
    const ray = new THREE.Raycaster(); const ndc = new THREE.Vector2();
    let downAt = null;
    const onDown = (e) => { downAt = { x: e.clientX, y: e.clientY }; };
    const onUp = (e) => {
      if (!downAt || Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 10) { downAt = null; return; }
      downAt = null;
      const r = renderer.domElement.getBoundingClientRect();
      ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const hit = ray.intersectObjects(boxes.map((b) => b.mesh))[0];
      if (!hit) return;
      const b = boxes.find((x) => x.mesh === hit.object);
      b.kick += Math.PI * 2 * (b.i % 2 ? 1 : -1);
      b.pz.v += still ? 0 : 9;
      dirty = true;
    };
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);

    const clock = new THREE.Clock();
    let t = 0; let raf = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const dt = Math.min(clock.getDelta(), 1 / 30);
      const vh = window.innerHeight || 1;
      const p = Math.min(1, Math.max(0, window.scrollY / (vh * 0.7)));
      if (document.hidden || (p >= 1 && landed)) { renderer.domElement.style.opacity = '0'; return; }
      if (performance.now() < restUntil) return;
      t += dt;

      // Pointer: critically damped, ~0.5s.
      stepSpring(tilt.x, still ? 0 : aim.x, dt, 9, 1);
      stepSpring(tilt.y, still ? 0 : aim.y, dt, 9, 1);
      const sway = still ? 0 : Math.sin(t * 0.45) * 0.18;
      rig.rotation.y = -0.55 + sway + tilt.x.x * 0.45;
      rig.rotation.x = 0.42 + tilt.y.x * 0.25;

      let allHome = true;
      boxes.forEach((b) => {
        if (t < b.delay) { allHome = false; return; }
        // Each box materialises as it starts to fall (opacity over 280ms), then turns solid again.
        const age = t - b.delay; const m = b.mesh.material;
        b.mesh.visible = true;
        if (age < 0.28 && !still) { m.transparent = true; m.opacity = age / 0.28; } else if (m.transparent) { m.transparent = false; m.opacity = 1; m.needsUpdate = true; }
        const spread = 1 + p * 1.1;
        const bob = still ? 0 : Math.sin(t * 1.15 + b.i * 1.7) * 0.05;
        const tx = b.home.x * spread; const ty = b.home.y * spread + bob; const tz = -p * 2.2 * (b.i % 2 ? 1 : 0.6);
        // landing: underdamped (bounce from the fall); after: same spring carries taps
        stepSpring(b.px, tx, dt, 13, 0.7);
        stepSpring(b.py, ty, dt, 13, 0.7);
        stepSpring(b.pz, tz, dt, 11, 0.55);
        const rTarget = p * (b.i + 1) * 0.7;
        stepSpring(b.rx, rTarget * 0.6, dt, 10, 0.75);
        stepSpring(b.ry, rTarget + b.kick, dt, 10, 0.75);
        stepSpring(b.rz, rTarget * 0.3, dt, 10, 0.75);
        b.mesh.position.set(b.px.x, b.py.x, b.pz.x);
        b.mesh.rotation.set(b.rx.x, b.ry.x, b.rz.x);
        if (Math.abs(b.py.x - ty) > 0.02 || Math.abs(b.py.v) > 0.2) allHome = false;
      });

      if (!landed && allHome) { landed = true; pulse.v = 2.2; } // the four lock together
      stepSpring(pulse, 1, dt, 16, 0.45);
      logo.scale.setScalar(pulse.x);
      logo.position.z = -p * 2;

      // Shadow fades in as the boxes arrive and fades as they drift apart.
      const near = boxes.reduce((m, b) => Math.max(m, b.mesh.visible ? 1 - Math.min(1, Math.abs(b.py.x - b.home.y) / 1.5) : 0), 0);
      shadow.material.opacity = 0.42 * near * (1 - p);
      renderer.domElement.style.opacity = String(Math.max(0, 1 - p * 1.4));

      if (still && !dirty) return;
      dirty = false;
      renderer.render(scene, camera);
    };
    resize();
    raf = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('keydown', onKey, true);
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointerup', onUp);
      geo.dispose(); mats.forEach((m) => m.dispose());
      shadow.geometry.dispose(); shadow.material.map.dispose(); shadow.material.dispose();
      envTex.dispose(); pmrem.dispose(); renderer.dispose();
      renderer.domElement.remove();
    };
  }, []);

  return <div ref={wrapRef} className={className} />;
}
