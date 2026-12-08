import { ErrorSimulador } from "./errores.js";

export default class EstadoGlobal {
  constructor(threads) {
    this.probabilidad = 0;
    this.estados = [];
    this.threads = threads;
  }

  informar(estado) {
    this.estados.push(estado);
  }
  // La traza como datos planos. El HTML lo arma la UI (traza.js), que es la que
  // sabe escapar: instrucciones, valores y nombres de thread vienen del programa
  // del usuario, que puede llegar desde un link compartido.
  mostrarTraza() {
    return this.estados.map(e => e.serializar());
  }

  // Historial de valores de cada variable global a lo largo de la ejecución,
  // usando la meta estructurada que Estado guarda en las escrituras globales.
  historialVariablesGlobales() {
    const historial = {};
    for (const e of this.estados) {
      const meta = e.getMeta?.();
      if (!meta) continue;
      if (!historial[meta.nombre]) historial[meta.nombre] = [];
      historial[meta.nombre].push({ valor: meta.valor, threadLabel: e.threadLabel() });
    }
    return historial;
  }

  informarEstadoFinalizacionPorMaximoCiclos() {
    this.finalizacion = "limite";
  }

  // No pisar "limite": si algún ciclo se cortó por el máximo de vueltas, el
  // programa terminó, pero puede no haber hecho todo su trabajo.
  informarEstadoFinalizacionExitosa() {
    this.finalizacion ??= "exitosa";
  }

  setProbabilidad(probabilidad) {
    this.probabilidad = probabilidad;
  }

  setModoManual(val) {
    this.modoManual = val;
  }

  // Reglas del Explorador, y de la reproducción de uno de sus caminos en Paso
  // a paso: el scheduler no sortea (se fuerza un thread o se toma el primero
  // preparado). Es lo único que sortea en toda la ejecución —hasta quién gana
  // el lock de un monitor lo decide el scheduler—, así que misma secuencia
  // forzada ⇒ misma ejecución.
  usarReglasDeterministas() {
    this.setModoManual(true);
  }

  informarDeadlock() {
    const bloqueados = this.threads
      .filter(th => th.estaBloqueado())
      .map(th => `TH ${th.getId()} : ${th.nombre}`)
      .join(", ");
    throw ErrorSimulador.runtime(`Deadlock: todos los threads están bloqueados y ninguno puede avanzar.\nThreads bloqueados: ${bloqueados}`);
  }

  // Ejecución completa: el mismo bucle que resolverGen, consumido de corrido.
  resolver() {
    const generador = this.resolverGen();
    while (!generador.next().done);
  }

  // Bucle del scheduler, compartido por los tres modos (Ejecutar, Paso a
  // paso y Explorador). Es iterativo a propósito: si cada paso invocara al
  // siguiente (recursión o yield* anidados), la pila crece un nivel por paso
  // — revienta en programas de unos miles de pasos, y cada next() tiene que
  // atravesar toda la cadena de generadores, lo que vuelve cuadrático el
  // costo de una ejecución (y del Explorador, que re-ejecuta en cada nodo).
  *resolverGen() {
    this.threads.forEach(th => th.setEstadoGlobal(this));
    while (true) {
      const pausa = !this.estaEnAtomic();
      if (pausa) yield; // pausa acá — el worker inyecta threadIdForzado antes del next()

      const elegido = this.elegirSiguiente();
      if (elegido) {
        // Un turno va de una pausa a la siguiente: un micro-paso, o toda una función atomic
        if (pausa) elegido.dependencias.reiniciarTurno();
        elegido.ejecutarPaso();
        this.ultimoEnCorrer = elegido;
        continue;
      }

      // Nadie preparado: tick de sleep hasta que alguno despierte o no quede nadie durmiendo
      while (this.threadPreparados().length === 0 && this.threadsDurmiendo().length > 0) {
        this.threadsDurmiendo().forEach(th => th.tickSleep());
      }
      if (this.threadPreparados().length > 0) continue;
      if (this.threadsBloqueados().length > 0) this.informarDeadlock();
      this.informarEstadoFinalizacionExitosa();
      return;
    }
  }

