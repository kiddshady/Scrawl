/* Copia de rescate: lo que esta sin guardar, escrito en disco cada tanto.
 *
 * No es un guardado: el archivo del dibujo no se toca. Es una copia aparte que
 * existe solo mientras hay cambios sin guardar, y con la que la app vuelve a
 * abrirse si Windows se apago, se corto la luz o la ventana se cayo.
 *
 * No puede notarse al dibujar, y de ahi sale todo lo demas:
 *   - espera una pausa de la mano, y nunca arranca con la punta apoyada;
 *   - codifica las capas con toBlob, que no frena el hilo como toDataURL;
 *   - guarda lo codificado por capa: con diez capas y una tocada, codifica una. */

const PAUSE = 4000;      // quieto este rato, se escribe
const GAP = 15000;       // y sin pausas, igual cada tanto; nunca mas seguido que esto
const RETRY = 400;       // la punta esta apoyada: se reintenta

/* doc       el documento vivo
 * busy()    si hay un gesto en curso
 * extra()   capa que todavia no esta en el documento (la imagen flotando), o null
 * path()    archivo del dibujo, o null si nunca se guardo
 * onFail()  no se pudo escribir la copia */
export function initRescue({ doc, busy, extra, path, onFail }) {
  const cache = new WeakMap();   // capa -> { rev, data }
  let timer = 0;
  let since = 0;          // desde cuando hay cambios sin copiar; 0 = ninguno
  let lastWrite = -GAP;
  let epoch = 0;          // sube al descartar: lo que se estaba codificando ya no vale
  let onDisk = false;
  let writing = null;

  function encode(layer) {
    const hit = cache.get(layer);
    if (hit && hit.rev === layer.rev) return hit.data;
    const data = dataURL(layer.canvas);
    cache.set(layer, { rev: layer.rev, data });
    data.catch(() => cache.delete(layer));
    return data;
  }

  // la foto se saca entera en este turno; lo que tarda es codificarla
  async function snapshot() {
    const pending = [];
    const json = doc.describe((l) => { pending.push(encode(l)); return null; });
    const floating = extra();
    if (floating) {
      json.layers.push({
        name: floating.name, opacity: floating.opacity, visible: true, blend: floating.blend, data: null,
      });
      json.activeIndex = json.layers.length - 1;
      pending.push(dataURL(floating.canvas));
    }
    json.rescue = { path: path() };
    const data = await Promise.all(pending);
    data.forEach((d, i) => { json.layers[i].data = d; });
    return JSON.stringify(json);
  }

  async function write() {
    clearTimeout(timer);
    timer = 0;
    const mine = epoch;
    since = 0;
    try {
      const json = await snapshot();
      if (mine !== epoch) return;
      onDisk = true;
      const res = await window.scrawl.rescue.write(json);
      if (!res.ok) throw new Error(res.error);
    } catch (err) {
      console.error(err);
      if (mine === epoch) onFail();
    }
    lastWrite = performance.now();
  }

  // de a una: la que llega mientras se escribe otra espera su turno
  function run() {
    writing = (writing || Promise.resolve()).then(() => (since ? write() : null));
    return writing;
  }

  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (busy()) schedule(RETRY);
      else run();
    }, Math.max(0, delay));
  }

  window.scrawl.rescue.onNow(() => { if (since) run(); });

  return {
    /* Hubo un cambio. */
    touch() {
      const now = performance.now();
      if (!since) since = now;
      schedule(Math.max(lastWrite + GAP, Math.min(now + PAUSE, since + GAP)) - now);
    },

    /* Ya no hay nada sin guardar. */
    clear() {
      clearTimeout(timer);
      epoch++;
      since = 0;
      if (onDisk) window.scrawl.rescue.clear();
      onDisk = false;
    },

    /* Lo que quedo de la vez anterior, ya leido: { data } o null. Con failed la
     * copia estaba, pero no se pudo abrir. */
    async load(parse) {
      let res = null;
      try {
        res = await window.scrawl.rescue.load();
        if (!res) return null;
        if (!res.ok) throw new Error(res.error);
        const json = JSON.parse(res.json);
        const loaded = await parse(json);
        return { doc: loaded, path: json.rescue?.path || null };
      } catch (err) {
        console.error(err);
        if (res?.ok) window.scrawl.rescue.broken();
        return { failed: true };
      }
    },

    /* El dibujo recuperado ya esta en pantalla: su copia sigue siendo la buena
     * hasta que se guarde o se descarte. */
    adopt() { onDisk = true; },
  };
}

async function dataURL(canvas) {
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
  if (!blob) throw new Error('no se pudo codificar la capa');
  return new Promise((res, rej) => {
    const reader = new FileReader();
    reader.onload = () => res(reader.result);
    reader.onerror = () => rej(reader.error);
    reader.readAsDataURL(blob);
  });
}
