// Generador pseudoaleatorio con semilla (mulberry32). Lo usa EstadoGlobal en
// sus reglas deterministas (ver usarReglasDeterministas): el Explorador fuerza
// las elecciones del scheduler, pero la pelea por el lock de un monitor igual
// sortea, y con la misma semilla esa pelea sale siempre igual.
export function azarDeterminista(semilla = 1) {
  let estado = semilla >>> 0;
  return () => {
    estado = (estado + 0x6D2B79F5) >>> 0;
    let t = estado;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
