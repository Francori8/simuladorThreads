import { ErrorSimulador } from "./errores.js";
import { Instancia } from "./clase.js";
import { InstanciaMonitor } from "./monitor.js";
import { Canal, Request } from "./canal.js";
import { Semaphore } from "./semaforo.js";

class Instruccion {
  constructor() {
    this.resuelto = false;
  }

  estaResuelto() { return this.resuelto; }
  esElse() { return false; }
  esFinDeBloque() { return false; }
  reiniciar() { this.resuelto = false; }
  esInstruccionConBloque() { return false; }

  // Para el Explorador: si el próximo micro-paso de esta instrucción solo
  // dejaría al hilo esperando un recurso ocupado, el acceso que haría al
  // tomarlo cuando pueda (ver Semaphore.accesoAlTomar); si no, null.
  recursoEsperado(hilo) { return null; }

  // Para el Explorador: el monitor cuyo lock va a intentar tomar el próximo
  // paso de esta instrucción, o null.
  monitorQueToma(hilo) { return null; }

  toString() {
    throw new Error("Debes implementar toString() en la subclase de Instruccion");
  }
}

// Para el Explorador: pasar un objeto a texto (print, o una operación con un
// string) lee todo lo que muestra su toString —los atributos de una instancia
// o un monitor, los campos de un Request, el contador de un semáforo, y lo
// mismo para lo que contienen—. Si es un monitor y el hilo no tiene su lock,
// la lectura va marcada: lee atributos que si no solo toca quien tiene el
// lock (ver Explorador.#sigueSolo).
function registrarLecturaComoTexto(hilo, valor, vistos = new Set()) {
  if (valor === null || typeof valor !== "object" || vistos.has(valor)) return;
  vistos.add(valor);
  const contenido = (memoria) => memoria.contenido.forEach(v => registrarLecturaComoTexto(hilo, v.valor, vistos));
  if (Array.isArray(valor)) {
    valor.forEach(v => registrarLecturaComoTexto(hilo, v, vistos));
  } else if (valor instanceof InstanciaMonitor) {
    hilo.dependencias.leer(valor.memoriaInstancia, undefined, { sinLock: valor.lock !== hilo });
    contenido(valor.memoriaInstancia);
  } else if (valor instanceof Instancia) {
    hilo.dependencias.leer(valor.memoriaInstancia);
    contenido(valor.memoriaInstancia);
  } else if (valor instanceof Request) {
    hilo.dependencias.leer(valor);
    Object.values(valor._campos).forEach(v => registrarLecturaComoTexto(hilo, v, vistos));
  } else if (valor instanceof Semaphore) {
    hilo.dependencias.leer(valor, "contador");
  }
}

// Las instrucciones de una función o método para una llamada: cada activación
// trabaja con sus propias copias de las del parseo. Si dos llamadas usaran los
// mismos objetos —una recursión, o un hilo hijo y su padre (o dos hermanos) en
// el mismo método— una marcaría como resueltas las instrucciones de la otra, y
// esa llamada terminaría sin hacer nada. Se copian las instrucciones y los
// arrays que las contienen; lo demás (la consola, la tabla de funciones, las
// fábricas de hilos hijos, los valores literales) se comparte.
export function copiarInstrucciones(plantillas) {
  const copias = new Map();
  const copiar = (v) => {
    if (v === null || typeof v !== "object") return v;
    if (copias.has(v)) return copias.get(v); // referencias cruzadas: un ciclo y su FinDeVuelta
    if (Array.isArray(v)) {
      const copia = [];
      copias.set(v, copia);
      for (const x of v) copia.push(copiar(x));
      return copia;
    }
    if (!(v instanceof Instruccion)) return v;
    const copia = Object.create(Object.getPrototypeOf(v));
    copias.set(v, copia);
    for (const clave of Object.keys(v)) copia[clave] = copiar(v[clave]);
    return copia;
  };
  const copiasDeLaLlamada = plantillas.map(copiar);
  copiasDeLaLlamada.forEach(i => i.reiniciar());
  return copiasDeLaLlamada;
}

// Base para todas las operaciones binarias (aritméticas y lógicas)
class OperacionBinaria extends Instruccion {
  constructor(izq, der) {
    super();
    this.izq = izq;
    this.der = der;
  }

  reiniciar() {
    super.reiniciar();
    this.izq.reiniciar();
    this.der.reiniciar();
  }

  resolver(hilo) {
    if (!this.izq.estaResuelto()) {
      this.izq.resolver(hilo);
    } else if (!this.der.estaResuelto()) {
      this.der.resolver(hilo);
    } else {
      const a = this.izq.resolverPuro();
      const b = this.der.resolverPuro();
      // Con un objeto, JS lo pasa a texto (ej. 'valor: ' + c): lee su estado
      registrarLecturaComoTexto(hilo, a);
      registrarLecturaComoTexto(hilo, b);
      this.resultado = this.operar(a, b);
      hilo.informar(this.tipoOp, `${a} ${this.simbolo} ${b} = ${this.resultado}`);
      this.resuelto = true;
    }
  }

  resolverPuro() { return this.resultado; }
}

class OperacionAritmetica extends OperacionBinaria {
  get tipoOp() { return "OP arit"; }
}

class OperacionLogica extends OperacionBinaria {
  get tipoOp() { return "OP bool"; }
}

// --- Aritméticas ---

export class Sumar extends OperacionAritmetica {
  operar(a, b) { return a + b; }
  get simbolo() { return "+"; }
  toString() { return `(${this.izq} + ${this.der})`; }
}

export class Restar extends OperacionAritmetica {
  operar(a, b) { return a - b; }
  get simbolo() { return "-"; }
  toString() { return `(${this.izq} - ${this.der})`; }
}

