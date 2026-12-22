/* Smoke de las herramientas: que la recta use el pincel que muestra el panel y
 * tenga cursor, que X vuelva al color anterior, que deshacer con la punta apoyada
 * no pierda nada y que reordenar capas se vea moverse. */

const assert = require('node:assert/strict');
const path = require('node:path');
const { _electron: electron } = require('playwright-core');

const appRoot = path.resolve(__dirname, '..');

(async () => {
  let electronApp;
  try {
    electronApp = await electron.launch({ args: [appRoot, '--smoke'], cwd: appRoot });
    const page = await electronApp.firstWindow();
    await page.waitForSelector('#sc-app.ready');
    await page.waitForTimeout(600);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    const box = await page.locator('#sc-canvas').boundingBox();
    const cx = Math.round(box.x + box.width / 2);
    const cy = Math.round(box.y + box.height / 2);
    const hist = () => page.locator('#sc-st-hist').innerText();
    const title = () => page.locator('#sc-brush-title').innerText();
    const hex = () => page.locator('#sc-hex').inputValue();
    const settle = () => page.waitForTimeout(120);
    // cuantos pixeles claros hay en un cuadro de la pantalla alrededor de un punto
    const light = (x, y, r) => page.evaluate(([px, py, rad]) => {
      const c = document.getElementById('sc-canvas');
      const b = c.getBoundingClientRect();
      const k = c.width / b.width;
      const d = c.getContext('2d').getImageData((px - b.left - rad) * k, (py - b.top - rad) * k, rad * 2 * k, rad * 2 * k).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 150) n++;
      return n;
    }, [x, y, r]);

    // ── la recta sigue al ultimo pincel ──
    await page.keyboard.press('p');
    await page.keyboard.press('l');
    assert.match(await title(), /pencil/i, 'el panel de la recta no muestra el lapiz');
    await page.keyboard.press('e');
    await page.keyboard.press('l');
    assert.match(await title(), /pencil/i, 'viniendo de la goma, la recta no volvio al lapiz');

    const size = page.locator('#sc-brush-fields .sc-field__val').first();
    const before = await size.innerText();
    for (let i = 0; i < 40; i++) await page.keyboard.press(']');
    assert.notEqual(await size.innerText(), before, 'los corchetes no cambian el tamano con la recta');

    await page.mouse.move(cx, cy + 150);
    await settle();
    const lejos = await light(cx, cy, 60);
    await page.mouse.move(cx, cy);
    await settle();
    assert(await light(cx, cy, 60) > lejos, 'la recta no dibuja el anillo del cursor');

    // el lapiz es duro: una recta gruesa queda llena hasta cerca de la punta
    await page.mouse.move(cx - 100, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 100, cy, { steps: 8 });
    await page.mouse.up();
    await page.mouse.move(cx, cy + 150);
    await settle();
    assert.match(await hist(), /^1\b/);
    for (const x of [cx - 98, cx, cx + 98]) {
      assert(await light(x, cy, 2) >= 16, `la recta quedo hueca en ${x - cx}`);
    }

    // ── deshacer con la punta apoyada se lleva ese trazo y nada mas ──
    await page.mouse.move(cx - 60, cy + 60);
    await page.mouse.down();
    await page.mouse.move(cx + 60, cy + 60, { steps: 6 });
    await page.keyboard.press('Control+Z');
    await page.mouse.move(cx + 90, cy + 90, { steps: 4 });
    await page.mouse.up();
    await settle();
    assert.match(await hist(), /^1\b/, 'deshacer en pleno trazo dejo el historial mal');

    // ── X vuelve al color anterior, tambien viniendo de la rueda ──
    await page.locator('.sc-swatch[data-tip="#b23c2e"]').click();
    const wheel = await page.locator('#sc-wheel').boundingBox();
    await page.mouse.click(wheel.x + wheel.width / 2 + 10, wheel.y + wheel.height / 2 - 10);
    const elegido = await hex();
    assert.notEqual(elegido, '#b23c2e');
    await page.keyboard.press('x');
    assert.equal(await hex(), '#b23c2e', 'X no volvio al color de antes de la rueda');
    await page.keyboard.press('x');
    assert.equal(await hex(), elegido);

    // ── reordenar capas: la vecina se corre con transicion ──
    await page.keyboard.press('Control+Shift+N');
    await page.waitForTimeout(400);
    const names = () => page.locator('.sc-layer__name').allInnerTexts();
    const orden = await names();
    const first = await page.locator('.sc-layer').first().boundingBox();
    await page.mouse.move(first.x + 120, first.y + first.height / 2);
    await page.mouse.down();
    await page.mouse.move(first.x + 120, first.y + first.height * 1.6, { steps: 5 });
    const running = await page.evaluate(() => document.querySelectorAll('.sc-layer')[1]
      .getAnimations().some((a) => a.transitionProperty === 'transform'));
    assert(running, 'la capa vecina salta en vez de correrse');
    await page.mouse.up();
    await page.waitForTimeout(300);
    assert.deepEqual(await names(), [...orden].reverse(), 'las capas no se reordenaron');

    assert.deepEqual(errors, []);
    console.log('[smoke:tools] recta, cursor, deshacer en pleno trazo, color anterior y capas pasaron');
  } finally {
    if (electronApp) await electronApp.evaluate(({ app }) => app.exit(0)).catch(() => {});
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
