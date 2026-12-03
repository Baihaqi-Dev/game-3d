/* multiplayer.js v4 — Supabase Realtime
 * Tanpa server Node.js. WebSocket sudah disediakan Supabase.
 */
(function () {
  'use strict';

  const SUPABASE_URL = window.SUPABASE_URL || '';
  const SUPABASE_KEY = window.SUPABASE_KEY || '';
  const SEND_HZ = 10;   // 10x/detik (hemat kuota Supabase free tier)
  const INTERP_MS = 200;

  let client = null;
  let channel = null;
  let myId = 'p_' + Math.random().toString(36).substr(2, 9);
  let myName = 'Pemain';
  let myColor = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0');
  let roomCode = null;
  let isHost = false;
  let connected = false;

  const remotes = new Map();
  const localPos = { x: 0, y: 0, z: 0, ry: 0 };
  let manualSetAt = 0;

  // ─── AUTO-HOOK KAMERA ───
  function installAutoHook() {
    if (!window.THREE || !THREE.WebGLRenderer) return false;
    const proto = THREE.WebGLRenderer.prototype;
    if (proto.__mpPatched) return true;
    proto.__mpPatched = true;
    const orig = proto.render;
    proto.render = function (scene, camera) {
      try {
        if (performance.now() - manualSetAt > 200 && camera && camera.position) {
          localPos.x = camera.position.x;
          localPos.y = camera.position.y;
          localPos.z = camera.position.z;
          localPos.ry = camera.rotation.y;
        }
        if (scene && !window.MP_SCENE) window.MP_SCENE = scene;
      } catch (_) {}
      return orig.apply(this, arguments);
    };
    return true;
  }

  function getScene() {
    if (window.MP_SCENE) return window.MP_SCENE;
    if (window.scene && window.scene.isScene) return window.scene;
    return null;
  }

  // ─── AVATAR 3D ───
  function makeAvatar(name, colorHex) {
    if (!window.THREE) return null;
    const g = new THREE.Group();
    const col = new THREE.Color(colorHex);
    const bodyGeo = window.THREE.CapsuleGeometry ? new THREE.CapsuleGeometry(0.35, 1.0, 4, 8) : new THREE.CylinderGeometry(0.35, 0.35, 1.4, 8);
    const body = new THREE.Mesh(bodyGeo, new THREE.MeshStandardMaterial({ color: col.getHex(), roughness: 0.6, metalness: 0.1 }));
    body.position.y = 0.9; body.castShadow = true; g.add(body);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.22, 10, 8), new THREE.MeshStandardMaterial({ color: 0xfde68a, roughness: 0.7 }));
    head.position.y = 1.75; head.castShadow = true; g.add(head);
    const canvas = document.createElement('canvas'); canvas.width = 256; canvas.height = 64;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'rgba(0,0,0,0.65)'; ctx.fillRect(0, 0, 256, 64);
    ctx.strokeStyle = colorHex; ctx.lineWidth = 4; ctx.strokeRect(2, 2, 252, 60);
    ctx.font = 'bold 30px sans-serif'; ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(String(name).substring(0, 14), 128, 34);
    const tex = new THREE.CanvasTexture(canvas); tex.minFilter = THREE.LinearFilter;
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
    spr.scale.set(2, 0.5, 1); spr.position.y = 2.25; spr.renderOrder = 999; g.add(spr);
    return g;
  }

  function ensureRemote(id, name, colorHex) {
    if (remotes.has(id)) return remotes.get(id);
    const scene = getScene();
    if (!scene) return null;
    const av = makeAvatar(name || 'Pemain', colorHex || '#fff');
    if (!av) return null;
    av.position.set(localPos.x, localPos.y, localPos.z);
    scene.add(av);
    const r = {
      mesh: av,
      fromPos: new THREE.Vector3(av.position.x, av.position.y, av.position.z),
      toPos: new THREE.Vector3(av.position.x, av.position.y, av.position.z),
      rotFrom: 0, rotTo: 0, t0: performance.now(), t1: performance.now()
    };
    remotes.set(id, r);
    return r;
  }

  function removeRemote(id) {
    const r = remotes.get(id);
    if (!r) return;
    const scene = getScene();
    if (scene && r.mesh) {
      scene.remove(r.mesh);
      r.mesh.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); }
      });
    }
    remotes.delete(id);
  }

  function updateRemotes() {
    const now = performance.now();
    remotes.forEach((r) => {
      const span = Math.max(1, r.t1 - r.t0);
      let t = (now - r.t0) / span;
      if (t < 0) t = 0; if (t > 1) t = 1;
      t = t * t * (3 - 2 * t);
      r.mesh.position.set(
        r.fromPos.x + (r.toPos.x - r.fromPos.x) * t,
        r.fromPos.y + (r.toPos.y - r.fromPos.y) * t,
        r.fromPos.z + (r.toPos.z - r.fromPos.z) * t
      );
      r.mesh.rotation.y = r.rotFrom + (r.rotTo - r.rotFrom) * t;
    });
  }

  let lastSend = 0;
  function tick() {
    updateRemotes();
    if (channel && connected && roomCode) {
      const now = performance.now();
      if (now - lastSend >= 1000 / SEND_HZ) {
        lastSend = now;
        try {
          channel.send({
            type: 'broadcast', event: 'state',
            payload: {
              id: myId,
              pos: {
                x: Math.round(localPos.x * 100) / 100,
                y: Math.round(localPos.y * 100) / 100,
                z: Math.round(localPos.z * 100) / 100,
                ry: Math.round(localPos.ry * 100) / 100
              }
            }
          });
        } catch (_) {}
      }
    }
    requestAnimationFrame(tick);
  }

  // ─── SUPABASE ───
  function initSupabase() {
    if (typeof supabase === 'undefined' || !supabase.createClient) {
      setTimeout(initSupabase, 500);
      return;
    }
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      console.warn('[MP] Supabase URL/Key belum diisi di game.html');
      return;
    }
    client = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
    setStatus('online');
  }

  function doCreate() {
    myName = ($nameInput.value || 'Pemain').substring(0, 14).trim() || 'Pemain';
    const code = Math.random().toString(36).substring(2, 8).toUpperCase();
    roomCode = code;
    isHost = true;
    joinRoom(code, true);
  }

  function doJoin() {
    const code = ($codeInput.value || '').toUpperCase().trim();
    if (!code) { toast('Masukkan kode room'); return; }
    myName = ($nameInput.value || 'Pemain').substring(0, 14).trim() || 'Pemain';
    roomCode = code;
    isHost = false;
    joinRoom(code, false);
  }

  function joinRoom(code, asHost) {
    if (!client) { toast('Menghubungkan Supabase...'); return; }
    if (channel) leaveRoom();

    channel = client.channel('room_' + code, {
      config: {
        broadcast: { self: false, ack: false },
        presence: { key: myId }
      }
    });

    channel.on('broadcast', { event: 'state' }, (msg) => {
      const m = msg.payload;
      if (!m || m.id === myId) return;
      let r = remotes.get(m.id);
      if (!r) return;
      r.fromPos.copy(r.mesh.position);
      r.toPos.set(m.pos.x, m.pos.y, m.pos.z);
      r.rotFrom = r.mesh.rotation.y;
      r.rotTo = m.pos.ry || 0;
      r.t0 = performance.now();
      r.t1 = r.t0 + INTERP_MS;
    });

    channel.on('presence', { event: 'sync' }, () => {
      const state = channel.presenceState();
      const allPlayers = [];
      const activeIds = new Set();
      let hostId = null;
      let hasHost = false;

      Object.keys(state).forEach((key) => {
        state[key].forEach((p) => {
          allPlayers.push({ id: p.id, name: p.name, color: p.color });
          activeIds.add(p.id);
          if (p.host) { hostId = p.id; hasHost = true; }
          if (p.id !== myId && !remotes.has(p.id)) ensureRemote(p.id, p.name, p.color);
        });
      });

      remotes.forEach((_, id) => { if (!activeIds.has(id)) removeRemote(id); });

      // Jika host hilang, pemain dengan ID alfabetis terkecil jadi host
      if (!hasHost && allPlayers.length > 0) {
        const ids = allPlayers.map(p => p.id).sort();
        hostId = ids[0];
        if (hostId === myId) {
          isHost = true;
          channel.track({ id: myId, name: myName, color: myColor, host: true });
        }
      } else {
        isHost = (hostId === myId);
      }

      renderPlayerList(allPlayers, hostId);
      updateStatus();
    });

    channel.subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        connected = true;
        try {
          await channel.track({
            id: myId, name: myName, color: myColor, host: asHost
          });
        } catch (_) {}
        setStatus('in-room');
        toast((asHost ? 'Room dibuat: ' : 'Masuk room: ') + code);
      } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR') {
        connected = false;
        setStatus('offline');
      }
    });
  }

  function leaveRoom() {
    if (channel) {
      try { channel.untrack(); channel.unsubscribe(); } catch (_) {}
    }
    channel = null;
    roomCode = null;
    isHost = false;
    connected = false;
    remotes.forEach((_, id) => removeRemote(id));
    if ($list) $list.innerHTML = '';
    if ($count) $count.textContent = '0';
    setStatus('online');
  }

  function doLeave() {
    leaveRoom();
    toast('Keluar dari room');
  }

  // ─── UI ───
  let $toggle, $list, $count, $panel, $nameInput, $codeInput;
  function createUI() {
    const root = document.createElement('div');
    root.id = 'mp-ui';
    root.innerHTML = `
      <style>
        #mp-ui { position:fixed; inset:0; z-index:100; pointer-events:none; font-family:system-ui,sans-serif; }
        #mp-ui button, #mp-ui input { pointer-events:auto; }
        #mp-toggle { position:fixed; top:calc(8px + env(safe-area-inset-top,0px)); left:50%; transform:translateX(-50%); z-index:101; padding:8px 16px; border-radius:12px; background:rgba(12,18,32,.92); border:1px solid rgba(255,255,255,.22); color:#fff; font-size:12px; font-weight:700; cursor:pointer; box-shadow:0 4px 14px rgba(0,0,0,.4); }
        #mp-toggle.connected { background:rgba(16,185,129,.85); border-color:#34d399; }
        #mp-toggle.in-room { background:rgba(59,130,246,.85); border-color:#60a5fa; }
        #mp-panel { position:fixed; top:64px; left:50%; transform:translateX(-50%); width:min(340px,94vw); max-height:70vh; overflow-y:auto; background:rgba(8,8,8,.96); border:1px solid rgba(255,255,255,.22); border-radius:14px; padding:14px; color:#fff; display:none; pointer-events:auto; box-shadow:0 8px 30px rgba(0,0,0,.7); }
        #mp-panel.open { display:block; }
        #mp-panel h3 { margin:0 0 10px; font-size:14px; }
        #mp-panel label { font-size:11px; color:#94a3b8; display:block; margin:8px 0 3px; }
        #mp-panel input { width:100%; box-sizing:border-box; padding:9px 11px; background:#0a0a0a; border:1px solid #333; border-radius:9px; color:#fff; font-size:12px; outline:none; }
        #mp-panel input:focus { border-color:#34d399; }
        #mp-panel button { padding:9px 12px; border-radius:9px; background:#1a1a1a; border:1px solid rgba(255,255,255,.25); color:#fff; font-weight:700; font-size:12px; cursor:pointer; }
        #mp-panel button:active { background:#fff; color:#000; }
        #mp-actions { display:flex; gap:6px; margin-top:10px; }
        #mp-actions button { flex:1; }
        #mp-actions .green { background:#15803d; border-color:#4ade80; }
        #mp-actions .red   { background:#991b1b; border-color:#f87171; }
        #mp-players { margin-top:12px; padding-top:10px; border-top:1px solid rgba(255,255,255,.15); }
        #mp-players .hdr { font-size:11px; font-weight:700; margin-bottom:6px; color:#cbd5e1; }
        #mp-players .row { display:flex; justify-content:space-between; align-items:center; padding:6px 0; font-size:11px; border-bottom:1px solid rgba(255,255,255,.06); }
        #mp-players .tag { font-size:9px; padding:1px 6px; border-radius:6px; background:#10b981; color:#052e16; font-weight:800; }
        #mp-players .dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px; }
        #mp-toast { position:fixed; bottom:100px; left:50%; transform:translateX(-50%); background:rgba(0,0,0,.92); color:#fff; padding:8px 16px; border-radius:999px; font-size:11px; display:none; z-index:102; pointer-events:none; border:1px solid rgba(255,255,255,.25); }
        #mp-hint { font-size:10px; color:#64748b; margin-top:8px; }
      </style>
      <button id="mp-toggle">🌐 Multiplayer</button>
      <div id="mp-panel">
        <h3>🌐 Multiplayer (Supabase)</h3>
        <label>Nama Kamu</label>
        <input id="mp-name" maxlength="14" value="Pemain">
        <label>Kode Room (Join)</label>
        <input id="mp-code" maxlength="6" placeholder="ABC123" style="text-transform:uppercase">
        <div id="mp-actions">
          <button id="mp-create" class="green">Buat Room</button>
          <button id="mp-join">Join</button>
          <button id="mp-leave" class="red" style="display:none">Keluar</button>
        </div>
        <div id="mp-players"><div class="hdr">Pemain: <span id="mp-count">0</span></div><div id="mp-list"></div></div>
        <div id="mp-hint">Bagikan kode room ke temanmu.</div>
      </div>
      <div id="mp-toast"></div>
    `;
    document.body.appendChild(root);
    $toggle = root.querySelector('#mp-toggle'); $panel = root.querySelector('#mp-panel');
    $list = root.querySelector('#mp-list'); $count = root.querySelector('#mp-count');
    $nameInput = root.querySelector('#mp-name'); $codeInput = root.querySelector('#mp-code');
    $toggle.onclick = () => $panel.classList.toggle('open');
    root.querySelector('#mp-create').onclick = doCreate;
    root.querySelector('#mp-join').onclick = doJoin;
    root.querySelector('#mp-leave').onclick = doLeave;
  }

  function toast(msg) { const t = document.getElementById('mp-toast'); if(!t) return; t.textContent = msg; t.style.display = 'block'; clearTimeout(toast._t); toast._t = setTimeout(() => { t.style.display = 'none'; }, 2400); }
  function setStatus(s) { if (!$toggle) return; if(s === 'online'){ $toggle.textContent = '🌐 Online (Siap)'; $toggle.className = 'connected'; } else if(s === 'in-room'){ $toggle.textContent = '🌐 Room: ' + roomCode + (isHost ? ' • HOST' : ''); $toggle.className = 'connected in-room'; } else if(s === 'offline'){ $toggle.textContent = '🌐 Multiplayer (offline)'; $toggle.className = ''; } updateStatus(); }
  function updateStatus() { const c = document.getElementById('mp-create'); const j = document.getElementById('mp-join'); const l = document.getElementById('mp-leave'); if (roomCode) { c.style.display = 'none'; j.style.display = 'none'; l.style.display = ''; } else { c.style.display = ''; j.style.display = ''; l.style.display = 'none'; } if (roomCode) $toggle.textContent = '🌐 Room: ' + roomCode + (isHost ? ' • HOST' : ''); }
  function renderPlayerList(players, hostId) { if (!$list) return; $list.innerHTML = ''; $count.textContent = players.length; players.forEach((p) => { const div = document.createElement('div'); div.className = 'row'; const nm = (p.name || 'Pemain') + (p.id === myId ? ' (Kamu)' : ''); div.innerHTML = `<span><span class="dot" style="background:${p.color || '#fff'}"></span>${escapeHtml(nm)}</span>` + (p.id === hostId ? '<span class="tag">HOST</span>' : ''); $list.appendChild(div); }); }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }

  window.MP = {
    setPos(x, y, z, ry) { localPos.x = +x || 0; localPos.y = +y || 0; localPos.z = +z || 0; localPos.ry = +ry || 0; manualSetAt = performance.now(); },
    setScene(scene) { window.MP_SCENE = scene; },
    getRoom() { return roomCode; },
    isHost() { return isHost; }
  };

  function init() {
    if (!installAutoHook()) { let tries = 0; const iv = setInterval(() => { tries++; if (installAutoHook() || tries > 20) clearInterval(iv); }, 500); }
    createUI();
    initSupabase();
    tick();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();