export class Multiplicar extends OperacionAritmetica {
  operar(a, b) { return a * b; }
  get simbolo() { return "*"; }
  toString() { return `(${this.izq} * ${this.der})`; }
}

export class Dividir extends OperacionAritmetica {
  operar(a, b) { return a / b; }
  get simbolo() { return "/"; }
  toString() { return `(${this.izq} / ${this.der})`; }
}

export class Modulo extends OperacionAritmetica {
  operar(a, b) { return a % b; }
  get simbolo() { return "%"; }
  toString() { return `(${this.izq} % ${this.der})`; }
}

// --- Lógicas / comparaciones ---

export class Igualdad extends OperacionLogica {
  operar(a, b) { return a == b; }
  get simbolo() { return "=="; }
  toString() { return `(${this.izq} == ${this.der})`; }
}

export class Mayor extends OperacionLogica {
  operar(a, b) { return a > b; }
  get simbolo() { return ">"; }
  toString() { return `(${this.izq} > ${this.der})`; }
}

export class MayorOIgual extends OperacionLogica {
  operar(a, b) { return a >= b; }
  get simbolo() { return ">="; }
  toString() { return `(${this.izq} >= ${this.der})`; }
}

export class Menor extends OperacionLogica {
  operar(a, b) { return a < b; }
  get simbolo() { return "<"; }
  toString() { return `(${this.izq} < ${this.der})`; }
}

export class MenorOIgual extends OperacionLogica {
  operar(a, b) { return a <= b; }
  get simbolo() { return "<="; }
  toString() { return `(${this.izq} <= ${this.der})`; }
}

export class YLogico extends OperacionLogica {
  operar(a, b) { return a && b; }
  get simbolo() { return "&&"; }
  toString() { return `(${this.izq} && ${this.der})`; }
}

export class OLogico extends OperacionLogica {
  operar(a, b) { return a || b; }
  get simbolo() { return "||"; }
  toString() { return `(${this.izq} || ${this.der})`; }
}

// --- Instrucciones de memoria ---

export class Lectura extends Instruccion {
  constructor(variable) {
    super();
    this.variable = variable;
  }

  resolver(hilo) {
    this.resultado = hilo.leer(this.variable);
    this.resuelto = true;
  }

  resolverPuro() { return this.resultado; }
  toString() { return `${this.variable}`; }
}

export class Escritura extends Instruccion {
  constructor(nombre, valor) {
    super();
    this.nombre = nombre;
    this.valor = valor;
  }

  reiniciar() {
    super.reiniciar();
    this.valor.reiniciar();
  }

  resolver(hilo) {
    if (!this.valor.estaResuelto()) {
      this.valor.resolver(hilo);
    } else {
      hilo.escribir(this.nombre, this.valor.resolverPuro());
      this.resuelto = true;
    }
  }

  toString() { return `${this.nombre} = ${this.valor.toString()}`; }
}

export class InicializarLocal extends Instruccion {
  constructor(nombre, expresion) {
    super();
    this.nombre = nombre;
    this.expresion = expresion;
  }

  reiniciar() {
    super.reiniciar();
    this.expresion.reiniciar();
  }

  resolver(hilo) {
    if (!this.expresion.estaResuelto()) {
      this.expresion.resolver(hilo);
    } else {
      hilo.declararLocal(this.nombre, this.expresion.resolverPuro());
      this.resuelto = true;
    }
  }

  toString() { return `local ${this.nombre} = ${this.expresion}`; }
}

// --- Instrucciones de control ---

export class Imprimir extends Instruccion {
  constructor(valor, consola) {
    super();
    this.valor = valor;
    this.consola = consola;
  }

  reiniciar() {
    super.reiniciar();
    this.valor.reiniciar();
  }

  resolver(hilo) {
    if (!this.valor.estaResuelto()) {
      this.valor.resolver(hilo);
    } else {
      const v = this.valor.resolverPuro();
      // Se imprime el texto de este momento: un objeto (una instancia, un
      // monitor, un Request) puede cambiar después, y la consola tiene que
      // mostrar lo que valía al imprimirlo. Además, un objeto no se puede
      // mandar a la UI tal cual (postMessage no copia sus métodos).
      registrarLecturaComoTexto(hilo, v);
      const impreso = v !== null && typeof v === "object" ? String(v) : v;
      // La consola es un recurso compartido más: el orden de los print de
      // threads distintos cambia la salida (el nombre no puede chocar con una
      // variable, porque "<" no es válido en un identificador)
      hilo.dependencias.escribir("<consola>");
      this.consola.log(impreso);
      hilo.informar("Imprimir", impreso);
      this.resuelto = true;
    }
  }

  toString() { return `imprimir(${this.valor.toString()})`; }
}

export class Condicional extends Instruccion {
  constructor(condicion) {
    super();
    this.condicion = condicion;
  }

  reiniciar() {
    super.reiniciar();
    this.condicion.reiniciar();
  }

  resolver(hilo) {
    if (!this.condicion.estaResuelto()) {
      this.condicion.resolver(hilo);
    } else {
      hilo.resolverCondicional(this.condicion.resolverPuro());
      this.resuelto = true;
    }
  }

  esInstruccionConBloque() { return true; }
  toString() { return `if (${this.condicion.toString()}) { ... }`; }
}

export class Else extends Instruccion {
  resolver(hilo) { this.resuelto = true; }
  esElse() { return true; }
  esInstruccionConBloque() { return true; }
  toString() { return `else { ... }`; }
}

export class FinDeBloque extends Instruccion {
  resolver(hilo) { this.resuelto = true; }
  esFinDeBloque() { return true; }
  toString() { return `}`; }
}

// ─── Ciclos ───────────────────────────────────────────────────────────────────

