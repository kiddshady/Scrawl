'use strict';

// La firma de las actualizaciones para una app que NO está hecha con Rad
// (Scrawl, Umbral, Calco). Es lo que hace packages/core/main/updater.cjs, sin
// el resto del núcleo: nada se instala sin la firma de Fran.
//
// Este archivo, firma.cjs y clave-actualizaciones.cjs se COPIAN a la carpeta
// firma/ de cada app con `node tools/firma-suelta/copiar.mjs <app>`. No se
// editan allá: tools/release.mjs no publica si una copia cambió. Lo único
// propio de la app es app.cjs, con su appId.
//
// Se mira en tres lugares:
//   1. ofrecible(info): una versión sin firma no se ofrece bajar;
//   2. bajada(info): al terminar de bajar se calcula el hash del archivo; si no
//      verifica se borra y no queda lista;
//   3. el install del updater, que llaman quitAndInstall y la instalación sola
//      al cerrar la app. Es la barrera que cuenta; las otras avisan antes.

const fs = require('node:fs');
const firma = require('./firma.cjs');
const { CLAVE_PUBLICA } = require('./clave-actualizaciones.cjs');

/**
 * @param u          el autoUpdater de electron-updater
 * @param appId      el de app.cjs
 * @param actual     () => la versión instalada
 * @param alRechazar (version, motivo) => void, para decirlo en pantalla
 * @param publicKey  solo para los tests
 */
function ponerBarrera(u, { appId, actual, alRechazar = () => {}, publicKey = CLAVE_PUBLICA }) {
  // Sin install que tapar no hay barrera: mejor no tener actualizaciones.
  if (typeof u?.install !== 'function') throw new Error('firma: este updater no tiene install()');
  const datos = (file, info) => ({ file, info, appId, current: actual(), publicKey });
  const archivo = () => u.installerPath ?? null;
  const infoBajada = () => u.downloadedUpdateHelper?.versionInfo ?? null;

  function rechazar(info, r) {
    const version = info?.version ?? '?';
    console.warn(`[update] ${version} rechazada: ${r.motivo} (${r.detalle})`);
    alRechazar(version, r.motivo);
  }
  // Lo que no verificó no queda en la caché: la próxima vuelta lo tomaría como
  // «ya bajado».
  async function descartar(file) {
    try { await u.downloadedUpdateHelper?.clear(); } catch { /* sin caché */ }
    if (file) await fs.promises.rm(file, { force: true }).catch(() => {});
  }
  async function mirar(file, info) {
    const r = await firma.verificar(datos(file, info));
    if (r.ok) return true;
    rechazar(info, r);
    await descartar(file);
    return false;
  }

  // Es sincrónico (lo llama el cierre de la app), así que el hash también.
  const instalar = u.install.bind(u);
  u.install = (...args) => {
    const file = archivo();
    const info = infoBajada();
    if (!file) return false;   // al cerrar, después de un rechazo: no hay nada que instalar
    const r = firma.verificarSync(datos(file, info));
    if (!r.ok) { rechazar(info, r); descartar(file); return false; }
    return instalar(...args);
  };

  return {
    ofrecible(info) {
      if (firma.traeFirma(info)) return true;
      rechazar(info, { motivo: 'sin-firma', detalle: 'el latest.yml no trae radSignature' });
      return false;
    },
    bajada: (info) => mirar(info?.downloadedFile ?? archivo(), info),
    // Antes de soltar nada (la bandeja, los avisos de cambios sin guardar).
    lista: () => mirar(archivo(), infoBajada()),
  };
}

module.exports = { ponerBarrera };
