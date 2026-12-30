// Prueba la interfaz en Chrome headless: sirve la carpeta del proyecto, abre
// la página y recorre Ejecutar, Paso a paso, Verificar y los paneles. Para
// después de tocar script.js, pasoapaso.js, verificar.js o index.html.
//
//   node validacion/navegador.mjs [carpeta para capturas]
//
// Usa el Chrome instalado (CHROME=ruta para otro). Sin carpeta, las capturas
// van a una temporal.
import http from "node:http";
import { readFile, mkdir, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SALIDA = process.argv[2] ?? await mkdtemp(path.join(tmpdir(), "simulador-capturas-"));
const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const TIPOS = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css" };

const servidor = http.createServer(async (req, res) => {
  const ruta = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const archivo = path.join(RAIZ, ruta === "/" ? "index.html" : ruta);
  try {
    const datos = await readFile(archivo);
    res.writeHead(200, { "Content-Type": TIPOS[path.extname(archivo)] ?? "application/octet-stream" });
    res.end(datos);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise(r => servidor.listen(0, "127.0.0.1", r));
const URL_APP = `http://127.0.0.1:${servidor.address().port}/`;

const PUERTO = 9300 + Math.floor(Math.random() * 500);
await mkdir(path.join(SALIDA, "perfil"), { recursive: true });
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PUERTO}`, `--user-data-dir=${path.join(SALIDA, "perfil")}`,
  "--no-first-run", "--no-default-browser-check", "--window-size=1400,900", "about:blank"], { stdio: "ignore" });

const dormir = (ms) => new Promise(r => setTimeout(r, ms));
let destino;
for (let i = 0; i < 50 && !destino; i++) {
  try { destino = (await (await fetch(`http://127.0.0.1:${PUERTO}/json/list`)).json()).find(t => t.type === "page"); } catch {}
  if (!destino) await dormir(200);
}
if (!destino) { console.log("No se pudo abrir Chrome en", CHROME); chrome.kill(); servidor.close(); process.exit(2); }
const ws = new WebSocket(destino.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener("open", r));
let ultimoId = 0;
const pendientes = new Map();
const erroresPagina = [];
ws.addEventListener("message", ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.id && pendientes.has(msg.id)) { pendientes.get(msg.id)(msg); pendientes.delete(msg.id); }
  if (msg.method === "Runtime.exceptionThrown") {
    const d = msg.params.exceptionDetails;
    erroresPagina.push(d.exception?.description ?? d.text);
  }
});
const cdp = (method, params = {}) => new Promise(r => {
  const id = ++ultimoId;
  pendientes.set(id, r);
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluar = async (expr) => {
  const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
  return r.result.result.value;
};
const esperar = async (expr, desc, ms = 30000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await evaluar(expr)) return;
    await dormir(100);
  }
  throw new Error(`no pasó a tiempo: ${desc}`);
};
const captura = async (nombre) => {
  const { result } = await cdp("Page.captureScreenshot", { format: "png" });
  await writeFile(path.join(SALIDA, `${nombre}.png`), Buffer.from(result.data, "base64"));
};
const resultados = [];
const chequear = (cond, desc) => resultados.push(`${cond ? "OK   " : "FALLA"} ${desc}`);
const click = (sel) => evaluar(`document.querySelector(${JSON.stringify(sel)}).click(); true`);
const ponerCodigo = (c) => evaluar(`document.querySelector("#codigo").value = ${JSON.stringify(c)}; true`);
const sinTours = () => evaluar(`document.querySelectorAll(".tour-overlay").forEach(o => o.remove()); true`);
const mouse = async (tipo, x, y) => cdp("Input.dispatchMouseEvent", { type: tipo, x, y, button: "left", clickCount: tipo === "mouseMoved" ? 0 : 1 });

const BLOQUEO = `global Semaphore s = new Semaphore(0)
Thread(1, 'B'){
  s.acquire()
  print('b')
}
Thread(1, 'A'){
  sleep(1)
  s.release()
}`;