  // Thread que da el próximo paso, o null si no hay ninguno preparado.
  // Prioridad: el que está en atomic, después el forzado (modo manual /
  // Explorador), y si no, lo que decida el scheduler (ver sortear).
  elegirSiguiente() {
    const enAtomic = this.threads.find(th => th.estaPreparado() && th.estaEnAtomic());
    if (enAtomic) return enAtomic;

    let elegido = null;
    if (this.threadIdForzado !== undefined && this.threadIdForzado !== null) {
      elegido = this.threads.find(th => th.id === this.threadIdForzado && th.estaPreparado()) ?? null;
      this.threadIdForzado = null;
    }
    if (elegido) return elegido;
    const preparados = this.threadPreparados();
    if (preparados.length === 0) return null;
    return this.modoManual ? preparados[0] : this.sortear(preparados);
  }

  // Scheduler de Ejecutar y Paso a paso: en cada paso, con probabilidad
  // `this.probabilidad` cambia a otro thread preparado elegido al azar, y si
  // no sigue con el mismo. En 0, cada thread corre hasta bloquearse o
  // terminar; en 1, cambia de thread en cada paso. Cuando el que venía
  // corriendo no puede seguir, elige al azar entre los preparados (en 0, el
  // primero, así esa ejecución es siempre la misma).
  sortear(preparados) {
    const azar = (lista) => lista[Math.floor(Math.random() * lista.length)];
    const actual = preparados.includes(this.ultimoEnCorrer) ? this.ultimoEnCorrer : null;
    if (!actual) return this.probabilidad === 0 ? preparados[0] : azar(preparados);
    const otros = preparados.filter(th => th !== actual);
    return otros.length > 0 && Math.random() < this.probabilidad ? azar(otros) : actual;
  }

  estaEnAtomic() {
    return this.threads.some(th => th.estaPreparado() && th.estaEnAtomic());
  }

  threadPreparados() {
    return this.threads.filter(th => th.estaPreparado());
  }

  threadsDurmiendo() {
    return this.threads.filter(th => th.estaDurmiendo());
  }

  threadsBloqueados() {
    return this.threads.filter(th => th.estaBloqueado());
  }

  // Crea un hilo hijo heredando el contexto del proceso padre.
  // El hijo ve las variables locales del padre (incluyendo canales) como propias.
  // `indice`: su posición entre los N que lanzó ese Thread(N) (getIndex)
  lanzarHiloHijo(padre, nombre, instrucciones, indice) {
    const id = this.threads.length;
    const hijo = padre._crearHijoConContexto(id, nombre, instrucciones, indice);
    hijo.padre = padre;
    this.threads.push(hijo);
    hijo.setEstadoGlobal(this);
  }

  // Cuando un padre termina, mueren todos sus hijos que sigan vivos: listos,
  // bloqueados o durmiendo. Uno que esperaba un recurso sale de la cola (si
  // no, un release, un send o un notify se lo daría a él); los locks de
  // monitor que tenga quedan tomados.
  // `quienTermina`: el hilo cuyo final dispara esto (también corta a los nietos);
  // en su turno queda registrado que decidió la vida de cada hijo.
  terminarHilosHijos(padre, quienTermina = padre) {
    this.threads.forEach(th => {
      if (th.padre !== padre) return;
      // Lo corte o no (si ya terminó), el final del padre decide si el hijo
      // sigue vivo: choca con los pasos del hijo, que podrían no haber pasado
      quienTermina.dependencias.escribir(th);
      if (th.estaPreparado() || th.estaBloqueado() || th.estaDurmiendo()) {
        th.esperaEn?.quitarDeEspera(th, quienTermina);
        th.esperaEn = null;
        th._pendiente = null;
        th._acquirePendiente = null;
        th.preparado = false;
        th.bloqueado = false;
        th._pasosSleep = 0;
        th.informar("Terminado", `padre ${padre.nombre} terminó`);
        this.terminarHilosHijos(th, quienTermina);
      }
    });
  }
}
