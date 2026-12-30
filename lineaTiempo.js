// Línea de tiempo estilo Gantt de una ejecución: una fila por thread y una
// columna por paso de la traza, con el estado de cada thread en ese paso
// (corrió, estaba listo, bloqueado o durmiendo). La comparten Ejecutar
// (script.js) y Paso a paso (pasoapaso.js), a partir de los mismos pasos que
// muestra la traza (Estado.serializar(), en hilos.js).

const LISTO = 1, CORRE = 2, BLOQUEADO = 3, DURMIENDO = 4, TERMINADO = 5;

// Operaciones de la traza que dejan al thread esperando, y las que lo
// despiertan (se anotan en el thread despertado, durante el paso de otro).
const BLOQUEA = new Set(["Bloqueado", "MonitorEspera", "CondEspera", "CanalEspera"]);

const ANCHO_MAXIMO_CELDA = 14;
const ANCHO_MINIMO_CELDA = 3;
const ALTO_FILA = 18;
const ANCHO_MAXIMO_CANVAS = 16000; // pasado esto, varias columnas comparten un píxel

// El estado de cada thread en cada paso. Devuelve las filas en el orden en
// que aparece cada thread: { threadId, etiqueta, celdas } (un código por paso).
export function estadosPorPaso(pasos) {
  const filas = new Map();
  const estado = new Map();
  pasos.forEach((paso, i) => {
    const id = paso.threadId;
    if (!filas.has(id)) {
      filas.set(id, { threadId: id, etiqueta: paso.threadLabel, celdas: new Uint8Array(pasos.length) });
      estado.set(id, LISTO);
    }
    const antes = estado.get(id);
    let corrio = true;
    if (paso.operacion === "Despertado") {
      // Lo despierta otro thread, o el scheduler al terminar su sleep
      corrio = false;
      estado.set(id, LISTO);
    } else if (paso.operacion === "CanalReceive" && antes === BLOQUEADO) {
      // Un send le pasó el valor mientras esperaba en receive
      corrio = false;
      estado.set(id, LISTO);
    } else if (paso.operacion === "Terminado" && paso.desarrollo.startsWith("padre")) {
      // Lo cortó su padre al terminar, durante el paso del padre
      corrio = false;
      estado.set(id, TERMINADO);
    } else if (paso.operacion === "Terminado") {
      estado.set(id, TERMINADO);
    } else if (BLOQUEA.has(paso.operacion)) {
      estado.set(id, BLOQUEADO);
    } else if (paso.operacion === "Sleep") {
      estado.set(id, DURMIENDO);
    } else {
      estado.set(id, LISTO);
    }
    for (const fila of filas.values()) {
      const e = fila.threadId === id ? (corrio ? CORRE : antes) : estado.get(fila.threadId);
      fila.celdas[i] = e === TERMINADO ? 0 : e;
    }
  });
  return [...filas.values()];
}

