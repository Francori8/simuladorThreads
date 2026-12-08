import { EntradaMonitor, copiarInstrucciones } from "./instrucciones.js";
import Memoria from "./memoria.js";
import { Semaphore } from "./semaforo.js";
import { ErrorSimulador } from "./errores.js";
import { Instancia } from "./clase.js";
import { InstanciaMonitor } from "./monitor.js";
import RegistroDependencias, { nuevoIdRecurso } from "./dependencias.js";

function esSemaforo(valor) {
  return valor instanceof Semaphore || Array.isArray(valor) && valor[0] instanceof Semaphore;
}

export default class Hilo {
  constructor(id, cache, memoriaCompartida, bloque, funciones = {}, nombre = null, clases = {}, monitores = {}, indice = null) {
    this.id = id;
    this.indice = indice;
    this.nombre = nombre ?? `Thread-${id}`;
    this.memoriaLocal = cache;
    this.memoriaCompartida = memoriaCompartida;
    this.bloque = bloque;
    this.proximaInstruccion = bloque.shift();
    this.preparado = true;
    this.bloqueado = false;
    this._pasosSleep = 0;
    // Dónde está anotado esperando (un Semaphore, Canal, VariableCondicion o
    // InstanciaMonitor), para sacarlo de ahí si su padre lo corta
    this.esperaEn = null;
    this.estadoGlobal = null;
    this._callStack = []; // frames de funciones: { bloque, proximaInstruccion, memoriaLocal, llamada }
    this.funciones = funciones; // tabla nombre -> { params, instrucciones }
    this.clases    = clases;   // tabla nombre -> Clase (instancias frescas por hilo)
    this.monitores = monitores; // tabla nombre -> Monitor (instancias frescas por hilo)
    // Observador externo usado por el Explorador (ver README, "Model
    // checking") para decidir qué elecciones de scheduler son independientes.
    // No participa de la ejecución del pseudocódigo.
    this.dependencias = new RegistroDependencias();
    this.idRecurso = nuevoIdRecurso(); // su "vida" es un recurso: el padre la corta al terminar
    this.pasosEjecutados = 0; // el Explorador lo usa para saber qué thread corrió en cada turno
  }

  // Crea un hilo hijo que hereda el contexto del proceso padre:
  // - memoriaLocal del padre como memoriaCompartida del hijo (herencia de contexto)
  // - memoriaCompartida global sigue siendo la misma
  // - funciones, clases y monitores se comparten por referencia: son solo las
  //   definiciones, cada llamada trabaja con su propia copia (copiarInstrucciones)
  _crearHijoConContexto(id, nombre, instrucciones, indice = null) {
    const hijo = new Hilo(
      id,
      new Memoria(), // memoria local fresca para el hijo
      this.memoriaCompartida,
      instrucciones,
      this.funciones,
      nombre ?? null,
      this.clases,
      this.monitores,
      indice,
    );
    // El hijo recibe un snapshot de la memoria local del padre en el momento de ser lanzado.
    // Así cada hijo tiene sus propios valores aunque el padre sobreescriba variables después.
    // Los valores de referencia (canales, instancias) se comparten por referencia — correcto.
    hijo._memoriaContextoPadre = this.memoriaLocal.clonar();
    return hijo;
  }

  setEstadoGlobal(estadoGlobal) {
    this.estadoGlobal = estadoGlobal;
  }

  entrarAtomic() { this._atomicDepth = (this._atomicDepth ?? 0) + 1; }
  salirAtomic()  { if (this._atomicDepth > 0) this._atomicDepth--; }
  estaEnAtomic() { return (this._atomicDepth ?? 0) > 0; }

  estaPreparado()   { return this.preparado; }
  estaBloqueado()   { return this.bloqueado; }
  estaDurmiendo()   { return this._pasosSleep > 0; }

  dormir(n) {
    this.preparado = false;
    this.bloqueado = false;
    this._pasosSleep = n;
  }

  tickSleep() {
    if (this._pasosSleep <= 0) return;
    this._pasosSleep--;
    if (this._pasosSleep === 0) {
      this.preparado = true;
      this.informar("Despertado", "sleep terminado");
    }
  }

  bloquear(instruccionAcquire) {
    this.preparado = false;
    this.bloqueado = true;
    this._acquirePendiente = instruccionAcquire;
    this.informar("Bloqueado", `esperando semáforo`);
  }

