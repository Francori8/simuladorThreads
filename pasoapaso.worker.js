import { parsear } from "./parser.js";
import Memoria from "./memoria.js";
import EstadoGlobal from "./estadoGlobal.js";

// delays en ms para cada nivel del slider (0 = lento, 6 = rápido)
const VELOCIDADES = [1000, 600, 300, 150, 75, 30, 5];

let generador    = null;
let estadoGlobal = null;
let mem          = null;
let consolaVirtual = null;
let modoActual   = "pausado"; // "auto" | "manual" | "pausado" | "terminado"
let velocidad    = 300;
let timeoutId    = null;
let numeroPaso   = 0;
let threadIdElegido = null; // para modo manual: el thread que eligió el usuario
let secuenciaForzada = null; // camino de Verificar a reproducir: un thread id por cada next() del generador
let indiceSecuencia  = 0;
let config      = null; // lo que mandó "iniciar": para volver a empezar al retroceder
let historial   = [];   // qué thread corrió en cada next() (null si ninguno): repetirlo reproduce esta ejecución
let finesDePaso = [];   // largo de historial al terminar cada "siguiente" que mostró algo

self.onmessage = ({ data }) => {
  switch (data.cmd) {
    case "iniciar":   iniciar(data);   break;
    case "siguiente": siguiente();     break;
    case "atras":     retroceder();    break;
    case "elegir":
      threadIdElegido = data.threadId;
      siguiente();
      break;
    case "auto":      activarAuto(data.velocidadIdx ?? 3); break;
    case "pausa":     pausar();        break;
    case "manual":    activarModoManual(); break;
    case "velocidad": setVelocidad(data.idx); break;
  }
};

function iniciar(datos) {
  config = datos;
  if (!preparar()) return;
  // Emitir snapshot inicial (antes de ejecutar nada)
  self.postMessage({
    tipo:     "inicio",
    threads:  snapshotThreads(),
    variables: mem.mostrarMemoria(),
  });
}

// Parsea el programa de cero y deja el generador en su primera pausa.
// Devuelve false si hubo un error (ya avisado a la UI).
function preparar() {
  const { codigo, limiteRepeticiones, probabilidad, secuencia = null } = config;
  consolaVirtual = { lines: [], log(msg) { this.lines.push(msg); } };
  mem = new Memoria();
  historial = [];
  finesDePaso = [];
  threadIdElegido = null;

  try {
    const threads = parsear(codigo, mem, consolaVirtual, limiteRepeticiones);
    estadoGlobal = new EstadoGlobal(threads);
    estadoGlobal.setProbabilidad(probabilidad);
    secuenciaForzada = secuencia;
    indiceSecuencia = 0;
    // Reproducir un camino de Verificar: mismas reglas que Explorador.ejecutarSecuencia
    if (secuenciaForzada) estadoGlobal.usarReglasDeterministas();
    generador = estadoGlobal.resolverGen();
    // Hasta la primera pausa, sin ejecutar nada (igual que Explorador.ejecutarSecuencia):
    // así cada "siguiente" da un paso real y la secuencia queda alineada.
    generador.next();
    numeroPaso = 0;
    modoActual = "pausado";
    return true;
  } catch (e) {
    self.postMessage({ tipo: "error", error: serializarError(e) });
    return false;
  }
}

// Vuelve un paso atrás. Lo único que sortea en una ejecución es el scheduler,
// así que correr el programa de cero repitiendo las mismas elecciones (las del
// historial) reproduce exactamente lo que pasó: se repiten hasta el final del
// paso anterior al último.
function retroceder() {
  if (!config || finesDePaso.length === 0) return;
  clearTimeout(timeoutId);
  const modo = modoActual === "manual" ? "manual" : "pausado";
  const seguiaCamino = secuenciaForzada !== null; // Manual corta la reproducción de un camino de Verificar
  finesDePaso.pop();
  const fines = finesDePaso;
  const camino = historial.slice(0, fines.at(-1) ?? 0);

  if (!preparar()) return;
  if (!seguiaCamino) secuenciaForzada = null;
  estadoGlobal.setModoManual(true);
  for (const id of camino) {
    estadoGlobal.threadIdForzado = id;
    generador.next();
  }
  historial = camino;
  finesDePaso = fines;
  indiceSecuencia = camino.length;
  estadoGlobal.setModoManual(secuenciaForzada !== null || modo === "manual");
  modoActual = modo;
  numeroPaso = estadoGlobal.estados.length;

  self.postMessage({
    tipo:        "retroceso",
    modo,
    numeroPaso,
    pasos:       estadoGlobal.estados.map(e => e.serializar()),
    threads:     snapshotThreads(),
    variables:   mem.mostrarMemoria(),
    consolaLines: [...consolaVirtual.lines],
  });
  if (modo === "manual") emitirEsperando();
}

// Qué thread corrió en el último next(): el único cuyo contador de pasos cambió
function quienCorrio(pasosAntes) {
  return estadoGlobal.threads.find((th, i) => i < pasosAntes.length && th.pasosEjecutados !== pasosAntes[i])?.id ?? null;
}

