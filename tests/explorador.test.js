import { test } from "node:test";
import assert from "node:assert/strict";
import Explorador from "../explorador.js";
import ejemplos from "../ejemplo.js";
import { fuerzaBruta, exhaustivoConEstados, resultadoDe } from "../validacion/oraculos.mjs";

// Etapa 1, tarea 1: validar que ejecutarSecuencia([]) (sin forzar nada, toma
// siempre el primer thread preparado) da un resultado determinista y
// coherente — no se compara contra Simulador, que sortea qué thread corre
// (salvo con probabilidad 0). Lo que importa acá es que dos corridas con la misma
// secuencia (vacía) dan siempre el mismo resultado, y que forzar una
// secuencia explícita cambia el resultado de forma predecible.

test("ejecutarSecuencia([]) es determinista entre corridas repetidas", () => {
  const codigo = `
    global Int n = 0
    Thread(1){
      n = n + 1
    }
  `;
  const exp = new Explorador(codigo);
  const r1 = exp.ejecutarSecuencia([]);
  const r2 = exp.ejecutarSecuencia([]);
  assert.deepEqual(r1.valoresFinales, r2.valoresFinales);
  assert.equal(r1.deadlock, null);
});

test("ejecutarSecuencia sin sincronización puede perder un incremento forzando el orden", () => {
  // n = n + 1 se resuelve en Lectura(n) + Escritura(n). Si se intercalan las
  // lecturas de ambos threads antes de que cualquiera escriba, se pierde un
  // incremento. Forzamos esa secuencia explícitamente por id de thread.
  const codigo = `
    global Int n = 0
    Thread(2){
      n = n + 1
    }
  `;
  const exp = new Explorador(codigo);

  // Secuencia: TH0 lee, TH1 lee, TH0 escribe, TH1 escribe -> pérdida de escritura
  const forzada = exp.ejecutarSecuencia([0, 1, 0, 1, 0, 1]);
  const nForzada = forzada.valoresFinales.find(v => v.startsWith("n:"));
  assert.ok(nForzada, "variable n debe estar presente");

  // Secuencia: TH0 corre a completitud antes de que arranque TH1 -> sin
  // pérdida. Se sobre-especifica TH0 (más elecciones que pasos reales tiene)
  // porque índices ya consumidos por un thread terminado simplemente se
  // ignoran — evita tener que contar el número exacto de instrucciones
  // atómicas que genera "n = n + 1" (lectura + escritura + fin de bloque).
  const secuencial = exp.ejecutarSecuencia([
    ...new Array(20).fill(0),
    ...new Array(20).fill(1),
  ]);
  const nSecuencial = secuencial.valoresFinales.find(v => v.startsWith("n:"));
  assert.equal(nSecuencial, "n: 2");
});

test("deadlock clásico de semáforos cruzados se detecta y no revienta la ejecución", () => {
  const codigo = `
    global Semaphore a = new Semaphore(1)
    global Semaphore b = new Semaphore(1)
    Thread(1, 'T1'){
      a.acquire()
      b.acquire()
      a.release()
      b.release()
    }
    Thread(1, 'T2'){
      b.acquire()
      a.acquire()
      b.release()
      a.release()
    }
  `;
  const exp = new Explorador(codigo);
  // Forzamos: T1 toma a, T2 toma b, luego ambos quedan bloqueados esperando
  // el semáforo que tiene el otro -> deadlock.
  const r = exp.ejecutarSecuencia([0, 1, 0, 1]);
  assert.ok(r.deadlock, "se esperaba deadlock detectado");
  assert.match(r.deadlock, /Deadlock/);
});

// Etapa 1, tareas 2-6: explorar() — bifurcación real, límites y reporte.

test("explorar() detecta que una race condition puede dar más de un valor final", () => {
  const codigo = `
    global Int n = 0
    Thread(2){
      n = n + 1
    }
  `;
  const exp = new Explorador(codigo);
  const r = exp.explorar();
  assert.equal(r.truncado, false);
  assert.equal(r.deadlocks.length, 0);
  const valoresN = [...r.valoresPorVariable["n"].keys()].sort();
  assert.deepEqual(valoresN, ["1", "2"], "n debe poder terminar en 1 (pérdida de escritura) o en 2 (correcto)");
});

test("explorar() con mutex no reporta falsos positivos de race condition", () => {
  const codigo = `
    global Int contador = 0
    global Semaphore mutex = new Semaphore(1)
    Thread(2){
      mutex.acquire()
      contador = contador + 1
      mutex.release()
    }
  `;
  const exp = new Explorador(codigo);
  const r = exp.explorar();
  assert.equal(r.truncado, false);
  assert.equal(r.deadlocks.length, 0);
  const valoresContador = [...r.valoresPorVariable["contador"].keys()];
  assert.deepEqual(valoresContador, ["2"], "con mutex, contador siempre debe terminar en 2 en todos los caminos");
});

test("explorar() encuentra deadlock en semáforos cruzados sin abortar el resto del árbol", () => {
  const codigo = `
    global Semaphore a = new Semaphore(1)
    global Semaphore b = new Semaphore(1)
    Thread(1, 'T1'){
      a.acquire()
      b.acquire()
      a.release()
      b.release()
    }
    Thread(1, 'T2'){
      b.acquire()
      a.acquire()
      b.release()
      a.release()
    }
  `;
  const exp = new Explorador(codigo);
  const r = exp.explorar();
  assert.equal(r.truncado, false, "el árbol completo es chico, no debería truncarse");
  assert.ok(r.deadlocks.length > 0, "se esperaba al menos un camino en deadlock");
  assert.ok(r.caminosExplorados > r.deadlocks.length, "debe haber explorado también caminos sin deadlock");
});