  despertar() {
    this.preparado = true;
    this.bloqueado = false;
    this.esperaEn = null;
    this.informar("Despertado", `semáforo liberado`);
    if (this._acquirePendiente) {
      this._acquirePendiente.resolverComoDesbloqueado();
      this._acquirePendiente = null;
    }
  }

  // Da un micro-paso de este hilo. Quién sigue lo decide el bucle de
  // EstadoGlobal.resolverGen(), no este método.
  ejecutarPaso() {
    this.pasosEjecutados++;
    // Un hilo hijo depende de seguir vivo: su padre lo termina al terminar (terminarHilosHijos)
    if (this.padre) this.dependencias.leer(this);
    if (!this.proximaInstruccion.estaResuelto()) {
      try {
        this.proximaInstruccion.resolver(this);
      } catch (e) {
        // Todo error de ejecución sale de acá: se completa en qué thread,
        // instrucción y línea pasó
        if (e?.esSimulador) e.ubicar(this.id, this.proximaInstruccion);
        throw e;
      }
    }
    if (this.proximaInstruccion.estaResuelto()) {
      if (this.bloque.length === 0) {
        // Bloque vacío: si hay un frame pendiente es una función sin return explícito
        if (this._callStack.length > 0) {
          this.retornarFuncion(null);
        } else {
          this.preparado = false;
          this.informar("Terminado", `thread finalizado`);
          this.estadoGlobal.terminarHilosHijos(this);
        }
      } else {
        this.proximaInstruccion = this.bloque.shift();
      }
    }
  }

  // --- Interfaz para las instrucciones ---

  // Devuelve la memoriaInstancia activa si estamos dentro de un método, o null.
  _memoriaInstanciaActiva() {
    for (let i = this._callStack.length - 1; i >= 0; i--) {
      if (this._callStack[i].memoriaInstancia) return this._callStack[i].memoriaInstancia;
    }
    return null;
  }

  // Devuelve el objeto del método en curso (para resolver `this`): una
  // Instancia o un monitor, o null si no hay.
  getInstanciaActiva() {
    for (let i = this._callStack.length - 1; i >= 0; i--) {
      const frame = this._callStack[i];
      if (frame.instanciaActiva) return frame.instanciaActiva;
      if (frame.instanciaMonitor) return frame.instanciaMonitor;
    }
    return null;
  }

  // Devuelve la InstanciaMonitor activa del frame actual (para wait/notify).
  getMonitorActivo() {
    for (let i = this._callStack.length - 1; i >= 0; i--) {
      if (this._callStack[i].instanciaMonitor) return this._callStack[i].instanciaMonitor;
    }
    return null;
  }

  // Monitores cuyo lock tiene este hilo (los de los métodos en curso). Lo usa el Explorador.
  monitoresTomados() {
    return this._callStack.map(f => f.instanciaMonitor).filter(m => m && m.lock === this);
  }

  // Bloquea el thread esperando el lock del monitor
  bloquearEnMonitor() {
    this.preparado = false;
    this.bloqueado = true;
    this.informar("MonitorEspera", `esperando lock`);
  }

  // Bloquea el thread esperando en receive() de un canal
  bloquearEnCanal(instruccionReceive) {
    this.preparado = false;
    this.bloqueado = true;
    this._pendiente = instruccionReceive;
    this.informar("CanalEspera", `bloqueado esperando receive`);
  }

  // Despierta desde receive(), pasando el valor recibido
  despertarDelCanal(instruccionReceive, valor) {
    this.preparado = true;
    this.bloqueado = false;
    this.esperaEn = null;
    instruccionReceive.resolverComoDesbloqueado(valor);
    this._pendiente = null;
    this.informar("CanalReceive", `recibido: ${valor}`);
  }

  // Bloquea el thread en una variable de condición
  bloquearEnCondicion(instruccionWait) {
    this.preparado = false;
    this.bloqueado = true;
    this._pendiente = instruccionWait;
    this.informar("CondEspera", `bloqueado en condición`);
  }

  // Despierta a un thread que esperaba un recurso (el lock de un monitor, un
  // permiso de un semáforo débil) sin dárselo: su instrucción pendiente vuelve
  // a intentar tomarlo cuando el scheduler lo elija. `recurso`: para la traza.
  despertarParaCompetir(recurso) {
    this.preparado = true;
    this.bloqueado = false;
    this.esperaEn = null;
    this._pendiente = null;
    this._acquirePendiente = null;
    this.informar("Despertado", `compite por ${recurso}`);
  }

