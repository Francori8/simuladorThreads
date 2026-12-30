import { iniciarModoStepByStep } from "./pasoapaso.js";

const $ = (id) => document.getElementById(id);

const MAX_CAMINOS_A_REPRODUCIR = 3;  // deadlocks
const MAX_VALORES_A_REPRODUCIR = 12; // botones "variable = valor"
const MAX_SALIDAS_A_MOSTRAR = 6;     // salidas de consola distintas (con su botón)
const MAX_LARGO_SALIDA = 120;        // caracteres de cada salida en el resumen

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
    agregarCerrar(panel);
  };

  worker.onerror = (e) => {
    $("btn-verificar").disabled = false;
    $("btn-verificar-cancelar").hidden = true;
    worker = null;
    panel.className = "panel-error--error";
    panel.textContent = `Error del worker: ${e.message}`;
    agregarCerrar(panel);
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

// Botón para cerrar el panel una vez que hay un resultado (mientras explora
// está "Cancelar verificación"): libera el lugar debajo del editor.
function agregarCerrar(panel) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "verificar-cerrar";
  btn.textContent = "✕";
  btn.title = "Cerrar el resultado de Verificar";
  btn.setAttribute("aria-label", "Cerrar el resultado de Verificar");
  btn.addEventListener("click", () => { panel.hidden = true; });
  panel.prepend(btn);
}

function renderResultado(panel, data) {
  const { caminosExplorados, truncado, deadlocks, valoresPorVariable, caminoPorValor, salidasConsola } = data;
  const { caminosConCicloCortado = 0, valoresConCicloCortado = {} } = data;
  const conCorte = (nombre, valor) => valoresConCicloCortado[nombre]?.includes(valor) ?? false;
  const huboDeadlock = deadlocks.length > 0;
  const huboVariacion = Object.values(valoresPorVariable).some(vals => vals.length > 1);
  const salidasDistintas = salidasConsola.length > 1;

  const resumen = [];
  resumen.push(
    `${caminosExplorados.toLocaleString("es")} camino${caminosExplorados === 1 ? "" : "s"} explorado${caminosExplorados === 1 ? "" : "s"}` +
    (truncado ? " (exploración parcial — se alcanzó el límite, no es una garantía exhaustiva)" : " (exploración completa)")
  );
  // Un ciclo que llega al límite de vueltas se corta y el thread sigue con lo
  // de después: en una espera activa (Peterson, Bakery), entra a la sección
  // crítica sin permiso. Lo que solo pasa así no es un resultado del programa.
  if (caminosConCicloCortado > 0) {
    resumen.push(
      `⚠️ En ${caminosConCicloCortado.toLocaleString("es")} de ${caminosExplorados.toLocaleString("es")} caminos algún ciclo llegó al límite de vueltas y se cortó: ` +
      "lo que pasó después no es lo que haría el programa sin ese límite. Lo que aparece solo en esos caminos dice \"ciclo cortado\"."
    );
  }

  if (huboDeadlock) {
    const soloConCorte = deadlocks.every(d => d.cicloCortado);
    resumen.push(`❌ Deadlock encontrado en ${deadlocks.length} de ${caminosExplorados} camino${caminosExplorados === 1 ? "" : "s"}${soloConCorte ? " (ciclo cortado)" : ""}.`);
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
        .map(([valor, cant]) => `${valor} (${Math.round((cant / total) * 100)}%${conCorte(nombre, valor) ? ", ciclo cortado" : ""})`)
        .join(", ");
      const marca = entradas.length > 1 ? "⚠️ " : "";
      valores.push(`  ${marca}${nombre}: ${detalle}`);
    }
  }

  // Las más frecuentes primero; a igual cantidad, por texto, para que el orden
  // no cambie entre verificaciones (la exploración prueba primero un orden al azar)
  const salidas = [...salidasConsola]
    .sort((a, b) => b.cantidad - a.cantidad || a.salida.localeCompare(b.salida))
    .slice(0, MAX_SALIDAS_A_MOSTRAR);
  const totalSalidas = salidasConsola.reduce((acc, { cantidad }) => acc + cantidad, 0);
  const textoSalidas = [];
  if (salidasDistintas) {
    textoSalidas.push(`⚠️ La consola puede terminar con ${salidasConsola.length} salidas distintas:`);
    salidas.forEach(({ salida, cantidad, cicloCortado }, i) => {
      textoSalidas.push(`  ${i + 1}. ${resumirSalida(salida)} (${Math.round((cantidad / totalSalidas) * 100)}%${cicloCortado ? ", ciclo cortado" : ""})`);
    });
    if (salidasConsola.length > salidas.length) {
      textoSalidas.push(`  … y ${salidasConsola.length - salidas.length} más`);
    }
  } else if (salidasConsola.length === 1 && salidasConsola[0].salida !== "") {
    textoSalidas.push(`Salida de consola: siempre la misma${salidasConsola[0].cicloCortado ? " (ciclo cortado)" : ""}.`);
  }

  panel.className = huboDeadlock
    ? "panel-error--error"
    : (huboVariacion || salidasDistintas ? "panel-error--aviso" : "panel-error--ok");

  // Todo como texto (append de strings): el panel tiene white-space: pre-wrap.
  // Los botones van en un div, que ya corta la línea: el texto que les sigue
  // no necesita la línea en blanco que separa las secciones.
  panel.replaceChildren(resumen.join("\n"));
  let despuesDeBotones = false;
  const agregarTexto = (texto) => {
    panel.append(despuesDeBotones ? texto : `\n\n${texto}`);
    despuesDeBotones = false;
  };
  const agregarBotones = (caminos) => {
    panel.append(botonesReproducir(caminos));
    despuesDeBotones = true;
  };

  if (huboDeadlock) agregarBotones(caminosHastaDeadlock(deadlocks));
  if (valores.length > 0) agregarTexto(valores.join("\n"));
  if (huboVariacion) {
    agregarTexto("Ver en Paso a paso un camino que termina con:");
    agregarBotones(caminosPorValor(valoresPorVariable, caminoPorValor, conCorte));
  }
  if (textoSalidas.length > 0) agregarTexto(textoSalidas.join("\n"));
  if (salidasDistintas) {
    agregarBotones(salidas.map(({ secuencia }, i) => ({
      texto: `Ver salida ${i + 1}`,
      titulo: "Reproduce un entrelazado que deja esta salida en la consola",
      secuencia,
    })));
  }
  if (huboVariacion || salidasDistintas) {
    agregarTexto("(% = proporción entre los caminos explorados: cada uno representa a todos los entrelazados equivalentes, así que no es la probabilidad de que pase al ejecutar)");
  }
}