function siguiente() {
  if (!generador || modoActual === "terminado") return;
  const estadosAntes = estadoGlobal.estados.length;
  const pasosAntes = estadoGlobal.threads.map(th => th.pasosEjecutados);
  try {
    if (threadIdElegido !== null) {
      estadoGlobal.threadIdForzado = threadIdElegido;
    } else if (secuenciaForzada && indiceSecuencia < secuenciaForzada.length) {
      // Igual que Explorador.ejecutarSecuencia: un id de la secuencia por cada next()
      estadoGlobal.threadIdForzado = secuenciaForzada[indiceSecuencia++];
    }
    const result = generador.next();
    historial.push(quienCorrio(pasosAntes));

    const estadosNuevos = estadoGlobal.estados.length - estadosAntes;
    const huboInstruccion = estadosNuevos > 0;
    if (huboInstruccion) {
      threadIdElegido = null; // consumido solo si se ejecutó algo real
      finesDePaso.push(historial.length);
    }

    // Emitir un mensaje por cada estado nuevo (puede haber varios si hubo atomic)
    for (let i = estadosAntes; i < estadoGlobal.estados.length; i++) {
      numeroPaso++;
      const estado = estadoGlobal.estados[i];
      const esUltimo = i === estadoGlobal.estados.length - 1;
      self.postMessage({
        tipo:        "paso",
        numeroPaso,
        paso:        estado.serializar(),
        // Solo mandar snapshot actualizado en el último para no saturar
        threads:     esUltimo ? snapshotThreads() : null,
        variables:   esUltimo ? mem.mostrarMemoria() : null,
        consolaLines: esUltimo ? [...consolaVirtual.lines] : null,
      });
    }

    if (result.done) {
      threadIdElegido = null;
      modoActual = "terminado";
      self.postMessage({
        tipo:        "fin",
        finalizacion: estadoGlobal.finalizacion ?? "exitosa",
        trazaTexto:  trazaTexto(),
      });
      return;
    }

    if (modoActual === "manual") {
      if (!huboInstruccion || estadoGlobal.estaEnAtomic()) {
        // Yield sin instrucción real, o hay un thread en atomic que no puede interrumpirse
        siguiente();
      } else {
        emitirEsperando();
      }
    }
  } catch (e) {
    modoActual = "terminado";
    // Si el paso que falló alcanzó a mostrar algo, cuenta como paso: "Anterior"
    // vuelve al estado justo antes de él
    if (estadoGlobal.estados.length > estadosAntes) {
      historial.push(quienCorrio(pasosAntes));
      finesDePaso.push(historial.length);
    }
    // Los pasos que alcanzaron a registrarse antes del error (los ya mostrados
    // no se repiten) y después el estado final de threads/variables/consola
    for (const estado of estadoGlobal.estados.slice(estadosAntes)) {
      numeroPaso++;
      self.postMessage({ tipo: "paso", numeroPaso, paso: estado.serializar(), threads: null, variables: null, consolaLines: null });
    }
    self.postMessage({
      tipo:        "paso",
      numeroPaso,
      paso:        null,
      threads:     snapshotThreads(),
      variables:   mem?.mostrarMemoria() ?? [],
      consolaLines: [...(consolaVirtual?.lines ?? [])],
    });
    self.postMessage({ tipo: "error", error: serializarError(e) });
  }
}

function emitirEsperando() {
  const preparados = estadoGlobal.threadPreparados().map(th => ({
    id:                 th.id,
    nombre:             th.nombre,
    proximaInstruccion: th.proximaInstruccion?.toString() ?? null,
  }));
  // Si no hay threads preparados para elegir (ej: todos durmiendo), avanzar automático
  if (preparados.length === 0) {
    siguiente();
    return;
  }
  self.postMessage({ tipo: "esperando", threads: preparados });
}

function activarAuto(idx) {
  modoActual = "auto";
  // Reproduciendo un camino, el scheduler no sortea: sigue la secuencia (y después, el primero preparado)
  if (estadoGlobal) estadoGlobal.setModoManual(secuenciaForzada !== null);
  velocidad = VELOCIDADES[idx] ?? 300;
  scheduleProximo();
}

function pausar() {
  modoActual = "pausado";
  if (estadoGlobal) estadoGlobal.setModoManual(secuenciaForzada !== null);
  clearTimeout(timeoutId);
}

function activarModoManual() {
  clearTimeout(timeoutId);
  secuenciaForzada = null; // el usuario toma el control: se deja de reproducir el camino
  modoActual = "manual";
  if (estadoGlobal) estadoGlobal.setModoManual(true);
  emitirEsperando();
}

function setVelocidad(idx) {
  velocidad = VELOCIDADES[idx] ?? 300;
  // Si estamos en auto, resetear el timeout para aplicar la nueva velocidad de inmediato
  if (modoActual === "auto") {
    clearTimeout(timeoutId);
    scheduleProximo();
  }
}

function scheduleProximo() {
  if (modoActual !== "auto" || !generador) return;
  timeoutId = setTimeout(() => {
    siguiente();
    if (modoActual === "auto") scheduleProximo();
  }, velocidad);
}

// --- Helpers ---

function snapshotThreads() {
  if (!estadoGlobal) return [];
  return estadoGlobal.threads.map(th => ({
    id:     th.id,
    nombre: th.nombre,
    estado: estadoThread(th),
    proximaInstruccion: th.proximaInstruccion?.toString() ?? null,
  }));
}

function estadoThread(th) {
  if (th.estaPreparado())  return "preparado";
  if (th.estaBloqueado())  return "bloqueado";
  if (th.estaDurmiendo())  return "durmiendo";
  return "terminado";
}

function serializarError(e) {
  return {
    message:     e.message,
    esSimulador: e?.esSimulador ?? false,
    formateado:  e?.formatear?.() ?? e.message,
  };
}

function trazaTexto() {
  return (estadoGlobal?.estados ?? [])
    .map(e => `${e.threadLabel()} | ${e.estiloDeOperacion()} | ${e.desarrollo()}`)
    .join("\n");
}
