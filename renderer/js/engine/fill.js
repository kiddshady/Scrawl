/* Relleno por region (flood fill).
 *
 * Scanline con pila explicita, no recursion. Un flood fill recursivo sobre un
 * lienzo de 1920x1200 desborda la pila de JavaScript en cuanto la region es
 * grande — son mas de dos millones de llamadas anidadas en el peor caso. La
 * version por lineas recorre cada tramo horizontal completo de una vez y solo
 * apila los tramos vecinos, asi que la pila queda en el orden de la cantidad de
 * tramos, no de pixeles.
 *
 * La muestra se toma del canvas COMPUESTO pero se pinta en la capa activa. Es lo
 * que uno espera: rellenas dentro de las lineas que ves, aunque esas lineas
 * vivan en otra capa. */

/* Compara dos pixeles con tolerancia. La distancia incluye el alpha porque si no
 * el relleno se escaparia por las zonas transparentes tratandolas como iguales a
 * cualquier color. */
function near(data, i, r, g, b, a, tol) {
  const dr = data[i] - r;
  const dg = data[i + 1] - g;
  const db = data[i + 2] - b;
  const da = data[i + 3] - a;
  return (dr * dr + dg * dg + db * db + da * da) <= tol;
}

/* El borde del relleno.
 *
 * Una linea suavizada tiene en el canto pixeles a medio camino entre el fondo y
 * su color. El relleno frena ahi, porque ya no se parecen al fondo, y quedaba un
 * halo del color de antes entre la linea y el relleno. Aca se cambia, en esos
 * pixeles, la parte de fondo por el color nuevo y se deja la parte de linea.
 *
 * Se avanza desde la region solo mientras los pixeles se alejan del fondo, o sea
 * subiendo hacia el centro de la linea. En la cima se frena: asi nunca cruza al
 * otro lado, por fina que sea.
 *
 * Todo va con el color premultiplicado: sin eso, un pixel blanco casi
 * transparente cuenta como lejisimos de uno transparente.
 *
 * Devuelve un Map de indice de pixel a [r, g, b, a]. */
const EDGE_REACH = 8;   // hasta donde sube: alcanza para el canto de un pincel blando

function softEdge({ src, und, mask, w, h, box, seed, fill }) {
  const out = new Map();
  const at = (d, i) => {
    const a = d[i + 3] / 255;
    return [d[i] * a, d[i + 1] * a, d[i + 2] * a, d[i + 3]];
  };
  const base = at(src, seed);
  const far = (i) => {
    const p = i * 4, a = src[p + 3] / 255;
    return Math.hypot(src[p] * a - base[0], src[p + 1] * a - base[1], src[p + 2] * a - base[2], src[p + 3] - base[3]);
  };
  const around = (i) => {
    const y = (i / w) | 0, x = i - y * w, n = [];
    if (x > 0) n.push(i - 1);
    if (x < w - 1) n.push(i + 1);
    if (y > 0) n.push(i - w);
    if (y < h - 1) n.push(i + w);
    return n;
  };

  const ub = at(und, seed);
  const mix = (i) => {
    const P = at(und, i * 4);
    let c;
    if (ub[3] < 8) {
      // fondo transparente: es la linea apoyada sobre el relleno, exacto
      const k = 1 - P[3] / 255;
      c = [P[0] + fill[0] * k, P[1] + fill[1] * k, P[2] + fill[2] * k, 255];
    } else {
      // fondo pintado: el color de la linea se busca cuesta arriba
      let top = i, d = far(i);
      for (let s = 0; s < EDGE_REACH; s++) {
        let best = -1;
        for (const n of around(top)) { const f = far(n); if (f > d) { d = f; best = n; } }
        if (best < 0) break;
        top = best;
      }
      const L = at(und, top * 4);
      let dot = 0, len = 0;
      for (let k = 0; k < 4; k++) { const v = L[k] - ub[k]; dot += (P[k] - ub[k]) * v; len += v * v; }
      const t = len < 1 ? 0 : Math.max(0, Math.min(1, dot / len));
      c = [0, 1, 2].map((k) => fill[k] * (1 - t) + L[k] * t);
      c.push(255 * (1 - t) + L[3] * t);
    }
    const a = c[3] / 255 || 1;
    out.set(i, [c[0] / a, c[1] / a, c[2] / a, c[3]]);
  };

  let front = [];
  for (let y = box[1]; y <= box[3]; y++) {
    for (let x = box[0]; x <= box[2]; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      if ((x > 0 && !mask[i - 1]) || (x < w - 1 && !mask[i + 1])
        || (y > 0 && !mask[i - w]) || (y < h - 1 && !mask[i + w])) front.push(i);
    }
  }
  // el canto de adentro entro por tolerancia, pero ya puede tener algo de linea
  for (const i of front) if (far(i) > 2) mix(i);

  for (let r = 0; r < EDGE_REACH && front.length; r++) {
    const next = [];
    for (const i of front) {
      const d = far(i);
      for (const n of around(i)) {
        if (mask[n] || out.has(n) || far(n) <= d + 2) continue;
        mix(n);
        next.push(n);
      }
    }
    front = next;
  }
  return out;
}