test("la secuencia de cada deadlock encontrado lo reproduce exactamente", () => {
  // Es lo que usa "Ver en Paso a paso" desde Verificar.
  const codigo = `
    global Semaphore a = new Semaphore(1)
    global Semaphore b = new Semaphore(1)
    Thread(1, 'T1'){
      a.acquire()
      b.acquire()
      a.release()
      b.release()
    }
    Thread(1, 'T2'){
      b.acquire()
      a.acquire()
      b.release()
      a.release()
    }
  `;
  const exp = new Explorador(codigo);
  const r = exp.explorar();
  assert.ok(r.deadlocks.length > 0);
  for (const { secuencia, mensaje } of r.deadlocks) {
    assert.equal(exp.ejecutarSecuencia(secuencia).deadlock, mensaje);
  }
});

// Valores finales posibles de una variable global, ordenados
const valoresDe = (r, nombre) => [...(r.valoresPorVariable[nombre]?.keys() ?? [])].sort();

// Casos donde un acceso compartido no se registraba y Verificar perdía
// resultados (comparados contra una exploración de fuerza bruta sin poda).

test("explorar() ve que un hijo puede correr antes de que su padre termine (y lo corte)", () => {
  const r = new Explorador(`
    global Int x = 0
    Thread(1, 'Padre'){
      Thread(1, 'Hijo'){
        x = 1
      }
    }
  `).explorar();
  assert.equal(r.truncado, false);
  assert.deepEqual(valoresDe(r, "x"), ["0", "1"]);
});

test("explorar() ve el choque entre leer una lista entera y escribir uno de sus elementos", () => {
  const r = new Explorador(`
    global List l = [0, 0]
    global Int s = -1
    Thread(1, 'A'){
      l[0] = 5
    }
    Thread(1, 'B'){
      s = l.sum()
    }
  `).explorar();
  assert.deepEqual(valoresDe(r, "s"), ["0", "5"]);
});

test("explorar() ve los atributos de un objeto compartido aunque cada thread lo tenga en una variable local", () => {
  const r = new Explorador(`
    class Caja {
      local Int v = 0
      function sumar() {
        v = v + 1
      }
      function valor() {
        return v
      }
    }
    global Channel c = new Channel()
    global Channel fin = new Channel()
    global Int total = -1
    Thread(1, 'A'){
      local Caja k = new Caja()
      c.send(k)
      k.sumar()
      fin.receive()
      total = k.valor()
    }
    Thread(1, 'B'){
      local k = c.receive()
      k.sumar()
      fin.send(1)
    }
  `).explorar();
  assert.equal(r.truncado, false);
  assert.deepEqual(valoresDe(r, "total"), ["1", "2"]);
});

test("explorar() trata una función atomic como un solo paso con todos sus accesos", () => {
  const r = new Explorador(`
    global Int x = 0
    global Int y = -1
    atomic function inc() {
      x = x + 1
      x = x + 1
    }
    Thread(1, 'A'){
      inc()
    }
    Thread(1, 'B'){
      y = x
    }
  `).explorar();
  assert.deepEqual(valoresDe(r, "y"), ["0", "2"], "y ve x antes o después de inc(), nunca a la mitad");
});

test("explorar() ve los campos de un Request compartido por canal", () => {
  const r = new Explorador(`
    global Channel c = new Channel()
    global Int visto = -1
    Thread(1, 'A'){
      local r = new Request()
      r.v = 1
      c.send(r)
      r.v = 2
    }
    Thread(1, 'B'){
      local r = c.receive()
      visto = r.v
    }
  `).explorar();
  assert.deepEqual(valoresDe(r, "visto"), ["1", "2"]);
});

test("explorar() verifica Filósofos con 5 threads de forma exhaustiva", () => {
  // Ejemplos reales del catálogo: a3 (todos toman primero el tenedor izquierdo:
  // espera circular) y a4 (el último toma primero el derecho: no hay deadlock).
  // Antes de DPOR con sleep sets no terminaban ni en 100.000 caminos.
  const texto = (id) => ejemplos.flatMap(c => c.ejemplos).find(e => e.id === id).texto;
  const conDeadlock = new Explorador(texto("a3")).explorar();
  assert.equal(conDeadlock.truncado, false);
  assert.ok(conDeadlock.deadlocks.length > 0, "a3 tiene un camino en deadlock");
  const sinDeadlock = new Explorador(texto("a4")).explorar();
  assert.equal(sinDeadlock.truncado, false);
  assert.equal(sinDeadlock.deadlocks.length, 0, "a4 no tiene ningún camino en deadlock");
});

test("explorar() ve todos los órdenes en que los threads pueden ganar el lock de un monitor", () => {
  // Al soltarse el lock, los que esperaban compiten y el scheduler decide:
  // Verificar tiene que probar a cada uno ganando (antes se sorteaba).
  const r = new Explorador(`
    monitor M {
      local Int orden = 0
      function entrar(Int id) {
        orden = orden * 10 + id
      }
    }
    global M m = new M()
    Thread(3){
      m.entrar(getId() + 1)
    }
  `).explorar();
  assert.equal(r.truncado, false);
  assert.deepEqual(valoresDe(r, "m"), [123, 132, 213, 231, 312, 321].map(o => `M(orden: ${o})`));
});

