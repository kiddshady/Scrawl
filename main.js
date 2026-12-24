'use strict';

const {
  app, BrowserWindow, Menu, Tray, ipcMain, dialog, protocol, screen, clipboard, ClipboardItem,
  shell,
} = require('electron');
const { autoUpdater } = require('electron-updater');
const { ponerBarrera } = require('./firma/barrera.cjs');
const { APP_ID } = require('./firma/app.cjs');
const path = require('path');
const { fileURLToPath } = require('url');
const fs = require('fs/promises');

const RENDERER = path.join(__dirname, 'renderer');

/* El renderer se sirve por un esquema propio en vez de file://.
 *
 * No es capricho: los modulos ES cargados desde file:// los bloquea CORS
 * (origin 'null'), asi que un <script type="module"> no levanta ni un import.
 * La alternativa seria empaquetar todo con un bundler, pero entonces el codigo
 * que corre deja de ser el que se lee. Con un esquema registrado como
 * 'standard' y 'secure', los imports andan igual que contra un servidor. */
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'scrawl',
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

function registerProtocol() {
  protocol.handle('scrawl', async (req) => {
    const { pathname } = new URL(req.url);
    const rel = decodeURIComponent(pathname).replace(/^\/+/, '');
    const target = path.join(RENDERER, rel);

    // sin esto, un '../../..' en la URL leeria cualquier archivo del disco
    const inside = path.relative(RENDERER, target);
    if (inside.startsWith('..') || path.isAbsolute(inside)) {
      return new Response('fuera del directorio del renderer', { status: 403 });
    }

    /* Se lee con fs en vez de net.fetch(file://) por el empaquetado: en
     * produccion el renderer vive DENTRO de app.asar, y el modulo fs de Node lo
     * atraviesa porque Electron lo parchea, mientras que el cargador de file://
     * no tiene por que hacerlo. Leyendo con fs, el mismo camino sirve corriendo
     * desde la carpeta y desde el instalador. */
    try {
      const data = await fs.readFile(target);
      const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
      return new Response(data, { headers: { 'content-type': type } });
    } catch {
      return new Response('no encontrado', { status: 404 });
    }
  });
}

/* La base oscura vive aca arriba a proposito, y tiene doble laburo:
 *   1. mata el flash de contenido del arranque (el renderer todavia no pinto), y
 *   2. Electron 40 tine con ESTE color el frame fantasma que el compositor de
 *      Windows pinta al minimizar->restaurar. Sin el, ese frame sale blanco y no
 *      hay CSS que lo tape porque vive en el compositor, no en el documento. */
const BG = '#0d0d0d';

const WIN_W = 1560;
const WIN_H = 960;

const DEV = process.argv.includes('--dev');

/* Modo captura de interfaz: abre, espera que las animaciones de entrada
 * terminen, guarda un PNG de la ventana y cierra. Existe para poder revisar la
 * app sin mirarla — un cambio de layout se verifica abriendo el PNG, no
 * confiando en que "deberia andar".
 *
 * Acepta un sufijo ':modo' en la ruta, que se le pasa al renderer como ?ui=modo:
 *   demo  dibuja trazos sinteticos con presion variable antes de la captura, asi
 *         el motor de pinceles queda verificado incluso sin tablet enchufada
 *   puck  lo mismo, y ademas deja el puck de navegacion abierto sobre el dibujo:
 *         es un elemento que solo existe con una tecla apretada, y sin esto no
 *         habria forma de mirarlo sin estar sentado frente a la app
 *   selection  dibuja la muestra y deja un fragmento seleccionado, para revisar
 *              juntos el overlay y el boton nuevo de la barra
 *   canvas  abre el dialogo de tamano del lienzo, por el mismo motivo: un modal
 *         solo existe mientras alguien lo tiene abierto
 *   update  abre el aviso de actualizacion; hay que darle el estado a mirar con
 *         --fake-update=available|downloading|ready */
/* Autotest del motor: carga selftest.html en vez de la app, deja que corra las
 * aserciones y cierra con codigo 1 si alguna fallo, para que sirva desde un
 * script o un hook de commit. */
const SELFTEST = process.argv.includes('--selftest');
// Bypass del lock de instancia para los smoke de Playwright: no debe secuestrar
// ni cerrar una ventana de Scrawl que la persona tenga abierta mientras testea.
const SMOKE = process.argv.includes('--smoke');

const UI_ARG = process.argv.find((a) => a.startsWith('--ui-shot='));
const UI_RAW = UI_ARG ? UI_ARG.slice('--ui-shot='.length) : null;
/* El sufijo se busca pegado al final. Una ruta absoluta de Windows tambien lleva
 * dos puntos ('C:\...'), pero no ahi, asi que no se la come. */
const UI_MODE_AT = UI_RAW ? UI_RAW.match(/:([a-z]+)$/) : null;
const UI_MODE = UI_MODE_AT ? UI_MODE_AT[1] : '1';
const UI_SHOT = UI_MODE_AT ? UI_RAW.slice(0, -UI_MODE_AT[0].length) : UI_RAW;
// los modos que dibujan necesitan mas margen antes de disparar la captura
const UI_DRAWS = UI_MODE === 'demo' || UI_MODE === 'puck' || UI_MODE === 'selection';

/* Estado de actualizacion de mentira, para revisar ese aviso sin tener que
 * publicar un release. Solo con --dev o durante una captura: en una app
 * instalada, la unica fuente de este estado es GitHub. */
const FAKE_ARG = process.argv.find((a) => a.startsWith('--fake-update='));
const FAKE_UPDATE = (DEV || UI_ARG) && FAKE_ARG ? FAKE_ARG.split('=')[1] : null;

/* Las ventanas abiertas. Cada una es un documento con su propio renderer — un
 * app.js entero, con su historial, su vista y sus pinceles — y el proceso
 * principal no distingue entre ellas salvo para saber cual pidio que. Por eso
 * todo lo de abajo que antes hablaba con "la ventana" habla con la que mando el
 * mensaje (senderWin), y lo que llega de afuera va a la ultima que tuvo foco. */
