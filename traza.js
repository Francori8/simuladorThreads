// Render de la traza de ejecución, compartido por Ejecutar/Comparar (script.js)
// y Paso a paso (pasoapaso.js). Todo con textContent: instrucciones, valores y
// nombres de thread salen del programa del usuario y pueden traer HTML (por
// ejemplo, desde un link compartido).

// `paso`: lo que devuelve Estado.serializar() (hilos.js).
export function crearElementoTraza({ threadLabel, instruccion, operacion, desarrollo }) {
  const elemento = document.createElement("div");
  elemento.className = "elementoTraza";

  const thread = document.createElement("h3");
  thread.className = "thread";
  thread.textContent = threadLabel;

  const contenedor = document.createElement("div");
  contenedor.className = "contenedorTraza";
  for (const [clase, texto] of [["texto", instruccion], ["operacion", operacion], ["accion", desarrollo]]) {
    const p = document.createElement("p");
    p.className = clase;
    p.textContent = texto;
    contenedor.appendChild(p);
  }

  elemento.append(thread, contenedor);
  return elemento;
}

// Lleva la traza al paso `i` (desde la línea de tiempo) y lo resalta un momento.
export function resaltarPasoTraza(contenedor, i) {
  const elemento = contenedor.children[i];
  if (!elemento) return;
  elemento.scrollIntoView({ block: "center", behavior: "smooth" });
  elemento.classList.remove("elementoTraza-resaltado");
  void elemento.offsetWidth; // reinicia la animación si ya estaba resaltado
  elemento.classList.add("elementoTraza-resaltado");
}

export function renderTraza(contenedor, traza) {
  const fragmento = document.createDocumentFragment();
  for (const paso of traza) fragmento.appendChild(crearElementoTraza(paso));
  contenedor.replaceChildren(fragmento);
}