// Una salida de consola en una sola línea, recortada si es muy larga.
function resumirSalida(salida) {
  if (salida === "") return "(vacía)";
  const enUnaLinea = salida.split("\n").join(" · ");
  return enUnaLinea.length > MAX_LARGO_SALIDA ? `${enUnaLinea.slice(0, MAX_LARGO_SALIDA)}…` : enUnaLinea;
}

// Los caminos que llevaron a deadlock: primero los que no cortaron ningún
// ciclo, y los más cortos primero (son los más fáciles de seguir).
function caminosHastaDeadlock(deadlocks) {
  const caminos = [...deadlocks]
    .sort((a, b) => Number(a.cicloCortado ?? false) - Number(b.cicloCortado ?? false) || a.secuencia.length - b.secuencia.length)
    .slice(0, MAX_CAMINOS_A_REPRODUCIR);
  return caminos.map(({ secuencia }, i) => ({
    texto: caminos.length === 1 ? "Ver en Paso a paso" : `Ver camino ${i + 1} en Paso a paso`,
    titulo: "Reproduce este entrelazado instrucción por instrucción hasta el deadlock",
    secuencia,
  }));
}

// Un camino por cada valor final de las variables que pueden terminar distinto
// (las que muestran una race condition).
function caminosPorValor(valoresPorVariable, caminoPorValor, conCorte) {
  const caminos = [];
  for (const nombre of Object.keys(valoresPorVariable).sort()) {
    const entradas = valoresPorVariable[nombre];
    if (entradas.length < 2) continue;
    for (const [valor] of entradas) {
      caminos.push({
        texto: `${nombre} = ${valor}${conCorte(nombre, valor) ? " (ciclo cortado)" : ""}`,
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
