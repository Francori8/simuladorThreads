// Oráculos contra los que se valida Explorador.explorar(): recorren todos los
// entrelazados de micro-pasos, sin ninguna de sus reducciones (DPOR, sleep
// sets, pasos agrupados, caché). Solo terminan en programas chicos.
import Explorador from "../explorador.js";
import { huella } from "../huella.js";
import { reiniciarIdsRecurso } from "../dependencias.js";

// Todos los entrelazados, uno por uno. `completo` es false si se cortó en
// `tope` caminos (lo encontrado sigue valiendo: son ejecuciones reales).
export function fuerzaBruta(codigo, limite = 10, tope = 60000) {
  return recorrer(codigo, limite, tope, null);
}

// Lo mismo, pero sin volver a recorrer desde un estado ya visto: dos
// prefijos que llegan al mismo estado (misma huella, incluida la consola)
// tienen los mismos futuros. Termina en programas bastante más grandes que
// la fuerza bruta; depende de que la huella no confunda estados distintos
// (`validar.mjs --validar-huella` lo compara contra la fuerza bruta).
// `tope`: estados distintos, como mucho.
export function exhaustivoConEstados(codigo, limite = 10, tope = 300000) {
  return recorrer(codigo, limite, tope, new Set());
}

// Además de todo lo que encuentra, separa lo que encuentra en caminos donde
// ningún ciclo llegó al límite de vueltas (`sinCorte`), como explorar().
function recorrer(codigo, limite, tope, vistos) {
  const ex = new Explorador(codigo, limite);
  const todo = { deadlock: false, valores: {}, salidas: new Set() };
  const sinCorte = { deadlock: false, valores: {}, salidas: new Set() };
  let caminos = 0;
  const pila = [[]];
  const cuenta = () => vistos ? vistos.size : caminos;
  while (pila.length && cuenta() < tope) {
    const sec = pila.pop();
    reiniciarIdsRecurso(); // mismos objetos, mismos ids: si no, ningún estado coincide con otro
    const r = ex.ejecutarSecuencia(sec, { detenerEnBifurcacion: true });
    const cicloCortado = r.estadoGlobal.finalizacion === "limite";
    if (r.bifurcacion) {
      if (vistos) {
        const h = huella(r.estadoGlobal.threads, r.mem, [r.salida], cicloCortado);
        if (vistos.has(h)) continue;
        vistos.add(h);
      }
      for (const id of r.bifurcacion.idsPreparados) pila.push([...r.bifurcacion.secuencia, id]);
      continue;
    }
    caminos++;
    for (const destino of cicloCortado ? [todo] : [todo, sinCorte]) anotar(destino, r);
  }
  return { caminos, estados: vistos?.size, completo: pila.length === 0, ...todo, sinCorte };
}

function anotar(destino, r) {
  if (r.deadlock) { destino.deadlock = true; return; }
  for (const l of r.valoresFinales) {
    const i = l.indexOf(": ");
    (destino.valores[l.slice(0, i)] ??= new Set()).add(l.slice(i + 2));
  }
  destino.salidas.add(r.salida);
}

// Lo que reporta explorar(), en la misma forma que los oráculos
export function resultadoDe(r) {
  const valores = Object.fromEntries(Object.entries(r.valoresPorVariable).map(([k, m]) => [k, new Set(m.keys())]));
  return {
    deadlock: r.deadlocks.length > 0,
    valores,
    salidas: new Set(r.salidasConsola.keys()),
    sinCorte: {
      deadlock: r.deadlocks.some(d => !d.cicloCortado),
      valores: Object.fromEntries(Object.entries(valores).map(([k, s]) =>
        [k, new Set([...s].filter(v => !r.valoresConCicloCortado?.[k]?.has(v)))])),
      salidas: new Set([...r.salidasConsola].filter(([, x]) => !x.cicloCortado).map(([salida]) => salida)),
    },
  };
}

// Diferencias entre lo que encontró explorar() y un oráculo. Si explorar
// terminó, lo que encontró el oráculo tiene que estar (si cortó por
// maxCaminos, que le falte algo no es un error: no es una garantía). Si
// además el oráculo terminó, explorar no puede tener nada de más (no
// inventa: sus caminos son reales, así que eso indicaría que el oráculo se
// equivocó) ni haber cortado la exploración. Lo mismo para lo que aparece en
// caminos sin ningún ciclo cortado.
export function diferencias(oraculo, r) {
  if (r.truncado) return oraculo.completo ? ["explorar cortó la exploración y el oráculo terminó"] : [];
  const obtenido = resultadoDe(r);
  return [
    ...comparar(oraculo, obtenido, oraculo.completo, ""),
    ...comparar(oraculo.sinCorte, obtenido.sinCorte, oraculo.completo, " sin ciclo cortado"),
  ];
}

function comparar(oraculo, obtenido, oraculoCompleto, etiqueta) {
  const problemas = [];
  if (oraculo.deadlock && !obtenido.deadlock) problemas.push(`falta deadlock${etiqueta}`);
  for (const [k, s] of Object.entries(oraculo.valores)) {
    const faltan = [...s].filter(v => !obtenido.valores[k]?.has(v));
    if (faltan.length) problemas.push(`${k}${etiqueta}: faltan ${faltan.join(", ")}`);
  }
  const faltanSalidas = [...oraculo.salidas].filter(s => !obtenido.salidas.has(s));
  if (faltanSalidas.length) problemas.push(`faltan ${faltanSalidas.length} salidas${etiqueta}: ${resumir(faltanSalidas)}`);
  if (!oraculoCompleto) return problemas;
  if (obtenido.deadlock && !oraculo.deadlock) problemas.push(`deadlock de más${etiqueta}`);
  for (const [k, s] of Object.entries(obtenido.valores)) {
    const sobran = [...s].filter(v => !oraculo.valores[k]?.has(v));
    if (sobran.length) problemas.push(`${k}${etiqueta}: sobran ${sobran.join(", ")}`);
  }
  const sobranSalidas = [...obtenido.salidas].filter(s => !oraculo.salidas.has(s));
  if (sobranSalidas.length) problemas.push(`sobran ${sobranSalidas.length} salidas${etiqueta}: ${resumir(sobranSalidas)}`);
  return problemas;
}

const resumir = (salidas) => salidas.sort().join(" | ").replace(/\n/g, "·").slice(0, 80);