  leer(nombre) {
    let valor;
    let scope;
    // Orden: local → instancia activa → contexto padre (si es hilo hijo) → global
    if (this.memoriaLocal.hayVariable(nombre)) {
      valor = this.memoriaLocal.verValor(nombre);
      scope = "local";
    } else {
      const instMem = this._memoriaInstanciaActiva();
      if (instMem && instMem.hayVariable(nombre)) {
        valor = instMem.verValor(nombre);
        if (!esSemaforo(valor)) {
          this.informar("Lectura", `instancia.${nombre} : ${valor}`);
        }
        // La instancia puede estar compartida (global, o pasada por un canal)
        this.dependencias.leer(instMem, nombre);
        return valor;
      } else if (this._memoriaContextoPadre && this._memoriaContextoPadre.hayVariable(nombre)) {
        valor = this._memoriaContextoPadre.verValor(nombre);
        scope = "proceso";
      } else if (this.memoriaCompartida.hayVariable(nombre)) {
        valor = this.memoriaCompartida.verValor(nombre);
        scope = "global";
      } else {
        throw ErrorSimulador.runtime(
          `Variable "${nombre}" no está declarada`,
          this.id,
          this.proximaInstruccion?.toString()
        );
      }
    }
    if (!esSemaforo(valor)) {
      this.informar("Lectura", `${scope}.${nombre} : ${valor}`);
    }
    if (scope === "global") this.dependencias.leer(nombre);
    return valor;
  }

  escribir(nombre, valor) {
    // Orden: local → instancia activa → contexto padre (si es hilo hijo) → global → crea en local
    if (this.memoriaLocal.hayVariable(nombre)) {
      this.memoriaLocal.agregarVariable(nombre, valor);
      this.informar("Escritura", `local.${nombre} : ${valor}`);
    } else {
      const instMem = this._memoriaInstanciaActiva();
      if (instMem && instMem.hayVariable(nombre)) {
        this.informar("Escritura", `instancia.${nombre} : ${valor}`);
        this.dependencias.escribir(instMem, nombre);
        instMem.agregarVariable(nombre, valor);
      } else if (this._memoriaContextoPadre && this._memoriaContextoPadre.hayVariable(nombre)) {
        this._memoriaContextoPadre.agregarVariable(nombre, valor);
        this.informar("Escritura", `proceso.${nombre} : ${valor}`);
      } else if (this.memoriaCompartida.hayVariable(nombre)) {
        // Los objetos mutables (Instancia/InstanciaMonitor) se guardan como snapshot
        // de texto en el historial — si no, todas las entradas pasadas terminarían
        // mostrando el estado *actual* del objeto (misma referencia mutada in-place).
        const valorHistorial = (valor instanceof Instancia || valor instanceof InstanciaMonitor)
          ? valor.toString()
          : valor;
        this.informar("Escritura", `global.${nombre} : ${valor}`, { scope: "global", nombre, valor: valorHistorial });
        this.dependencias.escribir(nombre);
        this.memoriaCompartida.agregarVariable(nombre, valor);
      } else {
        this.memoriaLocal.agregarVariable(nombre, valor);
      }
    }
  }

  // `local x = …`: declara x en el alcance actual (el thread, o la llamada en
  // curso), tapando una global, un atributo o una variable del padre que se
  // llamen igual. Como en escribir, la traza muestra solo las re-declaraciones.
  declararLocal(nombre, valor) {
    if (this.memoriaLocal.hayVariable(nombre)) this.informar("Escritura", `local.${nombre} : ${valor}`);
    this.memoriaLocal.agregarVariable(nombre, valor);
  }

  informar(tipo, detalle, meta = null) {
    this.estadoGlobal.informar(
      new Estado(this.id, this.nombre, tipo, detalle, this.proximaInstruccion?.toString() || "", meta)
    );
  }

  // --- Control de flujo ---

  resolverCondicional(valor) {
    if (valor) {
      this.borrarProximoCasoFalsoSiExiste();
    } else {
      this.irHastaElElseSiExiste();
    }
  }

  getId() { return this.id; }

  getIndex() { return this.indice; }