// Cabecera común de while, for, repeat y for-each. El cuerpo se ejecuta en la
// misma cola del hilo que el resto del programa (igual que el de una función):
// al entrar, la cabecera saca su cuerpo de la cola ([...instrucciones,
// FinDeBloque], tal como lo arma el parser) y en cada vuelta lo vuelve a
// encolar seguido de un FinDeVuelta, que pone la cabecera de nuevo al frente
// para decidir si hay otra vuelta. Así los if/else y los ciclos anidados
// dentro del cuerpo funcionan igual que fuera de un ciclo.
class CabeceraCiclo extends Instruccion {
  constructor(max) {
    super();
    this.max = max;
    this.cuerpo = null; // null hasta entrar al ciclo
    this.finDeVuelta = new FinDeVuelta(this);
  }

  // Desde cero (nueva llamada a la función, nueva vuelta de un ciclo externo):
  // la próxima vez que se ejecute vuelve a entrar al ciclo.
  reiniciar() {
    super.reiniciar();
    this.cuerpo = null;
  }

  // Llamado por FinDeVuelta: la cabecera se vuelve a ejecutar para decidir otra vuelta.
  prepararOtraVuelta() {
    this.resuelto = false;
  }

  entrar(hilo) {
    this.cuerpo = hilo.instruccionesHastaElFinalDeBloque();
    this.vueltasRestantes = Number(this.max); // negativo = sin límite
  }

  // Encola una vuelta del cuerpo. Devuelve false si se alcanzó el límite de vueltas.
  darVuelta(hilo) {
    if (this.vueltasRestantes === 0) {
      hilo.resolverMaximoCiclos();
      return false;
    }
    this.vueltasRestantes--;
    this.cuerpo.forEach(i => i.reiniciar());
    this.finDeVuelta.reiniciar();
    hilo.bloque.unshift(...this.cuerpo, this.finDeVuelta);
    return true;
  }

  esInstruccionConBloque() { return true; }
}

// Cierra cada vuelta del cuerpo de un ciclo: le devuelve el control a la cabecera.
class FinDeVuelta extends Instruccion {
  constructor(cabecera) {
    super();
    this.cabecera = cabecera;
  }

  resolver(hilo) {
    this.cabecera.prepararOtraVuelta();
    hilo.bloque.unshift(this.cabecera);
    this.resuelto = true;
  }

  toString() { return `}`; }
}

export class While extends CabeceraCiclo {
  constructor(condicion, max) {
    super(max);
    this.condicion = condicion;
  }

  reiniciar() {
    super.reiniciar();
    this.condicion.reiniciar();
  }

  prepararOtraVuelta() {
    super.prepararOtraVuelta();
    this.condicion.reiniciar();
  }

  resolver(hilo) {
    if (!this.condicion.estaResuelto()) {
      this.condicion.resolver(hilo);
      return;
    }
    if (!this.cuerpo) this.entrar(hilo);
    if (this.condicion.resolverPuro()) this.darVuelta(hilo);
    this.resuelto = true;
  }

  toString() { return `while (${this.condicion.toString()}) { ... }`; }
}

export class For extends CabeceraCiclo {
  constructor(init, condicion, incremento, max) {
    super(max);
    this.init = init;
    this.condicion = condicion;
    this.incremento = incremento;
  }

  reiniciar() {
    super.reiniciar();
    this.init.reiniciar();
    this.condicion.reiniciar();
    this.incremento.reiniciar();
  }

  // El init corre una sola vez, al entrar; en cada vuelta solo se re-evalúa la condición
  prepararOtraVuelta() {
    super.prepararOtraVuelta();
    this.condicion.reiniciar();
  }

  resolver(hilo) {
    if (!this.init.estaResuelto()) {
      this.init.resolver(hilo);
      return;
    }
    if (!this.condicion.estaResuelto()) {
      this.condicion.resolver(hilo);
      return;
    }
    if (!this.cuerpo) {
      this.entrar(hilo);
      // El incremento corre al final de cada vuelta, antes del } que cierra el cuerpo
      this.cuerpo.splice(this.cuerpo.length - 1, 0, this.incremento);
    }
    if (this.condicion.resolverPuro()) this.darVuelta(hilo);
    this.resuelto = true;
  }

  toString() { return `for(...) { ... }`; }
}

export class ForEach extends CabeceraCiclo {
  constructor(nombreVar, listaExpr, max) {
    super(max);
    this.nombreVar = nombreVar;
    this.listaExpr = listaExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.listaExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.listaExpr.estaResuelto()) {
      this.listaExpr.resolver(hilo);
      return;
    }
    if (!this.cuerpo) {
      this.entrar(hilo);
      this.lista = this.listaExpr.resolverPuro();
      this.indice = 0;
    }
    if (this.indice < this.lista.length && this.darVuelta(hilo)) {
      hilo.escribirLocal(this.nombreVar, this.lista[this.indice]);
      this.indice++;
    }
    this.resuelto = true;
  }

  toString() { return `for(${this.nombreVar} : ${this.listaExpr}) { ... }`; }
}

export class Repeat extends CabeceraCiclo {
  constructor(cantidadExpr, max) {
    super(max);
    this.cantidadExpr = cantidadExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.cantidadExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.cantidadExpr.estaResuelto()) {
      this.cantidadExpr.resolver(hilo);
      return;
    }
    if (!this.cuerpo) {
      this.entrar(hilo);
      this.pendientes = this.cantidadExpr.resolverPuro();
    }
    if (this.pendientes > 0 && this.darVuelta(hilo)) this.pendientes--;
    this.resuelto = true;
  }

  toString() { return `repeat(${this.cantidadExpr.toString()}) { ... }`; }
}

// --- Nuevas instrucciones ---

export class Negacion extends Instruccion {
  constructor(expr) {
    super();
    this.expr = expr;
  }