const windows = new Set();
let lastFocused = null;

const senderWin = (e) => BrowserWindow.fromWebContents(e.sender);

function focusedWin() {
  if (lastFocused && !lastFocused.isDestroyed()) return lastFocused;
  for (const w of windows) if (!w.isDestroyed()) return w;
  return null;
}

/* Ventanas con trabajo sin guardar. Lo reporta cada renderer al cambiar. Es lo
 * que decide si cerrar una ventana pregunta antes, y lo que frena un reinicio
 * por actualizacion cuando OTRA ventana — que el dialogo que pidio reiniciar no
 * ve — tiene un dibujo a medio hacer. */
const dirtyWins = new WeakSet();

/* Ventanas que ya contestaron la pregunta de cerrar (o a las que nadie tiene que
 * preguntarle mas): la proxima vez que se cierren, se cierran. */
const closeApproved = new WeakSet();

/* Copia de rescate de lo que esta sin guardar.
 *
 * La bandeja tiene un lado malo: el dibujo sigue vivo en una ventana que nadie ve,
 * y Windows puede apagarse sin que nadie lo recuerde. Tampoco habia nada contra un
 * corte de luz o un renderer caido. Cada ventana con trabajo sin guardar deja una
 * copia en userData/rescue (la arma renderer/js/rescue.js); guardar o descartar la
 * borra, y la que siga ahi al arrancar es un dibujo que nadie llego a guardar.
 *
 * Es un .scrawl comun con un campo de mas: si algo saliera mal, se abre a mano.
 *
 * Los modos de verificacion no participan. Un smoke sin carpeta de datos propia
 * tampoco: comparte la de la app instalada y se llevaria sus copias. */
const RESCUE_ON = !SELFTEST && !UI_SHOT && (!SMOKE || !!process.env.SCRAWL_USER_DATA);
const rescueDir = () => path.join(app.getPath('userData'), 'rescue');
const rescues = new WeakMap();   // ventana -> { file, restore, queue, done }
let rescueSeq = 0;

function initRescue(win, orphan) {
  rescues.set(win, {
    file: orphan || path.join(rescueDir(), `${Date.now()}-${process.pid}-${++rescueSeq}.scrawl`),
    restore: !!orphan,
    queue: Promise.resolve(),
    done: false,
  });
}

// escribir y borrar van en fila: un borrado no puede adelantarse a la escritura
function rescueStep(slot, fn) {
  const step = slot.queue.then(fn);
  slot.queue = step.catch((err) => console.error(`[rescate] ${err.message}`));
  return step;
}

const dropRescue = (slot) => rescueStep(slot, () => fs.rm(slot.file, { force: true }));

/* Las copias que quedaron de una sesion anterior. La app es de instancia unica,
 * asi que en este momento ninguna tiene dueño. Los temporales son escrituras que
 * se cortaron por la mitad: no sirven. */
async function orphanRescues() {
  if (!RESCUE_ON) return [];
  let names;
  try { names = await fs.readdir(rescueDir()); } catch { return []; }
  for (const n of names) {
    if (n.endsWith('.tmp')) await fs.rm(path.join(rescueDir(), n), { force: true }).catch(() => {});
  }
  return names.filter((n) => n.endsWith('.scrawl')).sort().map((n) => path.join(rescueDir(), n));
}

/* La app se va a la bandeja en vez de cerrarse.
 *
 * Cerrar la ULTIMA ventana — la X, Alt+F4, Ctrl+W, la barra de tareas — la
 * esconde en vez de cerrarla: la app sigue en la bandeja con el dibujo intacto,
 * historial incluido, y un clic en el icono la devuelve tal cual estaba. Con la
 * tableta en la mano, un clic de mas en la esquina pasa; ahora no cuesta nada.
 * Cerrar de verdad es una decision aparte: "Quit Scrawl" en la bandeja o en el
 * menu File, y ahi si pasa por el aviso de cambios sin guardar.
 *
 * Solo la ultima. Con dos ventanas abiertas, cerrar una cierra ese documento
 * como siempre — con su pregunta si esta sin guardar —, porque la app no se va
 * a ningun lado: queda la otra. Esconderlas a todas apilaria documentos
 * invisibles de cien megas que nadie se acuerda de que estan. */
const TRAY_ICON = path.join(__dirname, 'build', 'tray.ico');
let tray = null;

/* La app se esta yendo de verdad (Quit, reiniciar para actualizar, apagar
 * Windows): ninguna ventana se esconde. Se apaga en cuanto una ventana con
 * cambios frena el cierre para preguntar — eso ya cancelo la salida, y si la
 * pregunta se cancela la proxima X tiene que volver a mandarla a la bandeja. */
let quitting = false;

const openWins = () => [...windows].filter((w) => !w.isDestroyed());

function reveal(win) {
  if (!win || win.isDestroyed()) return;
  if (!win.isVisible()) win.show();
  if (win.isMinimized()) win.restore();
  win.focus();
}

// todas las escondidas vuelven; si no habia ninguna, al frente la ultima usada
function showApp() {
  const hidden = openWins().filter((w) => !w.isVisible());
  if (hidden.length) hidden.forEach(reveal);
  else reveal(focusedWin());
}

function quitApp() {
  app.quit();
}

function createTray() {
  tray = new Tray(TRAY_ICON);
  tray.setToolTip('Scrawl');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show Scrawl', click: showApp },
    { type: 'separator' },
    { label: 'Quit Scrawl', click: quitApp },
  ]));
  tray.on('click', showApp);
}

/* Ruta de un .scrawl pasada por linea de comandos: es como Windows entrega el
 * archivo al hacer doble clic, una vez registrada la asociacion. */
function fileFromArgv(argv) {
  return argv.slice(1).find(
    (a) => !a.startsWith('--') && a.toLowerCase().endsWith('.scrawl'),
  ) || null;
}

