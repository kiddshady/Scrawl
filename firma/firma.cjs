'use strict';

// Rad · la firma de las actualizaciones (IPC-1 de la auditoría de BlackCode,
// 9/12/2026).
//
// Sin esto, electron-updater instala lo que haya en el repo de releases: el
// sha512 del latest.yml viene del mismo release que el instalador, así que no
// dice QUIÉN lo armó. Quien pudiera publicar en el repo (el token de `gh` de
// una PC, la cuenta de GitHub) repartía un .exe a todas las apps instaladas.
//
// Ahora cada release lleva una firma ed25519 hecha con una clave propia, que
// vive fuera del repo (el repo es público). La pública viaja adentro de
// @rad/core (clave-actualizaciones.cjs).
//
// Qué se firma, renglón por renglón (mensaje()):
//   rad-update-v1
//   <appId>       la identidad de la app (com.umbrovex.…): la firma de una
//                 app no sirve para otra, aunque compartan la clave
//   <versión>     la del latest.yml: un instalador viejo y firmado no se
//                 puede volver a servir como «versión nueva»
//   <sha512>      el del .exe, en base64; el que verifica lo CALCULA del
//                 archivo bajado, no lo lee del latest.yml
//
// Dónde viaja: un campo más del latest.yml (`radSignature: <base64>`). El
// updater ya baja ese archivo y lo entrega entero (js-yaml), así que la
// firma llega con la info de la versión, sin otro pedido y sin adivinar URLs
// por proveedor. Las instaladas viejas ignoran el campo.
//
// Lo usan los dos lados: tools/release.mjs firma y el updater verifica.

const crypto = require('node:crypto');
const fs = require('node:fs');

const FORMATO = 'rad-update-v1';
const CAMPO = 'radSignature';

/** Lo que se firma. Ningún dato puede traer un salto de renglón. */
function mensaje({ appId, version, sha512 }) {
  for (const [k, v] of Object.entries({ appId, version, sha512 })) {
    if (typeof v !== 'string' || !v || /[\r\n]/.test(v)) throw new Error(`firma: ${k} inválido`);
  }
  return Buffer.from(`${FORMATO}\n${appId}\n${version}\n${sha512}\n`, 'utf8');
}

const sha512Sync = (file) => crypto.createHash('sha512').update(fs.readFileSync(file)).digest('base64');

function sha512(file) {
  return new Promise((ok, mal) => {
    const h = crypto.createHash('sha512');
    fs.createReadStream(file).on('error', mal).on('data', (d) => h.update(d)).on('end', () => ok(h.digest('base64')));
  });
}

function clavePublica(b64) {
  const key = crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('la clave pública no es ed25519');
  return key;
}

/** La pública de una privada, en el formato de clave-actualizaciones.cjs. */
const publicaDe = (privada) => crypto.createPublicKey(privada).export({ format: 'der', type: 'spki' }).toString('base64');

/** Firma (base64). `privada` es un KeyObject ed25519. */
function firmar(privada, datos) {
  if (privada?.asymmetricKeyType !== 'ed25519') throw new Error('firma: la clave privada no es ed25519');
  return crypto.sign(null, mensaje(datos), privada).toString('base64');
}

/** La versión `a` es mayor que `b` (x.y.z; una prerelease va antes que la final). */
function mayor(a, b) {
  const partes = (v) => {
    const [num, pre = null] = String(v).split('-', 2);
    return { n: num.split('.').map((x) => Number.parseInt(x, 10) || 0), pre };
  };
  const A = partes(a);
  const B = partes(b);
  for (let i = 0; i < 3; i++) if ((A.n[i] ?? 0) !== (B.n[i] ?? 0)) return (A.n[i] ?? 0) > (B.n[i] ?? 0);
  if (A.pre === B.pre) return false;
  if (A.pre == null) return true;
  if (B.pre == null) return false;
  return A.pre > B.pre;
}