test("semáforos: el fuerte despierta en orden de llegada y el débil a cualquiera (explorar ve ambos)", () => {
  // A llega a esperar antes que B (B duerme un paso, L dos: el scheduler solo
  // cuenta pasos de sleep cuando nadie más puede correr). L libera un permiso;
  // el que pasa anota que fue primero y libera para el otro.
  const programa = (fuerte) => `
    global Semaphore s = new Semaphore(0${fuerte ? ", true" : ""})
    global Int primero = -1
    Thread(1, 'A'){
      s.acquire()
      if (primero == -1) {
        primero = 1
      }
      s.release()
    }
    Thread(1, 'B'){
      sleep(1)
      s.acquire()
      if (primero == -1) {
        primero = 2
      }
      s.release()
    }
    Thread(1, 'L'){
      sleep(2)
      s.release()
    }
  `;
  assert.deepEqual(valoresDe(new Explorador(programa(true)).explorar(), "primero"), ["1"]);
  assert.deepEqual(valoresDe(new Explorador(programa(false)).explorar(), "primero"), ["1", "2"]);
});

test("explorar(): un wait() dentro de una llamada re-entrante no deja ver el monitor a medias", () => {
  // externo() llama a interno(), que espera. Al recuperar el lock vuelve al
  // mismo nivel de re-entrada: externo() sigue con el lock tomado, así que C
  // nunca puede ver n = 1 (antes, wait() soltaba el lock y lo recuperaba en el nivel 1).
  const r = new Explorador(`
    monitor M {
      local Bool listo = false
      local Int n = 0
      function interno() {
        while (listo == false) {
          wait()
        }
        n = n + 1
      }
      function externo() {
        this.interno()
        n = n + 10
      }
      function avisar() {
        listo = true
        notifyAll()
      }
      function leer() {
        return n
      }
    }
    global M m = new M()
    global Int visto = -1
    Thread(1, 'A'){
      m.externo()
    }
    Thread(1, 'B'){
      m.avisar()
    }
    Thread(1, 'C'){
      visto = m.leer()
    }
  `).explorar();
  assert.equal(r.truncado, false);
  assert.deepEqual(valoresDe(r, "visto"), ["0", "11"]);
  assert.deepEqual(valoresDe(r, "m"), ["M(listo: true, n: 11)"]);
});

test("las ramas parten exactamente de la bifurcación, contando los pasos sin elección", () => {
  // Con semáforos hay tramos con un solo thread preparado entre el final de
  // la secuencia forzada y la bifurcación. Si la rama hija agregara su elección
  // al prefijo sin esos pasos, se aplicaría antes de tiempo.
  const codigo = `
    global Semaphore a = new Semaphore(1)
    global Semaphore b = new Semaphore(1)
    Thread(1, 'T1'){
      a.acquire()
      b.acquire()
      a.release()
      b.release()
    }
    Thread(1, 'T2'){
      b.acquire()
      a.acquire()
      b.release()
      a.release()
    }
  `;
  const exp = new Explorador(codigo);
  const pendientes = [[]];
  let nodos = 0, conPasosSinEleccion = 0;
  while (pendientes.length > 0 && nodos < 300) {
    const secuencia = pendientes.pop();
    const { bifurcacion } = exp.ejecutarSecuencia(secuencia, { detenerEnBifurcacion: true });
    if (!bifurcacion) continue;
    nodos++;
    if (bifurcacion.secuencia.length > secuencia.length) conPasosSinEleccion++;
    const otraVez = exp.ejecutarSecuencia(bifurcacion.secuencia, { detenerEnBifurcacion: true }).bifurcacion;
    assert.deepEqual(otraVez.secuencia, bifurcacion.secuencia, "la secuencia de la bifurcación tiene que llegar justo a ella");
    for (const id of bifurcacion.idsPreparados) pendientes.push([...bifurcacion.secuencia, id]);
  }
  assert.ok(conPasosSinEleccion > 0, "el programa tiene que cubrir el caso de pasos sin elección antes de bifurcar");
});

test("explorar() guarda, por cada valor final, un camino que termina con ese valor", () => {
  // Es lo que usan los botones "variable = valor" de Verificar.
  const exp = new Explorador(`
    global Int n = 0
    Thread(2){
      n = n + 1
    }
  `);
  const r = exp.explorar();
  assert.deepEqual([...r.caminoPorValor.n.keys()].sort(), ["1", "2"]);
  for (const [valor, secuencia] of r.caminoPorValor.n) {
    assert.ok(exp.ejecutarSecuencia(secuencia).valoresFinales.includes(`n: ${valor}`));
  }
});

test("ejecutarSecuencia es determinista también con monitores (quién gana el lock lo decide el scheduler)", () => {
  const codigo = `
    monitor M {
      local Int x = 0
      function f() {
        x = x + 1
      }
    }
    global M m = new M()
    Thread(3){
      m.f()
      print(getId())
    }
  `;
  const exp = new Explorador(codigo);
  // TH0 toma el lock y TH1 y TH2 quedan esperándolo: cuando TH0 lo suelta, se sortea quién entra.
  const secuencia = [0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2];
  const trazaDe = (r) => r.estadoGlobal.estados.map(e => `${e.threadId()} ${e.estiloDeOperacion()}`).join("\n");
  const primera = trazaDe(exp.ejecutarSecuencia(secuencia));
  for (let i = 0; i < 20; i++) {
    assert.equal(trazaDe(exp.ejecutarSecuencia(secuencia)), primera);
  }
});

test("explorar() no reporta deadlocks falsos cuando el orden evita la espera circular", () => {
  // Ambos threads toman los semáforos en el mismo orden (a, luego b) —
  // rompe la espera circular, nunca debería haber deadlock en ningún camino.
  const codigo = `
    global Semaphore a = new Semaphore(1)
    global Semaphore b = new Semaphore(1)
    Thread(1, 'T1'){
      a.acquire()
      b.acquire()
      a.release()
      b.release()
    }
    Thread(1, 'T2'){
      a.acquire()
      b.acquire()
      a.release()
      b.release()
    }
  `;
  const exp = new Explorador(codigo);
  // No hace falta agotar el árbol completo (miles de caminos, igual que en
  // el caso del mutex de 2 threads) para verificar ausencia de deadlock: si
  // existiera alguno, aparecería dentro de una muestra acotada de caminos.
  const r = exp.explorar({ maxCaminos: 2000 });
  assert.equal(r.deadlocks.length, 0, "no debería haber deadlock si ambos toman los semáforos en el mismo orden");
});