let pendingFile = fileFromArgv(process.argv);

async function sendOpenFile(filePath, target = focusedWin()) {
  if (!target || target.isDestroyed()) return;
  try {
    const json = await fs.readFile(filePath, 'utf8');
    target.webContents.send('file:open-external', { json, path: filePath });
  } catch (err) {
    console.error(`[abrir] ${filePath}: ${err.message}`);
    if (!target.isDestroyed()) {
      target.webContents.send('file:open-external', { error: err.code || err.message, path: filePath });
    }
  }
}

/* Donde y de que tamano nace una ventana.
 *
 * La primera va centrada a mano sobre el area util del display primario
 * (descuenta la taskbar). Va a mano porque la ventana se crea con x/y explicitos
 * fuera de pantalla, y eso desactiva el auto-centrado de Electron.
 *
 * Una abierta desde otra sale en cascada: el tamano de la que la abrio, corrida
 * 40px hacia abajo y a la derecha, para que se vea que hay dos y no que la
 * primera se recargo. Si con eso se saldria de su display vuelve al borde. Y si
 * la que la abrio estaba maximizada, la nueva se maximiza tambien — quien
 * trabaja a pantalla completa con la tableta quiere la segunda hoja igual, no
 * una ventana chica que hay que ir a agrandar. */
const CASCADE = 40;

function placeFor(opener) {
  if (!opener || opener.isDestroyed()) {
    const { x, y, width, height } = screen.getPrimaryDisplay().workArea;
    /* Nunca mas grande que el escritorio: en una 1080p al 125% los 960 de alto no
     * entran, y centrada igual la barra de titulo quedaba arriba del borde. */
    const w = Math.min(WIN_W, width);
    const h = Math.min(WIN_H, height);
    return {
      x: Math.round(x + (width - w) / 2),
      y: Math.round(y + (height - h) / 2),
      w, h, maximize: false,
    };
  }
  const b = opener.getNormalBounds();
  const wa = screen.getDisplayMatching(opener.getBounds()).workArea;
  let x = b.x + CASCADE;
  let y = b.y + CASCADE;
  if (x + b.width > wa.x + wa.width) x = wa.x;
  if (y + b.height > wa.y + wa.height) y = wa.y;
  return { x, y, w: b.width, h: b.height, maximize: opener.isMaximized() };
}

/* opener  la ventana desde la que se pidio esta, o null para la primera
 * seed    medida a heredar ({ w, h, dpi, paper }): la ventana nueva abre con la
 *         hoja de la que la abrio, por el mismo motivo que Ctrl+N. Viaja por la
 *         linea de comandos del renderer porque tiene que estar ANTES de crear
 *         el documento — crearlo en A4 y reemplazarlo despues costaria cuatro
 *         lienzos de 35 MB para nada.
 * rescue  copia de rescate que esta ventana tiene que recuperar, si hay una
 * shift   cuanto correrla, cuando al arrancar se abren varias a la vez */