  leerIndexado(nombre, indice) {
    let arr;
    const esGlobal = this.memoriaCompartida.hayVariable(nombre);
    if (esGlobal) {
      arr = this.memoriaCompartida.verValor(nombre);
    } else if (this.memoriaLocal.hayVariable(nombre)) {
      arr = this.memoriaLocal.verValor(nombre);
    } else {
      throw ErrorSimulador.runtime(
        `Variable "${nombre}" no está declarada`,
        this.id,
        this.proximaInstruccion?.toString()
      );
    }
    if (!Array.isArray(arr) && !(arr instanceof Semaphore)) {
      throw ErrorSimulador.runtime(
        `"${nombre}" no es una lista (es ${typeof arr})`,
        this.id,
        this.proximaInstruccion?.toString()
      );
    }
    if (Array.isArray(arr) && (indice < 0 || indice >= arr.length)) {
      throw ErrorSimulador.runtime(
        `Índice ${indice} fuera de rango en "${nombre}" (tamaño ${arr.length})`,
        this.id,
        this.proximaInstruccion?.toString()
      );
    }
    const valor = arr[indice];
    if (!esSemaforo(valor)) {
      this.informar("Lectura[]", `${nombre}[${indice}] : ${valor}`);
    }
    // Solo si la lista es global: una local es propia del thread
    if (esGlobal) this.dependencias.leer(nombre, indice);
    return valor;
  }

  escribirIndexado(nombre, indice, valor) {
    if (this.memoriaCompartida.hayVariable(nombre)) {
      const arr = [...this.memoriaCompartida.verValor(nombre)];
      arr[indice] = valor;
      this.informar("Escritura[]", `global.${nombre}[${indice}] : ${valor}`);
      this.dependencias.escribir(nombre, indice);
      this.memoriaCompartida.agregarVariable(nombre, arr);
    } else {
      const arr = [...this.memoriaLocal.verValor(nombre)];
      arr[indice] = valor;
      this.memoriaLocal.agregarVariable(nombre, arr);
    }
  }

  escribirLocal(nombre, valor) {
    this.informar("Iteracion", `local.${nombre} : ${valor}`);
    this.memoriaLocal.agregarVariable(nombre, valor);
  }

  resolverMaximoCiclos() {
    this.estadoGlobal.informarEstadoFinalizacionPorMaximoCiclos();
  }

  // --- Call stack de funciones ---

  llamarFuncion(nombre, params, instruccionesTemplate, valores, instruccionLlamada, esAtomica = false) {
    this._callStack.push({
      bloque:              this.bloque,
      proximaInstruccion:  this.proximaInstruccion,
      memoriaLocal:        this.memoriaLocal,
      memoriaInstancia:    null,
      llamada:             instruccionLlamada,
      atomic:              esAtomica,
    });

    const nuevoFrame = new Memoria();
    params.forEach((p, i) => nuevoFrame.agregarVariable(p, valores[i] ?? null));

    // Una copia de las instrucciones para esta llamada (ver copiarInstrucciones)
    const cuerpo = copiarInstrucciones(instruccionesTemplate);

    if (cuerpo.length === 0) {
      instruccionLlamada.resolve(null);
      return;
    }

    this.bloque             = cuerpo;
    this.proximaInstruccion = this.bloque.shift();
    this.memoriaLocal       = nuevoFrame;
  }

  llamarMetodo(nombre, params, instruccionesTemplate, valores, instancia, instruccionLlamada) {
    this._callStack.push({
      bloque:              this.bloque,
      proximaInstruccion:  this.proximaInstruccion,
      memoriaLocal:        this.memoriaLocal,
      memoriaInstancia:    instancia.memoriaInstancia,
      instanciaActiva:     instancia, // para resolver `this`
      llamada:             instruccionLlamada,
    });

    const nuevoFrame = new Memoria();
    params.forEach((p, i) => nuevoFrame.agregarVariable(p, valores[i] ?? null));

    const cuerpo = copiarInstrucciones(instruccionesTemplate);

    if (cuerpo.length === 0) {
      instruccionLlamada.resolve(null);
      return;
    }

    this.bloque             = cuerpo;
    this.proximaInstruccion = this.bloque.shift();
    this.memoriaLocal       = nuevoFrame;
  }

  // Llama a un método de monitor: antepone EntradaMonitor (toma el lock).
  // El lock se libera en retornarFuncion() al detectar frame.instanciaMonitor.
  llamarMetodoMonitor(nombre, params, instruccionesTemplate, valores, instanciaMonitor, instruccionLlamada) {
    this._callStack.push({
      bloque:              this.bloque,
      proximaInstruccion:  this.proximaInstruccion,
      memoriaLocal:        this.memoriaLocal,
      memoriaInstancia:    instanciaMonitor.memoriaInstancia,
      instanciaActiva:     null,
      instanciaMonitor:    instanciaMonitor,
      llamada:             instruccionLlamada,
    });

    const nuevoFrame = new Memoria();
    params.forEach((p, i) => nuevoFrame.agregarVariable(p, valores[i] ?? null));

    // EntradaMonitor toma el lock (o bloquea si está ocupado).
    // El lock se libera siempre en retornarFuncion() al detectar frame.instanciaMonitor.
    const entrada = new EntradaMonitor(new _LiteralInstancia(instanciaMonitor));
    const cuerpo  = [entrada, ...copiarInstrucciones(instruccionesTemplate)];

    this.bloque             = cuerpo;
    this.proximaInstruccion = this.bloque.shift();
    this.memoriaLocal       = nuevoFrame;
  }

