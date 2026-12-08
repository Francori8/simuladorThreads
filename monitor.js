import Memoria, { formatearAtributos } from "./memoria.js";
import { Instancia } from "./clase.js";
import { ErrorSimulador } from "./errores.js";
import { nuevoIdRecurso } from "./dependencias.js";

/**
 * Cola FIFO de threads bloqueados en una variable de condición.
 * wait()      → encola el thread y suelta el lock del monitor
 * notify()    → desencola el primero y lo pone a competir por el lock
 * notifyAll() → desencola todos y los pone a competir por el lock
 */
export class VariableCondicion {
  constructor(nombre) {
    this.idRecurso = nuevoIdRecurso();
    this.nombre = nombre;
    this.cola   = []; // FIFO de { hilo, instruccionWait }
  }

  // El thread se encola y queda bloqueado
  encolar(hilo, instruccionWait) {
    hilo.dependencias.escribir(this);
    this.cola.push({ hilo, instruccionWait });
    hilo.bloquearEnCondicion(instruccionWait);
    hilo.esperaEn = this;
  }

  // Saca de la cola a un hilo que cortaron mientras esperaba (ver
  // EstadoGlobal.terminarHilosHijos): si no, un notify se gastaría en él.
  quitarDeEspera(hilo, quienCorta) {
    quienCorta.dependencias.escribir(this);
    this.cola = this.cola.filter(e => e.hilo !== hilo);
  }

  // Desencola el primero y lo pone a competir por el lock del monitor
  // `hiloLlamador`: quien ejecuta notify() — es quien tocó esta variable de
  // condición en este paso; el hilo desencolado la toca recién en el suyo.
  notificarUno(instanciaMonitor, hiloLlamador) {
    hiloLlamador.dependencias.escribir(this);
    if (this.cola.length === 0) return;
    const { hilo, instruccionWait } = this.cola.shift();
    instruccionWait.notificar();
    instanciaMonitor.competirPorLock(hilo, hiloLlamador);
  }

  // Desencola todos y los pone a competir por el lock
  notificarTodos(instanciaMonitor, hiloLlamador) {
    hiloLlamador.dependencias.escribir(this);
    while (this.cola.length > 0) {
      const { hilo, instruccionWait } = this.cola.shift();
      instruccionWait.notificar();
      instanciaMonitor.competirPorLock(hilo, hiloLlamador);
    }
  }
}

/**
 * Definición de un monitor — análogo a Clase pero con lock implícito.
 *
 * nombre            → nombre del monitor
 * atributosDefault  → { nombre: valorInicial }
 * metodos           → { nombre: { params, instrucciones } }
 * constructorDef    → { params, instrucciones } | null
 * condiciones       → [string] nombres de variables de condición declaradas
 */
export class Monitor {
  constructor(nombre, atributosDefault, metodos, constructorDef, condiciones) {
    this.nombre           = nombre;
    this.atributosDefault = atributosDefault;
    this.metodos          = metodos;
    this.constructorDef   = constructorDef;
    this.condiciones      = condiciones; // nombres declarados explícitamente
  }

  tieneMetodo(nombre) {
    return nombre in this.metodos;
  }

  getMetodo(nombre) {
    return this.metodos[nombre];
  }

  /**
   * Crea una nueva InstanciaMonitor con:
   * - su propia memoria de atributos
   * - su propio lock (libre al inicio)
   * - sus propias variables de condición
   */
  instanciar() {
    const mem = new Memoria();
    for (const [nombre, valor] of Object.entries(this.atributosDefault)) {
      mem.agregarVariable(nombre, valor);
    }

    // Crear variables de condición: las declaradas + siempre la implícita "_default"
    const vars = { _default: new VariableCondicion("_default") };
    for (const nombre of this.condiciones) {
      vars[nombre] = new VariableCondicion(nombre);
    }

    return new InstanciaMonitor(this.nombre, mem, vars);
  }

  toString() { return `Monitor(${this.nombre})`; }
}

/**
 * Objeto concreto de un monitor.
 *
 * nombreMonitor     → para lookup de métodos en hilo.monitores
 * memoriaInstancia  → atributos propios
 * variablesCondicion→ { nombre: VariableCondicion }
 * lock              → null si libre, hilo actual si tomado
 * colaLock          → threads esperando el lock; cuando se suelta compiten (ver soltar)
 */
export class InstanciaMonitor {
  constructor(nombreMonitor, memoriaInstancia, variablesCondicion) {
    this.idRecurso          = nuevoIdRecurso();
    this.nombreMonitor      = nombreMonitor;
    this.memoriaInstancia   = memoriaInstancia;
    this.variablesCondicion = variablesCondicion;
    this.lock               = null;  // hilo que tiene el lock, o null
    this.profundidad        = 0;     // contador de re-entrada
    this.colaLock           = [];    // hilos esperando el lock
  }

