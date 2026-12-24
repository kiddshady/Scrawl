/* Smoke de lo que se cruza: una imagen flotando con las acciones de capa y con
 * New, fusionar con capas ocultas, los botones laterales del mouse, el portapapeles
 * que falla y la seleccion despues de deshacer un cambio de hoja.
 * No toca el portapapeles real: la imagen entra por el dialogo de importar. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright-core');

const appRoot = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scrawl-edits-'));

(async () => {
  let app;
  try {
    const env = { ...process.env, SCRAWL_USER_DATA: path.join(tmp, 'ud') };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ args: [appRoot, '--smoke'], cwd: appRoot, env });
    const page = await app.firstWindow();
    await page.waitForSelector('#sc-app.ready');
    await page.waitForTimeout(900);

    const b = await page.locator('#sc-canvas').boundingBox();
    const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
    const espera = (ms = 200) => page.waitForTimeout(ms);
    const dibujar = async (dx = 0) => {
      await page.mouse.move(cx - 40 + dx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + 40 + dx, cy + 30, { steps: 6 });
      await page.mouse.up();
      await espera(100);
    };
    const nombres = () => page.locator('.sc-layer__name').allTextContents();
    const pasos = async () => parseInt(await page.textContent('#sc-st-hist'), 10);
    const modal = () => page.locator('.sc-veil.show .sc-modal').count();
    const dirty = () => page.evaluate(() => document.getElementById('sc-docname').classList.contains('dirty'));
    const toasts = () => page.evaluate(() => document.getElementById('sc-toasts').textContent);
    const flotando = () => page.locator('#sc-st-hint').textContent().then((t) => /Enter to place/.test(t));

    await app.evaluate(({ dialog }, r) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [r] });
    }, path.join(appRoot, 'build', 'icon.png'));
    const importar = async () => {
      await page.getByText('File', { exact: true }).first().click();
      await page.getByText('Import Image…').click();
      for (let i = 0; i < 40 && !(await flotando()); i++) await espera(100);
      assert(await flotando(), 'la imagen no quedo flotando');
    };

    // una imagen flotando es trabajo sin guardar
    await importar();
    assert(await dirty(), 'la imagen flotando no cuenta como cambio');
    await page.keyboard.press('Control+n');
    await espera(400);
    assert.equal(await modal(), 1, 'New se llevo la imagen sin preguntar');
    await page.keyboard.press('Escape');
    await espera(500);
    assert(await flotando(), 'cancelar New perdio la imagen');
    await page.keyboard.press('Escape');
    await espera();
    assert(!(await flotando()) && !(await dirty()), 'descartar la imagen dejo el documento sucio');

    // las acciones de capa van a la capa elegida, no a la imagen que aterriza
    await dibujar();
    await page.locator('#sc-layer-add').click();
    await dibujar(50);
    const [segunda, fondo] = await nombres();
    await importar();
    await page.locator('#sc-layer-del').click();
    await espera(500);
    assert.deepEqual(await nombres(), ['icon', fondo], `Delete no borro ${segunda}`);
    await page.keyboard.press('Control+z');
    await espera();
    assert.deepEqual(await nombres(), ['icon', segunda, fondo], 'deshacer no devolvio la capa');
    await page.keyboard.press('Control+z');
    await espera();
    assert.deepEqual(await nombres(), [segunda, fondo]);

    await importar();
    await page.locator('#sc-layer-dup').click();
    await espera(500);
    assert.deepEqual(await nombres(), ['icon', `${segunda} copy`, segunda, fondo], 'Duplicate no copio la elegida');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    await espera();

    await importar();
    await page.keyboard.press('Control+e');
    await espera(500);
    assert.deepEqual(await nombres(), ['icon', fondo], 'Merge Down no fusiono la elegida');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    await espera();
    assert.deepEqual(await nombres(), [segunda, fondo], 'deshacer el merge no devolvio las capas');

    // fusionar con una oculta no hace nada, y lo dice
    for (const cual of [0, 1]) {
      await page.locator('.sc-layer__eye').nth(cual).click();
      await espera();
      const n = await pasos();
      await page.keyboard.press('Control+e');
      await espera();
      assert.equal(await pasos(), n, 'fusiono con una capa oculta');
      assert.match(await toasts(), /hidden — show it to merge/);
      await page.locator('.sc-layer__eye').nth(cual).click();
      await espera();
    }

    // los laterales del mouse no dibujan
    const cdp = await page.context().newCDPSession(page);
    const n = await pasos();
    for (const [button, buttons, suma] of [['back', 8, 0], ['forward', 16, 0], ['left', 1, 1]]) {
      const ev = (type, x, bs) => cdp.send('Input.dispatchMouseEvent', { type, x, y: cy, button, buttons: bs, clickCount: 1 });
      await ev('mousePressed', cx, buttons);
      await ev('mouseMoved', cx + 40, buttons);
      await ev('mouseReleased', cx + 40, 0);
      await espera(150);
      assert.equal(await pasos(), n + suma, `el boton ${button} ${suma ? 'no dibuja' : 'dibuja'}`);
    }

    // el portapapeles que falla se dice
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('clipboard:read-image');
      ipcMain.handle('clipboard:read-image', async () => { throw new Error('ocupado'); });
    });
    await page.keyboard.press('Control+v');
    await espera(400);
    assert.match(await toasts(), /Could not read the clipboard/, 'el portapapeles fallo en silencio');

    // cambiar la hoja y deshacer no deja una seleccion de la hoja que se fue
    await page.keyboard.press('Control+Alt+c');
    await espera(500);
    const ancho = page.locator('.sc-modal input').first();
    await ancho.fill('6000');
    await page.keyboard.press('Tab');
    await page.locator('.sc-modal button', { hasText: /Resize|Apply/ }).last().click();
    await espera(900);
    assert.match(await page.textContent('#sc-st-size'), /^6000/, 'la hoja no cambio');
    await page.locator('[data-tool="select"]').click();
    await page.mouse.move(cx + 120, cy - 40);
    await page.mouse.down();
    await page.mouse.move(cx + 180, cy + 40, { steps: 5 });
    await page.mouse.up();
    await espera();
    assert.match(await page.textContent('#sc-st-hint'), /^Selected/);
    await page.keyboard.press('Control+z');
    await espera(400);
    const antes = await toasts();
    await page.keyboard.press('Control+x');
    await espera(300);
    assert.equal(await toasts(), antes, 'la seleccion siguio viva fuera de la hoja');

    console.log('[smoke:edits] cada accion cae donde uno la apunta');
  } finally {
    if (app) await app.evaluate(({ app: a }) => a.exit(0)).catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
})().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