  retornarFuncion(valor) {
    if (this._callStack.length === 0) {
      // return fuera de toda función: termina el thread como al llegar al
      // final de su bloque (ver ejecutarPaso), cortando a sus hijos
      this.bloque = [];
      return;
    }
    const frame = this._callStack.pop();
    if (frame.atomic) this.salirAtomic();
    // Si era un frame de monitor, liberar el lock antes de restaurar
    if (frame.instanciaMonitor) {
      frame.instanciaMonitor.liberarLock(this);
    }
    // Restaurar estado del llamador
    this.bloque             = frame.bloque;
    this.proximaInstruccion = frame.proximaInstruccion;
    this.memoriaLocal       = frame.memoriaLocal;
    // Notificar a la LlamadaFuncion que ya terminó
    frame.llamada.resolve(valor);
  }

  // --- Manipulación interna de la cola ---

  borrarProximoCasoFalsoSiExiste() {
    const indice = this.indiceDelBloqueQueCierraActual(0);
    if (this.bloque[indice] && this.bloque[indice].esElse()) {
      this.borrarHastaFinDeBloqueDesde(indice);
    }
  }

  // Índice siguiente al } que cierra el bloque en el que se está parado,
  // buscando desde `indice`. Cada instrucción con bloque (if, else, ciclos)
  // abre uno y cada FinDeBloque cierra uno: el if y el else tienen cada uno su propio }.
  indiceDelBloqueQueCierraActual(indice) {
    let i = indice;
    let cantBloques = 1;
    while (cantBloques > 0) {
      if (this.bloque[i].esInstruccionConBloque()) cantBloques++;
      if (this.bloque[i].esFinDeBloque()) cantBloques--;
      i++;
    }
    return i;
  }

  instruccionesHastaElFinalDeBloque() {
    return this.bloque.splice(0, this.indiceDelBloqueQueCierraActual(0));
  }

  // Borra la instrucción con bloque que está en `indice` (ej. un else), su cuerpo y su }.
  borrarHastaFinDeBloqueDesde(indice) {
    this.bloque.splice(indice, this.indiceDelBloqueQueCierraActual(indice + 1) - indice);
  }

  irHastaElElseSiExiste() {
    this.bloque.splice(0, this.indiceDelBloqueQueCierraActual(0));
  }
}

// Expresión que resuelve directamente a un valor ya conocido (sin pasar por el hilo).
// Usada internamente para pasar la InstanciaMonitor a EntradaMonitor.
class _LiteralInstancia {
  constructor(valor) {
    this.valor    = valor;
    this.resuelto = false;
  }
  estaResuelto()  { return this.resuelto; }
  reiniciar()     { this.resuelto = false; }
  resolver(_hilo) { this.resuelto = true; }
  resolverPuro()  { return this.valor; }
  toString()      { return `${this.valor}`; }
}

class Estado {
  constructor(idThread, nombreThread, operacion, texto, instruccion, meta = null) {
    this.thread = idThread;
    this.nombre = nombreThread;
    this.operacion = operacion;
    this.texto = texto;
    this.instruccion = instruccion;
    this.meta = meta; // { scope, nombre, valor } — solo presente en escrituras globales
  }

  threadId() { return this.thread; }
  threadLabel() { return this.nombre ? `TH ${this.thread} : ${this.nombre}` : `TH : ${this.thread}`; }
  estiloDeOperacion() { return this.operacion; }
  desarrollo() { return this.texto; }
  getInstruccion() { return this.instruccion; }
  getMeta() { return this.meta; }

  // Versión plana (clonable por postMessage) para la UI. Todo como string:
  // `texto` puede ser un objeto (ej. print de un canal) y la UI lo muestra
  // con textContent (ver traza.js).
  serializar() {
    return {
      threadId:    this.thread,
      threadLabel: this.threadLabel(),
      instruccion: String(this.instruccion ?? ""),
      operacion:   String(this.operacion),
      desarrollo:  String(this.texto),
    };
  }
}