/* Rellena la region conectada que contiene (sx, sy).
 *
 * sample: canvas de donde leer los limites (normalmente el compuesto)
 * under:  lo que se ve hasta la capa activa, para mezclar el borde; sin el, sample
 * target: capa donde pintar
 * Devuelve el bbox afectado, o null si no se toco nada. */
export function floodFill({ sample, under = sample, target, x: sx, y: sy, color, tolerance = 0.15, contiguous = true }) {
  const w = sample.width;
  const h = sample.height;
  sx = Math.floor(sx);
  sy = Math.floor(sy);
  if (sx < 0 || sy < 0 || sx >= w || sy >= h) return null;

  const src = sample.getContext('2d', { willReadFrequently: true })
    .getImageData(0, 0, w, h).data;

  const si = (sy * w + sx) * 4;
  const r0 = src[si], g0 = src[si + 1], b0 = src[si + 2], a0 = src[si + 3];

  // la tolerancia entra 0..1 y se usa como distancia al cuadrado sobre 4 canales
  const tol = (tolerance * 255) * (tolerance * 255) * 4;

  const mask = new Uint8Array(w * h);
  let minX = sx, maxX = sx, minY = sy, maxY = sy;
  let touched = 0;

  if (!contiguous) {
    // modo global: pinta todo pixel parecido, conectado o no
    for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
      if (near(src, p, r0, g0, b0, a0, tol)) {
        mask[i] = 1;
        touched++;
        const y = (i / w) | 0, x = i - y * w;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  } else {
    const stack = [sx, sy];
    while (stack.length) {
      const y = stack.pop();
      const x = stack.pop();
      const row = y * w;
      if (mask[row + x]) continue;

      // extender el tramo hacia la izquierda y la derecha
      let left = x;
      while (left > 0 && !mask[row + left - 1] && near(src, (row + left - 1) * 4, r0, g0, b0, a0, tol)) left--;
      let right = x;
      while (right < w - 1 && !mask[row + right + 1] && near(src, (row + right + 1) * 4, r0, g0, b0, a0, tol)) right++;

      for (let i = left; i <= right; i++) {
        mask[row + i] = 1;
        touched++;
      }
      if (left < minX) minX = left;
      if (right > maxX) maxX = right;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      /* Apilar solo un punto por tramo vecino contiguo, no cada pixel: es lo que
       * mantiene la pila chica. */
      for (const ny of [y - 1, y + 1]) {
        if (ny < 0 || ny >= h) continue;
        const nrow = ny * w;
        let i = left;
        while (i <= right) {
          if (!mask[nrow + i] && near(src, (nrow + i) * 4, r0, g0, b0, a0, tol)) {
            stack.push(i, ny);
            // saltar el resto de este tramo vecino: ya quedo representado
            while (i <= right && near(src, (nrow + i) * 4, r0, g0, b0, a0, tol)) i++;
          } else i++;
        }
      }
    }
  }

  if (!touched) return null;

  const cr = parseInt(color.slice(1, 3), 16);
  const cg = parseInt(color.slice(3, 5), 16);
  const cb = parseInt(color.slice(5, 7), 16);

  const edge = softEdge({
    src, mask, w, h, box: [minX, minY, maxX, maxY], seed: si, fill: [cr, cg, cb],
    und: under === sample ? src
      : under.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data,
  });
  for (const i of edge.keys()) {
    const y = (i / w) | 0, x = i - y * w;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }

  const rect = { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };

  /* Se pinta a traves de un canvas intermedio del tamano del bbox y se compone
   * con drawImage, en vez de escribir con putImageData sobre la capa: putImageData
   * REEMPLAZA los pixeles y borraria lo que hubiera debajo dentro del bbox pero
   * fuera de la region rellenada. */
  const patch = document.createElement('canvas');
  patch.width = rect.w;
  patch.height = rect.h;
  const pctx = patch.getContext('2d');
  const pimg = pctx.createImageData(rect.w, rect.h);
  const pd = pimg.data;

  for (let y = 0; y < rect.h; y++) {
    for (let x = 0; x < rect.w; x++) {
      if (!mask[(y + rect.y) * w + (x + rect.x)]) continue;
      const p = (y * rect.w + x) * 4;
      pd[p] = cr; pd[p + 1] = cg; pd[p + 2] = cb; pd[p + 3] = 255;
    }
  }

  /* El borde trae el color ya mezclado: reemplaza al pixel en vez de sumarse.
   * Por eso antes se lo borra de la capa. */
  if (edge.size) {
    const hole = pctx.createImageData(rect.w, rect.h);
    for (const [i, c] of edge) {
      const y = (i / w) | 0;
      const p = ((y - rect.y) * rect.w + (i - y * w - rect.x)) * 4;
      pd[p] = c[0]; pd[p + 1] = c[1]; pd[p + 2] = c[2]; pd[p + 3] = c[3];
      hole.data[p + 3] = 255;
    }
    pctx.putImageData(hole, 0, 0);
    target.ctx.save();
    target.ctx.globalCompositeOperation = 'destination-out';
    target.ctx.drawImage(patch, rect.x, rect.y);
    target.ctx.restore();
  }
  pctx.putImageData(pimg, 0, 0);

  target.ctx.drawImage(patch, rect.x, rect.y);
  target.rev++;

  return rect;
}