  // Intenta tomar el lock. Si está libre lo toma y devuelve true.
  // Si el mismo hilo ya lo tiene (re-entrada), incrementa profundidad y devuelve true.
  // Si está ocupado por otro, el thread queda esperando y devuelve false: cuando
  // el lock se suelte lo van a despertar y su instrucción vuelve a intentar.
  //
  // Para el Explorador (ver dependencias.js) el monitor tiene partes: "lock"
  // (quién lo tiene), "profundidad" (solo la toca quien lo tiene) y un lugar
  // de espera por thread. Dos threads que se anotan para esperar no chocan:
  // al soltarse el lock se despierta a todos, el orden en que se anotaron no
  // importa. Soltarlo sí toca el monitor entero.
  intentarTomarLock(hilo) {
    if (this.lock === null) {
      hilo.dependencias.escribir(this, "lock");
      this.lock = hilo;
      this.profundidad = 1;
      hilo.informar("MonitorEntra", `${this.nombreMonitor} — lock tomado`);
      return true;
    }
    if (this.lock === hilo) {
      // Re-entrada: el mismo hilo ya tiene el lock
      hilo.dependencias.escribir(this, "profundidad");
      this.profundidad++;
      hilo.informar("MonitorEntra", `${this.nombreMonitor} — re-entrada (prof. ${this.profundidad})`);
      return true;
    }
    // Lock ocupado por otro: esperar
    hilo.dependencias.leer(this, "lock");
    hilo.dependencias.escribir(this, `espera ${hilo.id}`);
    this.colaLock.push(hilo);
    hilo.bloquearEnMonitor();
    hilo.esperaEn = this;
    return false;
  }

  // Saca de la cola a un hilo que cortaron mientras esperaba el lock (ver
  // EstadoGlobal.terminarHilosHijos): si no, al soltarse lo despertarían.
  quitarDeEspera(hilo, quienCorta) {
    quienCorta.dependencias.escribir(this, `espera ${hilo.id}`);
    this.colaLock = this.colaLock.filter(h => h !== hilo);
  }

  // Para el Explorador: si intentarTomarLock(hilo) ahora solo lo dejaría
  // esperando, el acceso que haría al tomar el lock cuando pueda; si no, null.
  accesoAlTomar(hilo) {
    if (this.lock === null || this.lock === hilo) return null;
    return { base: this.idRecurso, sub: "lock", escritura: true };
  }

  // Para el Explorador: los recursos que solo se tocan con el lock tomado. Los
  // atributos y las variables de condición solo se usan desde los métodos del
  // monitor (no hay sintaxis para leerlos desde afuera), y el monitor mismo,
  // fuera de los intentos de entrar, solo lo toca quien tiene el lock.
  recursosProtegidos() {
    return [this.idRecurso, this.memoriaInstancia.idRecurso, ...Object.values(this.variablesCondicion).map(vc => vc.idRecurso)];
  }

  // Libera un nivel de re-entrada. Solo suelta el lock cuando profundidad llega a 0.
  liberarLock(hilo) {
    if (this.lock !== hilo) return; // seguridad
    this.profundidad--;
    if (this.profundidad > 0) {
      // Todavía hay niveles de re-entrada activos — no soltar el lock
      hilo.dependencias.escribir(this, "profundidad");
      hilo.informar("MonitorSale", `${this.nombreMonitor} — salida re-entrada (prof. ${this.profundidad})`);
      return;
    }
    hilo.informar("MonitorSale", `${this.nombreMonitor} — lock liberado`);
    hilo.dependencias.escribir(this);
    this.soltar();
  }

  // Suelta el lock del todo. Los que lo esperaban no lo reciben: se despiertan
  // y compiten, entra el primero que corra y los demás vuelven a esperar. Así
  // quién gana lo decide el scheduler: al azar en Ejecutar, y en Verificar se
  // exploran todos los ganadores posibles.
  soltar() {
    this.lock = null;
    this.profundidad = 0;
    const esperando = this.colaLock;
    this.colaLock = [];
    for (const hilo of esperando) hilo.despertarParaCompetir(`el lock de ${this.nombreMonitor}`);
  }

  // Un thread notificado en wait() vuelve a competir por el lock: espera a que
  // se suelte (o, si ya está libre, se despierta para tomarlo). `quienNotifica`
  // lo anota en su lugar de espera.
  competirPorLock(hilo, quienNotifica) {
    quienNotifica.dependencias.escribir(this, `espera ${hilo.id}`);
    if (this.lock === null) {
      hilo.despertarParaCompetir(`el lock de ${this.nombreMonitor}`);
    } else {
      this.colaLock.push(hilo);
      hilo.esperaEn = this;
    }
  }

  getCondicion(nombre) {
    const vc = this.variablesCondicion[nombre];
    if (!vc) throw ErrorSimulador.runtime(`Variable de condición "${nombre}" no existe en ${this.nombreMonitor}`);
    return vc;
  }

  toString(profundidad = 0) {
    if (profundidad >= 3) return `[${this.nombreMonitor}]`;
    const atributos = formatearAtributos(this.memoriaInstancia, profundidad, (valor, p) =>
      valor instanceof Instancia ? valor.toString(p + 1) : valor
    );
    return `${this.nombreMonitor}(${atributos})`;
  }
}
