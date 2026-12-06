import { iniciarModoStepByStep } from "./pasoapaso.js";

const $ = (id) => document.getElementById(id);

const MAX_CAMINOS_A_REPRODUCIR = 3;  // deadlocks
const MAX_VALORES_A_REPRODUCIR = 12; // botones "variable = valor"

let worker = null;
let verificado = null; // { codigo, limiteRepeticiones } — lo que se verificó, aunque el editor cambie después

export function iniciarVerificacion(codigo, limiteRepeticiones) {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  verificado = { codigo, limiteRepeticiones };

  const panel = $("panel-verificar");
  panel.hidden = false;
  panel.className = "panel-error--aviso";
  panel.textContent = "Explorando entrelazados posibles…";
  $("btn-verificar").disabled = true;
  $("btn-verificar-cancelar").hidden = false;

  worker = new Worker("./explorador.worker.js", { type: "module" });

  worker.onmessage = ({ data }) => {
    if (data.tipo === "progreso") {
      panel.className = "panel-error--aviso";
      panel.textContent = `Explorando… ${data.caminosExplorados.toLocaleString("es")} / ${data.maxCaminos.toLocaleString("es")} caminos`;
      return;
    }

    $("btn-verificar").disabled = false;
    $("btn-verificar-cancelar").hidden = true;
    worker = null;
    if (data.ok) {
      renderResultado(panel, data);
    } else {
      panel.className = "panel-error--error";
      panel.textContent = data.error?.formateado ?? data.error?.message ?? "Error desconocido al verificar.";
    }
  };

  worker.onerror = (e) => {
    $("btn-verificar").disabled = false;
    $("btn-verificar-cancelar").hidden = true;
    worker = null;
    panel.className = "panel-error--error";
    panel.textContent = `Error del worker: ${e.message}`;
  };

  worker.postMessage({
    codigo,
    limiteRepeticiones,
    maxCaminos: 100000,
    maxProfundidad: 500,
  });
}

export function cancelarVerificacion() {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  $("btn-verificar").disabled = false;
  $("btn-verificar-cancelar").hidden = true;
  $("panel-verificar").hidden = true;
}

function renderResultado(panel, data) {
  const { caminosExplorados, truncado, deadlocks, valoresPorVariable, caminoPorValor } = data;
  const huboDeadlock = deadlocks.length > 0;
  const huboVariacion = Object.values(valoresPorVariable).some(vals => vals.length > 1);

  const resumen = [];
  resumen.push(
    `${caminosExplorados.toLocaleString("es")} camino${caminosExplorados === 1 ? "" : "s"} explorado${caminosExplorados === 1 ? "" : "s"}` +
    (truncado ? " (exploración parcial — se alcanzó el límite, no es una garantía exhaustiva)" : " (exploración completa)")
  );

  if (huboDeadlock) {
    resumen.push(`❌ Deadlock encontrado en ${deadlocks.length} de ${caminosExplorados} camino${caminosExplorados === 1 ? "" : "s"}.`);
  } else {
    resumen.push("✅ Sin deadlock en los caminos explorados.");
  }

  const valores = [];
  const nombresVars = Object.keys(valoresPorVariable).sort();
  if (nombresVars.length > 0) {
    valores.push("Valores finales por variable global:");
    for (const nombre of nombresVars) {
      const entradas = valoresPorVariable[nombre];
      const total = entradas.reduce((acc, [, cant]) => acc + cant, 0);
      const detalle = entradas
        .map(([valor, cant]) => `${valor} (${Math.round((cant / total) * 100)}%)`)
        .join(", ");
      const marca = entradas.length > 1 ? "⚠️ " : "";
      valores.push(`  ${marca}${nombre}: ${detalle}`);
    }
    if (huboVariacion) {
      valores.push("");
      valores.push("(% = proporción entre los caminos explorados: cada uno representa a todos los entrelazados equivalentes, así que no es la probabilidad de que pase al ejecutar)");
    }
  }

  panel.className = huboDeadlock ? "panel-error--error" : (huboVariacion ? "panel-error--aviso" : "panel-error--ok");
  // Todo como texto (append de strings): el panel tiene white-space: pre-wrap
  panel.replaceChildren(resumen.join("\n"));
  if (huboDeadlock) {
    panel.append(botonesReproducir(caminosHastaDeadlock(deadlocks)));
  } else if (valores.length > 0) {
    panel.append("\n\n");
  }
  panel.append(valores.join("\n"));
  if (huboVariacion) {
    panel.append("\n\nVer en Paso a paso un camino que termina con:");
    panel.append(botonesReproducir(caminosPorValor(valoresPorVariable, caminoPorValor)));
  }
}

// Los caminos que llevaron a deadlock, los más cortos primero (son los más
// fáciles de seguir).
function caminosHastaDeadlock(deadlocks) {
  const caminos = [...deadlocks]
    .sort((a, b) => a.secuencia.length - b.secuencia.length)
    .slice(0, MAX_CAMINOS_A_REPRODUCIR);
  return caminos.map(({ secuencia }, i) => ({
    texto: caminos.length === 1 ? "Ver en Paso a paso" : `Ver camino ${i + 1} en Paso a paso`,
    titulo: "Reproduce este entrelazado instrucción por instrucción hasta el deadlock",
    secuencia,
  }));
}

// Un camino por cada valor final de las variables que pueden terminar distinto
// (las que muestran una race condition).
function caminosPorValor(valoresPorVariable, caminoPorValor) {
  const caminos = [];
  for (const nombre of Object.keys(valoresPorVariable).sort()) {
    const entradas = valoresPorVariable[nombre];
    if (entradas.length < 2) continue;
    for (const [valor] of entradas) {
      caminos.push({
        texto: `${nombre} = ${valor}`,
        titulo: `Reproduce un entrelazado en el que ${nombre} termina valiendo ${valor}`,
        secuencia: caminoPorValor[nombre][valor],
      });
    }
  }
  return caminos.slice(0, MAX_VALORES_A_REPRODUCIR);
}

// Un botón por camino: abre Paso a paso forzando esa misma secuencia.
function botonesReproducir(caminos) {
  const contenedor = document.createElement("div");
  contenedor.className = "verificar-caminos";
  for (const { texto, titulo, secuencia } of caminos) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-secundario";
    btn.textContent = texto;
    btn.title = titulo;
    btn.addEventListener("click", () => {
      // La probabilidad no importa: al reproducir, el scheduler sigue la secuencia
      iniciarModoStepByStep(verificado.codigo, verificado.limiteRepeticiones, 0, { secuencia });
    });
    contenedor.appendChild(btn);
  }
  return contenedor;
}