function createWindow({ opener = null, seed = null, rescue = null, shift = 0 } = {}) {
  // la primera ventana es la que corre los modos de verificacion y recibe el
  // archivo de la linea de comandos: son cosas del arranque, no de cada ventana
  const primary = windows.size === 0;
  const at = placeFor(opener);
  at.x += shift;
  at.y += shift;

  const win = new BrowserWindow({
    /* Crear fuera de pantalla: el flash del compositor DWM ocurre en el primer
     * show() del HWND y no se puede evitar, solo mover a donde nadie lo vea. A
     * -20000 queda fuera de cualquier monitor, incluso en setups multi-pantalla
     * hacia la izquierda o arriba. La ventana se snapea a su lugar despues. */
    x: -20000,
    y: -20000,
    width: at.w,
    height: at.h,
    minWidth: Math.min(1100, at.w),
    minHeight: Math.min(700, at.h),
    backgroundColor: BG,
    show: false,
    // fuerza a Chromium a pintar el primer frame con la ventana oculta, asi el
    // show() off-screen ya encuentra contenido y 'ready-to-show' dispara
    paintWhenInitiallyHidden: true,
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: seed ? [`--scrawl-seed=${JSON.stringify(seed)}`] : [],
    },
  });

  windows.add(win);
  initRescue(win, rescue);
  let crashes = [];
  win.on('focus', () => { lastFocused = win; });
  win.on('closed', () => {
    windows.delete(win);
    if (lastFocused === win) lastFocused = null;
  });

  /* Cerrar con trabajo sin guardar pregunta antes. Todos los caminos pasan por
   * aca — la X de la barra propia, Alt+F4, la barra de tareas, Ctrl+W, cerrar
   * todas al reiniciar — asi que es el unico lugar donde hace falta frenar. El
   * renderer muestra el dialogo (es el que sabe como guardar) y contesta por
   * 'window:close-confirmed'; hasta entonces la ventana se queda. Un dibujo
   * limpio se cierra sin preguntar, como siempre. */
  win.on('close', (e) => {
    if (closeApproved.has(win)) return;
    // la ultima ventana no se cierra: se va a la bandeja (ver TRAY_ICON)
    if (!quitting && tray && openWins().every((w) => w === win)) {
      e.preventDefault();
      win.hide();
      // escondida se olvida: la copia de rescate se pone al dia ya
      win.webContents.send('rescue:now');
      return;
    }
    if (!dirtyWins.has(win)) return;
    e.preventDefault();
    quitting = false;
    // la pregunta tiene que verse aunque la ventana estuviera en la bandeja
    reveal(win);
    win.webContents.send('window:confirm-close');
  });
  /* Windows pregunta si puede apagar. No se lo frena: se aprovecha el margen para
   * dejar la copia de rescate al dia, y el dibujo vuelve al abrir la app. */
  win.on('query-session-end', () => {
    if (!win.webContents.isCrashed()) win.webContents.send('rescue:now');
  });
  // Windows cerrando sesion o apagando: no hay bandeja que valga
  win.on('session-end', () => { quitting = true; });
  /* Sin renderer no hay quien conteste ni nada que guardar: una ventana cuyo
   * proceso se cayo tiene que poder cerrarse, o queda clavada para siempre. */
  win.webContents.on('render-process-gone', (_e, details) => {
    dirtyWins.delete(win);
    /* La ventana en blanco no sirve para nada: se vuelve a cargar y se avisa. Si
     * se cae tres veces en un minuto el problema es otro, y se la deja quieta
     * para no entrar en un ciclo. */
    if (SELFTEST || UI_SHOT || quitting || details.reason === 'clean-exit') return;
    const now = Date.now();
    crashes = crashes.filter((t) => now - t < 60 * 1000);
    crashes.push(now);
    if (crashes.length > 3) return;
    const slot = rescues.get(win);
    if (slot) slot.restore = true;
    console.error(`[ventana] se cayo (${details.reason}), se recarga`);
    setTimeout(() => {
      if (!win.isDestroyed()) win.loadURL('scrawl://app/index.html?recovered=1');
    }, 200);
  });

  /* El zoom de PAGINA — el de la interfaz entera, no el del lienzo — arranca en
   * 1 siempre. Chromium lo recuerda por origen entre sesiones, y hasta que se
   * saco el menu por defecto un Ctrl+Plus accidental lo cambiaba sin que nada en
   * la app pudiera volverlo: una interfaz agrandada se quedaba asi para siempre. */
  win.webContents.on('did-finish-load', () => win.webContents.setZoomFactor(1));

  if (SELFTEST) {
    win.loadURL('scrawl://app/selftest.html');
  } else {
    const query = UI_SHOT ? `?ui=${UI_MODE}` : '';
    win.loadURL(`scrawl://app/index.html${query}`);
  }

  win.once('ready-to-show', () => {
    // el autotest no necesita mostrarse: corre y reporta por consola
    if (SELFTEST) return;
    // El flash DWM ocurre aca — off-screen, invisible.
    win.show();
    /* Dejar que DWM asiente la superficie off-screen antes de mover. Mover
     * demasiado rapido dispara un segundo flash, esta vez en el destino: 200ms
     * es el valor validado, 120 resulto intermitente. */
    setTimeout(() => {
      if (win.isDestroyed()) return;
      win.setPosition(at.x, at.y);
      // recien despues de estar en su display: maximizar desde -20000 la
      // mandaria al monitor que Windows considere mas cercano a la nada
      if (at.maximize) win.maximize();
    }, 200);
    if (DEV && !UI_SHOT) win.webContents.openDevTools({ mode: 'detach' });
  });

  if (DEV || UI_SHOT || SELFTEST) {
    /* Electron 40 entrega un objeto de evento; las versiones viejas, argumentos
     * sueltos. Se soportan los dos para que esto no se rompa en un upgrade. */
    win.webContents.on('console-message', (...args) => {
      const e = args[0];
      const msg = e && typeof e === 'object' && 'message' in e
        ? `${e.message}  (${e.sourceId}:${e.lineNumber})`
        : `${args[2]}  (${args[4]}:${args[3]})`;
      console.log(`[renderer] ${msg}`);
    });
    win.webContents.on('did-fail-load', (_e, code, desc, url) => {
      console.error(`[carga fallida] ${code} ${desc} ${url}`);
    });
    win.webContents.on('render-process-gone', (_e, details) => {
      console.error('[renderer caido]', JSON.stringify(details));
    });
  }

  /* El renderer dibuja su propia barra de titulo, asi que necesita saber en que
   * estado esta la ventana para cambiar el icono de maximizar. */
  const pushState = () => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('window:state', { maximized: win.isMaximized() });
    }
  };
  win.on('maximize', pushState);
  win.on('unmaximize', pushState);

  if (SELFTEST && primary) {
    win.webContents.once('did-finish-load', async () => {
      /* Se sondea window.__scrawlTest en vez de esperar un IPC: el autotest
       * importa solo modulos del motor y no depende del preload, asi que no
       * tiene por donde mandar un mensaje. */
      const deadline = Date.now() + 30000;
      let report = null;
      while (Date.now() < deadline) {
        report = await win.webContents.executeJavaScript('window.__scrawlTest || null');
        if (report) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      if (!report) {
        console.error('[selftest] no termino dentro de 30s');
        app.exit(1);
        return;
      }
      const passed = report.total - report.failed;
      console.log(`\n[selftest] ${passed}/${report.total} pasaron`);
      app.exit(report.failed ? 1 : 0);
    });
  }

  if (FAKE_UPDATE && primary) {
    /* Estado de actualizacion simulado, para poder mirar ese aviso sin esperar a
     * que exista un release nuevo. Las notas van en HTML como las manda GitHub:
     * asi el simulacro tambien ejercita el pasaje a texto plano. */
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => setUpdateState(FAKE_UPDATE, {
        version: '0.4.0',
        notes: plainNotes('<ul><li>Canvas Size: A4, Letter &amp; friends</li>'
          + '<li>PDF pages now match the paper exactly</li></ul>'
          + '<p>Fixed a cursor glitch over the puck core.</p>'),
        percent: 42,
      }), 600);
    });
  }

  if (UI_SHOT && primary) {
    win.webContents.once('did-finish-load', async () => {
      /* Margen para que el lienzo haya dibujado y las animaciones de entrada
       * hayan terminado; una captura antes de eso muestra una app a medio
       * armar. En modo demo se suma el tiempo de los trazos sinteticos. */
      await new Promise((r) => setTimeout(r, UI_DRAWS ? 4000 : 2600));
      const img = await win.webContents.capturePage();
      await fs.mkdir(path.dirname(UI_SHOT), { recursive: true });
      await fs.writeFile(UI_SHOT, img.toPNG());
      console.log(`[ui] ${UI_SHOT}`);
      /* exit y no quit: en los modos que dibujan el documento queda sucio, y
       * quit dispararia la pregunta de cambios sin guardar, que nadie contesta. */
      app.exit(0);
    });
  }

  if (pendingFile && !SELFTEST && primary) {
    // recien cuando el renderer monto: antes no hay quien reciba el mensaje
    win.webContents.once('did-finish-load', () => {
      const f = pendingFile;
      pendingFile = null;
      sendOpenFile(f, win);
    });
  }

  return win;
}