  reiniciar() {
    super.reiniciar();
    this.expr.reiniciar();
  }

  resolver(hilo) {
    if (!this.expr.estaResuelto()) {
      this.expr.resolver(hilo);
    } else {
      const val = this.expr.resolverPuro();
      this.resultado = !val;
      hilo.informar("OP bool", `!${val} = ${this.resultado}`);
      this.resuelto = true;
    }
  }

  resolverPuro() { return this.resultado; }
  toString() { return `(!${this.expr})`; }
}

// Resuelve a la instancia activa en el call stack del hilo.
// Se usa para implementar `this` dentro de métodos de clase.
export class LecturaThis extends Instruccion {
  resolver(hilo) {
    this.resultado = hilo.getInstanciaActiva();
    if (!this.resultado) {
      throw ErrorSimulador.runtime(`"this" usado fuera de un método de instancia`);
    }
    hilo.informar("This", `${this.resultado}`);
    this.resuelto = true;
  }

  resolverPuro() { return this.resultado; }
  toString() { return `this`; }
}

export class GetId extends Instruccion {
  resolver(hilo) {
    this.resultado = hilo.getId();
    hilo.informar("GetId", `id = ${this.resultado}`);
    this.resuelto = true;
  }

  resolverPuro() { return this.resultado; }
  toString() { return `getId()`; }
}

export class GetIndex extends Instruccion {
  resolver(hilo) {
    this.resultado = hilo.getIndex();
    hilo.informar("GetIndex", `indice = ${this.resultado}`);
    this.resuelto = true;
  }

  resolverPuro() { return this.resultado; }
  toString() { return `getIndex()`; }
}

export class Desigualdad extends OperacionLogica {
  operar(a, b) { return a != b; }
  get simbolo() { return "!="; }
  toString() { return `(${this.izq} != ${this.der})`; }
}

export class LecturaIndexada extends Instruccion {
  constructor(nombre, indiceExpr) {
    super();
    this.nombre = nombre;
    this.indiceExpr = indiceExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.indiceExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.indiceExpr.estaResuelto()) {
      this.indiceExpr.resolver(hilo);
    } else {
      const idx = this.indiceExpr.resolverPuro();
      this.resultado = hilo.leerIndexado(this.nombre, idx);
      this.resuelto = true;
    }
  }

  resolverPuro() { return this.resultado; }
  toString() { return `${this.nombre}[${this.indiceExpr}]`; }
}

export class EscrituraIndexada extends Instruccion {
  constructor(nombre, indiceExpr, valorExpr) {
    super();
    this.nombre = nombre;
    this.indiceExpr = indiceExpr;
    this.valorExpr = valorExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.indiceExpr.reiniciar();
    this.valorExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.indiceExpr.estaResuelto()) {
      this.indiceExpr.resolver(hilo);
    } else if (!this.valorExpr.estaResuelto()) {
      this.valorExpr.resolver(hilo);
    } else {
      const idx = this.indiceExpr.resolverPuro();
      const val = this.valorExpr.resolverPuro();
      hilo.escribirIndexado(this.nombre, idx, val);
      this.resuelto = true;
    }
  }

  toString() { return `${this.nombre}[${this.indiceExpr}] = ${this.valorExpr}`; }
}

// Valor literal ya evaluado (sin pasar por eval)
export class Literal extends Instruccion {
  constructor(valor) {
    super();
    this.valor = valor;
  }

  resolver(hilo) {
    this.resultado = this.valor;
    this.resuelto = true;
  }

  resolverPuro() { return this.resultado; }
  toString() { return JSON.stringify(this.valor); }
}

// Lista de expresiones que se evalúan paso a paso
export class ListaLiteral extends Instruccion {
  constructor(elementos) {
    super();
    this.elementos = elementos;
    this.idx = 0;
  }

  reiniciar() {
    super.reiniciar();
    this.idx = 0;
    this.elementos.forEach(e => e.reiniciar());
  }

  resolver(hilo) {
    while (this.idx < this.elementos.length) {
      const e = this.elementos[this.idx];
      if (!e.estaResuelto()) {
        e.resolver(hilo);
        return;
      }
      this.idx++;
    }
    this.resultado = this.elementos.map(e => e.resolverPuro());
    this.resuelto = true;
  }

  resolverPuro() { return this.resultado; }
  toString() { return `[${this.elementos.join(", ")}]`; }
}

// Acceso a método/propiedad sobre un objeto: obj.metodo o obj.metodo(args)
export class AccesoMetodo extends Instruccion {
  static METODOS = {
    maximum: (arr) => Math.max(...arr),
    minimum: (arr) => Math.min(...arr),
    length:  (arr) => arr.length,
    sum:     (arr) => arr.reduce((a, b) => a + b, 0),
  };

  constructor(objetoExpr, metodo, argsExprs = []) {
    super();
    this.objetoExpr = objetoExpr;
    this.metodo = metodo;
    this.argsExprs = argsExprs;
    this.argIdx = 0;
  }

  reiniciar() {
    super.reiniciar();
    this.objetoExpr.reiniciar();
    this.argIdx = 0;
    this.argsExprs.forEach(a => a.reiniciar());
  }

