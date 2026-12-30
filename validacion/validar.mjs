// Valida Explorador.explorar() contra los oráculos (ver oraculos.mjs). Tarda
// bastante más que `npm test`: es para correr antes de tocar el explorador.
//
//   node validacion/validar.mjs [suite...] [opciones]
//
// Suites (sin ninguna: casos, azar, hijos y estabilidad):
//   casos        los programas de casos.mjs
//   azar         programas chicos al azar (generador.mjs)
//   hijos        programas chicos al azar con muchos hilos hijos
//   grandes      programas más grandes al azar, con hilos hijos (lento)
//   catalogo     los ejemplos de ejemplo.js (lento)
//   estabilidad  explora varias veces cada caso y cada programa al azar con
//                hijos, con distintos órdenes al azar: una exploración
//                completa tiene que dar siempre lo mismo
// Opciones:
//   --semilla N, --cantidad N   programas al azar: desde qué semilla y cuántos
//   --repeticiones N            estabilidad: exploraciones por programa (8)
//   --validar-huella            si la fuerza bruta termina, compara también el
//                               oráculo con estados (valida la huella)
//   --mostrar                   imprime el código de cada programa al azar
import Explorador from "../explorador.js";
import catalogo from "../ejemplo.js";
import casos from "./casos.mjs";
import { generar } from "./generador.mjs";
import { fuerzaBruta, exhaustivoConEstados, resultadoDe, diferencias } from "./oraculos.mjs";

const args = process.argv.slice(2);
const opcion = (nombre, porDefecto) => {
  const i = args.indexOf(`--${nombre}`);
  return i < 0 ? porDefecto : Number(args[i + 1]);
};
const bandera = (nombre) => args.includes(`--${nombre}`);
const suites = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--") && !isNaN(Number(a))));

const TOPE_FUERZA_BRUTA = 60000;
const TOPE_ESTADOS = 200000;
let problemas = 0;

// Compara un programa contra el oráculo que termine: la fuerza bruta si
// alcanza, si no el exhaustivo con estados.
function comparar(nombre, codigo, limite) {
  let oraculo, origen = "fb";
  try {
    oraculo = fuerzaBruta(codigo, limite, TOPE_FUERZA_BRUTA);
  } catch (e) {
    console.log(`${nombre.padEnd(30)} error al ejecutar: ${e.message.slice(0, 70)}`);
    return;
  }
  if (!oraculo.completo) {
    const conEstados = exhaustivoConEstados(codigo, limite, TOPE_ESTADOS);
    if (conEstados.completo) { oraculo = conEstados; origen = "estados"; }
  } else if (bandera("validar-huella")) {
    const conEstados = exhaustivoConEstados(codigo, limite, TOPE_ESTADOS);
    if (!conEstados.completo || diferenciasEntreOraculos(oraculo, conEstados)) {
      problemas++;
      console.log(`${nombre.padEnd(30)} ❌ el oráculo con estados no coincide con la fuerza bruta (huella)`);
    }
  }
  const t0 = performance.now();
  const r = new Explorador(codigo, limite).explorar();
  const ms = Math.round(performance.now() - t0);
  const lista = diferencias(oraculo, r);
  if (lista.length) problemas++;
  const cuenta = origen === "fb" ? oraculo.caminos : oraculo.estados;
  console.log(
    `${nombre.padEnd(30)} ${origen.padEnd(7)} ${String(cuenta).padStart(6)}${oraculo.completo ? " " : "+"}` +
    ` | explorar ${String(r.caminosExplorados).padStart(6)}${r.truncado ? "T" : " "} ${String(ms).padStart(6)} ms ` +
    (lista.length ? "❌ " + lista.join("; ") : "✓")
  );
}

function diferenciasEntreOraculos(a, b) {
  const igual = (x, y) => x.size === y.size && [...x].every(v => y.has(v));
  const claves = new Set([...Object.keys(a.valores), ...Object.keys(b.valores)]);
  return a.deadlock !== b.deadlock || !igual(a.salidas, b.salidas)
    || [...claves].some(k => !a.valores[k] || !b.valores[k] || !igual(a.valores[k], b.valores[k]));
}

