'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const canvas = $('gl');
  const menu = $('menu'), errEl = $('err');

  const gl = canvas.getContext('webgl', { antialias: false, alpha: false }) ||
             canvas.getContext('experimental-webgl');
  if (!gl) {
    errEl.textContent = 'WebGL недоступний у цьому браузері. Спробуйте Chrome, Edge або Firefox.';
    $('play').disabled = true;
    return;
  }

  // ---------- Шейдери ----------
  function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }
  function makeProgram(vs, fs, attribs) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
    attribs.forEach((a, i) => gl.bindAttribLocation(p, i, a));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }

  const progMain = makeProgram(`
    attribute vec3 aPos; attribute vec2 aUV; attribute float aShade;
    uniform mat4 uVP; uniform vec3 uOff; uniform vec3 uCam;
    varying vec2 vUV; varying float vShade; varying float vDist;
    void main() {
      vec3 wp = aPos + uOff;
      gl_Position = uVP * vec4(wp, 1.0);
      vUV = aUV; vShade = aShade; vDist = length(wp - uCam);
    }`, `
    precision mediump float;
    uniform sampler2D uTex; uniform float uLight; uniform vec3 uFog;
    uniform float uFogNear; uniform float uFogFar; uniform float uCut;
    varying vec2 vUV; varying float vShade; varying float vDist;
    void main() {
      vec4 c = texture2D(uTex, vUV);
      if (c.a < uCut) discard;
      vec3 col = c.rgb * vShade * uLight;
      float f = clamp((vDist - uFogNear) / (uFogFar - uFogNear), 0.0, 1.0);
      gl_FragColor = vec4(mix(col, uFog, f), c.a);
    }`, ['aPos', 'aUV', 'aShade']);

  const progLine = makeProgram(`
    attribute vec3 aPos; uniform mat4 uVP; uniform vec3 uOff;
    void main() { gl_Position = uVP * vec4(aPos + uOff, 1.0); }`, `
    precision mediump float;
    void main() { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); }`, ['aPos']);

  const U = {};
  ['uVP', 'uOff', 'uCam', 'uTex', 'uLight', 'uFog', 'uFogNear', 'uFogFar', 'uCut'].forEach(n => U[n] = gl.getUniformLocation(progMain, n));
  const UL = { uVP: gl.getUniformLocation(progLine, 'uVP'), uOff: gl.getUniformLocation(progLine, 'uOff') };

  // ---------- Текстура ----------
  const atlas = makeAtlas();
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  // Рамка виділеного блока
  const lineBuf = gl.createBuffer();
  (function () {
    const a = -0.003, b = 1.003;
    const p = [[a, a, a], [b, a, a], [b, a, b], [a, a, b], [a, b, a], [b, b, a], [b, b, b], [a, b, b]];
    const e = [0, 1, 1, 2, 2, 3, 3, 0, 4, 5, 5, 6, 6, 7, 7, 4, 0, 4, 1, 5, 2, 6, 3, 7];
    const d = [];
    e.forEach(i => d.push(p[i][0], p[i][1], p[i][2]));
    gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(d), gl.STATIC_DRAW);
  })();

  // ---------- Стан гри ----------
  let world = null;
  let paused = true;
  let touchMode = false;
  let renderDist = 6;
  let saveKey = '';
  let timeAngle = 1.2;
  let target = null;
  let sel = 0;
  const hotbar = [1, 2, 3, 8, 7, 5, 4, 6, 9];
  const player = { x: 0.5, y: 40, z: 0.5, vx: 0, vy: 0, vz: 0, yaw: 0, pitch: 0, onGround: false, fly: false };
  const keys = {};
  const mouse = { left: false, right: false };
  let actionCD = 0;
  let lastSpace = 0;
  let queue = [], lastCX = 1e9, lastCZ = 1e9, queueDirty = true;
  const touchState = { move: null, look: null };

  // ---------- Допоміжне ----------
  function remesh(c) {
    const m = world.buildMesh(c);
    upload(c, 'opq', m.opaque);
    upload(c, 'wat', m.water);
    c.dirty = false;
  }
  function upload(chunk, field, arr) {
    const old = chunk[field];
    if (arr.length === 0) {
      if (old) { gl.deleteBuffer(old.vbo); chunk[field] = null; }
      return;
    }
    const vbo = old ? old.vbo : gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(arr), gl.STATIC_DRAW);
    chunk[field] = { vbo, count: arr.length / 6 };
  }
  function freeChunk(c) {
    if (c.opq) gl.deleteBuffer(c.opq.vbo);
    if (c.wat) gl.deleteBuffer(c.wat.vbo);
    c.opq = c.wat = null;
  }
  function disposeWorld() {
    if (!world) return;
    for (const c of world.chunks.values()) freeChunk(c);
    world = null;
    queue = []; lastCX = lastCZ = 1e9;
  }
  function genChunk(cx, cz) {
    const c = world.generate(cx, cz);
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const n = world.getChunk(cx + dx, cz + dz);
      if (n) n.dirty = true;
    }
    return c;
  }
  function neighborsLoaded(c) {
    return world.getChunk(c.cx + 1, c.cz) && world.getChunk(c.cx - 1, c.cz) &&
           world.getChunk(c.cx, c.cz + 1) && world.getChunk(c.cx, c.cz - 1);
  }

  // ---------- Збереження ----------
  let lastSave = 0, savedDirty = false;
  function save() {
    if (!world) return;
    try {
      localStorage.setItem(saveKey, JSON.stringify({
        edits: world.edits,
        player: { x: player.x, y: player.y, z: player.z, yaw: player.yaw, pitch: player.pitch, fly: player.fly }
      }));
    } catch (e) { /* пам'ять заповнена — ігноруємо */ }
  }
  function loadSave() {
    try { return JSON.parse(localStorage.getItem(saveKey)); } catch (e) { return null; }
  }

  // ---------- Створення світу ----------
  function createWorld(seedStr) {
    disposeWorld();
    saveKey = 'blockworld:' + seedStr;
    world = new World(seedStr);
    const sv = loadSave();
    player.vx = player.vy = player.vz = 0;
    player.pitch = 0; player.yaw = 0; player.fly = false;
    if (sv && sv.edits) world.edits = sv.edits;
    if (sv && sv.player) {
      Object.assign(player, sv.player);
    } else {
      let found = false;
      for (let i = 0; i < 400 && !found; i++) {
        const x = i * 4, h = world.heightAt(x, 0);
        if (h > SEA + 1) { player.x = x + 0.5; player.z = 0.5; player.y = h + 1.01; found = true; }
      }
      if (!found) { player.x = 0.5; player.z = 0.5; player.y = SEA + 10; }
    }
    // Одразу створюємо ділянку навколо гравця, щоб він не провалився
    const pcx = Math.floor(player.x) >> 4, pcz = Math.floor(player.z) >> 4;
    for (let dz = -3; dz <= 3; dz++) for (let dx = -3; dx <= 3; dx++) genChunk(pcx + dx, pcz + dz);
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        const c = world.getChunk(pcx + dx, pcz + dz);
        if (c && neighborsLoaded(c)) remesh(c);
      }
    }
    queueDirty = true;
  }

  // ---------- Фізика ----------
  function solidAt(x, y, z) {
    if (y < 0) return true;
    if (y >= CH) return false;
    const c = world.getChunk(x >> 4, z >> 4);
    if (!c) return true;
    const id = c.blocks[(x & 15) + (z & 15) * CS + y * CS * CS];
    return id !== 0 && id !== B.WATER;
  }
  function collides(px, py, pz) {
    const r = 0.3, h = 1.8;
    const x0 = Math.floor(px - r), x1 = Math.floor(px + r - 1e-4);
    const y0 = Math.floor(py), y1 = Math.floor(py + h - 1e-4);
    const z0 = Math.floor(pz - r), z1 = Math.floor(pz + r - 1e-4);
    for (let y = y0; y <= y1; y++)
      for (let z = z0; z <= z1; z++)
        for (let x = x0; x <= x1; x++)
          if (solidAt(x, y, z)) return true;
    return false;
  }
  function stepAxis(axis, d) {
    if (d === 0) return;
    const k = axis === 0 ? 'x' : (axis === 1 ? 'y' : 'z');
    player[k] += d;
    if (collides(player.x, player.y, player.z)) {
      player[k] -= d;
      if (axis === 1) {
        if (d < 0) player.onGround = true;
        player.vy = 0;
      } else {
        player['v' + k] = 0;
      }
    }
  }
  function movePlayer(dt) {
    const dx = player.vx * dt, dy = player.vy * dt, dz = player.vz * dt;
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) / 0.1));
    player.onGround = false;
    for (let i = 0; i < n; i++) {
      stepAxis(0, dx / n);
      stepAxis(2, dz / n);
      stepAxis(1, dy / n);
    }
  }

  // ---------- Промінь (вибір блока) ----------
  function raycast(o, d, maxDist) {
    let x = Math.floor(o[0]), y = Math.floor(o[1]), z = Math.floor(o[2]);
    const sx = d[0] > 0 ? 1 : -1, sy = d[1] > 0 ? 1 : -1, sz = d[2] > 0 ? 1 : -1;
    const tdx = d[0] !== 0 ? Math.abs(1 / d[0]) : Infinity;
    const tdy = d[1] !== 0 ? Math.abs(1 / d[1]) : Infinity;
    const tdz = d[2] !== 0 ? Math.abs(1 / d[2]) : Infinity;
    let tx = d[0] === 0 ? Infinity : (d[0] > 0 ? (x + 1 - o[0]) : (o[0] - x)) * tdx;
    let ty = d[1] === 0 ? Infinity : (d[1] > 0 ? (y + 1 - o[1]) : (o[1] - y)) * tdy;
    let tz = d[2] === 0 ? Infinity : (d[2] > 0 ? (z + 1 - o[2]) : (o[2] - z)) * tdz;
    let nx = 0, ny = 0, nz = 0, t = 0;
    for (let i = 0; i < 100; i++) {
      const id = world.getBlock(x, y, z);
      if (id !== 0 && id !== B.WATER) return { x, y, z, nx, ny, nz };
      if (tx < ty && tx < tz) { t = tx; tx += tdx; x += sx; nx = -sx; ny = 0; nz = 0; }
      else if (ty < tz) { t = ty; ty += tdy; y += sy; nx = 0; ny = -sy; nz = 0; }
      else { t = tz; tz += tdz; z += sz; nx = 0; ny = 0; nz = -sz; }
      if (t > maxDist) break;
    }
    return null;
  }

  function lookDir() {
    const cp = Math.cos(player.pitch);
    return [-Math.sin(player.yaw) * cp, Math.sin(player.pitch), -Math.cos(player.yaw) * cp];
  }

  // ---------- Дії ----------
  function doBreak() {
    if (!target || target.y === 0) return;
    const list = world.setBlock(target.x, target.y, target.z, 0);
    list.forEach(remesh);
    savedDirty = true;
  }
  function doPlace() {
    if (!target) return;
    const px = target.x + target.nx, py = target.y + target.ny, pz = target.z + target.nz;
    if (py < 0 || py >= CH) return;
    const cur = world.getBlock(px, py, pz);
    if (cur !== 0 && cur !== B.WATER) return;
    if (px + 1 > player.x - 0.3 && px < player.x + 0.3 &&
        py + 1 > player.y && py < player.y + 1.8 &&
        pz + 1 > player.z - 0.3 && pz < player.z + 0.3) return;
    const list = world.setBlock(px, py, pz, hotbar[sel]);
    list.forEach(remesh);
    savedDirty = true;
  }
  function doPick() {
    if (!target) return;
    const id = world.getBlock(target.x, target.y, target.z);
    if (id === 0) return;
    const i = hotbar.indexOf(id);
    if (i >= 0) select(i); else { hotbar[sel] = id; buildHotbar(); select(sel); }
  }

  // ---------- Панель блоків ----------
  const hotbarEl = $('hotbar'), nameEl = $('blockname');
  let nameTimer = 0;
  function buildHotbar() {
    hotbarEl.innerHTML = '';
    hotbar.forEach((id, i) => {
      const d = document.createElement('div');
      d.className = 'slot' + (i === sel ? ' sel' : '');
      const cv = document.createElement('canvas');
      cv.width = cv.height = 32;
      const g = cv.getContext('2d');
      g.imageSmoothingEnabled = false;
      const tile = BLOCK_TILES[id][2];
      g.drawImage(atlas, (tile % ATLAS_COLS) * TILE, Math.floor(tile / ATLAS_COLS) * TILE, TILE, TILE, 0, 0, 32, 32);
      d.appendChild(cv);
      const n = document.createElement('span');
      n.textContent = i + 1;
      d.appendChild(n);
      d.addEventListener('pointerdown', (e) => { e.preventDefault(); select(i); });
      hotbarEl.appendChild(d);
    });
  }
  function select(i) {
    sel = (i + hotbar.length) % hotbar.length;
    [...hotbarEl.children].forEach((el, k) => el.classList.toggle('sel', k === sel));
    nameEl.textContent = BLOCK_NAMES[hotbar[sel]];
    nameEl.style.opacity = 1;
    clearTimeout(nameTimer);
    nameTimer = setTimeout(() => { nameEl.style.opacity = 0; }, 1400);
  }
  buildHotbar();

  // ---------- Керування: клавіатура і миша ----------
  document.addEventListener('keydown', (e) => {
    if (e.target && e.target.tagName === 'INPUT') return;
    if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) e.preventDefault();
    if (e.repeat) return;
    keys[e.code] = true;
    if (paused || !world) return;
    if (e.code === 'Space') {
      const now = performance.now();
      if (now - lastSpace < 300) player.fly = !player.fly;
      lastSpace = now;
    } else if (e.code === 'KeyF') {
      player.fly = !player.fly;
    } else if (e.code === 'F3') {
      e.preventDefault();
      hudEl.style.display = hudEl.style.display === 'none' ? '' : 'none';
    } else if (/^Digit[1-9]$/.test(e.code)) {
      select(+e.code.slice(5) - 1);
    }
  });
  document.addEventListener('keyup', (e) => { keys[e.code] = false; });
  window.addEventListener('blur', () => { for (const k in keys) keys[k] = false; mouse.left = mouse.right = false; });

  document.addEventListener('mousemove', (e) => {
    if (paused || document.pointerLockElement !== canvas) return;
    player.yaw -= e.movementX * 0.0025;
    player.pitch = clamp(player.pitch - e.movementY * 0.0025, -1.55, 1.55);
  });
  document.addEventListener('mousedown', (e) => {
    if (paused || document.pointerLockElement !== canvas) return;
    e.preventDefault();
    actionCD = 0;
    if (e.button === 0) mouse.left = true;
    else if (e.button === 2) mouse.right = true;
    else if (e.button === 1) doPick();
  });
  document.addEventListener('mouseup', (e) => {
    if (e.button === 0) mouse.left = false;
    if (e.button === 2) mouse.right = false;
  });
  document.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('wheel', (e) => {
    if (paused) return;
    select(sel + (e.deltaY > 0 ? 1 : -1));
  }, { passive: true });

  document.addEventListener('pointerlockchange', () => {
    if (touchMode) return;
    if (document.pointerLockElement !== canvas && world) {
      paused = true;
      mouse.left = mouse.right = false;
      $('play').textContent = 'Продовжити';
      menu.style.display = 'flex';
      save();
    }
  });

  // ---------- Керування: дотик ----------
  const stickEl = $('stick');
  function bindBtn(id, down, up) {
    const el = $(id);
    el.addEventListener('pointerdown', (e) => { e.preventDefault(); down(); });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => el.addEventListener(ev, (e) => { e.preventDefault(); if (up) up(); }));
  }
  bindBtn('btnJump', () => { keys.Space = true; }, () => { keys.Space = false; });
  bindBtn('btnBreak', () => { mouse.left = true; actionCD = 0; }, () => { mouse.left = false; });
  bindBtn('btnPlace', () => { mouse.right = true; actionCD = 0; }, () => { mouse.right = false; });
  bindBtn('btnFly', () => { player.fly = !player.fly; });

  document.addEventListener('touchstart', (e) => {
    if (!touchMode) { touchMode = true; document.body.classList.add('touch'); }
    if (paused) return;
    for (const t of e.changedTouches) {
      if (t.target.closest && t.target.closest('.tbtn, #hotbar, #menu')) continue;
      if (t.clientX < innerWidth * 0.4 && !touchState.move) {
        touchState.move = { id: t.identifier, x: t.clientX, y: t.clientY, dx: 0, dy: 0 };
        stickEl.style.display = 'block';
        stickEl.style.left = t.clientX + 'px';
        stickEl.style.top = t.clientY + 'px';
        stickEl.style.setProperty('--kx', '0px'); stickEl.style.setProperty('--ky', '0px');
      } else if (t.clientX >= innerWidth * 0.4 && !touchState.look) {
        touchState.look = { id: t.identifier, x: t.clientX, y: t.clientY };
      }
    }
    e.preventDefault();
  }, { passive: false });
  document.addEventListener('touchmove', (e) => {
    for (const t of e.changedTouches) {
      const m = touchState.move, l = touchState.look;
      if (m && t.identifier === m.id) {
        m.dx = t.clientX - m.x; m.dy = t.clientY - m.y;
        const len = Math.hypot(m.dx, m.dy), k = len > 45 ? 45 / len : 1;
        stickEl.style.setProperty('--kx', m.dx * k + 'px');
        stickEl.style.setProperty('--ky', m.dy * k + 'px');
      } else if (l && t.identifier === l.id) {
        player.yaw -= (t.clientX - l.x) * 0.006;
        player.pitch = clamp(player.pitch - (t.clientY - l.y) * 0.006, -1.55, 1.55);
        l.x = t.clientX; l.y = t.clientY;
      }
    }
    if (!paused) e.preventDefault();
  }, { passive: false });
  function touchEnd(e) {
    for (const t of e.changedTouches) {
      if (touchState.move && t.identifier === touchState.move.id) { touchState.move = null; stickEl.style.display = 'none'; }
      if (touchState.look && t.identifier === touchState.look.id) touchState.look = null;
    }
  }
  document.addEventListener('touchend', touchEnd);
  document.addEventListener('touchcancel', touchEnd);

  // ---------- Меню ----------
  $('rd').value = '6';
  $('play').addEventListener('click', () => {
    errEl.textContent = '';
    try {
      const seed = ($('seed').value || 'blockworld').trim() || 'blockworld';
      renderDist = +$('rd').value;
      queueDirty = true;
      if (!world || world.seedStr !== seed) createWorld(seed);
      menu.style.display = 'none';
      paused = false;
      if (!touchMode && canvas.requestPointerLock) canvas.requestPointerLock();
    } catch (err) {
      errEl.textContent = 'Помилка: ' + err.message;
      console.error(err);
    }
  });
  $('reset').addEventListener('click', () => {
    const seed = ($('seed').value || 'blockworld').trim() || 'blockworld';
    if (!confirm('Видалити збережений світ "' + seed + '"?')) return;
    try { localStorage.removeItem('blockworld:' + seed); } catch (e) {}
    if (world && world.seedStr === seed) disposeWorld();
    $('play').textContent = 'Грати';
    errEl.textContent = 'Збереження видалено.';
  });

  // ---------- Оновлення ----------
  function update(dt) {
    timeAngle += dt * Math.PI * 2 / 480;

    // Якщо опинились в блоці — піднімаємось
    let guard = 0;
    while (collides(player.x, player.y, player.z) && guard++ < 300) player.y += 0.1;

    let f = 0, s = 0;
    if (keys.KeyW || keys.ArrowUp) f += 1;
    if (keys.KeyS || keys.ArrowDown) f -= 1;
    if (keys.KeyD || keys.ArrowRight) s += 1;
    if (keys.KeyA || keys.ArrowLeft) s -= 1;
    let sprint = keys.ShiftLeft || keys.ShiftRight;
    if (touchState.move) {
      f += clamp(-touchState.move.dy / 45, -1, 1);
      s += clamp(touchState.move.dx / 45, -1, 1);
      if (-touchState.move.dy > 80) sprint = true;
    }
    const len = Math.hypot(f, s);
    if (len > 1) { f /= len; s /= len; }

    const bodyId = world.getBlock(Math.floor(player.x), Math.floor(player.y + 0.5), Math.floor(player.z));
    const headId = world.getBlock(Math.floor(player.x), Math.floor(player.y + 1.6), Math.floor(player.z));
    const inWater = bodyId === B.WATER && !player.fly;

    const speed = player.fly ? 12 : (inWater ? 2.6 : (sprint ? 6.2 : 4.3));
    const sinY = Math.sin(player.yaw), cosY = Math.cos(player.yaw);
    const tx = (-sinY * f + cosY * s) * speed;
    const tz = (-cosY * f - sinY * s) * speed;
    const k = Math.min(1, dt * ((player.onGround || player.fly || inWater) ? 12 : 3.5));
    player.vx += (tx - player.vx) * k;
    player.vz += (tz - player.vz) * k;

    if (player.fly) {
      const down = keys.ShiftLeft || keys.ShiftRight;
      const target = ((keys.Space ? 1 : 0) - (down ? 1 : 0)) * 10;
      player.vy += (target - player.vy) * Math.min(1, dt * 8);
    } else if (inWater) {
      player.vy = clamp(player.vy + (keys.Space ? 20 : -6) * dt, -3, 3.5);
      if (keys.Space && headId !== B.WATER) player.vy = Math.max(player.vy, 7);
    } else {
      player.vy = Math.max(player.vy - 28 * dt, -55);
      if (keys.Space && player.onGround) player.vy = 9;
    }

    movePlayer(dt);
    if (player.fly && player.onGround && !keys.Space) { /* стоїмо на землі в польоті — ок */ }
    if (player.y < -30) { player.y = CH + 5; player.vy = 0; }

    // Що під прицілом
    const eye = [player.x, player.y + 1.62, player.z];
    target = raycast(eye, lookDir(), 6);

    actionCD -= dt;
    if (actionCD <= 0) {
      if (mouse.left) { doBreak(); actionCD = 0.2; }
      else if (mouse.right) { doPlace(); actionCD = 0.22; }
    }

    streamChunks();

    if (performance.now() - lastSave > 5000) {
      lastSave = performance.now();
      if (savedDirty) { save(); savedDirty = false; }
    }
  }

  function streamChunks() {
    const pcx = Math.floor(player.x) >> 4, pcz = Math.floor(player.z) >> 4;
    const R = renderDist + 1;
    if (pcx !== lastCX || pcz !== lastCZ || queueDirty) {
      lastCX = pcx; lastCZ = pcz; queueDirty = false;
      queue = [];
      for (let dz = -R; dz <= R; dz++) {
        for (let dx = -R; dx <= R; dx++) {
          const d = dx * dx + dz * dz;
          if (d <= R * R + R && !world.getChunk(pcx + dx, pcz + dz)) queue.push({ cx: pcx + dx, cz: pcz + dz, d });
        }
      }
      queue.sort((a, b) => a.d - b.d);
      // Вивантажуємо далекі чанки
      for (const [key, c] of world.chunks) {
        const dx = c.cx - pcx, dz = c.cz - pcz;
        if (dx * dx + dz * dz > (R + 2) * (R + 2)) { freeChunk(c); world.chunks.delete(key); }
      }
    }

    const t0 = performance.now();
    while (queue.length && performance.now() - t0 < 5) {
      const q = queue.shift();
      if (!world.getChunk(q.cx, q.cz)) genChunk(q.cx, q.cz);
    }

    // Будуємо меші: найближчі першими
    let best = null;
    const t1 = performance.now();
    let guard = 0;
    while (guard++ < 6 && performance.now() - t1 < 6) {
      best = null; let bd = Infinity;
      for (const c of world.chunks.values()) {
        if (!c.dirty) continue;
        const dx = c.cx - pcx, dz = c.cz - pcz, d = dx * dx + dz * dz;
        if (d > renderDist * renderDist + renderDist || d >= bd || !neighborsLoaded(c)) continue;
        best = c; bd = d;
      }
      if (!best) break;
      remesh(best);
    }
  }

  // ---------- Малювання ----------
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.floor(innerWidth * dpr), h = Math.floor(innerHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
  }
  function extractPlanes(m) {
    const row = (i) => [m[i], m[4 + i], m[8 + i], m[12 + i]];
    const r0 = row(0), r1 = row(1), r2 = row(2), r3 = row(3);
    const out = [];
    for (const [sg, r] of [[1, r0], [-1, r0], [1, r1], [-1, r1], [1, r2], [-1, r2]]) {
      const a = r3[0] + sg * r[0], b = r3[1] + sg * r[1], c = r3[2] + sg * r[2], d = r3[3] + sg * r[3];
      const l = Math.hypot(a, b, c);
      out.push([a / l, b / l, c / l, d / l]);
    }
    return out;
  }
  function visible(planes, x, y, z, r) {
    for (const p of planes) if (p[0] * x + p[1] * y + p[2] * z + p[3] < -r) return false;
    return true;
  }
  function bindMesh(m) {
    gl.bindBuffer(gl.ARRAY_BUFFER, m.vbo);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, 12);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 24, 20);
  }

  const hudEl = $('hud'), underEl = $('underwater');
  let fps = 0, fpsAcc = 0, fpsN = 0, hudT = 0;

  function render() {
    resize();
    const sunH = Math.sin(timeAngle);
    const k = clamp(sunH * 2 + 0.5, 0, 1);
    const light = 0.22 + 0.78 * k;
    const sky = [0.02 + (0.55 - 0.02) * k, 0.03 + (0.75 - 0.03) * k, 0.08 + (0.98 - 0.08) * k];

    const eye = [player.x, player.y + 1.62, player.z];
    const fwd = lookDir();
    const aspect = canvas.width / canvas.height;
    const proj = Mat.perspective(70 * Math.PI / 180, aspect, 0.1, 500);
    const view = Mat.lookAt(eye, [eye[0] + fwd[0], eye[1] + fwd[1], eye[2] + fwd[2]], [0, 1, 0]);
    const vp = Mat.mul(proj, view);
    const planes = extractPlanes(vp);

    const under = world.getBlock(Math.floor(eye[0]), Math.floor(eye[1]), Math.floor(eye[2])) === B.WATER;
    underEl.style.display = under ? 'block' : 'none';
    let fog = sky, fNear, fFar;
    const far = Math.max(40, renderDist * CS - 10);
    if (under) { fog = [0.1 * light + 0.02, 0.25 * light + 0.03, 0.5 * light + 0.05]; fNear = 0.5; fFar = 22; }
    else { fNear = far * 0.55; fFar = far; }

    gl.clearColor(fog[0], fog[1], fog[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.disable(gl.BLEND);
    gl.depthMask(true);

    gl.useProgram(progMain);
    gl.enableVertexAttribArray(0); gl.enableVertexAttribArray(1); gl.enableVertexAttribArray(2);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(U.uTex, 0);
    gl.uniformMatrix4fv(U.uVP, false, vp);
    gl.uniform3fv(U.uCam, eye);
    gl.uniform1f(U.uLight, light);
    gl.uniform3fv(U.uFog, fog);
    gl.uniform1f(U.uFogNear, fNear);
    gl.uniform1f(U.uFogFar, fFar);
    gl.uniform1f(U.uCut, 0.5);

    const vis = [];
    for (const c of world.chunks.values()) {
      if (!c.opq && !c.wat) continue;
      const cx = c.cx * CS + CS / 2, cz = c.cz * CS + CS / 2;
      if (!visible(planes, cx, CH / 2, cz, 36)) continue;
      vis.push(c);
      if (c.opq) {
        gl.uniform3f(U.uOff, c.cx * CS, 0, c.cz * CS);
        bindMesh(c.opq);
        gl.drawArrays(gl.TRIANGLES, 0, c.opq.count);
      }
    }

    // Рамка навколо блока
    if (target && !paused) {
      gl.useProgram(progLine);
      gl.disableVertexAttribArray(1); gl.disableVertexAttribArray(2);
      gl.uniformMatrix4fv(UL.uVP, false, vp);
      gl.uniform3f(UL.uOff, target.x, target.y, target.z);
      gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
      gl.drawArrays(gl.LINES, 0, 24);
      gl.useProgram(progMain);
      gl.enableVertexAttribArray(1); gl.enableVertexAttribArray(2);
    }

    // Вода (від дальніх до ближніх)
    const pcx = player.x / CS, pcz = player.z / CS;
    vis.sort((a, b) => ((b.cx + 0.5 - pcx) ** 2 + (b.cz + 0.5 - pcz) ** 2) - ((a.cx + 0.5 - pcx) ** 2 + (a.cz + 0.5 - pcz) ** 2));
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.uniform1f(U.uCut, 0.0);
    for (const c of vis) {
      if (!c.wat) continue;
      gl.uniform3f(U.uOff, c.cx * CS, 0, c.cz * CS);
      bindMesh(c.wat);
      gl.drawArrays(gl.TRIANGLES, 0, c.wat.count);
    }
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

  // ---------- Головний цикл ----------
  let last = performance.now() / 1000;
  function frame(t) {
    requestAnimationFrame(frame);
    const now = t / 1000;
    const dt = Math.min(0.05, Math.max(0.0001, now - last));
    last = now;
    if (!world) {
      gl.clearColor(0.1, 0.15, 0.25, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    if (!paused) update(dt);
    render();

    fpsAcc += dt; fpsN++;
    hudT += dt;
    if (hudT > 0.3) {
      fps = Math.round(fpsN / fpsAcc); fpsAcc = 0; fpsN = 0; hudT = 0;
      hudEl.textContent = 'FPS: ' + fps + '\nXYZ: ' + player.x.toFixed(1) + ' ' + player.y.toFixed(1) + ' ' + player.z.toFixed(1) +
        '\nЧанків: ' + world.chunks.size + (player.fly ? '\nПОЛІТ' : '') +
        (target ? '\nБлок: ' + BLOCK_NAMES[world.getBlock(target.x, target.y, target.z)] : '');
    }
  }
  requestAnimationFrame(frame);

  window.addEventListener('beforeunload', save);
  document.addEventListener('visibilitychange', () => { if (document.hidden) save(); });
  select(0);

  // Для налагодження
  window.__bw = { player, get world() { return world; } };
})();
