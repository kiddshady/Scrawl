/* Smoke de lo que protege el dibujo: que New y Open pregunten antes de
 * descartar, que guardar no deje temporales ni marque limpio lo que no se
 * escribio, que un guardado fallido se diga, y que Escape cancele de verdad.
 * Corre con carpeta de datos propia, sin tocar la app instalada. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright-core');

const appRoot = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scrawl-guard-'));

(async () => {
  let app;
  try {
    const env = { ...process.env, SCRAWL_USER_DATA: path.join(tmp, 'ud') };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ args: [appRoot, '--smoke'], cwd: appRoot, env });
    const page = await app.firstWindow();
    await page.waitForSelector('#sc-app.ready');
    await page.waitForTimeout(800);

    const dirty = () => page.evaluate(() => document.getElementById('sc-docname').classList.contains('dirty'));
    const modal = () => page.locator('.sc-veil.show .sc-modal').count();
    const toasts = () => page.evaluate(() => document.getElementById('sc-toasts').textContent);
    const dibujar = async () => {
      const b = await page.locator('#sc-canvas').boundingBox();
      await page.mouse.move(b.x + b.width / 2 - 40, b.y + b.height / 2);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width / 2 + 40, b.y + b.height / 2 + 30, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(100);
    };
    // el dialogo nativo se reemplaza: contesta la ruta que se le diga
    const guardarEn = (p) => app.evaluate(({ dialog }, ruta) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: ruta });
    }, p);

    // la ventana entra en el escritorio
    const cabe = await app.evaluate(({ BrowserWindow, screen }) => {
      const b = BrowserWindow.getAllWindows()[0].getBounds();
      const w = screen.getPrimaryDisplay().workArea;
      return b.width <= w.width && b.height <= w.height && b.y >= w.y;
    });
    assert(cabe, 'la ventana no entra en el escritorio');

    // New con el dibujo limpio no pregunta; sucio si
    await page.keyboard.press('Control+n');
    await page.waitForTimeout(400);
    assert.equal(await modal(), 0, 'New pregunto sin nada que perder');
    await dibujar();
    assert(await dirty(), 'dibujar no marco el documento');
    await page.keyboard.press('Control+n');
    await page.waitForTimeout(400);
    assert.equal(await modal(), 1, 'New descarto el dibujo sin preguntar');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    assert(await dirty(), 'cancelar New perdio el dibujo');

    // un guardado que falla se dice y no limpia
    await guardarEn(path.join(tmp, 'no-existe', 'a.scrawl'));
    await page.keyboard.press('Control+s');
    await page.waitForTimeout(700);
    assert.match(await toasts(), /Could not save/, 'el guardado fallido no se aviso');
    assert(await dirty(), 'el guardado fallido marco limpio');

    // guardar desde la pregunta: escribe, sin temporales, y recien ahi reemplaza
    const file = path.join(tmp, 'a.scrawl');
    fs.writeFileSync(file, 'viejo');
    await guardarEn(file);
    await page.keyboard.press('Control+n');
    await page.waitForTimeout(400);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1500);
    assert(JSON.parse(fs.readFileSync(file, 'utf8')).layers.length > 0, 'el archivo guardado no es un dibujo');
    assert.deepEqual(fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp')), [], 'quedo un temporal');
    assert(!(await dirty()), 'New despues de guardar quedo sucio');
    assert.equal(await page.textContent('#sc-docname'), 'Untitled');

    // abrir desde el Explorador pregunta igual
    await dibujar();
    await app.evaluate(({ BrowserWindow }, d) => {
      BrowserWindow.getAllWindows()[0].webContents.send('file:open-external', d);
    }, { json: fs.readFileSync(file, 'utf8'), path: file });
    await page.waitForTimeout(700);
    assert.equal(await modal(), 1, 'Open descarto el dibujo sin preguntar');
    await page.getByRole('button', { name: 'Don’t save' }).click();
    await page.waitForTimeout(700);
    assert.equal(await page.textContent('#sc-docname'), 'a');

    // lo dibujado mientras se escribe sigue sin guardar
    await dibujar();
    await app.evaluate(({ ipcMain }) => {
      const real = ipcMain._invokeHandlers.get('file:save-doc');
      ipcMain.removeHandler('file:save-doc');
      ipcMain.handle('file:save-doc', async (...a) => {
        await new Promise((r) => setTimeout(r, 900));
        return real(...a);
      });
    });
    await page.keyboard.press('Control+s');
    await page.waitForTimeout(150);
    await dibujar();
    await page.waitForTimeout(1500);
    assert(await dirty(), 'un trazo hecho mientras guardaba quedo como guardado');

    // Escape al renombrar una capa cancela; Enter guarda
    const name = page.locator('.sc-layer__name').first();
    const antes = await name.textContent();
    const enLista = () => page.locator('.sc-layer__name').first().textContent();
    await name.dblclick();
    assert.equal(await page.locator('.sc-layer__name input').count(), 1, 'el doble clic no abre el nombre');
    await page.keyboard.type('zzz');
    await page.keyboard.press('Escape');
    await page.locator('.sc-layer__eye').first().click();   // rehace o sincroniza la lista
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(200);
    assert.equal(await enLista(), antes, 'Escape guardo el nombre');
    await page.locator('.sc-layer__name').first().dblclick();
    await page.keyboard.type('Tinta');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    assert.equal(await enLista(), 'Tinta', 'Enter no renombro');

    // Escape con el desplegable abierto cierra la lista y no el dialogo
    await page.keyboard.press('Control+Alt+C');
    await page.waitForTimeout(400);
    await page.locator('.sc-modal .sc-select__btn').first().click();
    await page.waitForTimeout(250);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    assert.equal(await modal(), 1, 'Escape en el desplegable cerro el dialogo');
    assert.equal(await page.locator('.sc-select__pop.show').count(), 0, 'el desplegable quedo abierto');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    assert.equal(await modal(), 0);

    // una vuelta de rueda en la opacidad es un solo paso de deshacer
    const op = () => page.locator('.sc-layer.on .sc-layer__sub').textContent();
    const opAntes = await op();
    await page.locator('#sc-layer-op').hover();
    for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 100);
    await page.waitForTimeout(100);
    if (await op() !== opAntes) {
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(150);
      assert.equal(await op(), opAntes, 'la rueda dejo mas de un paso');
    } else assert.fail('la rueda no movio la opacidad: el selector no es');

    // sin ningun paso previo, el primer Ctrl+Z ya deshace la rueda
    await page.keyboard.press('Control+n');
    await page.waitForTimeout(400);
    if (await modal()) await page.getByRole('button', { name: 'Don’t save' }).click();
    await page.waitForTimeout(700);
    await page.locator('#sc-layer-op').hover();
    await page.mouse.wheel(0, 100);
    assert.notEqual(await op(), opAntes, 'la rueda no movio la opacidad');
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(100);
    assert.equal(await op(), opAntes, 'el primer Ctrl+Z no deshizo la rueda');

    // una ventana que se cae vuelve sola
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
    let viva = false;
    for (let i = 0; i < 40 && !viva; i++) {
      await new Promise((r) => setTimeout(r, 250));
      viva = await app.evaluate(({ BrowserWindow }) => {
        const wc = BrowserWindow.getAllWindows()[0].webContents;
        if (wc.isCrashed() || wc.isLoading()) return false;
        return wc.executeJavaScript(`!!document.querySelector('#sc-app.ready') && location.search.includes('recovered')`);
      }).catch(() => false);
    }
    assert(viva, 'la ventana caida no volvio');

    console.log('[smoke:guard] el dibujo esta protegido');
  } finally {
    // con un dibujo sucio el cierre preguntaria: se sale directo
    if (app) await app.evaluate(({ app: a }) => a.exit(0)).catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
})().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
