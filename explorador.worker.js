import Explorador from "./explorador.js";

self.onmessage = ({ data }) => {
  const { codigo, limiteRepeticiones, maxCaminos, maxProfundidad } = data;

  try {
    const explorador = new Explorador(codigo, limiteRepeticiones);
    const resultado = explorador.explorar({
      maxCaminos,
      maxProfundidad,
      onProgreso: (caminosExplorados, max) => {
        self.postMessage({ ok: true, tipo: "progreso", caminosExplorados, maxCaminos: max });
      },
    });

    self.postMessage({
      ok: true,
      tipo: "final",
      caminosExplorados: resultado.caminosExplorados,
      truncado: resultado.truncado,
      deadlocks: resultado.deadlocks.map(d => ({ secuencia: d.secuencia, mensaje: d.mensaje, cicloCortado: d.cicloCortado })),
      // Map no es clonable por postMessage — convertir a array de pares.
      valoresPorVariable: Object.fromEntries(
        Object.entries(resultado.valoresPorVariable).map(([nombre, mapa]) => [nombre, [...mapa.entries()]])
      ),
      caminoPorValor: Object.fromEntries(
        Object.entries(resultado.caminoPorValor).map(([nombre, mapa]) => [nombre, Object.fromEntries(mapa)])
      ),
      salidasConsola: [...resultado.salidasConsola].map(([salida, { cantidad, secuencia, cicloCortado }]) => ({ salida, cantidad, secuencia, cicloCortado })),
      caminosConCicloCortado: resultado.caminosConCicloCortado,
      valoresConCicloCortado: Object.fromEntries(
        Object.entries(resultado.valoresConCicloCortado).map(([nombre, valores]) => [nombre, [...valores]])
      ),
    });
  } catch (e) {
    self.postMessage({
      ok: false,
      tipo: "final",
      error: {
        message: e.message,
        esSimulador: e?.esSimulador ?? false,
        formateado: e?.formatear?.() ?? e.message,
      },
    });
  }
};