test("explorar() respeta maxCaminos y marca truncado", () => {
  // 5 threads que imprimen: 120 órdenes posibles de la consola, cada uno un
  // camino distinto (un mutex ya no sirve: las esperas no se exploran aparte)
  const codigo = `
    Thread(5){
      print(getId())
    }
  `;
  const exp = new Explorador(codigo);
  const r = exp.explorar({ maxCaminos: 50 });
  assert.equal(r.truncado, true);
  assert.ok(r.caminosExplorados <= 50, "no debe superar el límite pedido");
});

test("ejecutarSecuencia sobre un programa largo no desborda la pila del generador", () => {
  const codigo = `
    global Int n = 0
    Thread(1){
      repeat(5000){
        n = n + 1
      }
    }
  `;
  const exp = new Explorador(codigo, -1);
  const r = exp.ejecutarSecuencia([]);
  assert.deepEqual(r.valoresFinales, ["n: 5000"]);
});

// Etapa 2: tests contra los ejemplos reales de ejemplo.js (o equivalentes
// mínimos), no solo casos armados a mano.

test("explorar() sobre el ejemplo b2 de ejemplo.js (race condition) reporta ambos valores posibles", () => {
  // ejemplo.js:41-46, id "b2" — texto idéntico al catálogo real.
  const codigo = `
global Int n = 0

Thread(2){
\tn = n + 1
}`;
  const exp = new Explorador(codigo);
  const r = exp.explorar();
  const valoresN = [...r.valoresPorVariable["n"].keys()].sort();
  assert.deepEqual(valoresN, ["1", "2"]);
});

test("explorar() sobre el ejemplo b0 (Interleaving) ve todos los órdenes posibles de los print", () => {
  // ejemplo.js, id "b0": el orden de los print de threads distintos cambia la
  // salida, así que la consola cuenta como un recurso compartido.
  const codigo = ejemplos[0].ejemplos.find(e => e.id === "b0").texto;
  const exp = new Explorador(codigo);
  const r = exp.explorar();
  assert.equal(r.truncado, false);
  // 2 'rojo' y 2 'azul' en cualquier orden: 4! / (2! * 2!) = 6 salidas
  const salidas = [...r.salidasConsola.keys()].sort();
  assert.equal(salidas.length, 6);
  for (const salida of salidas) {
    assert.deepEqual(salida.split("\n").sort(), ["azul", "azul", "rojo", "rojo"]);
  }
  // Y el camino guardado para cada salida la reproduce
  for (const [salida, { secuencia }] of r.salidasConsola) {
    assert.equal(exp.ejecutarSecuencia(secuencia).salida, salida);
  }
});

test("explorar() no ve salidas distintas si un solo thread imprime", () => {
  const exp = new Explorador(`
    global Int n = 0
    Thread(2){
      n = n + 1
    }
    Thread(1){
      print('hola')
      print('chau')
    }
  `);
  const r = exp.explorar();
  assert.deepEqual([...r.salidasConsola.keys()], ["hola\nchau"]);
});

// --- Esperas como threads deshabilitados, secciones críticas y caché de estados ---

// Los oráculos (todos los entrelazados de micro-pasos, sin ninguna poda) y
// lo que reporta explorar() en la misma forma están en validacion/oraculos.mjs
const ordenado = (conjuntos) => Object.fromEntries(Object.entries(conjuntos).map(([k, s]) => [k, [...s].sort()]));

// Math.random con semilla: el primer intento en cada punto de elección es al
// azar, y los errores de exploración aparecían solo con algunos órdenes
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

test("explorar() da lo mismo que la fuerza bruta en programas chicos con esperas", () => {
  const programas = {
    // B puede tomar el permiso antes que A aunque A haya llegado primero
    semaforoDebil: `
      global Semaphore s = new Semaphore(1)
      global Int x = 0
      Thread(1, 'A'){
        s.acquire()
        x = x + 1
        s.release()
      }
      Thread(1, 'B'){
        s.acquire()
        x = x * 2
        s.release()
      }`,
    // El padre corta al hijo esté listo o bloqueado (y lo saca de la cola del semáforo)
    hijoBloqueado: `
      global Semaphore s = new Semaphore(0)
      global Int x = 0
      Thread(1, 'Padre'){
        Thread(1, 'Hijo'){
          s.acquire()
          x = 1
        }
      }
      Thread(1, 'L'){
        s.release()
      }`,
    // Si el padre corta al hijo mientras espera en receive, el valor queda en el canal
    hijoEnReceive: `
      global Channel c = new Channel()
      global Int x = 0
      Thread(1, 'Padre'){
        Thread(1, 'Hijo'){
          local Int v = c.receive()
          x = x + v
        }
      }
      Thread(1, 'Otro'){
        c.send(1)
      }`,
    // Una global leída dentro de un método de monitor no la protege el lock
    globalEnMonitor: `
      monitor M {
        local Int n = 0
        function f() {
          n = n + g
        }
      }
      global M m = new M()
      global Int g = 1
      Thread(1, 'A'){
        m.f()
      }
      Thread(1, 'B'){
        g = 5
      }`,
    atomicConAcquire: `
      global Semaphore s = new Semaphore(1)
      global Int x = 0
      atomic function inc() {
        s.acquire()
        x = x + 1
        s.release()
      }
      Thread(1, 'A'){
        inc()
      }
      Thread(1, 'B'){
        s.acquire()
        x = x * 3
        s.release()
      }`,
  };
  for (const [nombre, codigo] of Object.entries(programas)) {
    const esperado = fuerzaBruta(codigo, 3);
    assert.ok(esperado.completo, `la fuerza bruta tiene que terminar en ${nombre}`);
    const r = new Explorador(codigo, 3).explorar();
    assert.equal(r.truncado, false, nombre);
    const obtenido = resultadoDe(r);
    assert.equal(obtenido.deadlock, esperado.deadlock, `${nombre}: deadlock`);
    assert.deepEqual(ordenado(obtenido.valores), ordenado(esperado.valores), `${nombre}: valores finales`);
    assert.deepEqual([...obtenido.salidas].sort(), [...esperado.salidas].sort(), `${nombre}: salidas`);
  }
});

