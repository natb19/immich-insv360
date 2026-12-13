// ==UserScript==
// @name         Immich INSV 360 player
// @namespace    immich-insv360
// @version      1.1.0
// @description  Plays Insta360 .insv videos as interactive 360 video inside Immich's viewer, de-warped live in the browser.
// @match        *://*/*
// @license      MIT
// @grant        none
// @run-at       document-idle
// ==/UserScript==
//
// Works two ways:
//  - injected into Immich's own index.html (see README), so every browser gets it, or
//  - as a userscript (Tampermonkey/Violentmonkey). Change @match above to your Immich address,
//    e.g. `// @match https://photos.example.com/*`, so it doesn't load on other sites.
//
// Nothing is converted or stored: the .insv original is streamed from Immich and the two
// fisheye lenses are projected onto a sphere on the GPU, frame by frame.

(() => {
  'use strict';
  if (window.__insv360) return;
  window.__insv360 = true;

  // ------------------------------------------------------------ settings --
  const SETTINGS_KEY = 'insv360.settings';
  const DEFAULTS = { lensFov: 200, blend: 10, swap: false, source: 'original' };
  const settings = Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'));
  const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

  const ASSET_RE = /\/photos\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
  const SHARE_RE = /^\/share\/([^/]+)/;
  const NAME_RE = /^(.+)_(00|10)_(\d+)\.insv$/i;

  // ----------------------------------------------------------------- api --
  function withKey(url) {
    const m = location.pathname.match(SHARE_RE);
    if (!m) return url;
    return url + (url.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(m[1]);
  }
  async function api(path, body) {
    const res = await fetch(withKey(path), {
      method: body ? 'POST' : 'GET',
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return res.json();
  }
  const videoUrl = (id) =>
    withKey(settings.source === 'playback' ? `/api/assets/${id}/video/playback` : `/api/assets/${id}/original`);

  const assetCache = new Map(); // id -> Promise<{asset, partner}|null>
  function lookup(id) {
    if (!assetCache.has(id)) {
      assetCache.set(id, (async () => {
        const asset = await api(`/api/assets/${id}`);
        if (!/\.insv$/i.test(asset.originalFileName || '') || asset.originalFileName.startsWith('._')) return null;
        let partner = null;
        const m = asset.originalFileName.match(NAME_RE);
        if (m && !SHARE_RE.test(location.pathname)) {
          const want = `${m[1]}_${m[2] === '00' ? '10' : '00'}_${m[3]}.insv`;
          try {
            const res = await api('/api/search/metadata', { originalFileName: want, size: 10 });
            partner = (res.assets.items || []).find(
              (a) => a.originalFileName === want && a.ownerId === asset.ownerId && !a.isTrashed) || null;
          } catch (e) { console.warn('[insv360] partner search failed', e); }
        }
        // lens 10 is the scene-facing lens on Insta360 dual files; 00 faces the holder
        const lens = m ? m[2] : '00';
        return { asset, partner, lens };
      })().catch((e) => { assetCache.delete(id); throw e; }));
    }
    return assetCache.get(id);
  }

  // -------------------------------------------------------------- shader --
  const VERT = `
    attribute vec2 aPos; varying vec2 vPos;
    void main() { vPos = aPos; gl_Position = vec4(aPos, 0.0, 1.0); }`;
  const FRAG = `
    precision highp float;
    varying vec2 vPos;
    uniform sampler2D uFront, uBack;
    uniform vec4 uFrontRect, uBackRect;   // xy offset, zw scale in texture space
    uniform mat3 uRot;
    uniform vec2 uTan;                    // tan(fov/2) * aspect, tan(fov/2)
    uniform float uHalfFov, uBlend, uHasBack;
    const float PI = 3.14159265;

    vec2 fisheye(vec3 d, out float theta) {
      theta = acos(clamp(d.z, -1.0, 1.0));
      float h = length(d.xy);
      vec2 dir = h > 1e-6 ? d.xy / h : vec2(0.0);
      return dir * (theta / uHalfFov) * 0.5 + 0.5;
    }
    void main() {
      // camera ray; +x right, +y down, +z forward (same convention as ffmpeg v360)
      vec3 d = normalize(uRot * vec3(vPos.x * uTan.x, -vPos.y * uTan.y, 1.0));
      float tf, tb;
      vec2 uf = fisheye(d, tf);
      vec2 ub = fisheye(vec3(-d.x, d.y, -d.z), tb);
      vec4 cf = texture2D(uFront, uf * uFrontRect.zw + uFrontRect.xy);
      vec4 cb = texture2D(uBack, ub * uBackRect.zw + uBackRect.xy);
      float w = smoothstep(PI * 0.5 - uBlend, PI * 0.5 + uBlend, tf);
      if (tf > uHalfFov) w = 1.0;
      if (tb > uHalfFov) w = 0.0;
      if (uHasBack < 0.5) { cb = vec4(0.0, 0.0, 0.0, 1.0); }
      gl_FragColor = mix(cf, cb, w);
    }`;

  function compile(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }

  // -------------------------------------------------------------- styles --
  const css = `
  .insv360 [hidden] { display:none !important; }
  .insv360 { position:absolute; inset:0; background:#000; z-index:5; user-select:none; touch-action:none; }
  .insv360 canvas { width:100%; height:100%; display:block; cursor:grab; }
  .insv360 canvas:active { cursor:grabbing; }
  .insv360-bar { position:absolute; left:0; right:0; bottom:0; display:flex; align-items:center; gap:10px;
    padding:28px 18px 14px; background:linear-gradient(transparent, rgba(0,0,0,.75)); color:#fff;
    font:13px/1 system-ui, sans-serif; transition:opacity .3s; }
  .insv360.idle .insv360-bar { opacity:0; }
  .insv360-bar button { background:none; border:0; color:#fff; cursor:pointer; padding:6px; border-radius:999px;
    font:inherit; display:flex; align-items:center; }
  .insv360-bar button:hover { background:rgba(255,255,255,.15); }
  .insv360-bar svg { width:22px; height:22px; fill:currentColor; }
  .insv360-bar input[type=range] { flex:1; accent-color:#adcbfa; }
  .insv360-time { font-variant-numeric:tabular-nums; white-space:nowrap; }
  .insv360-badge { position:absolute; left:18px; top:76px; color:#fff; background:rgba(0,0,0,.5);
    padding:6px 10px; border-radius:8px; font:12px system-ui, sans-serif; pointer-events:none; }
  .insv360-msg { position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
    color:#ddd; font:14px system-ui, sans-serif; pointer-events:none; text-align:center; padding:20px; }
  .insv360-menu { position:absolute; right:18px; bottom:64px; background:rgba(20,20,20,.95); color:#fff;
    border-radius:12px; padding:12px 14px; font:13px system-ui, sans-serif; display:none; min-width:240px; }
  .insv360-menu.open { display:block; }
  .insv360-menu label { display:flex; justify-content:space-between; align-items:center; gap:10px; margin:8px 0; }
  .insv360-menu input[type=range] { width:120px; }
  .insv360-goggles { position:absolute; right:18px; top:76px; }
  .insv360-goggles button { background:rgba(0,0,0,.5); color:#fff; border:0; border-radius:8px; padding:6px 10px;
    font:12px system-ui, sans-serif; cursor:pointer; }
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const ICON = {
    play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><path d="M6 19h4V5H6zm8-14v14h4V5z"/></svg>',
    vol: '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4z"/></svg>',
    mute: '<svg viewBox="0 0 24 24"><path d="M16.5 12A4.5 4.5 0 0 0 14 8v2.2l2.5 2.5zM19 12c0 .9-.2 1.8-.5 2.6l1.5 1.5A8.8 8.8 0 0 0 21 12c0-4.3-3-7.9-7-8.8v2.1c2.9.9 5 3.5 5 6.7zM4.3 3 3 4.3 7.7 9H3v6h4l5 5v-6.7l4.3 4.3c-.7.5-1.4.9-2.3 1.2v2.1a9 9 0 0 0 3.7-1.8l2 2 1.3-1.3zM12 4 9.9 6.1 12 8.2z"/></svg>',
    center: '<svg viewBox="0 0 24 24"><path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm-7 7H3v4a2 2 0 0 0 2 2h4v-2H5zM5 5h4V3H5a2 2 0 0 0-2 2v4h2zm14-2h-4v2h4v4h2V5a2 2 0 0 0-2-2zm0 16h-4v2h4a2 2 0 0 0 2-2v-4h-2z"/></svg>',
    gear: '<svg viewBox="0 0 24 24"><path d="M19.4 13a7.5 7.5 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.3 7.3 0 0 0-1.7-1L15 3h-4l-.4 2.9c-.6.3-1.2.6-1.7 1l-2.5-1-2 3.5L6.6 11a7.5 7.5 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1c.5.4 1.1.7 1.7 1L11 21h4l.4-2.9c.6-.3 1.2-.6 1.7-1l2.5 1 2-3.5zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z"/></svg>',
    full: '<svg viewBox="0 0 24 24"><path d="M7 14H5v5h5v-2H7zm-2-4h2V7h3V5H5zm12 7h-3v2h5v-5h-2zM14 5v2h3v3h2V5z"/></svg>',
  };
  const fmt = (t) => {
    if (!isFinite(t)) return '0:00';
    const s = Math.floor(t % 60), m = Math.floor(t / 60) % 60, h = Math.floor(t / 3600);
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  };

  // -------------------------------------------------------------- player --
  class Player {
    constructor(host, info) {
      this.host = host;
      this.info = info;
      this.yaw = 0; this.pitch = 0; this.fov = 90;
      this.dead = false;

      const root = (this.root = document.createElement('div'));
      root.className = 'insv360';
      root.innerHTML = `
        <canvas></canvas>
        <div class="insv360-msg">Loading 360 video...</div>
        <div class="insv360-badge" hidden></div>
        <div class="insv360-goggles"><button title="Show the raw fisheye video in Immich's own player">Goggles view</button></div>
        <div class="insv360-menu">
          <label>Lens field of view <span><input type="range" min="185" max="215" step="0.5" data-k="lensFov"> <b data-v="lensFov"></b>°</span></label>
          <label>Seam blend <span><input type="range" min="0" max="20" step="1" data-k="blend"> <b data-v="blend"></b>°</span></label>
          <label>Start facing the other lens <input type="checkbox" data-k="swap"></label>
          <label>Stream <select data-k="source"><option value="original">Original (full quality)</option><option value="playback">Immich playback (lighter)</option></select></label>
        </div>
        <div class="insv360-bar">
          <button data-a="play" title="Play (space)">${ICON.play}</button>
          <span class="insv360-time">0:00 / 0:00</span>
          <input type="range" min="0" max="1000" value="0" step="1" data-a="seek">
          <button data-a="mute" title="Mute">${ICON.vol}</button>
          <button data-a="center" title="Reset view">${ICON.center}</button>
          <button data-a="settings" title="360 settings">${ICON.gear}</button>
          <button data-a="full" title="Full screen">${ICON.full}</button>
        </div>`;
      host.appendChild(root);
      this.canvas = root.querySelector('canvas');
      this.msg = root.querySelector('.insv360-msg');
      this.badge = root.querySelector('.insv360-badge');
      this.menu = root.querySelector('.insv360-menu');
      this.timeEl = root.querySelector('.insv360-time');
      this.seekEl = root.querySelector('[data-a=seek]');
      this.playBtn = root.querySelector('[data-a=play]');
      this.muteBtn = root.querySelector('[data-a=mute]');

      this.setupVideos();
      this.setupGL();
      this.setupInput();
      this.setupMenu();
      this.suppressNative = setInterval(() => this.hideNative(), 300);
      this.hideNative();
      this.loop = this.loop.bind(this);
      this.raf = requestAnimationFrame(this.loop);
    }

    // two <video>s for _00_/_10_ pairs, one for single files
    setupVideos() {
      const { asset, partner, lens } = this.info;
      const mk = (id, muted) => {
        const v = document.createElement('video');
        v.crossOrigin = 'use-credentials';
        v.playsInline = true;
        v.preload = 'auto';
        v.muted = muted;
        v.src = videoUrl(id);
        v.addEventListener('error', () => this.fail(`The browser couldn't play this file (${v.error && v.error.message || 'decode error'}).`));
        return v;
      };
      if (partner) {
        const id00 = lens === '00' ? asset.id : partner.id;
        const id10 = lens === '10' ? asset.id : partner.id;
        this.v00 = mk(id00, false);  // carries the audio, drives the clock
        this.v10 = mk(id10, true);
        this.videos = [this.v00, this.v10];
        this.master = this.v00;
        this.mode = 'pair';
      } else {
        this.v00 = mk(asset.id, false);
        this.videos = [this.v00];
        this.master = this.v00;
        this.mode = 'single'; // decided as sbs / one-lens once dimensions are known
      }
      const m = this.master;
      m.addEventListener('loadedmetadata', () => {
        if (this.mode === 'single') {
          this.mode = m.videoWidth >= 1.9 * m.videoHeight ? 'sbs' : 'onelens';
          if (this.mode === 'onelens') this.showBadge('Only one lens of this clip is in Immich, so half the sphere is black. Upload its ' + (this.info.lens === '00' ? '_10_' : '_00_') + ' file to see all of it.');
        }
        this.updateTime();
      });
      m.addEventListener('canplay', () => { this.msg.hidden = true; });
      m.addEventListener('play', () => { this.playBtn.innerHTML = ICON.pause; this.videos.forEach((v) => v !== m && v.play().catch(() => {})); });
      m.addEventListener('pause', () => { this.playBtn.innerHTML = ICON.play; this.videos.forEach((v) => v !== m && v.pause()); });
      m.addEventListener('timeupdate', () => this.updateTime());
      m.addEventListener('seeking', () => this.videos.forEach((v) => { if (v !== m) v.currentTime = m.currentTime; }));
      m.addEventListener('ended', () => { m.currentTime = 0; m.pause(); });
      m.addEventListener('volumechange', () => { this.muteBtn.innerHTML = m.muted ? ICON.mute : ICON.vol; });
      m.play().catch(() => { /* autoplay with sound blocked: user presses play */ });
    }

    setupGL() {
      const opts = { antialias: false, alpha: false };
      let gl = null;
      for (const kind of ['webgl2', 'webgl', 'experimental-webgl']) {
        try { gl = this.canvas.getContext(kind, opts); } catch (e) { gl = null; }
        if (gl) break;
      }
      if (!gl) {
        // No GPU access (hardware acceleration off or GPU blocklisted): draw on the CPU instead.
        console.warn('[insv360] WebGL unavailable, using CPU renderer');
        this.showBadge('WebGL is turned off in this browser, so the 360 view is drawn at reduced quality. Turn on hardware acceleration in your browser settings for full quality.');
        setTimeout(() => { this.badge.hidden = true; }, 10000);
        return;
      }
      this.gl = gl;
      const p = gl.createProgram();
      gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VERT));
      gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FRAG));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) return this.fail(gl.getProgramInfoLog(p));
      gl.useProgram(p);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(p, 'aPos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      this.u = {};
      for (const n of ['uFront', 'uBack', 'uFrontRect', 'uBackRect', 'uRot', 'uTan', 'uHalfFov', 'uBlend', 'uHasBack'])
        this.u[n] = gl.getUniformLocation(p, n);
      this.tex = this.videos.map(() => {
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
        return t;
      });
    }

    setupInput() {
      const c = this.canvas;
      const pts = new Map();
      let pinch0 = 0, fov0 = 90;
      c.addEventListener('pointerdown', (e) => { c.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]); this.wake(); });
      c.addEventListener('pointermove', (e) => {
        this.wake();
        if (!pts.has(e.pointerId)) return;
        const [x0, y0] = pts.get(e.pointerId);
        pts.set(e.pointerId, [e.clientX, e.clientY]);
        if (pts.size === 2) {
          const [a, b] = [...pts.values()];
          const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
          if (!pinch0) { pinch0 = d; fov0 = this.fov; }
          this.fov = Math.min(120, Math.max(25, fov0 * pinch0 / d));
          return;
        }
        const k = (this.fov / c.clientHeight) * Math.PI / 180;
        this.yaw -= (e.clientX - x0) * k;
        this.pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, this.pitch - (e.clientY - y0) * k));
      });
      const up = (e) => { pts.delete(e.pointerId); if (pts.size < 2) pinch0 = 0; };
      c.addEventListener('pointerup', up);
      c.addEventListener('pointercancel', up);
      c.addEventListener('wheel', (e) => { e.preventDefault(); this.fov = Math.min(120, Math.max(25, this.fov * Math.exp(e.deltaY * 0.001))); }, { passive: false });
      c.addEventListener('dblclick', () => this.toggleFull());
      // stop Immich's swipe/drag handlers from seeing our drags
      for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'touchstart', 'touchmove', 'mousedown', 'click'])
        this.root.addEventListener(ev, (e) => e.stopPropagation());

      this.root.querySelector('.insv360-bar').addEventListener('click', (e) => {
        const a = e.target.closest('[data-a]');
        if (!a) return;
        ({
          play: () => (this.master.paused ? this.master.play() : this.master.pause()),
          mute: () => (this.master.muted = !this.master.muted),
          center: () => { this.yaw = 0; this.pitch = 0; this.fov = 90; },
          settings: () => this.menu.classList.toggle('open'),
          full: () => this.toggleFull(),
        }[a.dataset.a] || (() => {}))();
      });
      this.seekEl.addEventListener('input', () => {
        const d = this.master.duration;
        if (isFinite(d)) this.master.currentTime = (this.seekEl.value / 1000) * d;
      });
      this.root.querySelector('.insv360-goggles button').addEventListener('click', () => this.destroy(true));
      this.onKey = (e) => {
        if (e.target && /input|textarea|select/i.test(e.target.tagName)) return;
        if (e.key === ' ' || e.key === 'k') { e.preventDefault(); e.stopImmediatePropagation(); this.master.paused ? this.master.play() : this.master.pause(); }
      };
      window.addEventListener('keydown', this.onKey, true);
      this.root.addEventListener('pointermove', () => this.wake());
      this.wake();
    }

    setupMenu() {
      const sync = () => {
        this.menu.querySelectorAll('[data-k]').forEach((el) => {
          const k = el.dataset.k;
          if (el.type === 'checkbox') el.checked = !!settings[k]; else el.value = settings[k];
        });
        this.menu.querySelectorAll('[data-v]').forEach((el) => (el.textContent = settings[el.dataset.v]));
      };
      this.menu.addEventListener('input', (e) => {
        const el = e.target, k = el.dataset.k;
        if (!k) return;
        const old = settings[k];
        settings[k] = el.type === 'checkbox' ? el.checked : el.type === 'range' ? Number(el.value) : el.value;
        saveSettings();
        sync();
        if (k === 'source' && old !== settings.source) {
          const t = this.master.currentTime, playing = !this.master.paused;
          const ids = this.mode === 'pair'
            ? [this.info.lens === '00' ? this.info.asset.id : this.info.partner.id, this.info.lens === '10' ? this.info.asset.id : this.info.partner.id]
            : [this.info.asset.id];
          this.videos.forEach((v, i) => { v.src = videoUrl(ids[i]); v.currentTime = t; });
          if (playing) this.master.play().catch(() => {});
        }
      });
      sync();
    }

    wake() {
      this.root.classList.remove('idle');
      clearTimeout(this.idleT);
      this.idleT = setTimeout(() => { if (!this.master.paused && !this.menu.classList.contains('open')) this.root.classList.add('idle'); }, 2500);
    }

    toggleFull() {
      const el = document.getElementById('immich-asset-viewer') || this.root;
      if (document.fullscreenElement) document.exitFullscreen(); else el.requestFullscreen && el.requestFullscreen();
    }

    showBadge(text) { this.badge.textContent = text; this.badge.hidden = false; }

    fail(text) {
      this.msg.hidden = false;
      this.msg.textContent = text + ' Use "Goggles view" for Immich\'s own player.';
    }

    updateTime() {
      const m = this.master;
      this.timeEl.textContent = `${fmt(m.currentTime)} / ${fmt(m.duration)}`;
      if (isFinite(m.duration) && document.activeElement !== this.seekEl) this.seekEl.value = (m.currentTime / m.duration) * 1000;
    }

    hideNative() {
      const scope = this.host.closest('#immich-asset-viewer') || document;
      scope.querySelectorAll('video').forEach((v) => {
        if (this.videos.includes(v)) return;
        if (!v.paused) v.pause();
        v.muted = true;
      });
    }

    // keep the second lens within a frame of the first
    syncPair() {
      if (this.mode !== 'pair') return;
      const m = this.master, s = this.v10;
      if (m.seeking || s.seeking || s.readyState < 2) return;
      const drift = s.currentTime - m.currentTime;
      if (Math.abs(drift) > 0.25) { s.currentTime = m.currentTime; s.playbackRate = m.playbackRate; return; }
      s.playbackRate = m.playbackRate * (Math.abs(drift) > 0.02 ? (drift > 0 ? 0.97 : 1.03) : 1);
      if (!m.paused && s.paused) s.play().catch(() => {});
    }

    loop() {
      if (this.dead) return;
      this.raf = requestAnimationFrame(this.loop);
      const gl = this.gl;
      this.syncPair();

      // which texture/half is front (scene lens) and back (holder lens)
      const full = [0, 0, 1, 1], left = [0, 0, 0.5, 1], right = [0.5, 0, 0.5, 1];
      let front, back, fr, br, hasBack = 1;
      if (this.mode === 'pair') { front = 1; back = 0; fr = full; br = full; }          // _10_ front, _00_ back
      else if (this.mode === 'sbs') { front = 0; back = 0; fr = right; br = left; }    // right half front
      else { front = 0; back = 0; fr = full; br = full; hasBack = 0; }
      if (settings.swap && hasBack) { [front, back] = [back, front]; [fr, br] = [br, fr]; }
      if (!gl) return this.cpuRender(front, back, fr, br, hasBack);

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.round(this.canvas.clientWidth * dpr), h = Math.round(this.canvas.clientHeight * dpr);
      if (!w || !h) return;
      if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
      gl.viewport(0, 0, w, h);

      // upload the current frame(s)
      this.videos.forEach((v, i) => {
        if (v.readyState >= 2) {
          gl.activeTexture(gl.TEXTURE0 + i);
          gl.bindTexture(gl.TEXTURE_2D, this.tex[i]);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
        }
      });

      gl.uniform1i(this.u.uFront, front);
      gl.uniform1i(this.u.uBack, back);
      gl.uniform4fv(this.u.uFrontRect, fr);
      gl.uniform4fv(this.u.uBackRect, br);
      gl.uniform1f(this.u.uHasBack, hasBack);
      gl.uniform1f(this.u.uHalfFov, (settings.lensFov / 2) * Math.PI / 180);
      gl.uniform1f(this.u.uBlend, Math.max(0.0001, (settings.blend / 2) * Math.PI / 180));
      const t = Math.tan((this.fov / 2) * Math.PI / 180);
      gl.uniform2f(this.u.uTan, t * (w / h), t);

      // rotation: yaw about +y, then pitch about +x (y points down, so pitch up is negative)
      const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw), cp = Math.cos(-this.pitch), sp = Math.sin(-this.pitch);
      // R = Ry(yaw) * Rx(pitch), column-major for WebGL
      const R = [
        cy, 0, -sy,
        sy * sp, cp, cy * sp,
        sy * cp, -sp, cy * cp,
      ];
      gl.uniformMatrix3fv(this.u.uRot, false, new Float32Array(R));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    rotation() {
      const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw), cp = Math.cos(-this.pitch), sp = Math.sin(-this.pitch);
      return [cy, 0, -sy, sy * sp, cp, cy * sp, sy * cp, -sp, cy * cp]; // column-major, same as the shader
    }

    // Fallback when the browser gives no WebGL: same projection, computed on the CPU at lower resolution.
    cpuRender(front, back, fr, br, hasBack) {
      const c = this.canvas;
      const ctx = this.ctx2d || (this.ctx2d = c.getContext('2d'));
      if (!ctx || !c.clientWidth || !c.clientHeight) return;
      const scale = Math.min(1, 800 / c.clientWidth);
      const w = Math.max(2, Math.round(c.clientWidth * scale)), h = Math.max(2, Math.round(c.clientHeight * scale));
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; this.out = ctx.createImageData(w, h); }
      ctx.imageSmoothingEnabled = true;

      // grab the current frame of each video into a small canvas (only when it changed)
      this.work = this.work || [];
      this.src = this.src || [];
      this.lastT = this.lastT || [];
      this.videos.forEach((v, i) => {
        if (v.readyState < 2 || (this.src[i] && this.lastT[i] === v.currentTime && v.paused)) return;
        const wide = v.videoWidth >= 1.9 * v.videoHeight;
        const sw = wide ? 2048 : 1024, sh = 1024;
        const wc = this.work[i] || (this.work[i] = document.createElement('canvas'));
        if (wc.width !== sw || wc.height !== sh) { wc.width = sw; wc.height = sh; }
        const x = wc.getContext('2d', { willReadFrequently: true });
        x.drawImage(v, 0, 0, sw, sh);
        this.src[i] = { w: sw, h: sh, d: new Uint32Array(x.getImageData(0, 0, sw, sh).data.buffer) };
        this.lastT[i] = v.currentTime;
      });
      const F = this.src[front], B = this.src[back];
      if (!F) return;

      // lookup table from output pixel to source pixels, rebuilt only when the view changes
      const key = [w, h, this.yaw, this.pitch, this.fov, settings.lensFov, settings.blend, front, back, fr, br, hasBack, F.w, B ? B.w : 0].join();
      if (key !== this.lutKey) {
        this.lutKey = key;
        const n = w * h;
        const iF = (this.iF = new Int32Array(n)), iB = (this.iB = new Int32Array(n)), wt = (this.wt = new Uint8Array(n));
        const M = this.rotation();
        const half = (settings.lensFov / 2) * Math.PI / 180;
        const bl = Math.max(0.0001, (settings.blend / 2) * Math.PI / 180);
        const t = Math.tan((this.fov / 2) * Math.PI / 180), tx = t * (w / h);
        const look = (dx, dy, dz, rect, S) => {
          const th = Math.acos(Math.max(-1, Math.min(1, dz)));
          if (th > half || !S) return [-1, th];
          const hh = Math.hypot(dx, dy) || 1;
          const u = (dx / hh) * (th / half) * 0.5 + 0.5, v = (dy / hh) * (th / half) * 0.5 + 0.5;
          const px = Math.min(S.w - 1, Math.max(0, ((rect[0] + u * rect[2]) * S.w) | 0));
          const py = Math.min(S.h - 1, Math.max(0, ((rect[1] + v * rect[3]) * S.h) | 0));
          return [py * S.w + px, th];
        };
        let k = 0;
        for (let j = 0; j < h; j++) {
          const vy = -(1 - (2 * (j + 0.5)) / h) * t;
          for (let i = 0; i < w; i++, k++) {
            const vx = ((2 * (i + 0.5)) / w - 1) * tx;
            let x = M[0] * vx + M[3] * vy + M[6], y = M[1] * vx + M[4] * vy + M[7], z = M[2] * vx + M[5] * vy + M[8];
            const l = Math.hypot(x, y, z); x /= l; y /= l; z /= l;
            const [a, tf] = look(x, y, z, fr, F);
            const [b, tb] = hasBack ? look(-x, y, -z, br, B) : [-1, 0];
            let wb = Math.min(1, Math.max(0, (tf - (Math.PI / 2 - bl)) / (2 * bl)));
            wb = wb * wb * (3 - 2 * wb);
            if (a < 0) wb = 1;
            if (b < 0) wb = 0;
            iF[k] = a; iB[k] = b; wt[k] = Math.round(wb * 255);
          }
        }
      }

      const out = new Uint32Array(this.out.data.buffer);
      const fd = F.d, bd = B ? B.d : null, iF = this.iF, iB = this.iB, wt = this.wt;
      for (let k = 0; k < out.length; k++) {
        const wb = wt[k];
        const a = iF[k] >= 0 ? fd[iF[k]] : 0xff000000;
        if (wb === 0) { out[k] = a | 0xff000000; continue; }
        const b = iB[k] >= 0 && bd ? bd[iB[k]] : 0xff000000;
        if (wb === 255) { out[k] = b | 0xff000000; continue; }
        const wa = 255 - wb;
        const r = (((a & 0xff) * wa + (b & 0xff) * wb) / 255) | 0;
        const g = ((((a >>> 8) & 0xff) * wa + ((b >>> 8) & 0xff) * wb) / 255) | 0;
        const bl = ((((a >>> 16) & 0xff) * wa + ((b >>> 16) & 0xff) * wb) / 255) | 0;
        out[k] = 0xff000000 | (bl << 16) | (g << 8) | r;
      }
      ctx.putImageData(this.out, 0, 0);
    }

    destroy(showGoggles) {
      if (this.dead) return;
      this.dead = true;
      cancelAnimationFrame(this.raf);
      clearInterval(this.suppressNative);
      clearTimeout(this.idleT);
      window.removeEventListener('keydown', this.onKey, true);
      this.videos.forEach((v) => { v.pause(); v.removeAttribute('src'); v.load(); });
      this.root.remove();
      if (showGoggles) skipOnce.add(this.info.asset.id);
    }
  }

  // ------------------------------------------------------------ wiring --
  let current = null;
  let pending = null;
  const skipOnce = new Set(); // assets the user switched to "goggles" for

  async function check() {
    const m = location.pathname.match(ASSET_RE);
    const id = m && m[1];
    if (current && (current.info.asset.id !== id || !document.contains(current.root))) {
      current.destroy();
      current = null;
    }
    if (!id) { skipOnce.clear(); return; }
    if (current || pending === id || skipOnce.has(id)) return;
    const viewer = document.getElementById('immich-asset-viewer');
    if (!viewer) return;
    pending = id;
    try {
      const info = await lookup(id);
      const still = location.pathname.match(ASSET_RE);
      if (!info || !still || still[1] !== id || current) return;
      const host = viewer.querySelector('[data-testid="viewer-content"]') || viewer;
      current = new Player(host, info);
    } catch (e) {
      console.warn('[insv360]', e);
    } finally {
      pending = null;
    }
  }

  for (const fn of ['pushState', 'replaceState']) {
    const orig = history[fn];
    history[fn] = function () { const r = orig.apply(this, arguments); setTimeout(check, 0); return r; };
  }
  window.addEventListener('popstate', () => setTimeout(check, 0));
  new MutationObserver(() => { if (!pending) check(); }).observe(document.body, { childList: true, subtree: true });
  check();
})();