  resolver(hilo) {
    if (!this.objetoExpr.estaResuelto()) {
      this.objetoExpr.resolver(hilo);
      return;
    }
    while (this.argIdx < this.argsExprs.length) {
      const arg = this.argsExprs[this.argIdx];
      if (!arg.estaResuelto()) {
        arg.resolver(hilo);
        return;
      }
      this.argIdx++;
    }
    const obj  = this.objetoExpr.resolverPuro();
    const args = this.argsExprs.map(a => a.resolverPuro());
    // Acceso a campo de Request
    if (obj instanceof Request) {
      hilo.dependencias.leer(obj, this.metodo); // un Request puede compartirse por canal
      this.resultado = obj.getCampo(this.metodo);
      hilo.informar("Lectura", `${this.objetoExpr}.${this.metodo} : ${this.resultado}`);
      this.resuelto = true;
      return;
    }
    const fn   = AccesoMetodo.METODOS[this.metodo];
    if (!fn) throw ErrorSimulador.runtime(`Método desconocido: "${this.metodo}"`);
    this.resultado = fn(obj, ...args);
    hilo.informar("Método", `${this.metodo}(${obj}) = ${this.resultado}`);
    this.resuelto = true;
  }

  resolverPuro() { return this.resultado; }
  toString() { return `${this.objetoExpr}.${this.metodo}`; }
}

// ─── Funciones ────────────────────────────────────────────────────────────────

// Llamada a función definida por el usuario.
// Evalúa los argumentos de a uno (con interleaving entre cada uno),
// luego empuja el frame de la función al call stack del hilo.
export class LlamadaFuncion extends Instruccion {
  constructor(nombre, argsExprs, tablaDeFunciones) {
    super();
    this.nombre          = nombre;
    this.argsExprs       = argsExprs;
    this.tablaDeFunciones = tablaDeFunciones;
    this.argIdx          = 0;
    this.enEjecucion     = false; // true mientras el frame de la función está activo
  }

  reiniciar() {
    super.reiniciar();
    this.argIdx      = 0;
    this.enEjecucion = false;
    this.argsExprs.forEach(a => a.reiniciar());
  }

  resolver(hilo) {
    // Fase 1: evaluar cada argumento de a uno
    while (this.argIdx < this.argsExprs.length) {
      const arg = this.argsExprs[this.argIdx];
      if (!arg.estaResuelto()) {
        arg.resolver(hilo);
        return; // cede el paso al scheduler
      }
      this.argIdx++;
    }

    // Fase 2: primer vez que todos los args están listos — empujar frame
    if (!this.enEjecucion) {
      this.enEjecucion = true;
      const def = this.tablaDeFunciones[this.nombre];
      if (!def) throw new Error(`Función desconocida: ${this.nombre}`);
      const valoresArgs = this.argsExprs.map(a => a.resolverPuro());
      hilo.informar("Llamada", `${this.nombre}(${valoresArgs.join(", ")})`);
      if (def.atomic) hilo.entrarAtomic();
      hilo.llamarFuncion(this.nombre, def.params, def.instrucciones, valoresArgs, this, !!def.atomic);
      // El hilo ahora ejecuta instrucciones de la función.
      // Esta instrucción queda pendiente hasta que Return llame a retornarFuncion().
      return;
    }

    // Fase 3: el frame ya terminó (retornarFuncion puso this.resultado y llamó resolve())
    // No hace nada — resuelto ya fue seteado por retornarFuncion
  }

  // Llamado por hilos.js cuando la función retorna
  resolve(valorRetorno) {
    this.resultado = valorRetorno;
    this.resuelto  = true;
  }

  resolverPuro() { return this.resultado; }
  toString() { return `${this.nombre}(...)`; }
}

// Instrucción return dentro de una función.
export class Return extends Instruccion {
  constructor(expr) {
    super();
    this.expr    = expr;
    this.exprIdx = 0;
  }

  reiniciar() {
    super.reiniciar();
    this.expr.reiniciar();
  }

  resolver(hilo) {
    if (!this.expr.estaResuelto()) {
      this.expr.resolver(hilo);
    } else {
      const valor = this.expr.resolverPuro();
      hilo.informar("Return", `${this.nombre ?? ""} → ${valor}`);
      hilo.retornarFuncion(valor);
      this.resuelto = true;
    }
  }

  toString() { return `return ${this.expr}`; }
}

// Crea una instancia de una clase y ejecuta su constructor con interleaving.
// Se usa como expresión: new MiClase(args) → devuelve la Instancia via resolverPuro().
// El Escritura o InicializarLocal que la envuelve hace la asignación.
export class NuevaInstancia extends Instruccion {
  constructor(nombreClase, argsExprs) {
    super();
    this.nombreClase = nombreClase; // string — lookup en hilo.clases en runtime
    this.argsExprs   = argsExprs;
    this.argIdx      = 0;
    this.enEjecucion = false;
    this._instancia  = null;
  }

  reiniciar() {
    super.reiniciar();
    this.argIdx      = 0;
    this.enEjecucion = false;
    this._instancia  = null;
    this.argsExprs.forEach(a => a.reiniciar());
  }

  resolver(hilo) {
    // Fase 1: evaluar argumentos del constructor de a uno
    while (this.argIdx < this.argsExprs.length) {
      const arg = this.argsExprs[this.argIdx];
      if (!arg.estaResuelto()) {
        arg.resolver(hilo);
        return;
      }
      this.argIdx++;
    }

    // Fase 2: crear la instancia y llamar al constructor (una sola vez)
    if (!this.enEjecucion) {
      this.enEjecucion = true;
      // Buscar la clase en la tabla del hilo (instrucciones frescas por hilo)
      const clase = hilo.clases[this.nombreClase];
      if (!clase) throw ErrorSimulador.runtime(`Clase desconocida: "${this.nombreClase}"`);
      this._instancia = clase.instanciar();
      const valoresArgs = this.argsExprs.map(a => a.resolverPuro());
      hilo.informar("New", `${this.nombreClase}(${valoresArgs.join(", ")})`);

      const ctor = clase.constructorDef;
      if (ctor && ctor.instrucciones.length > 0) {
        // Empujar frame del constructor — el scheduler puede interleave aquí
        hilo.llamarMetodo(
          "constructor", ctor.params, ctor.instrucciones,
          valoresArgs, this._instancia, this
        );
        return;
      }
      // Sin constructor: ya está lista
      this.resultado = this._instancia;
      this.resuelto  = true;
    }
    // Fase 3: el frame del constructor ya terminó (resolve() fue llamado)
  }