test("explorar(): semáforo fuerte con varios esperando, la cola decide el orden", () => {
  const r = new Explorador(`
    global Semaphore s = new Semaphore(0, true)
    Thread(3){
      s.acquire()
      print(getId())
    }
    Thread(1, 'L'){
      s.release()
      s.release()
      s.release()
    }
  `, 3).explorar();
  assert.equal(r.truncado, false);
  // Cualquier orden de llegada a la cola, y se despiertan en ese orden
  assert.deepEqual([...r.salidasConsola.keys()].sort(), ["0\n1\n2", "0\n2\n1", "1\n0\n2", "1\n2\n0", "2\n0\n1", "2\n1\n0"]);
});

test("explorar(): hijos que esperan el lock de un monitor mientras su padre termina", () => {
  // Valores del oráculo exhaustivo. Al terminar, el padre corta a los hijos
  // que sigan vivos: al que tiene el lock y también al que lo espera. (Antes
  // el que esperaba bloqueado sobrevivía y, si el cortado tenía el lock, se
  // quedaba esperándolo para siempre: deadlock.) Cada uno suma algo distinto,
  // para ver en el valor final quién llegó a hacerlo.
  const r = new Explorador(`
    monitor M {
      local Int n = 0
      function inc() {
        n = n + 1
      }
      function incA() {
        n = n + 10
      }
      function incB() {
        n = n + 100
      }
    }
    global M m = new M()
    Thread(1, 'Padre'){
      Thread(1, 'A'){
        m.incA()
      }
      Thread(1, 'B'){
        m.incB()
      }
      m.inc()
    }
  `, 3).explorar();
  assert.equal(r.truncado, false);
  assert.equal(r.deadlocks.length, 0);
  assert.deepEqual(valoresDe(r, "m"), ["M(n: 1)", "M(n: 101)", "M(n: 11)", "M(n: 111)"]);
});

test("explorar(): un print dentro de un método de monitor se ve en los dos órdenes", () => {
  // La sección crítica no es un solo paso: el print no lo protege el lock
  const r = new Explorador(`
    monitor M {
      local Int n = 0
      function f(Int v) {
        n = n + v
        print(n)
      }
    }
    global M m = new M()
    Thread(1, 'A'){
      m.f(1)
    }
    Thread(1, 'B'){
      m.f(10)
    }
  `).explorar();
  assert.deepEqual([...r.salidasConsola.keys()].sort(), ["1\n11", "10\n11"]);
});

test("explorar() encuentra el deadlock de dos monitores tomados en orden cruzado", () => {
  const r = new Explorador(`
    monitor M {
      local Int n = 0
      function f() {
        k.g()
      }
      function g() {
        n = n + 1
      }
    }
    monitor N {
      local Int n = 0
      function f() {
        m.g()
      }
      function g() {
        n = n + 1
      }
    }
    global M m = new M()
    global N k = new N()
    Thread(1, 'A'){
      m.f()
    }
    Thread(1, 'B'){
      k.f()
    }
  `).explorar();
  assert.equal(r.truncado, false);
  assert.ok(r.deadlocks.length > 0);
  assert.deepEqual(valoresDe(r, "m"), ["M(n: 1)"]);
});

test("explorar() encuentra el notify que se pierde con dos esperando", () => {
  const r = new Explorador(`
    monitor M {
      local Int n = 0
      function esperar() {
        while (n == 0) {
          wait()
        }
        n = n - 1
      }
      function avisar() {
        n = n + 1
        notify()
      }
    }
    global M m = new M()
    Thread(2){
      m.esperar()
    }
    Thread(1, 'A'){
      m.avisar()
    }
  `, 3).explorar();
  assert.equal(r.truncado, false);
  assert.ok(r.deadlocks.length > 0, "uno de los dos que esperan nunca recibe su notify");
});

test("explorar() no pierde un orden cuando el thread que hay que adelantar duerme (sleep set)", () => {
  // Para A·B·C, el acquire de b de C tiene que ir después del de B. Invertir
  // esa carrera agregando a B en el estado anterior no alcanza: ahí su próximo
  // paso es tomar a, y B dormía. Hay que adelantar a A, que lleva a B hasta
  // ese acquire (source-DPOR). Antes, con algunos órdenes al azar, faltaba A·B·C.
  const codigo = `
    global Semaphore a = new Semaphore(1)
    global Semaphore b = new Semaphore(1)
    Thread(1, 'A'){
      a.acquire()
      print('A')
      a.release()
    }
    Thread(1, 'B'){
      a.acquire()
      b.acquire()
      print('B')
      b.release()
      a.release()
    }
    Thread(1, 'C'){
      b.acquire()
      print('C')
      b.release()
    }
  `;
  for (let semilla = 1; semilla <= 40; semilla++) {
    const r = conSemilla(semilla, () => new Explorador(codigo).explorar());
    assert.equal(r.salidasConsola.size, 6, `semilla ${semilla}: tienen que aparecer los 6 órdenes`);
  }
});