try {
  await cdp("Runtime.enable");
  await cdp("Page.enable");
  // Sin tours: se marcan como vistos antes de cargar
  await cdp("Page.navigate", { url: URL_APP });
  await esperar(`document.readyState === "complete" && !!document.querySelector("#codigo")`, "carga");
  await evaluar(`["tour-simulador-visto", "tour-pasoapaso-visto", "tour-verificar-visto", "tour-comparar-visto"].forEach(k => localStorage.setItem(k, "1")); true`);
  await cdp("Page.navigate", { url: URL_APP });
  await esperar(`document.readyState === "complete" && !!document.querySelector("#codigo")`, "carga");
  await sinTours();

  // --- Ejecutar: traza y línea de tiempo
  await ponerCodigo(BLOQUEO);
  await click("#ejecutar");
  await esperar(`document.querySelectorAll("#traza .elementoTraza").length > 0`, "traza de Ejecutar");
  await dormir(300);
  const filas = await evaluar(`document.querySelectorAll("#linea-tiempo .linea-tiempo-etiqueta").length`);
  chequear(filas === 2 && await evaluar(`!document.querySelector("#linea-tiempo").hidden`), `Ejecutar: línea de tiempo con una fila por thread (${filas})`);
  // Pasar el mouse y hacer clic sobre la primera columna
  const caja = await evaluar(`(() => { const r = document.querySelector("#linea-tiempo canvas").getBoundingClientRect(); return { x: r.left + 3, y: r.top + 9 }; })()`);
  await mouse("mouseMoved", caja.x, caja.y);
  await dormir(150);
  chequear(await evaluar(`!document.querySelector("#linea-tiempo .linea-tiempo-globo").hidden && document.querySelector("#linea-tiempo .linea-tiempo-globo").textContent.startsWith("Paso 1")`), "Línea de tiempo: el globo muestra el paso bajo el mouse");
  await mouse("mousePressed", caja.x, caja.y);
  await mouse("mouseReleased", caja.x, caja.y);
  await dormir(200);
  chequear(await evaluar(`document.querySelector("#traza").children[0].classList.contains("elementoTraza-resaltado")`), "Línea de tiempo: un clic resalta ese paso en la traza");
  await captura("ejecutar-linea-tiempo");
  await click("#chk-vista-linea-tiempo");
  chequear(await evaluar(`document.querySelector("#seccion-linea-tiempo").hidden`), "Paneles: la casilla oculta la línea de tiempo");
  await click("#chk-vista-linea-tiempo");

  // --- Paso a paso: la línea de tiempo crece con cada paso
  await click("#btn-pasoapaso");
  await esperar(`!document.querySelector("#panel-pasoapaso").hidden && !document.querySelector("#pap-siguiente").disabled`, "Paso a paso listo");
  for (let i = 0; i < 4; i++) { await click("#pap-siguiente"); await dormir(120); }
  await dormir(200);
  const pasosTraza = await evaluar(`document.querySelectorAll("#pap-traza .elementoTraza").length`);
  const anchoCanvas = await evaluar(`parseFloat(document.querySelector("#pap-linea-tiempo canvas").style.width)`);
  chequear(pasosTraza > 0 && anchoCanvas > 0 && await evaluar(`!document.querySelector("#pap-linea-tiempo").hidden`), `Paso a paso: línea de tiempo visible (${pasosTraza} pasos)`);
  await captura("pasoapaso-linea-tiempo");
  await click("#pap-cancelar");
  await dormir(300);

  // --- Verificar: aviso de ciclo cortado (Peterson) y botón para cerrar
  const { default: catalogo } = await import(new URL("../ejemplo.js", import.meta.url));
  const ejemplo = (id) => catalogo.flatMap(c => c.ejemplos).find(e => e.id === id).texto;
  await ponerCodigo(ejemplo("a2"));
  await click("#btn-verificar");
  await esperar(`!!document.querySelector("#panel-verificar .verificar-cerrar")`, "resultado de Verificar", 120000);
  await sinTours();
  const texto = await evaluar(`document.querySelector("#panel-verificar").textContent`);
  chequear(/algún ciclo llegó al límite de vueltas/.test(texto) && /1 \(\d+%, ciclo cortado\)/.test(texto), "Verificar (Peterson): avisa del ciclo cortado y marca seccionCritica = 1");
  chequear(await evaluar(`[...document.querySelectorAll("#panel-verificar .verificar-caminos button")].some(b => b.textContent === "seccionCritica = 1 (ciclo cortado)")`), "Verificar (Peterson): el botón del valor dice que corta un ciclo");
  await captura("verificar-ciclo-cortado");
  await click("#panel-verificar .verificar-cerrar");
  chequear(await evaluar(`document.querySelector("#panel-verificar").hidden`), "Verificar: el ✕ cierra el panel");

  // --- Los ejemplos nuevos se cargan y corren sin error
  for (const id of ["a7", "s7", "ch7"]) {
    await ponerCodigo(ejemplo(id));
    await click("#ejecutar");
    await esperar(`!document.querySelector("#ejecutar").disabled && document.querySelectorAll("#traza .elementoTraza").length > 0`, `Ejecutar ${id}`);
    const error = await evaluar(`(() => { const p = document.querySelector("#panel-error"); return p.hidden ? "" : p.textContent; })()`);
    chequear(!/rror/.test(error), `Ejemplo ${id}: corre sin error${error ? " (" + error.slice(0, 60) + ")" : ""}`);
  }

  chequear(erroresPagina.length === 0, `Sin excepciones JS en la página${erroresPagina.length ? ": " + erroresPagina.join(" / ") : ""}`);
} catch (e) {
  resultados.push(`ERROR ${e.message}`);
  await captura("error").catch(() => {});
} finally {
  console.log(resultados.join("\n"));
  console.log(`Capturas en ${SALIDA}`);
  ws.close();
  chrome.kill();
  servidor.close();
  if (resultados.some(r => !r.startsWith("OK"))) process.exitCode = 1;
}