  // Llamado por hilos.js cuando el constructor retorna
  resolve(_valorRetorno) {
    // El valor de retorno del constructor se ignora (igual que en Java/Python)
    this.resultado = this._instancia;
    this.resuelto  = true;
  }

  resolverPuro() { return this.resultado; }
  toString() { return `new ${this.nombreClase}(...)`; }
}

// Llamada a método de instancia: obj.metodo(args)
// Igual a LlamadaFuncion pero activa la memoriaInstancia del objeto como tercer nivel.
export class LlamadaMetodo extends Instruccion {
  constructor(objetoExpr, nombreMetodo, argsExprs) {
    super();
    this.objetoExpr   = objetoExpr;
    this.nombreMetodo = nombreMetodo;
    this.argsExprs    = argsExprs;
    this.argIdx       = 0;
    this.enEjecucion  = false;
  }

  reiniciar() {
    super.reiniciar();
    this.objetoExpr.reiniciar();
    this.argIdx      = 0;
    this.enEjecucion = false;
    this.argsExprs.forEach(a => a.reiniciar());
  }

  resolver(hilo) {
    // Fase 1: evaluar el objeto receptor
    if (!this.objetoExpr.estaResuelto()) {
      this.objetoExpr.resolver(hilo);
      return;
    }

    // Fase 2: evaluar argumentos de a uno
    while (this.argIdx < this.argsExprs.length) {
      const arg = this.argsExprs[this.argIdx];
      if (!arg.estaResuelto()) {
        arg.resolver(hilo);
        return;
      }
      this.argIdx++;
    }

    // Fase 3: primer vez que todo está listo — dispatch según tipo del objeto
    if (!this.enEjecucion) {
      this.enEjecucion = true;
      const obj = this.objetoExpr.resolverPuro();
      const valoresArgs = this.argsExprs.map(a => a.resolverPuro());

      if (obj instanceof InstanciaMonitor) {
        // Método de monitor — lookup en la tabla de monitores del hilo
        const monitor = hilo.monitores[obj.nombreMonitor];
        if (!monitor || !monitor.tieneMetodo(this.nombreMetodo)) {
          throw ErrorSimulador.runtime(
            `El monitor "${obj.nombreMonitor}" no tiene el método "${this.nombreMetodo}"`
          );
        }
        const def = monitor.getMetodo(this.nombreMetodo);
        hilo.informar("LlamadaM", `${obj}.${this.nombreMetodo}(${valoresArgs.join(", ")})`);
        hilo.llamarMetodoMonitor(this.nombreMetodo, def.params, def.instrucciones, valoresArgs, obj, this);
        return;
      }

      if (obj instanceof Instancia) {
        // Lookup en la tabla de clases del hilo (instrucciones frescas por hilo)
        const clase = hilo.clases[obj.nombreClase];
        if (!clase || !clase.tieneMetodo(this.nombreMetodo)) {
          throw ErrorSimulador.runtime(
            `La clase "${obj.nombreClase}" no tiene el método "${this.nombreMetodo}"`
          );
        }
        const def = clase.getMetodo(this.nombreMetodo);
        hilo.informar("LlamadaM", `${obj}.${this.nombreMetodo}(${valoresArgs.join(", ")})`);
        hilo.llamarMetodo(this.nombreMetodo, def.params, def.instrucciones, valoresArgs, obj, this);
        return;
      }

      // Fallback: método built-in (ej: lista.length(), lista.sum(), etc.)
      const fn = AccesoMetodo.METODOS[this.nombreMetodo];
      if (!fn) throw ErrorSimulador.runtime(`Método desconocido: "${this.nombreMetodo}"`);
      this.resultado = fn(obj, ...valoresArgs);
      hilo.informar("Método", `${this.nombreMetodo}(${obj}) = ${this.resultado}`);
      this.resuelto = true;
      return;
    }

    // Fase 4: el frame de método de instancia ya terminó (resolve() fue llamado)
  }

  resolve(valorRetorno) {
    this.resultado = valorRetorno;
    this.resuelto  = true;
  }

  resolverPuro() { return this.resultado; }
  toString() { return `${this.objetoExpr}.${this.nombreMetodo}(...)`; }
}

// --- Semáforos ---

// Instrucción s.acquire(): bloquea el hilo si no hay permisos disponibles.
// Si el hilo queda bloqueado, esta instrucción NO se marca resuelta.
// Cuando el hilo sea despertado, despertar() llama resolverComoDesbloqueado()
// para marcarla resuelta y el hilo avanza normalmente.
export class Acquire extends Instruccion {
  constructor(semExpr) {
    super();
    this.semExpr = semExpr; // expresión que resuelve al objeto Semaphore
  }

  reiniciar() {
    super.reiniciar();
    this.semExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.semExpr.estaResuelto()) {
      this.semExpr.resolver(hilo);
      return;
    }
    const sem = this.semExpr.resolverPuro();
    const ok = sem.acquire(hilo, this);
    if (ok) this.resuelto = true;
  }

  // Llamado por Hilo.despertar() cuando el semáforo hace hand-off
  resolverComoDesbloqueado() {
    this.resuelto = true;
  }

  recursoEsperado() {
    if (this.resuelto || !this.semExpr.estaResuelto()) return null;
    const sem = this.semExpr.resolverPuro();
    return sem instanceof Semaphore ? sem.accesoAlTomar() : null;
  }

  toString() { return `${this.semExpr}.acquire()`; }
}