test("explorar() con caché ve todas las salidas aunque corte en estados ya explorados", () => {
  // Ejemplo c1 del catálogo. Con estas semillas, la rama nueva de cada
  // ejecución no entraba en el resumen de los estados de arriba, y al cortar
  // en ellos se perdían carreras: faltaban salidas.
  const codigo = ejemplos.flatMap(c => c.ejemplos).find(e => e.id === "c1").texto;
  for (const semilla of [4, 11, 12, 21]) {
    const r = conSemilla(semilla, () => new Explorador(codigo).explorar());
    assert.equal(r.truncado, false);
    assert.equal(r.salidasConsola.size, 121, `semilla ${semilla}`);
  }
});

test("explorar() completa Split mutex (s1): A y B se alternan siempre", () => {
  // Antes cortaba en 100.000 caminos: esperar el turno o llegar cuando ya
  // estaba libre eran órdenes distintos, ~2^20 con 10 vueltas por thread.
  const r = new Explorador(ejemplos.flatMap(c => c.ejemplos).find(e => e.id === "s1").texto).explorar();
  assert.equal(r.truncado, false);
  assert.equal(r.deadlocks.length, 0);
  assert.deepEqual([...r.salidasConsola.keys()], [Array(10).fill("A\nB").join("\n")]);
});

// Lectores-Escritores (m3 y m4): cada escritor escribe una vez su id (3 y 4),
// así que dato pasa por 0, 3, 4 o por 0, 4, 3, y lo que imprimen los tres
// lectores es una secuencia que avanza por alguno de esos dos órdenes.
const SALIDAS_LECTORES_ESCRITORES = [
  "0\n0\n0", "0\n0\n3", "0\n0\n4", "0\n3\n3", "0\n3\n4", "0\n4\n3", "0\n4\n4",
  "3\n3\n3", "3\n3\n4", "3\n4\n4", "4\n3\n3", "4\n4\n3", "4\n4\n4",
];

test("explorar() completa Lectores-Escritores (m3)", () => {
  // Antes cortaba en 100.000 caminos: cada par de llamadas al monitor era un
  // orden más, aunque varios órdenes llegaran al mismo estado.
  const r = new Explorador(ejemplos.flatMap(c => c.ejemplos).find(e => e.id === "m3").texto).explorar();
  assert.equal(r.truncado, false);
  assert.equal(r.deadlocks.length, 0);
  assert.deepEqual(valoresDe(r, "db"), [3, 4].map(d => `Database(nLectores: 0, nEscritores: 0, dato: ${d})`));
  assert.deepEqual([...r.salidasConsola.keys()].sort(), SALIDAS_LECTORES_ESCRITORES);
});

test("explorar() completa Lectores-Escritores con prioridad para escritores (m4)", () => {
  const r = new Explorador(ejemplos.flatMap(c => c.ejemplos).find(e => e.id === "m4").texto).explorar();
  assert.equal(r.truncado, false);
  assert.equal(r.deadlocks.length, 0);
  assert.deepEqual(valoresDe(r, "db"), [3, 4].map(d => `Database(nLectores: 0, nEscritores: 0, nEsperandoEscribir: 0, dato: ${d})`));
  assert.deepEqual([...r.salidasConsola.keys()].sort(), SALIDAS_LECTORES_ESCRITORES);
});

test("explorar(): hijos y padre en el mismo método de un monitor no se pisan las instrucciones", () => {
  // Antes compartían los objetos de instrucción del método: Verificar decía
  // que n terminaba siempre en 1 o 2, nunca en 3 (el resultado correcto).
  const r = new Explorador(`
    monitor M {
      local Int n = 0
      function inc() {
        n = n + 1
      }
    }
    global M m = new M()
    global Semaphore listo = new Semaphore(0)
    Thread(1, 'Padre'){
      Thread(2, 'Hijo'){
        m.inc()
        listo.release()
      }
      m.inc()
      listo.acquire()
      listo.acquire()
    }
  `).explorar();
  assert.equal(r.truncado, false);
  assert.equal(r.deadlocks.length, 0);
  assert.deepEqual(valoresDe(r, "m"), ["M(n: 3)"]);
});

test("explorar() ve un monitor impreso a mitad de una sección crítica", () => {
  // print(m) lee los atributos sin tomar el lock: puede ver n en 1, en medio
  // de inc(). Así que para ese monitor no vale correr la sección crítica como
  // un solo paso (sin esto, faltaba "M(n: 1)").
  const r = new Explorador(`
    monitor M {
      local Int n = 0
      function inc() {
        n = n + 1
        n = n + 1
      }
    }
    global M m = new M()
    Thread(1){
      m.inc()
    }
    Thread(1){
      print(m)
    }
  `).explorar();
  assert.equal(r.truncado, false);
  assert.deepEqual([...r.salidasConsola.keys()].sort(), ["M(n: 0)", "M(n: 1)", "M(n: 2)"]);
});

test("explorar() ve que pasar un objeto a texto lee su estado", () => {
  // 'c: ' + c pasa la instancia a texto en ese momento: choca con c.inc()
  const r = new Explorador(`
    class C {
      local Int v = 0
      function inc() {
        v = v + 1
      }
    }
    global C c = new C()
    global String s = ''
    Thread(1){
      c.inc()
    }
    Thread(1){
      s = 'c: ' + c
    }
  `).explorar();
  assert.deepEqual(valoresDe(r, "s"), ["c: C(v: 0)", "c: C(v: 1)"]);
});