/* Una sola instancia. Sin esto, cada doble clic en un .scrawl abriria otra copia
 * de la app en vez de abrir el dibujo en la que ya esta corriendo — y con dos
 * ventanas sobre el mismo archivo, la ultima en guardar pisa a la otra. */
/* Los modos de verificacion quedan afuera del lock a proposito: son procesos
 * efimeros y, si pidieran el lock con la app abierta, se cerrarian en silencio y
 * parecerian un test que "no imprime nada". */
/* Una copia de prueba conviviendo con la app instalada: el lock se deriva de la
 * carpeta userData, asi que con otra carpeta es otro lock. Lo usa el driver de
 * la skill run-scrawl; un usuario nunca define esta variable. Va antes de pedir
 * el lock porque despues ya no cambia nada. */
if (process.env.SCRAWL_USER_DATA) app.setPath('userData', process.env.SCRAWL_USER_DATA);

const gotLock = (SELFTEST || UI_SHOT || SMOKE) ? true : app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  /* Con varias ventanas, el archivo va a la ultima que tuvo foco — el mismo
   * lugar al que iba cuando habia una sola: el dibujo abierto ahi se reemplaza,
   * como siempre. Abrirlo en una ventana nueva seria otro flujo, no este. */
  app.on('second-instance', (_e, argv) => {
    const f = fileFromArgv(argv);
    const target = focusedWin();
    if (!target) return;
    // abrir Scrawl otra vez con la app en la bandeja la trae de vuelta
    reveal(target);
    if (f) sendOpenFile(f, target);
  });

  // 'screen' recien existe despues de whenReady, de ahi que el centrado viva adentro.
  app.whenReady().then(() => {
    /* Sin menu de aplicacion. La ventana no tiene frame, asi que nunca se vio,
     * pero el menu POR DEFECTO de Electron existia igual y sus aceleradores
     * llegaban: Ctrl+R recargaba la pagina — el dibujo entero, sin undo ni
     * aviso —, Ctrl+W cerraba sin preguntar, Ctrl+Plus agrandaba la interfaz,
     * F11, Ctrl+M, Ctrl+Shift+I. Lo que la app quiere de esas teclas lo maneja
     * el renderer. En --dev se conserva: recargar y abrir DevTools sirven ahi. */
    if (!DEV) Menu.setApplicationMenu(null);
    registerProtocol();
    // los modos de verificacion son procesos efimeros: nada que dejar en la bandeja
    if (!SELFTEST && !UI_SHOT) createTray();
    orphanRescues().then((orphans) => {
      /* Un dibujo por ventana. Si ademas se abrio un archivo, la primera ventana es
       * suya y los rescatados van en las otras. */
      createWindow({ rescue: pendingFile ? null : orphans.shift() });
      orphans.forEach((rescue, i) => createWindow({ rescue, shift: CASCADE * (i + 1) }));
      initUpdates();
    });
  });
}

/* Todo lo que cierra la app entera pasa por aca — Quit, reiniciar para
 * actualizar, el close() de Playwright —, y ninguna de esas ventanas tiene que
 * irse a la bandeja. Las que tengan cambios sin guardar igual preguntan. */
app.on('before-quit', () => { quitting = true; });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (windows.size === 0) createWindow();
});

