/* Smoke de la copia de rescate: que lo que esta sin guardar vuelva despues de que
 * la app se muera de golpe, y que guardar o descartar no deje nada atras.
 * Mata su propia instancia a proposito; corre con carpeta de datos propia. */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright-core');

const appRoot = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scrawl-rescue-'));
const dir = path.join(tmp, 'ud', 'rescue');
const env = { ...process.env, SCRAWL_USER_DATA: path.join(tmp, 'ud') };
delete env.ELECTRON_RUN_AS_NODE;

const espera = (ms) => new Promise((r) => setTimeout(r, ms));
// un .tmp es una copia a medio escribir: no cuenta
const copias = () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => !n.endsWith('.tmp')) : []);
// cada pregunta tiene su limite: la que agarra a una ventana muriendose no vuelve
async function hasta(fn, ms, msg) {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await Promise.race([fn(), espera(1000)])) return;
    await espera(100);
  }
  assert.fail(msg);
}

let app;
let pid = 0;
async function abrir(ventanas = 1) {
  app = await electron.launch({ args: [appRoot, '--smoke'], cwd: appRoot, env });
  pid = await app.evaluate(() => process.pid);
  await app.firstWindow();
  await hasta(() => app.windows().length === ventanas, 8000, `no se abrieron ${ventanas} ventanas`);
  for (const p of app.windows()) await p.waitForSelector('#sc-app.ready');
  await espera(900);
  return app.windows();
}
// como un corte de luz: el proceso no se entera. El de app.process() puede ser un
// intermediario de Playwright, asi que el pid se le pide a la app.
async function matar() {
  process.kill(pid, 'SIGKILL');
  await hasta(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 5000, 'la app no murio');
  app = null;
  pid = 0;
  await espera(700);   // sus procesos hijos sueltan la carpeta
}

const dibujar = async (page, dx = 0) => {
  const b = await page.locator('#sc-canvas').boundingBox();
  await page.mouse.move(b.x + b.width / 2 - 40 + dx, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 + 40 + dx, b.y + b.height / 2 + 30, { steps: 6 });
  await page.mouse.up();
  await espera(100);
};
const dirty = (page) => page.evaluate(() => document.getElementById('sc-docname').classList.contains('dirty'));
const toasts = (page) => page.evaluate(() => document.getElementById('sc-toasts').textContent);
const capas = (page) => page.locator('.sc-layer').count();
// huella de los pixeles del lienzo, sin los avisos que pasan por encima ni el anillo
// del pincel, que ademas sigue al mouse de verdad si pasa por la ventana
const foto = async (page) => {
  await page.mouse.move(5, 5);
  await espera(250);
  const url = await page.evaluate(async () => {
    const c = document.getElementById('sc-canvas');
    c.dispatchEvent(new PointerEvent('pointerleave'));
    await new Promise((r) => requestAnimationFrame(r));
    return c.toDataURL();
  });
  return crypto.createHash('sha1').update(url).digest('hex');
};
const evento = (nombre) => app.evaluate(({ BrowserWindow }, n) => {
  BrowserWindow.getAllWindows()[0].emit(n, { preventDefault() {} });
}, nombre);

