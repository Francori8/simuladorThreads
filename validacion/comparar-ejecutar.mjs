// Corre cada ejemplo del catálogo en Ejecutar con la versión actual del código
// y con otra versión de git (por defecto HEAD), con las mismas semillas, y
// avisa cuáles dan distinto (consola, error o traza). Para ver qué cambia un
// cambio de semántica del simulador antes de commitearlo.
//
//   node validacion/comparar-ejecutar.mjs [versión] [--corridas N]
//
// `--corridas`: ejecuciones por ejemplo (5 por defecto: una con probabilidad 0
// y las demás al azar, con semilla).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const i = args.indexOf("--corridas");
const corridas = i < 0 ? 5 : Number(args[i + 1]);
const version = args.find((a, j) => !a.startsWith("--") && args[j - 1] !== "--corridas") ?? "HEAD";

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const otra = mkdtempSync(path.join(tmpdir(), "simulador-"));
try {
  const tar = execFileSync("git", ["-C", raiz, "archive", version], { maxBuffer: 1 << 28 });
  execFileSync("tar", ["-x", "-C", otra], { input: tar });

  const cargar = async (dir) => ({
    Simulador: (await import(pathToFileURL(path.join(dir, "simulador.js")).href)).default,
    catalogo: (await import(pathToFileURL(path.join(dir, "ejemplo.js")).href)).default,
  });
  const antes = await cargar(otra), ahora = await cargar(raiz);

  const conSemilla = (semilla, f) => {
    const original = Math.random;
    let t = semilla >>> 0;
    Math.random = () => {
      t += 0x6D2B79F5;
      let x = Math.imul(t ^ (t >>> 15), t | 1);
      x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
    try { return f(); } finally { Math.random = original; }
  };
  const correr = (Simulador, codigo, probabilidad, semilla) => conSemilla(semilla, () => {
    const sim = new Simulador();
    const consola = { lineas: [], log(m) { this.lineas.push(String(m)); } };
    let error = null;
    try { sim.iniciar(codigo, consola, 10, probabilidad); } catch (e) { error = e.message; }
    let traza = "";
    try { traza = sim.trazaTexto(); } catch {}
    return JSON.stringify({ consola: consola.lineas, error, traza });
  });

  const pruebas = Array.from({ length: corridas }, (_, n) => [n === 0 ? 0 : [0.2, 0.5, 1][n % 3], n + 1]);
  let distintos = 0;
  for (const ej of ahora.catalogo.flatMap(c => c.ejemplos)) {
    const cuales = pruebas.filter(([p, s]) => correr(antes.Simulador, ej.texto, p, s) !== correr(ahora.Simulador, ej.texto, p, s));
    if (cuales.length) {
      distintos++;
      console.log(`distinto: ${ej.id} ${ej.titulo} (probabilidad/semilla: ${cuales.map(([p, s]) => `${p}/${s}`).join(" ")})`);
    }
  }
  console.log(distintos ? `${distintos} ejemplos dan distinto que en ${version}` : `todos los ejemplos dan lo mismo que en ${version}`);
} finally {
  rmSync(otra, { recursive: true, force: true });
}