// ── controles de ventana ────────────────────────────────────────────────────
// cada uno actua sobre la ventana que lo pidio, no sobre "la" ventana
ipcMain.on('window:minimize', (e) => senderWin(e)?.minimize());
ipcMain.on('window:toggle-maximize', (e) => {
  const win = senderWin(e);
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.on('window:close', (e) => senderWin(e)?.close());
// la respuesta al dialogo de cerrar: guardado, o descartado a proposito
ipcMain.on('window:close-confirmed', async (e) => {
  const win = senderWin(e);
  if (!win) return;
  /* Guardado o descartado: la copia de rescate sobra. Se borra ANTES de cerrar,
   * porque con la ultima ventana se va el proceso. */
  const slot = rescues.get(win);
  if (slot) {
    slot.done = true;
    await dropRescue(slot).catch(() => {});
  }
  if (win.isDestroyed()) return;
  closeApproved.add(win);
  win.close();
});
ipcMain.handle('window:is-maximized', (e) => senderWin(e)?.isMaximized() ?? false);
// cerrar la app de verdad, no a la bandeja: lo mismo que "Quit Scrawl" en el icono
ipcMain.on('app:quit', quitApp);

/* Otra ventana, o sea otro documento abierto a la vez. Es la forma de tener dos
 * dibujos a la vista y pasar cosas de uno al otro por el portapapeles: copiar
 * una capa aca, pegarla alla. Hereda la medida de la que la abre. */
ipcMain.on('window:new', (e, seed) => {
  createWindow({ opener: senderWin(e), seed: seed || null });
});

ipcMain.on('doc:dirty', (e, on) => {
  const win = senderWin(e);
  if (!win) return;
  if (on) dirtyWins.add(win);
  else dirtyWins.delete(win);
});

// ── archivos ────────────────────────────────────────────────────────────────
/* El renderer hornea los bytes (es el unico que tiene los canvas); el main solo
 * elige ruta y escribe. */

/* Escribe al lado y recien al final reemplaza. Un writeFile directo vacia el
 * archivo antes de llenarlo: un corte de luz o un disco lleno a mitad de camino
 * dejaba rota la unica copia del dibujo. El rename se reintenta porque el
 * antivirus o un indexador suelen tenerlo agarrado un instante. */
let tmpSeq = 0;
async function writeSafe(filePath, data) {
  const tmp = `${filePath}.${process.pid}-${++tmpSeq}.tmp`;
  try {
    const fh = await fs.open(tmp, 'wx');
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    for (let i = 0; ; i++) {
      try { await fs.rename(tmp, filePath); break; } catch (err) {
        if (i >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
        await new Promise((r) => setTimeout(r, 60 * (i + 1)));
      }
    }
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

/* Un handler de archivos no rechaza: contesta { ok: false, error } y el renderer
 * lo dice. Un rechazo sin atrapar era un guardado fallido que nadie veia. */
function handleFile(channel, fn) {
  ipcMain.handle(channel, async (e, args) => {
    try { return await fn(e, args); } catch (err) {
      console.error(`[${channel}] ${err.message}`);
      return { ok: false, error: err.code || err.message };
    }
  });
}

// ── copia de rescate ────────────────────────────────────────────────────────

handleFile('rescue:write', async (e, { json }) => {
  const slot = rescues.get(senderWin(e));
  if (!RESCUE_ON || !slot || slot.done) return { ok: true };
  await rescueStep(slot, async () => {
    await fs.mkdir(rescueDir(), { recursive: true });
    await writeSafe(slot.file, json);
  });
  return { ok: true };
});

ipcMain.on('rescue:clear', (e) => {
  const slot = rescues.get(senderWin(e));
  if (slot) dropRescue(slot).catch(() => {});
});

/* Lo que esta ventana tiene que recuperar, o null. Se entrega una sola vez. */
handleFile('rescue:load', async (e) => {
  const slot = rescues.get(senderWin(e));
  if (!slot?.restore) return null;
  slot.restore = false;
  await slot.queue;
  try { return { ok: true, json: await fs.readFile(slot.file, 'utf8') }; } catch (err) {
    if (err.code === 'ENOENT') return null;   // no habia nada sin guardar
    throw err;
  }
});

/* No se pudo leer: se la aparta en vez de borrarla, asi no vuelve a aparecer en
 * cada arranque pero sigue estando. */
ipcMain.on('rescue:broken', (e) => {
  const slot = rescues.get(senderWin(e));
  if (slot) rescueStep(slot, () => fs.rename(slot.file, `${slot.file}.broken`)).catch(() => {});
});

handleFile('file:export-png', async (e, { data, suggestedName }) => {
  const { canceled, filePath } = await dialog.showSaveDialog(senderWin(e), {
    title: 'Export PNG',
    defaultPath: suggestedName || 'scrawl.png',
    filters: [{ name: 'PNG', extensions: ['png'] }],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  await writeSafe(filePath, Buffer.from(data));
  return { ok: true, path: filePath };
});

/* El PDF llega ya armado desde el renderer (ver renderer/js/engine/pdf.js): es el
 * unico que tiene los pixeles, y el navegador trae DEFLATE de fabrica. Aca solo se
 * elige la ruta y se escribe, igual que con el PNG. */
handleFile('file:export-pdf', async (e, { data, suggestedName }) => {
  const { canceled, filePath } = await dialog.showSaveDialog(senderWin(e), {
    title: 'Export PDF',
    defaultPath: suggestedName || 'scrawl.pdf',
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };
  await writeSafe(filePath, Buffer.from(data));
  return { ok: true, path: filePath };
});

handleFile('file:save-doc', async (e, { json, suggestedName, path: known }) => {
  let filePath = known || null;
  if (!filePath) {
    const res = await dialog.showSaveDialog(senderWin(e), {
      title: 'Save drawing',
      defaultPath: suggestedName || 'untitled.scrawl',
      filters: [{ name: 'Scrawl drawing', extensions: ['scrawl'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    filePath = res.filePath;
  }
  await writeSafe(filePath, json);
  return { ok: true, path: filePath };
});

handleFile('file:open-doc', async (e) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(senderWin(e), {
    title: 'Open drawing',
    properties: ['openFile'],
    filters: [{ name: 'Scrawl drawing', extensions: ['scrawl'] }],
  });
  if (canceled || !filePaths.length) return { ok: false, canceled: true };
  const json = await fs.readFile(filePaths[0], 'utf8');
  return { ok: true, json, path: filePaths[0] };
});

handleFile('file:open-image', async (e) => {
  const { canceled, filePaths } = await dialog.showOpenDialog(senderWin(e), {
    title: 'Open image',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }],
  });
  if (canceled || !filePaths.length) return { ok: false, canceled: true };
  const buf = await fs.readFile(filePaths[0]);
  return { ok: true, data: buf, path: filePaths[0] };
});

// ── portapapeles ────────────────────────────────────────────────────────────

// las mismas que acepta el dialogo de importar, y las mismas que baseName sabe
// sacarle a un nombre de archivo
const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'];

/* Desde Electron 44 el portapapeles del main es el de la web: asincrono, y sin
 * readImage, readHTML ni readBuffer. Todo sale de clipboard.read(), que entrega
 * los items con los tipos MIME que el sistema tiene a mano; un bitmap de otra
 * app llega como image/png y una lista de archivos como text/uri-list. */
async function clipboardBytes(items, type) {
  const item = items.find((it) => it.types.includes(type));
  if (!item) return null;
  try {
    return Buffer.from(await (await item.getType(type)).arrayBuffer());
  } catch {
    return null;
  }
}

/* Ruta de imagen dejada en el portapapeles COMO ARCHIVO en vez de como pixeles.
 *
 * No es un caso raro: ShareX — y varios capturadores mas — vienen configurados
 * para copiar el archivo guardado, no el bitmap. El portapapeles queda entonces
 * con una lista de archivos y ni una imagen a la vista. Los chats lo pegan igual
 * porque saben leer archivos, asi que desde afuera parece que la captura esta
 * ahi y que la app que no la ve esta rota. Chromium expone la lista como
 * text/uri-list, una URL file:// por renglon; con varios archivos copiados se
 * toma la primera imagen, que es justo lo que uno querria pegar. */
async function clipboardImagePath(items) {
  const list = await clipboardBytes(items, 'text/uri-list');
  if (!list) return null;
  for (const line of list.toString('utf8').split(/\r?\n/)) {
    // los renglones con # son comentarios en el formato uri-list
    if (!line.startsWith('file:')) continue;
    let file;
    try { file = fileURLToPath(line.trim()); } catch { continue; }
    if (IMAGE_EXT.includes(path.extname(file).toLowerCase())) return file;
  }
  return null;
}

/* Pegar una captura es el otro uso central de la app, asi que el puente al
 * portapapeles va cableado desde el arranque aunque la UI de anotacion venga
 * despues.
 *
 * Devuelve los bytes crudos de la imagen — PNG si venia como pixeles, el archivo
 * tal cual si venia como ruta — o null si no hay nada pegable. El renderer los
 * decodifica igual en los dos casos, asi que no hace falta normalizar el formato
 * aca: reencodear un JPEG a PNG solo agregaria una perdida de calidad. */
/* Una capa copiada desde Scrawl viaja por el portapapeles de dos formas a la
 * vez, en una sola escritura:
 *
 *   image  el PNG de siempre, para que cualquier otra app la pegue como imagen
 *   html   un <img> con ese MISMO PNG adentro (data URL) y la marca de la capa —
 *          nombre, opacidad, blend y en que punto del lienzo estaba
 *
 * El HTML es el unico lugar donde entra la marca: un formato propio junto a la
 * imagen no lo lee ninguna otra app, y un texto plano con JSON aparece como
 * basura en cualquier campo de texto. El HTML solo lo miran las apps que saben
 * que hacer con el, y ademas trae el PNG intacto: los bytes que se pegan en la
 * otra ventana son los que se copiaron, sin pasar por el bitmap del sistema
 * (que Chromium reencodea al leerlo). */
const LAYER_MARK = 'data-scrawl-layer';

function pngBlob(png) {
  return new Blob([png], { type: 'image/png' });
}

ipcMain.handle('clipboard:write-layer', async (_e, { data, meta }) => {
  const png = Buffer.from(data);
  const mark = encodeURIComponent(JSON.stringify(meta));
  const html = `<img src="data:image/png;base64,${png.toString('base64')}" ${LAYER_MARK}="${mark}">`;
  await clipboard.write([new ClipboardItem({
    'image/png': pngBlob(png),
    'text/html': new Blob([html], { type: 'text/html' }),
  })]);
  return { ok: true };
});

/* La marca de una capa de Scrawl, si el portapapeles trae una: { data, layer }
 * o null. Se mira ANTES que la imagen a secas — es la misma imagen, pero con
 * nombre y posicion — y solo se reconoce la propia: el HTML que deja un
 * navegador al copiar una foto no la tiene y sigue el camino de siempre. */
async function clipboardLayer(items) {
  const html = (await clipboardBytes(items, 'text/html'))?.toString('utf8');
  if (!html) return null;
  const mark = html.match(new RegExp(`${LAYER_MARK}="([^"]+)"`));
  const src = html.match(/src="data:image\/png;base64,([^"]+)"/);
  if (!mark || !src) return null;
  try {
    return { data: Buffer.from(src[1], 'base64'), layer: JSON.parse(decodeURIComponent(mark[1])) };
  } catch {
    return null;
  }
}

ipcMain.handle('clipboard:read-image', async () => {
  const items = await clipboard.read();
  const own = await clipboardLayer(items);
  if (own) return own;

  const png = await clipboardBytes(items, 'image/png');
  if (png && png.length) return { data: png };

  const file = await clipboardImagePath(items);
  if (!file) return null;
  try {
    return { data: await fs.readFile(file), path: file };
  } catch (err) {
    // la ruta puede apuntar a algo ya borrado o a una unidad desconectada
    console.error(`[portapapeles] ${file}: ${err.message}`);
    return null;
  }
});

ipcMain.handle('clipboard:write-image', async (_e, { data }) => {
  await clipboard.write([new ClipboardItem({ 'image/png': pngBlob(Buffer.from(data)) })]);
  return { ok: true };
});

// ── actualizaciones ─────────────────────────────────────────────────────────

/* Se mira el release mas nuevo de GitHub y, si hay uno, se avisa. Dos decisiones
 * definen como se siente:
 *
 *   autoDownload = false — el aviso llega solo, la descarga la decide el
 *     usuario. Bajar cien megas sin preguntar, con la conexion que tenga y
 *     mientras dibuja, no es una cortesia.
 *   autoInstallOnAppQuit = true — una vez descargada, si no aprieta "reiniciar"
 *     la actualizacion se aplica cuando cierre la app por su cuenta. Nunca a
 *     mitad de un dibujo.
 *
 * El portable queda afuera a proposito: corre desde una extraccion temporal y no
 * hay instalacion que reemplazar, asi que meterle el instalador encima
 * convertiria en instalado a alguien que eligio no estarlo. Ahi el aviso llega
 * igual, pero lleva a la pagina del release en vez de descargar. */

const RELEASES_URL = 'https://github.com/kiddshady/Scrawl/releases/latest';

// el primer chequeo espera a que la app termine de montar; despues, cada tantas horas
const UPDATE_FIRST = 10 * 1000;
const UPDATE_EVERY = 6 * 60 * 60 * 1000;

/* electron-builder le pasa esta variable al portable con la carpeta desde la que
 * se ejecuto: es la unica forma de saber, desde adentro, cual de los dos
 * paquetes esta corriendo. */
const PORTABLE = !!process.env.PORTABLE_EXECUTABLE_DIR;

/* Lo ultimo que se supo. Existe porque el primer chequeo puede resolverse antes
 * de que el renderer termine de montar, y un mensaje mandado a una ventana que
 * todavia no escucha se pierde sin dejar rastro. */
let updateState = { status: 'idle' };

function setUpdateState(status, extra = {}) {
  updateState = { status, portable: PORTABLE, current: app.getVersion(), ...extra };
  for (const w of windows) {
    if (!w.isDestroyed()) w.webContents.send('update:state', updateState);
  }
}

/* Las notas del release vienen como HTML desde GitHub. Se pasan a texto plano
 * aca en vez de mandarlas al renderer: nada que llega por la red se inyecta como
 * marcado, y el dialogo las muestra como lo que son, un texto. */
function plainNotes(notes) {
  const raw = Array.isArray(notes)
    ? notes.map((n) => (typeof n === 'string' ? n : n.note || '')).join('\n\n')
    : String(notes || '');
  return raw
    .replace(/<li[^>]*>/gi, '· ')
    .replace(/<\/(p|div|li|h\d|ul|ol)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    // &amp; se decodifica al final: al reves, un "&amp;lt;" terminaria en "<"
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 1500);
}

/* Nada se instala sin la firma de Fran (firma/barrera.cjs): el latest.yml de cada
 * release la trae y la app la comprueba contra el instalador bajado. Una version
 * que no verifica se dice (`unsigned`) y no se ofrece mas en esta vuelta. */
let barrera = null;

const updateBusy = () => updateState.status === 'downloading' || updateState.status === 'ready';

function initUpdates() {
  /* Sin empaquetar no hay version instalada contra la cual comparar, y los modos
   * de verificacion son procesos efimeros que no tienen por que salir a la red. */
  if (!app.isPackaged || SELFTEST || UI_SHOT) return;

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  // sin electron-log: lo que pasa se cuenta por consola y por el estado
  autoUpdater.logger = null;

  barrera = ponerBarrera(autoUpdater, {
    appId: APP_ID,
    actual: () => app.getVersion(),
    alRechazar: (version) => setUpdateState('idle', { unsigned: version }),
  });

  autoUpdater.on('update-available', (info) => {
    if (!barrera.ofrecible(info)) return;
    setUpdateState('available', { version: info.version, notes: plainNotes(info.releaseNotes) });
  });
  autoUpdater.on('update-not-available', () => setUpdateState('idle'));
  autoUpdater.on('download-progress', (p) => {
    setUpdateState('downloading', {
      version: updateState.version,
      notes: updateState.notes,
      percent: Math.max(0, Math.min(100, Math.round(p.percent))),
    });
  });
  autoUpdater.on('update-downloaded', async (info) => {
    if (!await barrera.bajada(info)) return;
    setUpdateState('ready', { version: info.version, notes: updateState.notes });
  });

  /* Un chequeo que falla no es un problema del usuario: sin internet, o con
   * GitHub caido, esto tiene que seguir siendo una app de dibujo. Se anota, se
   * vuelve al estado anterior y se reintenta en el proximo ciclo. */
  autoUpdater.on('error', (err) => {
    const message = String((err && err.message) || err);
    console.error(`[update] ${message}`);
    const { status, version, notes } = updateState;
    setUpdateState(status === 'downloading' ? 'available' : status, {
      version, notes, error: message, failed: status === 'downloading',
    });
  });

  // con una bajando o ya lista no hay nada que preguntar: el chequeo la pisaria
  const check = () => !updateBusy() && autoUpdater.checkForUpdates().catch(() => { /* ya lo reporta 'error' */ });
  setTimeout(check, UPDATE_FIRST);
  setInterval(check, UPDATE_EVERY);
}

ipcMain.handle('update:state', () => ({
  ...updateState, portable: PORTABLE, current: app.getVersion(),
}));

/* Devuelve el estado resultante, y no solo un ok. El renderer tambien lo recibe
 * por el canal de siempre, pero ese mensaje viaja por su cuenta: quien pregunto
 * "hay actualizacion?" tendria que decidir que contestar antes de que llegue, y
 * ahi diria "estas al dia" justo cuando acaba de encontrar una. */
ipcMain.handle('update:check', async () => {
  if (!app.isPackaged) return { ok: false, reason: 'dev' };
  try {
    if (!updateBusy()) await autoUpdater.checkForUpdates();
    return { ok: true, state: { ...updateState, portable: PORTABLE, current: app.getVersion() } };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
});

ipcMain.on('update:download', () => {
  if (updateState.status !== 'available') return;
  if (PORTABLE) { shell.openExternal(RELEASES_URL); return; }
  setUpdateState('downloading', {
    version: updateState.version, notes: updateState.notes, percent: 0,
  });
  autoUpdater.downloadUpdate().catch(() => { /* ya lo reporta 'error' */ });
});

ipcMain.handle('update:install', async (e) => {
  /* Sin nada descargado, quitAndInstall cierra la app y no instala nada: seria
   * perder el trabajo a cambio de nada. */
  if (updateState.status !== 'ready') return { ok: false, reason: 'not-ready' };
  /* Reiniciar cierra TODAS las ventanas. El dialogo que lo pidio avisa si su
   * dibujo esta sin guardar, pero no ve a las demas: si otra tiene trabajo
   * pendiente, no se reinicia y se le dice a quien pidio. */
  const me = senderWin(e);
  for (const w of windows) {
    if (w !== me && !w.isDestroyed() && dirtyWins.has(w)) return { ok: false, reason: 'other-dirty' };
  }
  // antes de aprobar ningun cierre: si no verifica, aca no paso nada
  if (!await barrera.lista()) return { ok: false, reason: 'unsigned' };
  /* Reiniciar cierra todas las ventanas, y la unica que puede tener trabajo sin
   * guardar es la que pidio — y ya eligio "Restart anyway". Sin esto, su propio
   * guard de cierre frenaria el reinicio con el instalador ya lanzado. */
  for (const w of windows) closeApproved.add(w);
  /* Silencioso y volviendo a abrir sola: la actualizacion es un tramite, no una
   * visita al instalador. Si el modo silencioso no prosperara, autoInstallOnAppQuit
   * sigue en pie y el instalador aparece al cerrar. */
  autoUpdater.quitAndInstall(true, true);
  return { ok: true };
});

ipcMain.on('update:page', () => shell.openExternal(RELEASES_URL));
