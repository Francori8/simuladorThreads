// Registro de los accesos a memoria compartida que hace un hilo en el turno en
// curso (un turno va de una pausa del scheduler a la siguiente: un micro-paso,
// o toda una función atomic). No participa de la ejecución del pseudocódigo:
// lo usa el Explorador (ver README, "Model checking") para saber qué pasos de
// threads distintos pueden cambiar el resultado según su orden.
//
// Un acceso es { base, sub, escritura }:
//   - base: el recurso. Una variable global (su nombre) o un objeto compartido
//     (su idRecurso): Semaphore, Canal, monitor, variable de condición,
//     Request, la memoria de una instancia, o un hilo (su "vida", que el
//     padre corta al terminar).
//   - sub: la parte del recurso que se toca (índice de una lista, nombre de un
//     atributo o campo), o undefined si es el recurso entero.
//   - escritura: si lo modifica. Las operaciones de sincronización (acquire,
//     send, entrar a un monitor...) siempre cuentan como escritura.
//   - sinLock (solo si es true): leyó los atributos de un monitor sin tener
//     su lock (al pasarlo a texto: ver registrarLecturaComoTexto).
export default class RegistroDependencias {
  constructor() {
    this._accesos = [];
  }

  // `recurso`: el nombre de una variable global, o un objeto con idRecurso
  leer(recurso, sub, { sinLock = false } = {}) {
    const acceso = { base: base(recurso), sub, escritura: false };
    if (sinLock) acceso.sinLock = true;
    this._accesos.push(acceso);
  }
  escribir(recurso, sub) { this._accesos.push({ base: base(recurso), sub, escritura: true }); }

  delTurno() { return this._accesos; }
  reiniciarTurno() { this._accesos = []; }
}

const base = (recurso) => typeof recurso === "string" ? recurso : recurso.idRecurso;

// Dos accesos chocan —su orden puede cambiar el resultado— si tocan el mismo
// recurso (la misma parte, o alguno el recurso entero) y al menos uno escribe.
// Dos lecturas nunca chocan.
export function chocan(a, b) {
  if (a.base !== b.base) return false;
  if (a.sub !== undefined && b.sub !== undefined && a.sub !== b.sub) return false;
  return a.escritura || b.escritura;
}

// Identidad de los objetos compartidos: un número por orden de creación. El
// Explorador reinicia la cuenta en cada ejecución, así un mismo objeto (ej. el
// semáforo de una variable global) tiene el mismo número en todas las
// ejecuciones que comparten el principio — hace falta para comparar pasos de
// ejecuciones distintas (sleep sets, ver Explorador.explorar).
let proximoId = 0;
export function nuevoIdRecurso() { return proximoId++; }
export function reiniciarIdsRecurso() { proximoId = 0; }