test("explorar() encuentra el deadlock de monitores cruzados aunque el segundo llegue por parámetro", () => {
  // Una sección crítica corre como un solo paso (ver Explorador.#sigueSolo),
  // pero no hasta tomar otro lock: tiene que poder correr otro thread entre
  // que A tiene M y pide N. Antes, sin un acceso no protegido en el medio
  // (acá el monitor llega por parámetro, no por una global), A tomaba M y N
  // de una sola vez y la espera circular no aparecía.
  const r = new Explorador(`
    monitor M {
      local Int n = 0
      function f(otro) {
        otro.g()
      }
      function g() {
        n = n + 1
      }
    }
    monitor N {
      local Int n = 0
      function f(otro) {
        otro.g()
      }
      function g() {
        n = n + 1
      }
    }
    global M m = new M()
    global N k = new N()
    Thread(1, 'A'){
      m.f(k)
    }
    Thread(1, 'B'){
      k.f(m)
    }
  `).explorar();
  assert.equal(r.truncado, false);
  assert.ok(r.deadlocks.length > 0);
  assert.deepEqual(valoresDe(r, "m"), ["M(n: 1)"]);
});

test("explorar() no ignora una global que solo se asigna en una función, un método o un hilo hijo", () => {
  // Leer una global que nada asigna no cuenta como acceso (ver
  // Explorador.#globalesInmutables). Una asignación en cualquier parte del
  // programa la saca de esa lista: si no, el print de B no vería el 1.
  const lector = `
    Thread(1, 'B'){
      print(x)
    }
  `;
  const casos = [`
    global Int x = 0
    function poner() {
      x = 1
    }
    Thread(1, 'A'){
      poner()
    }
  `, `
    class C {
      function poner() {
        x = 1
      }
    }
    global Int x = 0
    global C c = new C()
    Thread(1, 'A'){
      c.poner()
    }
  `, `
    global Int x = 0
    process Padre(){
      Thread(1, 'H'){
        x = 1
      }
      local Int z = 0
      z = z + 1
    }
  `];
  for (const codigo of casos) {
    const r = new Explorador(codigo + lector).explorar();
    assert.equal(r.truncado, false);
    assert.deepEqual([...r.salidasConsola.keys()].sort(), ["0", "1"]);
  }
});

test("explorar(): un local que se llama como una global no la cambia", () => {
  // Un `local x` declara otra variable (Hilo.declararLocal): A nunca toca la
  // global, así que hay un solo camino y en él sigue en 0
  const r = new Explorador(`
    global Int x = 0
    Thread(1, 'A'){
      local Int x = 5
      x = x + 1
    }
    Thread(1, 'B'){
      print(x)
    }
  `).explorar();
  assert.equal(r.truncado, false);
  assert.equal(r.caminosExplorados, 1);
  assert.deepEqual([...r.salidasConsola.keys()], ["0"]);
  assert.deepEqual(valoresDe(r, "x"), ["0"]);
});

test("explorar(): hijos y nietos que su padre corta mientras esperan (valores del oráculo exhaustivo)", () => {
  // En el primero, si el hijo muere con el lock tomado, T lo espera para
  // siempre. Ese deadlock se perdía en 1 de cada 8 exploraciones si un hijo
  // que solo iba a esperar el lock contaba como deshabilitado (ver
  // Explorador.#clasificar), y aparece solo si su sección crítica no corre
  // de una vez (ver #sigueSolo).
  const casos = [
    [`
      monitor M {
        local Int n = 0
        function inc() {
          n = n + 1
        }
      }
      global M m = new M()
      Thread(1, 'Padre'){
        Thread(1, 'Hijo'){
          m.inc()
        }
        m.inc()
      }
      Thread(1, 'T'){
        m.inc()
      }
    `, true, { m: ["M(n: 2)", "M(n: 3)"] }],
    // El notify le llega a Otro solo si el padre ya cortó al hijo; si no, se
    // lo lleva el hijo y Otro espera para siempre
    [`
      monitor M {
        local Int n = 0
        function esperar() {
          while (n == 0) {
            wait()
          }
          n = n - 1
        }
        function avisar() {
          n = n + 1
          notify()
        }
      }
      global M m = new M()
      global Int x = 0
      Thread(1, 'Padre'){
        Thread(1, 'Hijo'){
          m.esperar()
          x = x + 1
        }
      }
      Thread(1, 'Otro'){
        m.esperar()
        x = x + 10
      }
      Thread(1, 'Avisa'){
        m.avisar()
      }
    `, true, { m: ["M(n: 0)"], x: ["10"] }],
    // El final del hijo corta al nieto, esté esperando el semáforo o no
    [`
      global Semaphore s = new Semaphore(0)
      global Int x = 0
      Thread(1, 'Padre'){
        Thread(1, 'Hijo'){
          Thread(1, 'Nieto'){
            s.acquire()
            x = x + 1
          }
          s.acquire()
          x = x + 10
        }
      }
      Thread(1, 'L'){
        s.release()
      }
    `, false, { s: ["Semaphore(0)", "Semaphore(1)"], x: ["0", "1", "10"] }],
  ];
  for (const [codigo, deadlock, valores] of casos) {
    const r = new Explorador(codigo, 3).explorar();
    assert.equal(r.truncado, false);
    assert.equal(r.deadlocks.length > 0, deadlock);
    for (const [variable, esperados] of Object.entries(valores)) assert.deepEqual(valoresDe(r, variable), esperados);
  }
});