function programasAlAzar(semillaPorDefecto, cantidadPorDefecto, opciones) {
  const semilla = opcion("semilla", semillaPorDefecto);
  const cantidad = opcion("cantidad", cantidadPorDefecto);
  return Array.from({ length: cantidad }, (_, i) => [`azar ${semilla + i}`, generar(semilla + i, opciones)]);
}

// Math.random con semilla, para que una exploración inestable se pueda repetir
function conSemilla(semilla, f) {
  const original = Math.random;
  let a = semilla;
  Math.random = () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  try { return f(); } finally { Math.random = original; }
}

function estabilidad() {
  const repeticiones = opcion("repeticiones", 8);
  const programas = [...Object.entries(casos), ...programasAlAzar(5000, 30, { conHijos: true })];
  for (const [nombre, codigo] of programas) {
    const firmas = new Map(); // firma -> semillas que la dieron
    let truncado = false;
    for (let semilla = 1; semilla <= repeticiones && !truncado; semilla++) {
      const r = conSemilla(semilla, () => new Explorador(codigo, 3).explorar({ maxCaminos: 20000 }));
      if (r.truncado) { truncado = true; break; }
      const { deadlock, valores, salidas, sinCorte } = resultadoDe(r);
      const ordenar = (d, v, s) => [d, Object.entries(v).map(([k, x]) => [k, [...x].sort()]).sort(), [...s].sort()];
      const firma = JSON.stringify([ordenar(deadlock, valores, salidas), ordenar(sinCorte.deadlock, sinCorte.valores, sinCorte.salidas)]);
      if (!firmas.has(firma)) firmas.set(firma, []);
      firmas.get(firma).push(semilla);
    }
    if (truncado) {
      console.log(`${nombre.padEnd(30)} explorar corta antes de terminar: no se compara`);
    } else if (firmas.size > 1) {
      problemas++;
      console.log(`${nombre.padEnd(30)} ❌ da distinto según el orden al azar (semillas: ${[...firmas.values()].map(s => s.join(",")).join(" / ")})`);
    } else {
      console.log(`${nombre.padEnd(30)} ✓`);
    }
  }
}

const correr = {
  casos: () => { for (const [nombre, codigo] of Object.entries(casos)) comparar(nombre, codigo, 3); },
  azar: () => { for (const [nombre, codigo] of programasAlAzar(700, 40, {})) mostrarYComparar(nombre, codigo); },
  hijos: () => { for (const [nombre, codigo] of programasAlAzar(5000, 40, { conHijos: true })) mostrarYComparar(nombre, codigo); },
  grandes: () => { for (const [nombre, codigo] of programasAlAzar(6000, 15, { grande: true, conHijos: true })) mostrarYComparar(nombre, codigo); },
  catalogo: () => {
    for (const e of catalogo.flatMap(c => c.ejemplos)) {
      try { new Explorador(e.texto, 10).ejecutarSecuencia([]); } catch { continue; } // los de errores a propósito
      comparar(`${e.id} ${e.titulo}`.slice(0, 30), e.texto, 10);
    }
  },
  estabilidad,
};

function mostrarYComparar(nombre, codigo) {
  if (bandera("mostrar")) console.log(codigo);
  comparar(nombre, codigo, 2);
}

const elegidas = suites.length ? suites : ["casos", "azar", "hijos", "estabilidad"];
for (const suite of elegidas) {
  if (!correr[suite]) {
    console.log(`Suite desconocida: ${suite} (hay: ${Object.keys(correr).join(", ")})`);
    process.exit(2);
  }
}
for (const suite of elegidas) {
  console.log(`\n== ${suite}`);
  const t0 = performance.now();
  correr[suite]();
  console.log(`(${Math.round((performance.now() - t0) / 1000)} s)`);
}
console.log(problemas ? `\n❌ ${problemas} con problemas` : "\n✓ sin problemas");
if (problemas) process.exitCode = 1;
