import { ErrorSimulador } from "./errores.js";
import { azarDeterminista } from "./azar.js";

export default class EstadoGlobal {
  constructor(threads) {
    this.probabilidad = 0;
    this.estados = [];
    this.threads = threads;
    this.azar = Math.random; // todo sorteo de la ejecución pasa por acá (ver usarReglasDeterministas)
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
  // preparado) y lo que igual sortea —la pelea por el lock de un monitor— usa
  // un azar con semilla fija. Misma secuencia forzada ⇒ misma ejecución.
  usarReglasDeterministas() {
    this.setModoManual(true);
    this.azar = azarDeterminista();
  }

  informarDeadlock() {
    const bloqueados = this.threads
      .filter(th => th.estaBloqueado())
      .map(th => `TH ${th.getId()} : ${th.nombre}`)
      .join(", ");
    throw ErrorSimulador.runtime(`Deadlock: todos los threads están bloqueados y ninguno puede avanzar.\nThreads bloqueados: ${bloqueados}`);
  }

  sortearSuerte() {
    this.threads.sort(() => this.azar() - this.probabilidad);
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
  // Explorador), y si no, el primero preparado tras el sorteo.
  elegirSiguiente() {
    const enAtomic = this.threads.find(th => th.estaPreparado() && th.estaEnAtomic());
    if (enAtomic) return enAtomic;

    let elegido = null;
    if (this.threadIdForzado !== undefined && this.threadIdForzado !== null) {
      elegido = this.threads.find(th => th.id === this.threadIdForzado && th.estaPreparado()) ?? null;
      this.threadIdForzado = null;
    }
    if (!elegido && !this.modoManual) this.sortearSuerte();
    return elegido ?? this.threadPreparados()[0] ?? null;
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
  lanzarHiloHijo(padre, nombre, instrucciones) {
    const id = this.threads.length;
    const hijo = padre._crearHijoConContexto(id, nombre, instrucciones);
    hijo.padre = padre;
    this.threads.push(hijo);
    hijo.setEstadoGlobal(this);
  }

  // `quienTermina`: el hilo cuyo final dispara esto (también corta a los nietos);
  // en su turno queda registrado que decidió la vida de cada hijo.
  terminarHilosHijos(padre, quienTermina = padre) {
    this.threads.forEach(th => {
      if (th.padre !== padre) return;
      // Lo corte o no (si ya terminó), el final del padre decide si el hijo
      // sigue vivo: choca con los pasos del hijo, que podrían no haber pasado
      quienTermina.dependencias.escribir(th);
      if (th.estaPreparado()) {
        th.preparado = false;
        th.bloqueado = false;
        th.informar("Terminado", `padre ${padre.nombre} terminó`);
        this.terminarHilosHijos(th, quienTermina);
      }
    });
  }
}