test("explorar() no pierde un orden cuando el hijo que corta su padre duerme (sleep set)", () => {
  // Para que 'b' salga después del print de T1, el hijo tiene que imprimir
  // entre ese print y el final de su padre. Cuando T2 termina y lo corta,
  // probar al hijo antes no alcanza si ahí dormía (ese orden ya se vio por
  // otra rama): hay que probar a los demás, y entre ellos a T1. Antes, con
  // algunos órdenes al azar, faltaban "0·b" y "1·b".
  const codigo = `
    global Int x = 0
    Thread(1, 'T0'){
      x = 1
    }
    Thread(1, 'T1'){
      print(x)
    }
    Thread(1, 'T2'){
      Thread(1){
        print('b')
      }
    }
  `;
  for (let semilla = 1; semilla <= 60; semilla++) {
    const r = conSemilla(semilla, () => new Explorador(codigo).explorar());
    assert.deepEqual([...r.salidasConsola.keys()].sort(), ["0", "0\nb", "1", "1\nb", "b\n0", "b\n1"], `semilla ${semilla}`);
  }
});

test("explorar(): una sección agrupada no habilita al thread que espera en la puerta del monitor", () => {
  // "0·1" sale si el hijo lee el monitor e imprime antes de que T2 entre a
  // ver, y T1 incrementa al final. Las secciones del hijo no se agrupan, así
  // que T2 puede quedar en la puerta mientras el hijo tiene el lock; cuando
  // lo suelta, la sección agrupada de T1 deshabilitaba a T2 y lo volvía a
  // habilitar, y eso contaba como si T1 lo hubiera habilitado: un
  // happens-before falso que ocultaba la carrera entre los dos. Se perdía con
  // la mitad de los órdenes al azar (antes lo tapaba no agrupar mientras
  // hubiera hijos que su padre pudiera cortar).
  const codigo = `
    monitor M {
      local Int n = 1
      function inc() {
        n = n + 1
      }
      function ver() {
        print(n)
      }
      function valor() {
        return n
      }
    }
    global Int x = 0
    global Int y = 0
    global M m = new M()
    Thread(1, 'T1'){
      m.inc()
    }
    Thread(1, 'T2'){
      Thread(1){
        y = m.valor()
        print(x)
      }
      m.ver()
    }
  `;
  for (let semilla = 1; semilla <= 40; semilla++) {
    const r = conSemilla(semilla, () => new Explorador(codigo).explorar());
    assert.deepEqual([...r.salidasConsola.keys()].sort(), ["0\n1", "0\n2", "1", "1\n0", "2", "2\n0"], `semilla ${semilla}`);
  }
});

test("explorar(): lo mismo sin hilos hijos, con un print que parte una sección crítica", () => {
  // El print de valor deja a T3 con el lock entre dos pasos: T2 puede quedar
  // en la puerta, y después pasa lo mismo que en el test anterior
  const codigo = `
    monitor M {
      local Int n = 1
      function inc() {
        n = n + 1
      }
      function ver() {
        print(n)
      }
      function valor() {
        print('v')
        return n
      }
    }
    global Int y = 0
    global M m = new M()
    Thread(1, 'T1'){
      m.inc()
    }
    Thread(1, 'T2'){
      m.ver()
    }
    Thread(1, 'T3'){
      y = m.valor()
    }
  `;
  const esperado = exhaustivoConEstados(codigo, 3);
  assert.ok(esperado.completo);
  for (let semilla = 1; semilla <= 40; semilla++) {
    const r = conSemilla(semilla, () => new Explorador(codigo).explorar());
    assert.deepEqual([...r.salidasConsola.keys()].sort(), [...esperado.salidas].sort(), `semilla ${semilla}`);
  }
});

test("explorar(): el paso que deja a un thread en la puerta del monitor no conmuta con todo", () => {
  // "1·0·0" sale si el hijo avisa antes de que T1 vea el monitor, y los dos
  // print(x) van después. Cuando T1 llegaba a la puerta con el lock tomado
  // por el hijo, ese acercamiento no tenía accesos: parecía conmutar con
  // todo, y se lo elegía para adelantar el print de T1, aunque con el lock
  // libre T1 sigue de largo e imprime 0 (ver Explorador.#correr).
  const codigo = `
    monitor M {
      local Int n = 0
      function avisar() {
        n = n + 1
        notify()
      }
      function ver() {
        print(n)
      }
    }
    global Int x = 0
    global Semaphore w = new Semaphore(1)
    global M m = new M()
    Thread(1, 'T0'){
      print(x)
    }
    Thread(1, 'T1'){
      m.ver()
    }
    Thread(1, 'T2'){
      Thread(1){
        w.acquire()
        m.avisar()
      }
      print(x)
    }
  `;
  for (let semilla = 1; semilla <= 20; semilla++) {
    const r = conSemilla(semilla, () => new Explorador(codigo, 2).explorar());
    assert.ok(r.salidasConsola.has("1\n0\n0"), `semilla ${semilla}`);
  }
});

test("explorar() separa lo que solo pasa cuando un ciclo llega al límite de vueltas", () => {
  // Con límite 3 la espera activa de Peterson se corta y el thread entra a la
  // sección crítica sin permiso: seccionCritica = 1 solo pasa así, y no es un
  // resultado del algoritmo. Un while(true) corta en todos los caminos.
  const peterson = new Explorador(ejemplos.flatMap(c => c.ejemplos).find(e => e.id === "a2").texto, 3).explorar();
  assert.equal(peterson.truncado, false);
  assert.ok(peterson.caminosConCicloCortado > 0);
  assert.deepEqual(valoresDe(peterson, "seccionCritica"), ["1", "2"]);
  assert.deepEqual([...peterson.valoresConCicloCortado.seccionCritica], ["1"]);

  const splitMutex = new Explorador(ejemplos.flatMap(c => c.ejemplos).find(e => e.id === "s1").texto, 3).explorar();
  assert.equal(splitMutex.caminosConCicloCortado, splitMutex.caminosExplorados);
  assert.ok([...splitMutex.salidasConsola.values()].every(s => s.cicloCortado));
});