/**
 * Decide con el hash ya calculado. Nunca tira: devuelve
 *   { ok: true }  o  { ok: false, motivo, detalle }
 * motivo: 'sin-clave' (la app no trae clave pública) | 'sin-app' | 'sin-version'
 *       | 'version' (no es más nueva que la instalada) | 'sin-firma' | 'firma'
 */
function comprobar({ sha512: hash, info, appId, current = null, publicKey }) {
  if (!publicKey) return { ok: false, motivo: 'sin-clave', detalle: 'esta versión no trae la clave para verificar actualizaciones' };
  if (!appId) return { ok: false, motivo: 'sin-app', detalle: 'la app no dijo su appId' };
  const version = info?.version;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) return { ok: false, motivo: 'sin-version', detalle: 'el latest.yml no trae una versión válida' };
  if (current && !mayor(version, current)) return { ok: false, motivo: 'version', detalle: `la ${version} no es más nueva que la ${current}` };
  const firma = info?.[CAMPO];
  if (typeof firma !== 'string' || !firma) return { ok: false, motivo: 'sin-firma', detalle: `la ${version} no viene firmada` };
  const sig = Buffer.from(firma, 'base64');
  if (sig.length !== 64) return { ok: false, motivo: 'firma', detalle: `la firma de la ${version} está mal formada` };
  let ok = false;
  try {
    ok = crypto.verify(null, mensaje({ appId, version, sha512: hash }), clavePublica(publicKey), sig);
  } catch {
    ok = false;
  }
  return ok ? { ok: true } : { ok: false, motivo: 'firma', detalle: `la firma de la ${version} no corresponde a este instalador` };
}

const sinArchivo = (file) => !file || !fs.existsSync(file);

/** Verifica un instalador bajado contra su info (la del latest.yml). */
async function verificar({ file, info, appId, current, publicKey }) {
  if (sinArchivo(file)) return { ok: false, motivo: 'sin-archivo', detalle: 'no está el instalador bajado' };
  let hash;
  try { hash = await sha512(file); } catch (err) { return { ok: false, motivo: 'sin-archivo', detalle: String(err?.message ?? err) }; }
  return comprobar({ sha512: hash, info, appId, current, publicKey });
}

/** Lo mismo, sincrónico: el instalar del updater lo es (lo llama el cierre). */
function verificarSync({ file, info, appId, current, publicKey }) {
  if (sinArchivo(file)) return { ok: false, motivo: 'sin-archivo', detalle: 'no está el instalador bajado' };
  let hash;
  try { hash = sha512Sync(file); } catch (err) { return { ok: false, motivo: 'sin-archivo', detalle: String(err?.message ?? err) }; }
  return comprobar({ sha512: hash, info, appId, current, publicKey });
}

/** ¿La info trae una firma? Para no ofrecer bajar 100 MB que después no se instalan. */
const traeFirma = (info) => typeof info?.[CAMPO] === 'string' && info[CAMPO].length > 0;

/** Pone (o reemplaza) la firma en el texto de un latest.yml. */
function ponerEnYml(yml, firma) {
  const sin = yml.replace(new RegExp(`^${CAMPO}:.*\\r?\\n?`, 'm'), '');
  return `${sin.replace(/\s*$/, '')}\n${CAMPO}: ${firma}\n`;
}

/** Los campos de un latest.yml que usa el release (sin depender de js-yaml). */
function leerYml(yml) {
  const campo = (k) => yml.match(new RegExp(`^${k}:\\s*'?([^'\\r\\n]+)'?\\s*$`, 'm'))?.[1].trim() ?? null;
  return { path: campo('path'), sha512: campo('sha512'), version: campo('version'), [CAMPO]: campo(CAMPO) };
}

module.exports = {
  CAMPO, FORMATO, mensaje, firmar, comprobar, verificar, verificarSync, traeFirma,
  ponerEnYml, leerYml, publicaDe, clavePublica, mayor, sha512, sha512Sync,
};
