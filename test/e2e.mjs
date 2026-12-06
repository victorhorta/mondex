// Teste ponta a ponta: sobe o servidor em modo mock, usa câmera falsa do Chromium e percorre o app.
// Uso: npm test   (salva capturas de tela em test/shots/)
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import postgres from 'postgres';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = path.join(ROOT, 'test', 'shots');
mkdirSync(SHOTS, { recursive: true });
const PORT = 3100 + Math.floor(Math.random() * 500);
const BASE = `http://localhost:${PORT}`;

// banco novo a cada execução (TEST_PG = URL de um Postgres local com permissão de criar bancos)
const PG = process.env.TEST_PG || 'postgres://postgres@localhost:54329/postgres';
const dbName = `mondex_test_${Date.now()}`;
const admin = postgres(PG, { onnotice: () => {} });
await admin.unsafe(`CREATE DATABASE ${dbName}`);
const DATABASE_URL = PG.replace(/\/[^/]*$/, `/${dbName}`);

const server = spawn(process.execPath, ['server.js'], {
  cwd: ROOT, env: { ...process.env, PORT: String(PORT), IDENTIFIER: 'mock', DATABASE_URL, DAILY_SCAN_LIMIT: '6' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((resolve) => server.stdout.on('data', (d) => String(d).includes('MonDex em') && resolve()));

const ok = (msg) => console.log('  ✔', msg);
let browser;
try {
  // --- API sem login / CSRF ---
  assert.equal((await fetch(`${BASE}/api/captures`)).status, 401); ok('API exige login');
  assert.equal((await fetch(`${BASE}/api/login`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' })).status, 403);
  ok('bloqueia POST de outra origem');
  assert.equal((await fetch(`${BASE}/../server.js`)).status, 404);
  assert.ok(!(await (await fetch(`${BASE}/%2e%2e/server.js`)).text()).includes('createServer')); ok('não vaza arquivos fora de public/');

  browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  const ctx = await browser.newContext({ viewport: { width: 400, height: 860 }, deviceScaleFactor: 2, permissions: ['camera'] });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));

  await page.goto(BASE);
  await page.waitForSelector('#view-login:not([hidden])');
  await page.screenshot({ path: path.join(SHOTS, '1-login.png') });
  ok('tela de login');

  // cadastro
  await page.click('#btn-toggle-auth');
  await page.fill('[name=display_name]', 'Explorador Teste');
  await page.fill('[name=username]', 'lucas');
  await page.fill('[name=password]', 'segredo123');
  await page.click('#btn-auth');
  await page.waitForSelector('#view-camera:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#video').videoWidth > 0, null, { timeout: 10000 });
  assert.equal(await page.textContent('#trainer'), 'Explorador Teste');
  await page.screenshot({ path: path.join(SHOTS, '2-camera.png') });
  ok('cadastro + câmera ao vivo');

  // foto
  await page.click('#btn-shutter');
  await page.waitForSelector('#view-result:not([hidden])', { timeout: 30000 });
  await page.waitForFunction(() => [...document.querySelectorAll('#view-result .pair img')].every((i) => i.complete), null, { timeout: 15000 });
  await page.waitForTimeout(300);
  const name = await page.textContent('#view-result .name strong');
  assert.ok(name && name.length > 2, 'nome da criatura');
  assert.equal(await page.locator('#view-result .big-actions .btn.big').count(), 5);
  await page.screenshot({ path: path.join(SHOTS, '3-resultado.png') });
  await page.evaluate(() => { const s = document.querySelector('#screen'); s.scrollTop = s.scrollHeight; });
  await page.screenshot({ path: path.join(SHOTS, '3b-resultado-rolado.png') });
  await page.evaluate(() => { document.querySelector('#screen').scrollTop = 0; });
  ok(`foto identificada como ${name}`);
  assert.match(await page.textContent('#quota'), /FOTOS HOJE 1\/6/); ok('cota diária aparece no topo');

  const localCount = await page.evaluate(() => new Promise((res) => {
    const r = indexedDB.open('mondex'); r.onsuccess = () => {
      const q = r.result.transaction('photos').objectStore('photos').getAll(); q.onsuccess = () => res(q.result.filter((x) => x.status === 'done' && x.blob.size > 1000).length);
    };
  }));
  assert.equal(localCount, 1); ok('foto guardada no IndexedDB');
  // confirmação: antes de confirmar não conta em VISTOS
  await page.waitForSelector('#confirm #btn-yes');
  assert.match(await page.textContent('#seen'), /000\//);
  await page.screenshot({ path: path.join(SHOTS, '3c-confirmar.png') });
  await page.click('#btn-speak');
  await page.click('#btn-speak'); // ouvir / parar não quebra nada
  await page.click('#btn-yes');
  await page.waitForSelector('.confirmed-note');
  await page.waitForFunction(() => /001\//.test(document.querySelector('#seen').textContent));
  ok('confirmar "Sim!" e contador de vistos');
  await page.screenshot({ path: path.join(SHOTS, '3e-resultado-botoes.png') });
  await page.click('#btn-stats');
  await page.waitForSelector('#view-stats:not([hidden]) .stats .bar');
  const fits = await page.evaluate(() => { const s = document.querySelector('#screen'); return s.scrollHeight <= s.clientHeight + 1; });
  assert.ok(fits, 'tela de força deveria caber sem rolar');
  await page.screenshot({ path: path.join(SHOTS, '3f-forca.png') });
  await page.click('#btn-back');
  await page.waitForSelector('#view-result:not([hidden])');
  ok('tela de Força sem scroll e voltar');

  // "É outro": escolhe a 1ª opção e a ficha troca
  await page.click('#btn-again');
  await page.waitForFunction(() => document.querySelector('#video').videoWidth > 0);
  await page.waitForTimeout(400);
  await page.click('#btn-shutter');
  await page.waitForSelector('#view-result:not([hidden]) #btn-other', { timeout: 30000 });
  const before = await page.textContent('#view-result .name strong');
  await page.click('#btn-other');
  await page.waitForSelector('#alts:not([hidden]) .alt');
  await page.screenshot({ path: path.join(SHOTS, '3d-opcoes.png') });
  const altName = await page.textContent('#alts .alt b');
  await page.click('#alts .alt >> nth=0');
  await page.waitForSelector('.confirmed-note');
  const after = await page.textContent('#view-result .name strong');
  assert.equal(after, altName); assert.notEqual(after, before);
  ok(`"É outro": trocou ${before} por ${after}`);

  // "Tirar de novo": apaga a captura e volta para a câmera
  await page.click('#btn-again');
  await page.waitForFunction(() => document.querySelector('#video').videoWidth > 0);
  await page.waitForTimeout(400);
  await page.click('#btn-shutter');
  await page.waitForSelector('#view-result:not([hidden]) #btn-retake', { timeout: 30000 });
  await page.click('#btn-retake');
  await page.waitForSelector('#view-camera:not([hidden])');
  const nCaps = await page.evaluate(() => fetch('/api/captures').then((r) => r.json()).then((d) => d.captures.length));
  assert.equal(nCaps, 2);
  ok('"Tirar de novo" apaga a captura');

  // envio de arquivo (fallback sem câmera ao vivo)
  await page.setInputFiles('#file-input', path.join(ROOT, 'public', 'icon-512.png'));
  await page.waitForSelector('#view-result:not([hidden])', { timeout: 30000 });
  ok('envio por arquivo (botão 🖼️)');

  // histórico
  await page.click('#btn-history');
  await page.waitForSelector('#history-grid .card');
  assert.equal(await page.locator('#history-grid .card').count(), 3);
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(SHOTS, '4-historico.png') });
  ok('histórico com 3 capturas');

  // offline: foto fica pendente
  await ctx.setOffline(true);
  await page.click('#btn-history'); // volta à câmera
  await page.waitForSelector('#view-camera:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#video').videoWidth > 0);
  await page.click('#btn-shutter');
  await page.waitForSelector('#view-camera:not([hidden])', { timeout: 10000 });
  await ctx.setOffline(false);
  await page.click('#btn-history');
  await page.waitForSelector('#history-grid .card.pending');
  ok('sem internet: foto fica pendente no aparelho');
  await page.click('#history-grid .card.pending');
  await page.waitForSelector('#view-result:not([hidden])', { timeout: 30000 });
  await page.click('#btn-history');
  await page.waitForSelector('#history-grid .card');
  assert.equal(await page.locator('#history-grid .card.pending').count(), 0);
  assert.equal(await page.locator('#history-grid .card').count(), 4);
  ok('reenvio da foto pendente');

  // apagar
  await page.click('#history-grid .card >> nth=0');
  await page.click('#btn-del');
  await page.waitForSelector('#modal:not([hidden])');
  await page.click('#modal-cancel');
  assert.ok(await page.isHidden('#modal'));
  await page.click('#btn-del');
  await page.screenshot({ path: path.join(SHOTS, '6-descartar.png') });
  await page.click('#modal-ok');
  await page.waitForFunction(() => document.querySelectorAll('#history-grid .card').length === 3);
  ok('descartar com pop-up (cancelar e confirmar)');

  // limite diário: 5 análises usadas (apagar não devolve). A 6ª passa, a 7ª é bloqueada.
  await page.click('#btn-history'); await page.waitForSelector('#view-camera:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#video').videoWidth > 0);
  await page.click('#btn-shutter');
  await page.waitForSelector('#view-result:not([hidden])', { timeout: 30000 });
  assert.match(await page.textContent('#quota'), /6\/6/);
  const blocked = await page.evaluate(async () => {
    const jpeg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, ...new Array(200).fill(1)])], { type: 'image/jpeg' });
    const r = await fetch('/api/scan', { method: 'POST', body: jpeg, headers: { 'Content-Type': 'image/jpeg', 'X-Requested-With': 'mondex' } });
    return { status: r.status, body: await r.json() };
  });
  assert.equal(blocked.status, 429); assert.equal(blocked.body.limit_reached, true);
  ok('limite diário: 7ª foto bloqueada pelo servidor (apagar não devolve cota)');
  await page.click('#btn-again'); await page.waitForSelector('#view-camera:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#video').videoWidth > 0);
  await page.click('#btn-shutter');
  await page.waitForFunction(() => /Acabaram as fotos de hoje/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 });
  await page.screenshot({ path: path.join(SHOTS, '5-limite.png') });
  ok('no app: aviso de limite e foto guardada para amanhã');

  // outro usuário não vê as capturas
  const ctx2 = await browser.newContext({ viewport: { width: 400, height: 860 } });
  const p2 = await ctx2.newPage();
  await p2.goto(BASE);
  await p2.click('#btn-toggle-auth');
  await p2.fill('[name=username]', 'bruno'); await p2.fill('[name=password]', 'outrasenha1');
  await p2.click('#btn-auth');
  await p2.waitForSelector('#view-camera:not([hidden])');
  const other = await p2.evaluate(() => fetch('/api/captures').then((r) => r.json()));
  assert.equal(other.captures.length, 0);
  const firstId = (await page.evaluate(() => fetch('/api/captures').then((r) => r.json()))).captures[0].id;
  assert.equal((await p2.evaluate((id) => fetch(`/api/captures/${id}/photo`).then((r) => r.status), firstId)), 404);
  ok('contas isoladas (um usuário não vê as fotos do outro)');

  // logout / login
  await page.click('#btn-menu'); await page.click('#btn-logout');
  await page.waitForSelector('#view-login:not([hidden])');
  await page.fill('[name=username]', 'lucas'); await page.fill('[name=password]', 'errada!!');
  await page.click('#btn-auth');
  await page.waitForFunction(() => document.querySelector('#auth-error').textContent.length > 0);
  await page.fill('[name=password]', 'segredo123'); await page.click('#btn-auth');
  await page.waitForSelector('#view-camera:not([hidden])');
  ok('logout, senha errada e login');

  assert.deepEqual(errors, []); ok('sem erros no console');
  console.log('\nTudo certo. Capturas de tela em test/shots/');
} catch (err) {
  console.error('\n✘ FALHOU:', err);
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.kill();
  await new Promise((r) => setTimeout(r, 300));
  await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
}
