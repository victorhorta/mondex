// MonDex — app do navegador (sem framework).
// Fluxo: câmera -> foto JPEG -> salva no aparelho (IndexedDB) -> envia ao servidor -> mostra a criatura.

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
const pad3 = (n) => String(n).padStart(3, '0');
const MAX_SIDE = 768; // lado maior da foto enviada (px)
const JPEG_QUALITY = 0.7;

const state = { user: null, mode: 'login', stream: null, facing: 'environment', busy: false, objectUrls: [], quota: null };

// ---------------- armazenamento local (IndexedDB) ----------------
const local = (() => {
  let dbp;
  const open = () => (dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('mondex', 1);
    req.onupgradeneeded = () => {
      const st = req.result.createObjectStore('photos', { keyPath: 'id' });
      st.createIndex('user', 'user');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
  const tx = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction('photos', mode);
      const out = fn(t.objectStore('photos'));
      t.oncomplete = () => resolve(out?.result ?? out);
      t.onerror = () => reject(t.error);
    });
  };
  return {
    put: (rec) => tx('readwrite', (s) => s.put(rec)),
    del: (id) => tx('readwrite', (s) => s.delete(id)),
    byUser: (user) => tx('readonly', (s) => s.index('user').getAll(user)),
  };
})();

// ---------------- API ----------------
async function api(path, { method = 'GET', json, body, headers = {} } = {}) {
  const opts = { method, headers: { 'X-Requested-With': 'mondex', ...headers }, credentials: 'same-origin' };
  if (json !== undefined) { opts.body = JSON.stringify(json); opts.headers['Content-Type'] = 'application/json'; }
  if (body !== undefined) opts.body = body;
  let res;
  try { res = await fetch(path, opts); }
  catch { throw Object.assign(new Error('Sem conexão com o servidor.'), { offline: true }); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Erro ${res.status}`), { status: res.status, data });
  return data;
}

// ---------------- UI básica ----------------
let toastTimer;
function toast(msg, ms = 3500) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false; t.onclick = () => (t.hidden = true);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function show(view) {
  if (view !== 'result' && 'speechSynthesis' in window) speechSynthesis.cancel();
  for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== `view-${view}`;
  const logged = !!state.user;
  $('#controls').hidden = !logged || view === 'login';
  $('#btn-menu').hidden = !logged;
  $('#menu').hidden = true;
  $('#btn-shutter').disabled = view === 'scan';
  $('#screen').scrollTop = 0;
  if (view === 'camera') startCamera(); else stopCamera();
  state.view = view;
}
const busy = (on) => { state.busy = on; $('#lens').classList.toggle('busy', on); };
function freeUrls() { state.objectUrls.forEach(URL.revokeObjectURL); state.objectUrls = []; }
function blobUrl(blob) { const u = URL.createObjectURL(blob); state.objectUrls.push(u); return u; }

function setQuota(q) {
  state.quota = q || null;
  const el = $('#quota');
  if (!q || !q.limit) { el.textContent = ''; return; }
  el.textContent = `FOTOS HOJE ${q.used}/${q.limit}`;
  el.classList.toggle('low', q.remaining <= 5);
}
async function refreshMe() {
  const me = await api('/api/me');
  state.user = me.user;
  $('#trainer').textContent = me.user.display_name;
  $('#seen').textContent = `VISTOS ${pad3(me.seen)}/${me.total}`;
  setQuota(me.quota);
}

// ---------------- login / cadastro ----------------
function setAuthMode(mode) {
  state.mode = mode;
  const reg = mode === 'register';
  $('#row-name').hidden = !reg;
  $('#btn-auth').textContent = reg ? 'Criar conta' : 'Entrar';
  $('#login-sub').textContent = reg ? 'Crie sua conta de explorador' : 'Entre com sua conta de explorador';
  $('#btn-toggle-auth').textContent = reg ? 'Já tem conta? Entrar' : 'Não tem conta? Criar conta';
  $('#form-auth [name=password]').autocomplete = reg ? 'new-password' : 'current-password';
  $('#auth-error').textContent = '';
}

$('#btn-toggle-auth').onclick = () => setAuthMode(state.mode === 'login' ? 'register' : 'login');
$('#form-auth').onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const payload = { username: f.get('username').trim(), password: f.get('password'), display_name: f.get('display_name') };
  $('#auth-error').textContent = '';
  try {
    await api(state.mode === 'register' ? '/api/register' : '/api/login', { method: 'POST', json: payload });
    e.target.reset();
    await refreshMe();
    show('camera');
  } catch (err) { $('#auth-error').textContent = err.message; }
};

async function logout() {
  try { await api('/api/logout', { method: 'POST' }); } catch { /* ignora */ }
  state.user = null;
  $('#trainer').textContent = 'MonDex'; $('#seen').textContent = ''; setQuota(null);
  setAuthMode('login'); show('login');
}

// ---------------- câmera ----------------
const camMsg = (text) => { const m = $('#cam-msg'); m.textContent = text || ''; m.hidden = !text; };

async function startCamera() {
  if (state.stream) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    camMsg('A câmera ao vivo só funciona em https:// ou localhost. Toque no botão 🖼️ (ou no botão vermelho) para tirar a foto pelo app de câmera.');
    return;
  }
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: { ideal: state.facing }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    const v = $('#video');
    v.srcObject = state.stream;
    v.classList.toggle('mirror', state.stream.getVideoTracks()[0].getSettings().facingMode === 'user');
    await v.play().catch(() => {});
    camMsg('');
  } catch (err) {
    state.stream = null;
    camMsg(err.name === 'NotAllowedError'
      ? 'Permissão da câmera negada. Libere a câmera para este site nas configurações do navegador, ou use o botão 🖼️.'
      : 'Não achei uma câmera. Use o botão 🖼️ para escolher uma foto.');
  }
}
function stopCamera() {
  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = null;
  $('#video').srcObject = null;
}

function toJpeg(source, w, h) {
  const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * scale); c.height = Math.round(h * scale);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('Falha ao gerar foto'))), 'image/jpeg', JPEG_QUALITY));
}
async function grabFrame() {
  const v = $('#video');
  if (!state.stream || !v.videoWidth) return null;
  return toJpeg(v, v.videoWidth, v.videoHeight);
}
async function fileToJpeg(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try { return await toJpeg(bmp, bmp.width, bmp.height); } finally { bmp.close?.(); }
}

// ---------------- análise ----------------
async function captureAndScan(blob) {
  if (state.busy) return;
  const rec = { id: uid(), user: state.user.username, created_at: Date.now(), blob, status: 'pending' };
  await local.put(rec); // 1º: guarda a foto no aparelho
  if (state.quota?.limit && state.quota.remaining === 0) {
    toast('Acabaram as fotos de hoje! Esta ficou guardada; amanhã envie pela Minha Dex.', 6000);
    return;
  }
  await scanRecord(rec);
}

async function scanRecord(rec) {
  busy(true);
  freeUrls();
  $('#scan-photo').src = blobUrl(rec.blob);
  $('#scan-text').textContent = 'Analisando…';
  show('scan');
  try {
    const { capture, quota } = await api('/api/scan', { method: 'POST', body: rec.blob, headers: { 'Content-Type': 'image/jpeg' } });
    Object.assign(rec, { status: 'done', capture_id: capture.id, error: null });
    await local.put(rec);
    setQuota(quota);
    refreshMe().catch(() => {});
    renderResult(capture, blobUrl(rec.blob));
  } catch (err) {
    rec.error = err.message;
    await local.put(rec);
    if (err.status === 401) return logout();
    if (err.data?.quota) setQuota(err.data.quota);
    const msg = err.offline ? 'Sem conexão. A foto ficou guardada; envie de novo pela Minha Dex.'
      : err.data?.limit_reached ? `${err.message} A foto ficou guardada na Minha Dex.` : err.message;
    toast(msg, 6000);
    show('camera');
  } finally { busy(false); }
}

$('#btn-shutter').onclick = async () => {
  if (state.view !== 'camera') return show('camera');
  const blob = await grabFrame();
  if (!blob) return $('#file-input').click(); // sem câmera ao vivo: abre o seletor/câmera do sistema
  flash();
  captureAndScan(blob);
};
$('#file-input').onchange = async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try { captureAndScan(await fileToJpeg(file)); } catch { toast('Não consegui abrir essa imagem.'); }
};
$('#btn-flip').onclick = () => {
  state.facing = state.facing === 'environment' ? 'user' : 'environment';
  stopCamera(); if (state.view === 'camera') startCamera(); else show('camera');
};
const flash = () => $('#screen').animate([{ filter: 'brightness(3)' }, { filter: 'none' }], { duration: 250 });

// ---------------- resultado ----------------
const KIND_LABEL = { exato: 'Criatura encontrada!', parecido: 'Parece com…', nenhum: 'Não reconhecido' };

function renderResult(c, photoSrc) {
  const p = c.creature;
  const el = $('#view-result');
  const pct = Math.round((c.confidence || 0) * 100);
  let html = `<span class="badge ${esc(c.match_kind)}">${KIND_LABEL[c.match_kind] || ''}</span>`;
  html += `<div class="pair">
      <figure><img src="${esc(photoSrc || c.photo_url)}" alt="Sua foto"><figcaption>Sua foto</figcaption></figure>
      ${p ? `<figure class="art"><img src="${esc(p.artwork)}" alt="${esc(p.name)}" data-fallback="${esc(p.sprite)}"><figcaption>Arte oficial</figcaption></figure>`
          : '<figure class="art"><img src="/icon.svg" alt=""><figcaption>???</figcaption></figure>'}
    </div>`;
  if (p) {
    html += `<h2 class="name"><span class="num">Nº ${pad3(p.id)}</span><strong>${esc(p.name)}</strong>
        ${p.genus ? `<small>${esc(p.genus.replace(/^Pok[eé]mon\s+/i, ''))}</small>` : ''}</h2>
      <div class="types">${p.types.map((t) => `<span class="type t-${esc(t.key)}">${esc(t.label)}</span>`).join('')}</div>`;
  }
  html += confirmPanel(c);
  html += `<p class="entry">${esc(c.dex_entry)}<span class="who">${esc(c.what_i_see)}${p && !c.chosen_by_user ? ` · certeza ${pct}%` : ''}</span></p>`;
  html += `<div class="big-actions">
      <button class="btn big" id="btn-speak">🔊 Ouvir</button>
      ${p?.cry ? '<button class="btn big" id="btn-cry">🎵 Som</button>' : ''}
      ${p ? '<button class="btn big" id="btn-stats">📊 Força</button>' : ''}
      <button class="btn big primary" id="btn-again">📷 Outra foto</button>
      <button class="btn big danger" id="btn-del">🗑️ Descartar</button>
    </div>`;
  el.innerHTML = html;
  for (const img of el.querySelectorAll('img[data-fallback]')) // se a arte oficial não carregar, usa o sprite
    img.addEventListener('error', () => { img.src = img.dataset.fallback; }, { once: true });
  const speakBtn = $('#btn-speak');
  speakBtn.onclick = () => (speaking() ? stopSpeaking() : speak(`${p ? p.name + '. ' : ''}${c.dex_entry}`, speakBtn));
  bindConfirm(c, photoSrc);
  $('#btn-again').onclick = () => show('camera');
  if (p?.cry) $('#btn-cry').onclick = () => new Audio(p.cry).play().catch(() => toast('Este aparelho não toca esse som.'));
  if (p) $('#btn-stats').onclick = () => renderStats(c, photoSrc);
  $('#btn-del').onclick = () => deleteCapture(c.id);
  show('result');
}

// ---------------- tela de força (sem scroll) ----------------
function renderStats(c, photoSrc) {
  const p = c.creature;
  const el = $('#view-stats');
  el.innerHTML = `
    <div class="stats-head">
      <img src="${esc(p.sprite)}" alt="">
      <div><span class="num">Nº ${pad3(p.id)}</span><strong>${esc(p.name)}</strong>
        <div class="types">${p.types.map((t) => `<span class="type t-${esc(t.key)}">${esc(t.label)}</span>`).join('')}</div></div>
    </div>
    <div class="facts">
      <div><b>${p.height_m.toLocaleString('pt-BR')} m</b><span>Altura</span></div>
      <div><b>${p.weight_kg.toLocaleString('pt-BR')} kg</b><span>Peso</span></div>
      <div><b>${p.total}</b><span>Poder total</span></div>
    </div>
    <h3 class="section-title">Força</h3>
    <div class="stats">${p.stats.map((s) => {
      const w = Math.min(100, Math.round((s.value / 180) * 100));
      const cls = s.value >= 100 ? 'hi' : s.value < 50 ? 'lo' : '';
      return `<span class="lbl">${esc(s.label)}</span><span class="val">${s.value}</span><div class="bar"><i class="${cls}" style="width:${w}%"></i></div>`;
    }).join('')}</div>
    <h3 class="section-title">Habilidades</h3>
    <p class="abilities">${p.abilities.map((a) => esc(a.name) + (a.hidden ? ' (oculta)' : '')).join(' · ')}</p>
    <p class="small-print">Geração ${esc(p.generation || '?')}${p.is_mythical ? ' · Mítico' : p.is_legendary ? ' · Lendário' : ''}</p>
    <button class="btn big primary" id="btn-back">⬅️ Voltar</button>`;
  $('#btn-back').onclick = () => renderResult(c, photoSrc);
  show('stats');
}

// ---------------- pop-up de confirmação ----------------
function askModal(text, okLabel = 'Sim', cancelLabel = 'Cancelar') {
  return new Promise((resolve) => {
    const m = $('#modal');
    $('#modal-text').textContent = text;
    $('#modal-ok').textContent = okLabel;
    $('#modal-cancel').textContent = cancelLabel;
    m.hidden = false;
    const done = (v) => { m.hidden = true; resolve(v); };
    $('#modal-ok').onclick = () => done(true);
    $('#modal-cancel').onclick = () => done(false);
    m.onclick = (e) => { if (e.target === m) done(false); };
    $('#modal-cancel').focus();
  });
}

// ---------------- jornada de confirmação ----------------
function confirmPanel(c) {
  if (c.confirmed) return c.chosen_by_user ? '<p class="confirmed-note">✅ Escolhido por você</p>' : '<p class="confirmed-note">✅ Confirmado</p>';
  const alts = c.alternatives || [];
  const ask = c.creature ? `É <b>${esc(c.creature.name)}</b> mesmo?` : 'Não reconheci. É algum destes?';
  return `<div class="confirm" id="confirm">
      <p class="confirm-q">${ask}</p>
      <div class="confirm-btns" id="confirm-main">
        ${c.creature ? '<button class="btn small primary" id="btn-yes">✅ Sim!</button>' : ''}
        ${alts.length ? `<button class="btn small" id="btn-other">🤔 ${c.creature ? 'É outro' : 'Ver opções'}</button>` : ''}
        <button class="btn small" id="btn-retake">📷 Tirar de novo</button>
      </div>
      <div class="alts" id="alts" hidden>
        <p class="confirm-q small">Qual destes?</p>
        <div class="alt-grid">${alts.map((a) => `<button class="alt" data-n="${a.id}">
            <img src="${esc(a.sprite)}" alt=""><b>${esc(a.name)}</b><small>Nº ${pad3(a.id)}</small></button>`).join('')}</div>
        <div class="confirm-btns">
          <button class="btn small" id="btn-none">🙅 Nenhum desses</button>
          <button class="btn small" id="btn-retake2">📷 Tirar de novo</button>
        </div>
      </div>
    </div>`;
}

function bindConfirm(c, photoSrc) {
  if (c.confirmed) return;
  const act = async (body) => {
    stopSpeaking();
    try {
      const { capture } = await api(`/api/captures/${c.id}`, { method: 'PATCH', json: body });
      refreshMe().catch(() => {});
      if (body.action === 'confirm') toast('Capturado! 🎉 Foi para a Minha Dex.');
      renderResult(capture, photoSrc);
    } catch (err) { toast(err.message); }
  };
  const retake = async () => {
    stopSpeaking();
    try {
      await api(`/api/captures/${c.id}`, { method: 'DELETE' });
      for (const r of await local.byUser(state.user.username)) if (r.capture_id === c.id) await local.del(r.id);
    } catch { /* se falhar, a captura só fica sem confirmar */ }
    refreshMe().catch(() => {});
    show('camera');
  };
  $('#btn-yes')?.addEventListener('click', () => act({ action: 'confirm' }));
  $('#btn-other')?.addEventListener('click', () => { $('#alts').hidden = false; $('#confirm-main').hidden = true; $('#alts').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); });
  $('#btn-retake').onclick = retake;
  $('#btn-retake2') && ($('#btn-retake2').onclick = retake);
  $('#btn-none') && ($('#btn-none').onclick = () => act({ action: 'reject' }));
  for (const b of document.querySelectorAll('#alts .alt')) b.onclick = () => act({ action: 'choose', dex_number: Number(b.dataset.n) });
}

// ---------------- voz ----------------
const speaking = () => 'speechSynthesis' in window && (speechSynthesis.speaking || speechSynthesis.pending);
function setSpeakBtn(btn, on) { if (btn?.isConnected) btn.textContent = on ? '⏹️ Parar' : '🔊 Ouvir'; }
function stopSpeaking() {
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  setSpeakBtn($('#btn-speak'), false);
}
function speak(text, btn) {
  if (!('speechSynthesis' in window)) return toast('Este navegador não fala.');
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'pt-BR'; u.rate = 1.02; u.pitch = 1.1;
  const voice = speechSynthesis.getVoices().find((v) => v.lang?.toLowerCase().startsWith('pt'));
  if (voice) u.voice = voice;
  u.onend = u.onerror = () => setSpeakBtn(btn, false);
  setSpeakBtn(btn, true);
  speechSynthesis.speak(u);
}

async function deleteCapture(id) {
  if (!(await askModal('Descartar esta captura? A foto some da sua Dex.', '🗑️ Descartar', 'Cancelar'))) return;
  try {
    await api(`/api/captures/${id}`, { method: 'DELETE' });
    for (const r of await local.byUser(state.user.username)) if (r.capture_id === id) await local.del(r.id);
    refreshMe().catch(() => {});
    openHistory();
  } catch (err) { toast(err.message); }
}

// ---------------- histórico ----------------
async function openHistory() {
  show('history');
  freeUrls();
  const grid = $('#history-grid');
  grid.innerHTML = '<p class="empty blink">Carregando…</p>';
  const locals = await local.byUser(state.user.username);
  const byCapture = new Map(locals.filter((r) => r.capture_id).map((r) => [r.capture_id, r]));
  const pending = locals.filter((r) => r.status === 'pending').sort((a, b) => b.created_at - a.created_at);
  let captures = [];
  try { captures = (await api('/api/captures')).captures; }
  catch (err) { if (err.status === 401) return logout(); toast(err.offline ? 'Sem conexão: mostrando só as fotos guardadas no aparelho.' : err.message); }

  $('#history-sub').textContent = `${captures.length} captura(s)` + (pending.length ? ` · ${pending.length} foto(s) esperando envio` : '');
  if (!captures.length && !pending.length) {
    grid.innerHTML = '<p class="empty">Nenhuma captura ainda. Vá explorar! 📷</p>';
    return;
  }
  grid.innerHTML = '';
  for (const r of pending) {
    const b = document.createElement('button');
    b.className = 'card pending';
    b.innerHTML = `<div class="imgs"><img src="${blobUrl(r.blob)}" alt=""></div>
      <div class="meta"><b>Não enviada</b><small>Toque para enviar</small></div>`;
    b.onclick = () => (state.quota?.limit && state.quota.remaining === 0 ? toast('Acabaram as fotos de hoje. Amanhã tem mais!') : scanRecord(r));
    grid.append(b);
  }
  for (const c of captures) {
    const lr = byCapture.get(c.id);
    const photo = lr ? blobUrl(lr.blob) : c.photo_url;
    const p = c.creature;
    const b = document.createElement('button');
    b.className = c.confirmed ? 'card' : 'card unconfirmed';
    b.innerHTML = `<div class="imgs"><img src="${esc(photo)}" alt="" loading="lazy">${c.confirmed ? '' : '<span class="ask">?</span>'}
        ${p ? `<img class="mini" src="${esc(p.sprite)}" alt="" loading="lazy">` : ''}</div>
      <div class="meta"><b>${p ? esc(p.name) : '???'}</b>
        <small>${!c.confirmed ? 'confirmar?' : p ? 'Nº ' + pad3(p.id) : 'não reconhecido'} · ${new Date(c.created_at).toLocaleDateString('pt-BR')}</small></div>`;
    b.onclick = () => renderResult(c, photo);
    grid.append(b);
  }
}

// ---------------- menu ----------------
$('#btn-menu').onclick = () => ($('#menu').hidden = !$('#menu').hidden);
$('#btn-logout').onclick = logout;
$('#btn-history').onclick = () => (state.view === 'history' ? show('camera') : openHistory());
for (const b of document.querySelectorAll('[data-go]')) b.onclick = () => (b.dataset.go === 'history' ? openHistory() : show(b.dataset.go));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopCamera(); else if (state.view === 'camera') startCamera();
});

// ---------------- início ----------------
(async function init() {
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
  try {
    const cfg = await api('/api/config');
    if (!cfg.allow_signup) $('#btn-toggle-auth').hidden = true;
    if (cfg.identifier === 'mock') toast('Servidor em modo de teste: a IA está desligada.', 5000);
  } catch { /* offline */ }
  try { await refreshMe(); show('camera'); }
  catch { setAuthMode('login'); show('login'); }
})();
