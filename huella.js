import Memoria from "./memoria.js";

// Huella de un estado de la ejecución: un hash de todo lo que puede influir en
// cómo sigue (memoria global, cada thread con sus instrucciones pendientes,
// sus variables y su pila de llamadas, los semáforos, monitores y canales, la
// consola). La usa el Explorador para reconocer un estado al que ya llegó por
// otro camino y no volver a explorar lo que sigue (ver Explorador.explorar).
// No participa de la ejecución del pseudocódigo.
//
// Recorre el grafo de objetos desde los threads, la memoria global y la
// consola: dos estados con la misma huella tienen los mismos valores y la
// misma forma (qué objeto apunta a cuál). Quedan afuera solo campos que no
// cambian lo que pasa después:
const IGNORADOS = new Set([
  "dependencias",    // el registro de accesos del Explorador
  "pasosEjecutados", // contador del Explorador
  "estadoGlobal",    // el scheduler: sus threads se recorren desde la raíz, y la traza no influye
  "consola",         // la consola de un print: se recorre desde la raíz
  // Las definiciones de funciones, clases y monitores: no se ejecutan nunca,
  // cada llamada trabaja con una copia (copiarInstrucciones). Las de las
  // llamadas en curso se recorren desde la pila del thread.
  "funciones", "clases", "monitores",
]);
// Los ids de recurso (dependencias.js) sí entran: el Explorador compara los
// accesos de pasos que corren después de estados con la misma huella. Salvo
// los de las memorias de cada llamada (se crea una por llamada, así que su id
// depende del orden en que llamaron los threads), que no son un recurso
// compartido: el de la memoria de una instancia entra desde la instancia.
// `cicloCortado`: si algún ciclo ya llegó al límite de vueltas. No está en
// los threads (es del scheduler), pero el Explorador separa lo que encuentra
// después de un ciclo cortado (ver Explorador.explorar).
export function huella(threads, memoriaGlobal, lineasConsola, cicloCortado = false) {
  const h = new Hash();
  const vistos = new Map();
  const visitar = (v) => {
    switch (typeof v) {
      case "undefined": h.entero(1); return;
      case "boolean": h.entero(v ? 2 : 3); return;
      case "number": h.entero(4); h.numero(v); return;
      case "string": h.entero(5); h.texto(v); return;
      case "function": h.entero(6); return; // fábricas de instrucciones, fijas para un programa
    }
    if (v === null) { h.entero(7); return; }
    const visto = vistos.get(v);
    if (visto !== undefined) { h.entero(8); h.entero(visto); return; }
    vistos.set(v, vistos.size);
    if (Array.isArray(v)) {
      h.entero(9);
      h.entero(v.length);
      for (const x of v) visitar(x);
      return;
    }
    const { claves, codigos, codigoClase } = forma(v);
    h.entero(10);
    h.entero(codigoClase);
    h.entero(claves.length);
    for (let i = 0; i < claves.length; i++) {
      h.entero(codigos[i]);
      const valor = v[claves[i]];
      if (claves[i] === "memoriaInstancia" && valor) h.numero(valor.idRecurso);
      visitar(valor);
    }
  };
  visitar(threads);
  visitar(memoriaGlobal);
  visitar(lineasConsola);
  visitar(cicloCortado);
  return h.valor();
}

// Las claves que se recorren de un objeto, ordenadas (dos objetos iguales con
// los campos creados en otro orden tienen que dar la misma huella), con un
// código por nombre. Se cachea por clase y lista de campos, que se repiten mucho.
const codigosDeNombre = new Map();
const codigo = (nombre) => {
  let c = codigosDeNombre.get(nombre);
  if (c === undefined) codigosDeNombre.set(nombre, c = codigosDeNombre.size);
  return c;
};
const formasPorClase = new Map();
function forma(v) {
  const propias = Object.keys(v);
  const clase = v.constructor;
  let formas = formasPorClase.get(clase);
  if (!formas) formasPorClase.set(clase, formas = []);
  for (const f of formas) {
    if (f.propias.length === propias.length && f.propias.every((k, i) => k === propias[i])) return f;
  }
  const claves = propias.filter(k => !IGNORADOS.has(k) && !(k === "idRecurso" && v instanceof Memoria)).sort();
  const f = { propias, claves, codigos: claves.map(codigo), codigoClase: codigo("clase " + (clase?.name ?? "")) };
  formas.push(f);
  return f;
}

// Hash no criptográfico de 128 bits: cuatro MurmurHash3 de 32 con semillas
// distintas. Con cientos de miles de estados, la chance de que dos distintos
// coincidan es despreciable.
const flotante = new Float64Array(1);
const enteros = new Int32Array(flotante.buffer);
const rotl = (x, r) => (x << r) | (x >>> (32 - r));
const mezclar = (h, x) => {
  let k = Math.imul(x, 0xcc9e2d51);
  k = Math.imul(rotl(k, 15), 0x1b873593);
  return (Math.imul(rotl(h ^ k, 13), 5) + 0xe6546b64) | 0;
};
const terminar = (h) => {
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
};
class Hash {
  constructor() {
    this.a = 0x2545f491; this.b = 0x9e3779b9; this.c = 0x7f4a7c15; this.d = 0x1b03738;
  }

  entero(x) {
    this.a = mezclar(this.a, x);
    this.b = mezclar(this.b, x ^ 0x5bd1e995);
    this.c = mezclar(this.c, x + 0x27d4eb2f);
    this.d = mezclar(this.d, rotl(x, 16));
  }

  numero(x) {
    flotante[0] = x;
    this.entero(enteros[0]);
    this.entero(enteros[1]);
  }

  texto(s) {
    this.entero(s.length);
    for (let i = 0; i < s.length; i++) this.entero(s.charCodeAt(i));
  }

  valor() {
    return [this.a, this.b, this.c, this.d].map(x => terminar(x).toString(36)).join(".");
  }
}
