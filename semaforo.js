import { nuevoIdRecurso } from "./dependencias.js";

export class Semaphore {
  constructor(permisos, fuerte = false) {
    this.idRecurso = nuevoIdRecurso();
    this.contador  = permisos;
    this.fuerte    = fuerte;
    this.esperando = []; // hilos bloqueados en acquire, en orden de llegada
  }

  // Intenta adquirir un permiso. Retorna true si ok, false si el hilo queda bloqueado.
  //
  // Para el Explorador (ver dependencias.js): en un semáforo débil, dos threads
  // que se anotan para esperar no chocan entre sí —al liberar se despierta a
  // todos, el orden de llegada no importa—; en uno fuerte sí, porque arman la cola.
  acquire(hilo, instruccionAcquire) {
    if (this.contador > 0) {
      hilo.dependencias.escribir(this, "contador");
      this.contador--;
      hilo.informar("Semáforo", `acquire → permisos restantes: ${this.contador}`);
      return true;
    }
    if (this.fuerte) {
      hilo.dependencias.escribir(this);
      this.esperando.push(hilo);
      hilo.bloquear(instruccionAcquire); // release le pasa el permiso directo
    } else {
      hilo.dependencias.leer(this, "contador");
      hilo.dependencias.escribir(this, `espera ${hilo.id}`);
      this.esperando.push(hilo);
      hilo.bloquear(null); // al despertarlo, su acquire vuelve a intentar
    }
    hilo.esperaEn = this;
    return false;
  }

  // Saca de la cola a un hilo que cortaron mientras esperaba (ver
  // EstadoGlobal.terminarHilosHijos): si no, release le pasaría el permiso a él.
  quitarDeEspera(hilo, quienCorta) {
    quienCorta.dependencias.escribir(this, this.fuerte ? undefined : `espera ${hilo.id}`);
    this.esperando = this.esperando.filter(h => h !== hilo);
  }

  // Para el Explorador: si acquire() ahora solo dejaría al hilo esperando, el
  // acceso que haría al tomar el permiso cuando pueda; si no, null. Solo en el
  // débil: release despierta a todos, así que esperar o llegar después da lo
  // mismo. En el fuerte, anotarse arma la cola, y el lugar en ella importa.
  accesoAlTomar() {
    if (this.fuerte || this.contador > 0) return null;
    return { base: this.idRecurso, sub: "contador", escritura: true };
  }

  // Libera un permiso. Fuerte: si hay threads esperando, se lo pasa directo al
  // que llegó primero (FIFO). Débil: suma el permiso y despierta a todos los
  // que esperaban para que compitan por él; lo toma el primero que corra y los
  // demás vuelven a esperar, así que quién gana lo decide el scheduler (al azar
  // en Ejecutar; Verificar explora a cada uno ganando).
  release(hiloLlamador) {
    hiloLlamador.dependencias.escribir(this);
    if (this.fuerte && this.esperando.length > 0) {
      const siguiente = this.esperando.shift();
      hiloLlamador.informar("Semáforo", `release → hand-off a TH:${siguiente.id}`);
      siguiente.despertar();
      return;
    }
    this.contador++;
    hiloLlamador.informar("Semáforo", `release → permisos disponibles: ${this.contador}`);
    const esperando = this.esperando;
    this.esperando = [];
    for (const hilo of esperando) hilo.despertarParaCompetir("un permiso del semáforo");
  }

  toString() { return `Semaphore(${this.contador})`; }
}