(async () => {
  try {
    let [page] = await abrir();
    assert.equal(copias().length, 0, 'arranco con copias');
    const vacio = await foto(page);

    // quieto unos segundos, la copia aparece sola
    await dibujar(page);
    await hasta(() => copias().length === 1, 9000, 'la pausa no dejo copia');
    const antes = await foto(page);
    assert.notEqual(antes, vacio, 'la huella no ve el dibujo');
    await matar();
    [page] = await abrir();
    assert.match(await toasts(page), /unsaved drawing is back/, 'no aviso que el dibujo volvio');
    assert(await dirty(page), 'lo recuperado aparecio como guardado');
    assert.equal(await foto(page), antes, 'el dibujo recuperado no es el mismo');
    assert.equal(copias().length, 1, 'recuperar duplico o borro la copia');

    // la bandeja: la copia se pone al dia al esconderse, sin esperar la pausa
    await page.locator('#sc-layer-add').click();
    await dibujar(page, 60);
    const vieja = fs.readFileSync(path.join(dir, copias()[0]), 'utf8').length;
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await hasta(() => fs.readFileSync(path.join(dir, copias()[0]), 'utf8').length !== vieja, 4000,
      'irse a la bandeja no actualizo la copia');
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
    await espera(200);
    await matar();
    [page] = await abrir();
    assert.equal(await capas(page), 2, 'lo de la bandeja volvio sin la capa nueva');

    // Windows avisa que se apaga: lo de recien tambien queda
    await page.locator('#sc-layer-add').click();
    await evento('query-session-end');
    await hasta(() => JSON.parse(fs.readFileSync(path.join(dir, copias()[0]), 'utf8')).layers.length === 3, 4000,
      'apagar Windows no actualizo la copia');

    // guardar la borra, y no toca nada mas
    const file = path.join(tmp, 'a.scrawl');
    await app.evaluate(({ dialog }, r) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: r }); }, file);
    await page.keyboard.press('Control+s');
    await hasta(() => copias().length === 0, 5000, 'guardar no borro la copia');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).rescue, undefined, 'el archivo guardado lleva datos del rescate');

    // un archivo con cambios vuelve con su nombre, y el archivo sigue como estaba
    const guardado = fs.readFileSync(file, 'utf8');
    await dibujar(page, -60);
    await evento('query-session-end');
    await hasta(() => copias().length === 1, 4000, 'no hubo copia del archivo abierto');
    await espera(300);

    // la ventana se cae: vuelve con el dibujo
    const conCambios = await foto(page);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
    await hasta(() => app.evaluate(({ BrowserWindow }) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      if (wc.isCrashed() || wc.isLoading()) return false;
      return wc.executeJavaScript("!!document.querySelector('#sc-app.ready') && document.getElementById('sc-docname').textContent === 'a'");
    }).catch(() => false), 10000, 'la ventana caida volvio sin su dibujo');
    assert.equal(copias().length, 1);
    await matar();
    [page] = await abrir();
    assert.equal(await page.textContent('#sc-docname'), 'a', 'volvio sin el nombre del archivo');
    assert.equal(await foto(page), conCambios, 'el archivo recuperado no trae los cambios');
    assert.equal(fs.readFileSync(file, 'utf8'), guardado, 'recuperar escribio en el archivo');

    // dos ventanas: vuelven las dos
    await page.keyboard.press('Control+t');
    await hasta(() => app.windows().length === 2, 5000, 'no se abrio la segunda');
    const otra = app.windows()[1];
    await otra.waitForSelector('#sc-app.ready');
    await espera(900);
    await dibujar(otra);
    await hasta(() => copias().length === 2, 9000, 'la segunda ventana no dejo copia');
    await espera(300);
    await matar();
    const dos = await abrir(2);
    for (const p of dos) assert(await dirty(p), 'una de las dos volvio vacia');
    const pos = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getBounds()));
    assert(pos.every((b) => b.x > -10000) && pos[0].x !== pos[1].x, 'las ventanas quedaron encimadas o fuera de pantalla');

    // descartar al cerrar borra SU copia
    await dos[0].keyboard.press('Control+w');
    await dos[0].getByRole('button', { name: 'Don’t save' }).click();
    await hasta(() => copias().length === 1, 5000, 'descartar no borro la copia');
    await matar();
    [page] = await abrir();
    assert.equal(app.windows().length, 1, 'volvio lo que se habia descartado');

    // una copia ilegible se aparta, no se borra ni vuelve
    await matar();
    fs.writeFileSync(path.join(dir, copias()[0]), '{roto');
    [page] = await abrir();
    assert.match(await toasts(page), /could not be read/, 'la copia rota no se aviso');
    assert(!(await dirty(page)));
    await hasta(() => copias().length === 1 && copias()[0].endsWith('.broken'), 3000, 'la copia rota no se aparto');

    console.log('[smoke:rescue] lo que esta sin guardar vuelve');
  } finally {
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* ya no esta */ } }
    await espera(700);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
})().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
}).finally(() => process.exit());