// Instrucción s.release(): libera un permiso o hace hand-off a un thread bloqueado.
export class Release extends Instruccion {
  constructor(semExpr) {
    super();
    this.semExpr = semExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.semExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.semExpr.estaResuelto()) {
      this.semExpr.resolver(hilo);
      return;
    }
    const sem = this.semExpr.resolverPuro();
    sem.release(hilo);
    this.resuelto = true;
  }

  toString() { return `${this.semExpr}.release()`; }
}

// ─── Monitor ──────────────────────────────────────────────────────────────────

// Intenta tomar el lock del monitor al entrar a un método.
// Si el lock está libre → lo toma y sigue. Si está ocupado → el thread espera, y
// cuando el lock se suelte vuelve a intentar (compitiendo con los demás).
// No se marca resuelta hasta que el thread efectivamente tiene el lock.
export class EntradaMonitor extends Instruccion {
  constructor(instanciaExpr) {
    super();
    this.instanciaExpr = instanciaExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.instanciaExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.instanciaExpr.estaResuelto()) {
      this.instanciaExpr.resolver(hilo);
      return;
    }
    const inst = this.instanciaExpr.resolverPuro();
    if (!(inst instanceof InstanciaMonitor)) {
      throw ErrorSimulador.runtime(`Se esperaba un monitor`);
    }
    // intentarTomarLock devuelve true si tomó el lock, false si quedó esperando
    if (inst.intentarTomarLock(hilo)) this.resuelto = true;
  }

  recursoEsperado(hilo) {
    if (this.resuelto || !this.instanciaExpr.estaResuelto()) return null;
    const inst = this.instanciaExpr.resolverPuro();
    return inst instanceof InstanciaMonitor ? inst.accesoAlTomar(hilo) : null;
  }

  // El monitor viene ya dado (Hilo.llamarMetodoMonitor), aunque falte el
  // micro-paso que lo "resuelve"
  monitorQueToma() {
    if (this.resuelto) return null;
    const inst = this.instanciaExpr.resolverPuro();
    return inst instanceof InstanciaMonitor ? inst : null;
  }

  toString() { return `[EntradaMonitor]`; }
}

// wait() — suelta el lock y encola el thread en la variable de condición.
// Cuando lo notifican compite por el lock con los demás; la instrucción
// termina recién cuando lo recupera.
export class Wait extends Instruccion {
  constructor(condicionExpr) {
    super();
    this.condicionExpr = condicionExpr; // expresión que resuelve a VariableCondicion
    this.notificada = false;
  }

  reiniciar() {
    super.reiniciar();
    this.condicionExpr.reiniciar();
    this.notificada = false;
  }

  // Llamado por notify()/notifyAll()
  notificar() { this.notificada = true; }

  resolver(hilo) {
    if (!this.condicionExpr.estaResuelto()) {
      this.condicionExpr.resolver(hilo);
      return;
    }
    const instMonitor = hilo.getMonitorActivo();
    if (this.notificada) {
      // Ya lo notificaron y lo despertaron: vuelve a intentar tomar el lock,
      // con la re-entrada que tenía al esperar (wait dentro de un método
      // llamado desde otro método del mismo monitor)
      if (instMonitor.intentarTomarLock(hilo)) {
        instMonitor.profundidad = this.profundidad;
        this.resuelto = true;
      }
      return;
    }
    hilo.informar("Wait", `esperando en condición`);
    hilo.dependencias.escribir(instMonitor);
    this.profundidad = instMonitor.profundidad;
    instMonitor.soltar();
    this.condicionExpr.resolverPuro().encolar(hilo, this);
  }

  // Ya notificado, el próximo paso vuelve a intentar tomar el lock
  recursoEsperado(hilo) {
    if (this.resuelto || !this.notificada || !this.condicionExpr.estaResuelto()) return null;
    return hilo.getMonitorActivo()?.accesoAlTomar(hilo) ?? null;
  }

  monitorQueToma(hilo) {
    return this.resuelto || !this.notificada ? null : hilo.getMonitorActivo();
  }

  toString() { return `wait()`; }
}

// notify() — despierta al primero de la cola de la variable de condición.
export class Notify extends Instruccion {
  constructor(condicionExpr) {
    super();
    this.condicionExpr = condicionExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.condicionExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.condicionExpr.estaResuelto()) {
      this.condicionExpr.resolver(hilo);
      return;
    }
    const vc          = this.condicionExpr.resolverPuro();
    const instMonitor = hilo.getMonitorActivo();
    hilo.informar("Notify", `notificando condición`);
    vc.notificarUno(instMonitor, hilo);
    this.resuelto = true;
  }

  toString() { return `notify()`; }
}

// notifyAll() — despierta a todos los threads de la variable de condición.
export class NotifyAll extends Instruccion {
  constructor(condicionExpr) {
    super();
    this.condicionExpr = condicionExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.condicionExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.condicionExpr.estaResuelto()) {
      this.condicionExpr.resolver(hilo);
      return;
    }
    const vc          = this.condicionExpr.resolverPuro();
    const instMonitor = hilo.getMonitorActivo();
    hilo.informar("NotifyAll", `notificando todos`);
    vc.notificarTodos(instMonitor, hilo);
    this.resuelto = true;
  }

  toString() { return `notifyAll()`; }
}

// Expresión que resuelve a una VariableCondicion del monitor activo.
// Para wait()/notify() implícitos usa la condición "_default".
// Para explícitos: condicion.wait() → LecturaCondicion("condicion")
export class LecturaCondicion extends Instruccion {
  constructor(nombre) {
    super();
    this.nombre = nombre; // "_default" o nombre explícito
  }

  resolver(hilo) {
    const inst = hilo.getMonitorActivo();
    if (!inst) throw ErrorSimulador.runtime(`wait/notify usado fuera de un monitor`);
    this.resultado = inst.getCondicion(this.nombre);
    this.resuelto  = true;
  }

