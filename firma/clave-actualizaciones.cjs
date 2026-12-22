'use strict';

// Rad · la clave PÚBLICA con la que se verifican las actualizaciones (ed25519,
// SPKI en DER y base64). La escribe `node tools/release-key.mjs`, que crea el
// par y deja la privada FUERA del repo: este archivo es público y la privada
// nunca pasa por acá.
//
// Mientras sea null, ninguna app de Rad instala una actualización (no hay con
// qué verificarla) y tools/release.mjs no publica (no hay con qué firmar).
// Ver firma.cjs.

module.exports = { CLAVE_PUBLICA: 'MCowBQYDK2VwAyEAKnyFsL0Tn/ghf5S7Vfl7gPk1hpOm55ttFViA1803s1w=' };