// `contenedor`: donde se dibuja. `alElegirPaso(i)`: al hacer clic en una
// columna (para llevar la traza a ese paso).
export function crearLineaTiempo(contenedor, { alElegirPaso } = {}) {
  contenedor.classList.add("linea-tiempo");
  const etiquetas = document.createElement("div");
  etiquetas.className = "linea-tiempo-etiquetas";
  const scroll = document.createElement("div");
  scroll.className = "linea-tiempo-scroll";
  const canvas = document.createElement("canvas");
  const globo = document.createElement("div");
  globo.className = "linea-tiempo-globo";
  globo.hidden = true;
  scroll.append(canvas);
  const cuerpo = document.createElement("div");
  cuerpo.className = "linea-tiempo-cuerpo";
  cuerpo.append(etiquetas, scroll, globo);
  contenedor.replaceChildren(cuerpo, leyenda());

  let pasos = [];
  let porColumna = 1; // pasos por columna
  let anchoCelda = ANCHO_MAXIMO_CELDA;
  let pendiente = false;

  const colores = () => {
    const css = getComputedStyle(document.documentElement);
    const v = (nombre, porDefecto) => css.getPropertyValue(nombre).trim() || porDefecto;
    return {
      [LISTO]: "rgba(255, 255, 255, 0.06)",
      [CORRE]: v("--color-verde", "#00b894"),
      [BLOQUEADO]: v("--color-rojo", "#e17055"),
      [DURMIENDO]: v("--color-azul", "#0984e3"),
    };
  };

  function dibujar() {
    pendiente = false;
    const filas = estadosPorPaso(pasos);
    contenedor.hidden = pasos.length === 0;
    etiquetas.replaceChildren(...filas.map(f => {
      const div = document.createElement("div");
      div.className = "linea-tiempo-etiqueta";
      div.textContent = f.etiqueta;
      div.title = f.etiqueta;
      return div;
    }));
    const disponible = Math.max(scroll.clientWidth, 200);
    anchoCelda = Math.max(ANCHO_MINIMO_CELDA, Math.min(ANCHO_MAXIMO_CELDA, Math.floor(disponible / Math.max(pasos.length, 1))));
    porColumna = Math.max(1, Math.ceil(pasos.length * anchoCelda / ANCHO_MAXIMO_CANVAS));
    const columnas = Math.ceil(pasos.length / porColumna);
    const ancho = Math.max(1, columnas * anchoCelda);
    const alto = Math.max(1, filas.length * ALTO_FILA);
    const escala = window.devicePixelRatio || 1;
    canvas.width = ancho * escala;
    canvas.height = alto * escala;
    canvas.style.width = `${ancho}px`;
    canvas.style.height = `${alto}px`;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(escala, 0, 0, escala, 0, 0);
    ctx.clearRect(0, 0, ancho, alto);
    const paleta = colores();
    filas.forEach((fila, f) => {
      for (let c = 0; c < columnas; c++) {
        // Si varias columnas comparten celda, gana lo más importante: correr
        let e = 0;
        for (let i = c * porColumna; i < Math.min(pasos.length, (c + 1) * porColumna); i++) {
          if (fila.celdas[i] === CORRE) { e = CORRE; break; }
          e = Math.max(e, fila.celdas[i]);
        }
        if (!e) continue;
        ctx.globalAlpha = e === BLOQUEADO || e === DURMIENDO ? 0.45 : 1;
        ctx.fillStyle = paleta[e];
        const alto = e === CORRE ? ALTO_FILA - 4 : e === LISTO ? 4 : ALTO_FILA - 10;
        ctx.fillRect(c * anchoCelda, f * ALTO_FILA + (ALTO_FILA - alto) / 2, Math.max(1, anchoCelda - (anchoCelda > 4 ? 1 : 0)), alto);
      }
    });
    ctx.globalAlpha = 1;
  }

  function programarDibujo() {
    if (pendiente) return;
    pendiente = true;
    requestAnimationFrame(dibujar);
  }

  const pasoEn = (evento) => {
    const rect = canvas.getBoundingClientRect();
    const i = Math.floor((evento.clientX - rect.left) / anchoCelda) * porColumna;
    return i >= 0 && i < pasos.length ? i : null;
  };
  canvas.addEventListener("mousemove", (evento) => {
    const i = pasoEn(evento);
    if (i === null) { globo.hidden = true; return; }
    const p = pasos[i];
    globo.textContent = `Paso ${i + 1} · ${p.threadLabel} · ${p.operacion}: ${p.desarrollo}`;
    globo.hidden = false;
    const rect = cuerpo.getBoundingClientRect();
    globo.style.left = `${Math.min(evento.clientX - rect.left + 12, rect.width - globo.offsetWidth - 4)}px`;
    globo.style.top = `${evento.clientY - rect.top + 14}px`;
  });
  canvas.addEventListener("mouseleave", () => { globo.hidden = true; });
  canvas.addEventListener("click", (evento) => {
    const i = pasoEn(evento);
    if (i !== null) alElegirPaso?.(i);
  });
  new ResizeObserver(programarDibujo).observe(scroll);

  return {
    render(lista) { pasos = [...lista]; programarDibujo(); },
    agregar(paso) { pasos.push(paso); programarDibujo(); },
    vaciar() { pasos = []; programarDibujo(); },
  };
}

function leyenda() {
  const div = document.createElement("div");
  div.className = "linea-tiempo-leyenda";
  for (const [clase, texto] of [["corre", "corre"], ["listo", "listo"], ["bloqueado", "bloqueado"], ["durmiendo", "durmiendo"]]) {
    const item = document.createElement("span");
    item.className = `linea-tiempo-muestra linea-tiempo-${clase}`;
    item.textContent = texto;
    div.append(item);
  }
  const ayuda = document.createElement("span");
  ayuda.className = "linea-tiempo-ayuda";
  ayuda.textContent = "Cada columna es un paso de la traza: clic para verlo";
  div.append(ayuda);
  return div;
}