  resolverPuro() { return this.resultado; }
  toString() { return this.nombre === "_default" ? `(condición)` : this.nombre; }
}

export class Maximo extends Instruccion {
  constructor(arregloExpr) {
    super();
    this.arregloExpr = arregloExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.arregloExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.arregloExpr.estaResuelto()) {
      this.arregloExpr.resolver(hilo);
    } else {
      const arr = this.arregloExpr.resolverPuro();
      this.resultado = Math.max(...arr);
      hilo.informar("Maximo", `max([${arr}]) = ${this.resultado}`);
      this.resuelto = true;
    }
  }

  resolverPuro() { return this.resultado; }
  toString() { return `maximum(${this.arregloExpr})`; }
}

// ─── Canales ──────────────────────────────────────────────────────────────────

// new Channel() — crea un canal nuevo (en expresión, para local/global)
export class NuevoCanal extends Instruccion {
  constructor() { super(); }
  reiniciar() { super.reiniciar(); }
  resolver(hilo) {
    this.resultado = new Canal();
    this.resuelto  = true;
  }
  resolverPuro() { return this.resultado; }
  toString() { return `new Channel()`; }
}

// c.send(valor) — no bloqueante
export class Send extends Instruccion {
  constructor(canalExpr, valorExpr) {
    super();
    this.canalExpr = canalExpr;
    this.valorExpr = valorExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.canalExpr.reiniciar();
    this.valorExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.canalExpr.estaResuelto()) { this.canalExpr.resolver(hilo); return; }
    if (!this.valorExpr.estaResuelto()) { this.valorExpr.resolver(hilo); return; }
    const canal = this.canalExpr.resolverPuro();
    const valor = this.valorExpr.resolverPuro();
    canal.send(valor, hilo);
    this.resuelto = true;
  }

  toString() { return `${this.canalExpr}.send(...)`; }
}

// c.receive() — bloqueante, usable como expresión
export class Receive extends Instruccion {
  constructor(canalExpr) {
    super();
    this.canalExpr = canalExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.canalExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.canalExpr.estaResuelto()) { this.canalExpr.resolver(hilo); return; }
    const canal = this.canalExpr.resolverPuro();
    const resultado = canal.receive(hilo, this);
    if (resultado !== null) {
      // Dato disponible inmediatamente
      this.resultado = resultado.valor;
      this.resuelto  = true;
    }
    // Si null: hilo bloqueado, resolverComoDesbloqueado() lo completará
  }

  resolverComoDesbloqueado(valor) {
    this.resultado = valor;
    this.resuelto  = true;
  }

  resolverPuro() { return this.resultado; }
  toString() { return `receive(...)`; }
}

// new Request() — crea un objeto de datos dinámico
export class NuevoRequest extends Instruccion {
  constructor() { super(); }
  reiniciar() { super.reiniciar(); }
  resolver(hilo) {
    this.resultado = new Request();
    this.resuelto  = true;
  }
  resolverPuro() { return this.resultado; }
  toString() { return `new Request()`; }
}

// r.campo = expr — escritura de campo de un Request
export class EscrituraCampo extends Instruccion {
  constructor(objExpr, campo, valorExpr) {
    super();
    this.objExpr   = objExpr;
    this.campo     = campo;
    this.valorExpr = valorExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.objExpr.reiniciar();
    this.valorExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.objExpr.estaResuelto())   { this.objExpr.resolver(hilo);   return; }
    if (!this.valorExpr.estaResuelto()) { this.valorExpr.resolver(hilo); return; }
    const obj   = this.objExpr.resolverPuro();
    const valor = this.valorExpr.resolverPuro();
    hilo.dependencias.escribir(obj, this.campo);
    obj.setCampo(this.campo, valor);
    hilo.informar("Escritura", `${this.objExpr}.${this.campo} = ${valor}`);
    this.resuelto = true;
  }

  toString() { return `${this.objExpr}.${this.campo} = ${this.valorExpr}`; }
}

// Lanza threads hijos al inicio de un proceso.
// threadDefs: [{ rawNum, nombre, instruccionesFn }]
// instruccionesFn: función () => [...instrucciones frescas] — se llama N veces
export class LanzarThreads extends Instruccion {
  constructor(threadDefs) {
    super();
    this.threadDefs = threadDefs; // [{ rawNum, nombre, instruccionesFn }]
  }

  reiniciar() { super.reiniciar(); }

  resolver(hilo) {
    for (const def of this.threadDefs) {
      const num = isNaN(Number(def.rawNum)) ? hilo.leer(def.rawNum) : Number(def.rawNum);
      for (let i = 0; i < num; i++) {
        hilo.estadoGlobal.lanzarHiloHijo(hilo, def.nombre, def.instruccionesFn(), i);
      }
    }
    hilo.informar("LanzaThreads", `${this.threadDefs.map(d => `Thread(${d.rawNum})`).join(", ")}`);
    this.resuelto = true;
  }

  toString() { return `[LanzarThreads]`; }
}

// sleep(n) — pausa el thread n pasos del scheduler
export class Sleep extends Instruccion {
  constructor(nExpr) {
    super();
    this.nExpr = nExpr;
  }

  reiniciar() {
    super.reiniciar();
    this.nExpr.reiniciar();
  }

  resolver(hilo) {
    if (!this.nExpr.estaResuelto()) {
      this.nExpr.resolver(hilo);
    } else {
      const n = this.nExpr.resolverPuro();
      hilo.informar("Sleep", `durmiendo ${n} paso${n !== 1 ? "s" : ""}`);
      hilo.dormir(n);
      this.resuelto = true;
    }
  }

  toString() { return `sleep(${this.nExpr})`; }
}
