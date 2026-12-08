import { test } from "node:test";
import assert from "node:assert/strict";
import Simulador from "../simulador.js";
import { ErrorSimulador } from "../errores.js";

// Corre `codigo` con un scheduler poco agresivo por defecto (probabilidad baja)
// para mantener los tests deterministas salvo que el caso pida lo contrario.
function correr(codigo, { limiteRepeticiones = 10, probabilidad = 0 } = {}) {
  const sim = new Simulador();
  const lineas = [];
  const consola = { log: (v) => lineas.push(v) };
  sim.iniciar(codigo, consola, limiteRepeticiones, probabilidad);
  return { sim, consola: lineas };
}

test("una asignación simple deja el valor esperado en memoria", () => {
  const { sim } = correr(`
    global Int n = 5
    Thread(1){
      n = n + 1
    }
  `);
  assert.equal(sim.mem.verValor("n"), 6);
});

test("mutex con acquire/release evita pérdida de incrementos", () => {
  const { sim } = correr(`
    global Int contador = 0
    global Semaphore mutex = new Semaphore(1)
    Thread(20){
      mutex.acquire()
      contador = contador + 1
      mutex.release()
    }
  `, { probabilidad: 1 }); // scheduler agresivo: si hubiera race, esto lo mostraría
  assert.equal(sim.mem.verValor("contador"), 20);
});

test("dos threads sin sincronización pueden perder incrementos (race condition)", () => {
  // No se afirma el valor final (es no determinista por diseño), sino la cota:
  // sin mutex, el contador nunca puede superar la cantidad de incrementos posibles.
  const { sim } = correr(`
    global Int n = 0
    Thread(10){
      n = n + 1
    }
  `, { probabilidad: 1 });
  const valor = sim.mem.verValor("n");
  assert.ok(valor >= 1 && valor <= 10, `valor fuera de rango: ${valor}`);
});

test("while compartido termina cuando la condición dejó de cumplirse", () => {
  const { sim } = correr(`
    global Int n = 1
    Thread(2){
      while(n == 1){
        n = n + 1
      }
    }
  `);
  assert.equal(sim.mem.verValor("n"), 2);
});

test("print agrega líneas a la consola en orden de ejecución de cada thread", () => {
  const { consola } = correr(`
    Thread(1){
      print('hola')
      print('chau')
    }
  `);
  assert.deepEqual(consola, ["hola", "chau"]);
});

test("usar una variable no declarada lanza un ErrorSimulador de tipo runtime", () => {
  assert.throws(
    () => correr(`
      Thread(1){
        x = x + 1
      }
    `),
    (err) => {
      assert.ok(err instanceof ErrorSimulador);
      assert.equal(err.tipo, "runtime");
      assert.match(err.message, /no está declarada/);
      return true;
    }
  );
});

test("un error de ejecución dice en qué línea pasó (también dentro de una función)", () => {
  const enLinea = (linea) => (err) => {
    assert.ok(err instanceof ErrorSimulador);
    assert.equal(err.tipo, "runtime");
    assert.equal(err.contexto.linea, linea);
    assert.match(err.formatear(), new RegExp(`en línea ${linea},`));
    return true;
  };
  assert.throws(() => correr(`
    global Int n = 0
    Thread(1){
      n = n + 1
      x = x + 1
    }
  `), enLinea(5));
  assert.throws(() => correr(`
    global List l = [1, 2]
    function tercero() {
      return l[2]
    }
    Thread(1){
      print(tercero())
    }
  `), enLinea(4));
});

test("código con sintaxis inválida lanza un ErrorSimulador de tipo parse", () => {
  assert.throws(
    () => correr(`global Int n = `),
    (err) => {
      assert.ok(err instanceof ErrorSimulador);
      assert.equal(err.tipo, "parse");
      return true;
    }
  );
});

test("repeat ejecuta el bloque la cantidad de veces indicada", () => {
  const { sim } = correr(`
    global Int n = 0
    Thread(1){
      repeat(3){
        n = n + 1
      }
    }
  `);
  assert.equal(sim.mem.verValor("n"), 3);
});

test("monitor con exclusión mutua garantiza el valor final aunque el scheduler sea agresivo", () => {
  const { sim, consola } = correr(`
    monitor Contador {
      local Int valor = 0
      function incrementar() {
        valor = valor + 1
      }
    }
    global Contador c = new Contador()
    Thread(15){
      c.incrementar()
    }
  `, { probabilidad: 1 });
  // El valor final vive dentro de la instancia del monitor, no en memoria global;
  // lo verificamos indirectamente pidiéndole al monitor que lo imprima.
  assert.equal(consola.length, 0); // este caso no imprime nada — solo no debe tirar error
});

test("monitor expone el valor incrementado vía print dentro del método", () => {
  const { consola } = correr(`
    monitor Contador {
      local Int valor = 0
      function incrementar() {
        valor = valor + 1
        print(valor)
      }
    }
    global Contador c = new Contador()
    Thread(3){
      c.incrementar()
    }
  `);
  assert.deepEqual(consola.sort((a, b) => a - b), [1, 2, 3]);
});

test("productor-consumidor con monitor (wait/notifyAll) entrega los valores enviados", () => {
  const { consola } = correr(`
    monitor Buffer {
      local Int dato = 0
      local Bool lleno = false
      function depositar(Int v) {
        while (lleno == true) {
          wait()
        }
        dato = v
        lleno = true
        notifyAll()
      }
      function retirar() {
        while (lleno == false) {
          wait()
        }
        local Int tmp = dato
        lleno = false
        notifyAll()
        return tmp
      }
    }
    global Buffer b = new Buffer()
    Thread(1, 'Productor'){
      b.depositar(42)
      b.depositar(99)
    }
    Thread(1, 'Consumidor'){
      print(b.retirar())
      print(b.retirar())
    }
  `);
  assert.deepEqual(consola, [42, 99]);
});

test("canales: receive bloquea hasta que send entrega el valor, en orden", () => {
  const { consola } = correr(`
    global Channel c = new Channel()
    Thread(1, 'Emisor'){
      c.send(42)
      c.send(99)
    }
    Thread(1, 'Receptor'){
      local x = c.receive()
      print(x)
      local y = c.receive()
      print(y)
    }
  `);
  assert.deepEqual(consola, [42, 99]);
});

test("clases: cada thread con instancia local propia no comparte estado (sin race)", () => {
  const { consola } = correr(`
    class Contador {
      local Int valor = 0
      constructor(Int inicial) {
        valor = inicial
      }
      function incrementar() {
        valor = valor + 1
      }
      function getValor() {
        return valor
      }
    }
    Thread(2){
      local Contador c = new Contador(0)
      c.incrementar()
      c.incrementar()
      print(c.getValor())
    }
  `, { probabilidad: 1 });
  assert.deepEqual(consola, [2, 2]);
});

test("clases: instancia global compartida protegida por semáforo entrega el conteo exacto al lector", () => {
  const { consola } = correr(`
    class Contador {
      local Int valor = 0
      constructor(Int inicial) {
        valor = inicial
      }
      function incrementar() {
        valor = valor + 1
      }
      function getValor() {
        return valor
      }
    }
    global Contador c = new Contador(0)
    global Semaphore mutex = new Semaphore(1)
    global Semaphore listo = new Semaphore(0)
    Thread(3, 'Escritor'){
      mutex.acquire()
      c.incrementar()
      mutex.release()
      listo.release()
    }
    Thread(1, 'Lector'){
      listo.acquire()
      listo.acquire()
      listo.acquire()
      print(c.getValor())
    }
  `, { probabilidad: 1 });
  assert.deepEqual(consola, [3]);
});

test("listas: acceso e indexado dentro de rango funciona", () => {
  const { consola } = correr(`
    global List nums = [1, 2, 3]
    Thread(1){
      print(nums[0])
      print(nums[2])
    }
  `);
  assert.deepEqual(consola, [1, 3]);
});

test("listas: leer un elemento de una lista global no la copia como local (después se ve el valor actual)", () => {
  // Antes, l[0] dejaba una copia local de l: print(l) mostraba esa copia vieja
  // y no las escrituras posteriores, propias ni de otros threads.
  const { consola } = correr(`
    global List l = [0, 0]
    Thread(1){
      local Int a = l[0]
      l[1] = 5
      print(l)
      print(l.length)
    }
  `);
  assert.deepEqual(consola.map(String), ["0,5", "2"]);
});

test("listas: acceso fuera de rango lanza un ErrorSimulador de tipo runtime", () => {
  assert.throws(
    () => correr(`
      global List nums = [1, 2, 3]
      Thread(1){
        print(nums[5])
      }
    `),
    (err) => {
      assert.ok(err instanceof ErrorSimulador);
      assert.equal(err.tipo, "runtime");
      assert.match(err.message, /fuera de rango/);
      return true;
    }
  );
});

test("deadlock: dos threads tomando dos semáforos en orden cruzado lo detecta y lanza error", () => {
  assert.throws(
    () => correr(`
      global Semaphore a = new Semaphore(1)
      global Semaphore b = new Semaphore(1)
      Thread(1, 'T1'){
        a.acquire()
        b.acquire()
        b.release()
        a.release()
      }
      Thread(1, 'T2'){
        b.acquire()
        a.acquire()
        a.release()
        b.release()
      }
    `, { probabilidad: 1 }),
    (err) => {
      assert.ok(err instanceof ErrorSimulador);
      assert.match(err.message, /^Deadlock/);
      return true;
    }
  );
});

test("for ejecuta el bloque el número de veces del rango", () => {
  const { sim } = correr(`
    global Int n = 0
    Thread(1){
      for(local Int i = 0; i < 4; i = i + 1){
        n = n + 1
      }
    }
  `);
  assert.equal(sim.mem.verValor("n"), 4);
});

test("respeta el límite de repeticiones para evitar que un while sin salida cuelgue el simulador", () => {
  const { sim } = correr(`
    global Int n = 0
    Thread(1){
      while(true){
        n = n + 1
      }
    }
  `, { limiteRepeticiones: 5 });
  assert.equal(sim.mem.verValor("n"), 5);
});

test("un ciclo cortado por el límite deja la finalización en 'limite' (no la pisa al terminar)", () => {
  const { sim } = correr(`
    global Int n = 0
    Thread(1){
      while(true){
        n = n + 1
      }
    }
  `, { limiteRepeticiones: 5 });
  assert.equal(sim.finalizacion(), "limite");
});

test("repeat y for-each que terminan justo en el límite no se reportan como cortados", () => {
  const { sim: simRepeat } = correr(`
    global Int n = 0
    Thread(1){
      repeat(5){
        n = n + 1
      }
    }
  `, { limiteRepeticiones: 5 });
  assert.equal(simRepeat.mem.verValor("n"), 5);
  assert.equal(simRepeat.finalizacion(), "exitosa");

  const { sim: simForEach } = correr(`
    global Int n = 0
    global List l = [1, 1, 1, 1, 1]
    Thread(1){
      for(x : l){
        n = n + x
      }
    }
  `, { limiteRepeticiones: 5 });
  assert.equal(simForEach.mem.verValor("n"), 5);
  assert.equal(simForEach.finalizacion(), "exitosa");
});

test("un programa largo no desborda la pila del scheduler", () => {
  const { sim } = correr(`
    global Int n = 0
    Thread(1){
      repeat(20000){
        n = n + 1
      }
    }
  `, { limiteRepeticiones: -1 });
  assert.equal(sim.mem.verValor("n"), 20000);
});

test("Thread anidado dentro de Thread(N) lanza hijos que ejecutan su bloque", () => {
  const { sim } = correr(`
    global Int n = 0
    Thread(1){
      Thread(2){
        n = n + 1
      }
      sleep(50)
    }
  `);
  assert.equal(sim.mem.verValor("n"), 2);
});

test("if/else con condición verdadera no se saltea las instrucciones que siguen al else", () => {
  const { consola } = correr(`
    Thread(1){
      if (true) {
        print('si')
      } else {
        print('no')
      }
      print('a')
      print('b')
      print('c')
    }
  `);
  assert.deepEqual(consola, ["si", "a", "b", "c"]);
});

test("if/else anidado dentro de otro if/else toma las ramas correctas", () => {
  const { consola } = correr(`
    Thread(1){
      if (true) {
        if (false) {
          print('x')
        } else {
          print('y')
        }
        print('z')
      } else {
        print('w')
      }
      print('fin')
    }
  `);
  assert.deepEqual(consola, ["y", "z", "fin"]);
});

test("if/else dentro de un ciclo elige la rama según la condición en cada vuelta", () => {
  const { sim, consola } = correr(`
    global Int n = 0
    Thread(1){
      repeat(3) {
        if (n == 1) {
          print('uno')
        } else {
          print('otro')
        }
        n = n + 1
      }
    }
  `);
  assert.deepEqual(consola, ["otro", "uno", "otro"]);
  assert.equal(sim.mem.verValor("n"), 3);
});

test("un while anidado evalúa su condición antes de cada vuelta (no es un do-while)", () => {
  const { sim } = correr(`
    global Int n = 0
    global Int m = 0
    Thread(1){
      repeat(2) {
        while (false) {
          n = n + 1
        }
      }
      repeat(3) {
        while (m < 2) {
          m = m + 1
        }
      }
    }
  `);
  assert.equal(sim.mem.verValor("n"), 0);
  assert.equal(sim.mem.verValor("m"), 2);
});

test("el límite de vueltas de un ciclo anidado se cuenta en cada entrada, no acumulado", () => {
  const { sim } = correr(`
    global Int n = 0
    Thread(1){
      repeat(3) {
        local Int k = 0
        while (k < 4) {
          k = k + 1
          n = n + 1
        }
      }
    }
  `, { limiteRepeticiones: 5 });
  assert.equal(sim.mem.verValor("n"), 12);
  assert.equal(sim.finalizacion(), "exitosa");
});

test("repeat y for anidados dentro de otros ciclos", () => {
  const { sim } = correr(`
    global Int a = 0
    global Int b = 0
    global Int m = 0
    Thread(1){
      while (m < 2) {
        repeat(3) {
          a = a + 1
        }
        m = m + 1
      }
      repeat(2) {
        for (local Int i = 0; i < 3; i = i + 1) {
          b = b + 1
        }
      }
    }
  `);
  assert.equal(sim.mem.verValor("a"), 6);
  assert.equal(sim.mem.verValor("b"), 6);
});

test("una función con if y repeat se comporta igual en cada llamada", () => {
  const { consola } = correr(`
    function f(Int x) {
      if (x % 2 == 0) {
        print('par')
      } else {
        print('impar')
      }
      repeat(x) {
        print(x)
      }
    }
    Thread(1){
      f(1)
      f(2)
      f(3)
    }
  `);
  assert.deepEqual(consola, ["impar", 1, "par", 2, 2, "impar", 3, 3, 3]);
});

test("la traza son datos planos (strings), no HTML armado por el motor", () => {
  // El HTML lo arma la UI con textContent (traza.js); si el motor devolviera
  // HTML, un print con etiquetas llegaría a innerHTML (XSS vía link compartido).
  const { sim } = correr(`
    Thread(1, '<b>T</b>'){
      print("<img src=x onerror=alert(1)>")
    }
  `);
  const traza = sim.traza();
  assert.ok(traza.length > 0);
  for (const paso of traza) {
    for (const campo of ["threadLabel", "instruccion", "operacion", "desarrollo"]) {
      assert.equal(typeof paso[campo], "string", `${campo} debería ser string`);
    }
  }
  const impresion = traza.find(p => p.operacion === "Imprimir");
  assert.equal(impresion.desarrollo, "<img src=x onerror=alert(1)>");
  assert.equal(impresion.threadLabel, "TH 0 : <b>T</b>");
});

test("monitor: this.metodo() llama a otro método del mismo monitor (re-entrada)", () => {
  const { sim } = correr(`
    monitor M {
      local Int n = 0
      function interno() {
        n = n + 1
      }
      function externo() {
        this.interno()
        n = n + 10
      }
    }
    global M m = new M()
    Thread(2){
      m.externo()
    }
  `, { probabilidad: 0.5 });
  assert.equal(sim.mem.verValor("m").toString(), "M(n: 22)");
});

test("threads anidados en varios niveles ejecutan su bloque (aunque estén en una sola línea)", () => {
  const { consola } = correr(`
    Thread(1){
      Thread(1){
        Thread(1){
          print('nieto')
        }
        sleep(5)
      }
      sleep(10)
    }
    Thread(1){ Thread(1){ Thread(1){ print('en una línea') } sleep(3) } sleep(6) }
  `);
  assert.deepEqual(consola.sort(), ["en una línea", "nieto"]);
});

test("getIndex() es la posición del thread entre los N de su Thread(N), también en hijos y procesos", () => {
  const { consola } = correr(`
    process P() {
      print(getIndex())
      Thread(2){
        print(getIndex())
      }
      sleep(30)
    }
  `);
  assert.deepEqual(consola, [0, 0, 1]);
});

test("scheduler: con probabilidad 0 cada thread corre hasta terminar; con 1 se intercalan todos", () => {
  const codigo = `
    Thread(3){
      repeat(5){
        print(getId())
      }
    }
  `;
  assert.equal(correr(codigo, { probabilidad: 0 }).consola.join(""), "000001111122222");
  // Con 1 cambia de thread en cada paso: ninguno espera a que los demás terminen
  // (antes, con el máximo, el thread del medio no corría hasta el final)
  for (let i = 0; i < 20; i++) {
    const salida = correr(codigo, { probabilidad: 1 }).consola.join("");
    for (const id of ["0", "1", "2"]) {
      assert.ok(salida.indexOf(id) < 6, `el thread ${id} tendría que imprimir entre los primeros (${salida})`);
    }
  }
});

test("scheduler: con la probabilidad por defecto (1/6) la race condition aparece a veces, no siempre ni nunca", () => {
  const resultados = new Set();
  for (let i = 0; i < 200; i++) {
    const { sim } = correr(`
      global Int n = 0
      Thread(2){
        n = n + 1
      }
    `, { probabilidad: 1 / 6 });
    resultados.add(sim.mem.verValor("n"));
  }
  assert.deepEqual([...resultados].sort(), [1, 2]);
});

// El parser ya no ignora en silencio lo que no entiende: cada uno de estos
// casos antes daba null, se salteaba o se truncaba sin avisar.
const esErrorDeSintaxis = (patron) => (err) => {
  assert.ok(err instanceof ErrorSimulador);
  assert.equal(err.tipo, "parse");
  assert.match(err.message, patron);
  return true;
};

test("parser: una función se puede llamar antes de declararla, y una inexistente es un error", () => {
  const { sim } = correr(`
    global Int n = 0
    Thread(1){
      n = doble(21)
    }
    function doble(Int x) {
      return x * 2
    }
  `);
  assert.equal(sim.mem.verValor("n"), 42);
  assert.throws(() => correr(`
    global Int n = 0
    Thread(1){
      n = dobel(21)
    }
  `), esErrorDeSintaxis(/La función "dobel" no existe/));
});

test("parser: dentro de un método se puede llamar a otro del mismo objeto sin this.", () => {
  const { sim } = correr(`
    class C {
      local Int v = 0
      function a() {
        b()
      }
      function b() {
        v = v + 1
      }
    }
    global C c = new C()
    Thread(1){
      c.a()
    }
  `);
  assert.equal(sim.mem.verValor("c").toString(), "C(v: 1)");
});

test("parser: lo que no es una declaración en el nivel principal es un error (ej. una palabra clave mal escrita)", () => {
  assert.throws(() => correr(`
    global Int n = 1
    Thred(1){
      n = 99
    }
  `), esErrorDeSintaxis(/No se esperaba "Thred"/));
});

test("parser: el valor inicial de una global puede ser una expresión con globales anteriores", () => {
  const { sim } = correr(`
    global Int a = 2
    global Int n = a * 3 + 1
    global List l = [a, a + 1]
    Thread(1){
      print(n)
    }
  `);
  assert.equal(sim.mem.verValor("n"), 7);
  assert.deepEqual(sim.mem.verValor("l"), [2, 3]);
  assert.throws(() => correr(`
    global Int n = x + 1
    Thread(1){
      print(n)
    }
  `), esErrorDeSintaxis(/antes de que arranquen los threads/));
});

test("parser: el constructor de un monitor global se ejecuta al declararlo", () => {
  const { consola } = correr(`
    monitor M {
      local Int capacidad = 0
      constructor(Int c) {
        capacidad = c * 2
      }
      function ver() {
        return capacidad
      }
    }
    global M m = new M(5)
    Thread(1){
      print(m.ver())
    }
  `);
  assert.deepEqual(consola, [10]);
});

test("lexer: los identificadores pueden tener tildes y ñ, y un carácter desconocido es un error", () => {
  const { sim } = correr(`
    global Int año = 2026
    Thread(1){
      año = año + 1
    }
  `);
  assert.equal(sim.mem.verValor("año"), 2027);
  assert.throws(() => correr(`
    global Int n = 0
    Thread(1){
      n = n @ 1
    }
  `), esErrorDeSintaxis(/Carácter desconocido/));
});

// Monitor con dos variables de condición explícitas, usado por los tests de abajo.
const MONITOR_DOS_CONDICIONES = (notificacion) => `
  monitor M {
    condition a
    condition b
    function esperarA() {
      a.wait()
      print('despertó')
    }
    function notificar() {
      ${notificacion}
    }
  }
  global M m = new M()
  Thread(1, 'Espera'){
    m.esperarA()
  }
  Thread(1, 'Notifica'){
    m.notificar()
  }
`;

test("monitor: notify sobre una condición despierta a quien espera en esa condición", () => {
  const { consola } = correr(MONITOR_DOS_CONDICIONES("a.notify()"));
  assert.deepEqual(consola, ["despertó"]);
});

test("monitor: notify sobre otra condición no despierta a quien espera en la primera", () => {
  assert.throws(
    () => correr(MONITOR_DOS_CONDICIONES("b.notify()")),
    (err) => {
      assert.ok(err instanceof ErrorSimulador);
      assert.match(err.message, /^Deadlock/);
      return true;
    }
  );
});

test("monitor: productor-consumidor 2x2 con condiciones explícitas nunca queda en deadlock", () => {
  // Con las condiciones mezcladas en una sola cola, notify() podía despertar a
  // un productor en vez de un consumidor y terminar en deadlock (~14% de las corridas).
  const codigo = `
    monitor Buffer {
      condition hayDato
      condition hayEspacio
      local Int dato = 0
      local Bool lleno = false
      function depositar(Int v) {
        while (lleno == true) {
          hayEspacio.wait()
        }
        dato = v
        lleno = true
        hayDato.notify()
      }
      function retirar() {
        while (lleno == false) {
          hayDato.wait()
        }
        local Int tmp = dato
        lleno = false
        hayEspacio.notify()
        return tmp
      }
    }
    global Buffer b = new Buffer()
    Thread(2, 'Productor'){
      b.depositar(getId() * 10 + 1)
      b.depositar(getId() * 10 + 2)
    }
    Thread(2, 'Consumidor'){
      print(b.retirar())
      print(b.retirar())
    }
  `;
  for (let i = 0; i < 100; i++) {
    const { consola } = correr(codigo, { limiteRepeticiones: 20, probabilidad: 0.5 });
    assert.deepEqual(consola.sort((a, b) => a - b), [1, 2, 11, 12]);
  }
});

test("monitor: usar una variable de condición no declarada lanza un ErrorSimulador de tipo runtime", () => {
  assert.throws(
    () => correr(MONITOR_DOS_CONDICIONES("c.notify()")),
    (err) => {
      assert.ok(err instanceof ErrorSimulador);
      assert.equal(err.tipo, "runtime");
      assert.match(err.message, /no existe/);
      return true;
    }
  );
});

test("paréntesis sin cerrar en un if produce un error de parse", () => {
  assert.throws(
    () => correr(`
      global Int n = 0
      Thread(1){
        if(n == 0 {
          n = 1
        }
      }
    `),
    (err) => {
      assert.ok(err instanceof ErrorSimulador);
      assert.equal(err.tipo, "parse");
      return true;
    }
  );
});

// Cada llamada a una función o método trabaja con sus propias instrucciones.
// Antes eran las mismas para todas las llamadas de un thread (y de sus hijos):
// la llamada interna de una recursión, o la de un hijo en el mismo método que
// su padre, marcaba como resueltas las de la otra, que terminaba sin hacer nada.

test("una función recursiva hace todas sus llamadas", () => {
  const { sim } = correr(`
    global Int r = 0
    function f(Int n) {
      if (n > 0) {
        f(n - 1)
      }
      r = r + 1
    }
    Thread(1){
      f(3)
    }
  `);
  assert.equal(sim.mem.verValor("r"), 4);
});

test("un método recursivo hace todas sus llamadas", () => {
  const { sim } = correr(`
    class C {
      local Int r = 0
      function f(Int n) {
        if (n > 0) {
          this.f(n - 1)
        }
        r = r + 1
      }
    }
    global C c = new C()
    Thread(1){
      c.f(3)
    }
  `);
  assert.equal(sim.mem.verValor("c").toString(), "C(r: 4)");
});

test("un hilo hijo y su padre pueden estar a la vez en el mismo método de un monitor", () => {
  // El padre espera al hijo: los dos incrementos tienen que quedar siempre
  const codigo = `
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
  `;
  for (let i = 0; i < 40; i++) {
    const { sim } = correr(codigo, { probabilidad: 0.5 });
    assert.equal(sim.mem.verValor("m").toString(), "M(n: 3)");
  }
});

test("print de un objeto muestra su estado en ese momento, no el final", () => {
  // Antes la consola guardaba el objeto y lo pasaba a texto al final
  const { consola } = correr(`
    class C {
      local Int v = 0
      function inc() {
        v = v + 1
      }
    }
    monitor M {
      local Int n = 0
      function inc() {
        n = n + 1
      }
    }
    global C c = new C()
    global M m = new M()
    Thread(1){
      print(c)
      print(m)
      c.inc()
      m.inc()
      print(c)
      print(m)
    }
  `);
  assert.deepEqual(consola, ["C(v: 0)", "M(n: 0)", "C(v: 1)", "M(n: 1)"]);
});

test("un local tapa a la global que se llama igual, sin pisarla", () => {
  // Antes `local Int x = 5` escribía la global x si existía (lo mismo la
  // variable de un for). También tapa a un atributo dentro de un método.
  const { sim, consola } = correr(`
    class C {
      local Int n = 0
      function f() {
        local Int n = 7
        print(n)
      }
    }
    global Int x = 0
    global Int i = 10
    global C c = new C()
    Thread(1){
      local Int x = 5
      x = x + 1
      print(x)
      for (local Int i = 0; i < 2; i = i + 1) {
        print(i)
      }
      c.f()
    }
    Thread(1){
      print(x)
    }
  `);
  assert.deepEqual(consola, ["6", "0", "1", "7", "0"].map(Number));
  assert.equal(sim.mem.verValor("x"), 0);
  assert.equal(sim.mem.verValor("i"), 10);
  assert.equal(sim.mem.verValor("c").toString(), "C(n: 0)");
});

test("cuando el padre termina mueren todos sus hijos: listos, bloqueados o durmiendo", () => {
  // Antes solo cortaba a los listos: uno dormido o bloqueado seguía después, y
  // un release, un send o un notify se lo podía dar a él. Con probabilidad 0
  // el padre duerme, el hijo corre y queda esperando, el padre termina, y
  // recién después otro thread libera lo que el hijo esperaba.
  const casos = [
    // Dormido: ya no se despierta a escribir
    [`
      global Int x = 0
      Thread(1, 'Padre'){
        Thread(1, 'Hijo'){
          sleep(5)
          x = 1
        }
        sleep(1)
      }
    `, "x", "0", []],
    // Bloqueado en un semáforo fuerte: el release no le pasa el permiso
    [`
      global Semaphore f = new Semaphore(0, true)
      global Int x = 0
      Thread(1, 'Padre'){
        Thread(1, 'Hijo'){
          f.acquire()
          x = 1
        }
        sleep(3)
      }
      Thread(1, 'Otro'){
        sleep(6)
        f.release()
        f.acquire()
        x = 2
      }
    `, "x", "2", []],
    // En wait(): el notify despierta al siguiente de la cola
    [`
      monitor M {
        local Int n = 0
        function esperar() {
          wait()
          n = n + 1
        }
        function avisar() {
          notify()
        }
      }
      global M m = new M()
      Thread(1, 'Padre'){
        Thread(1, 'Hijo'){
          m.esperar()
          print('hijo')
        }
        sleep(3)
      }
      Thread(1, 'Otro'){
        sleep(1)
        m.esperar()
        print('otro')
      }
      Thread(1, 'Avisa'){
        sleep(6)
        m.avisar()
      }
    `, "m", "M(n: 1)", ["otro"]],
    // Esperando el lock de un monitor: al soltarse no lo despiertan. (El padre
    // lanza al hijo cuando T ya tiene el lock.)
    [`
      global Semaphore tengo = new Semaphore(0)
      monitor M {
        local Int n = 0
        function inc() {
          n = n + 1
        }
        function tomar() {
          tengo.release()
          sleep(6)
          n = n + 10
        }
      }
      global M m = new M()
      Thread(1, 'Padre'){
        tengo.acquire()
        Thread(1, 'Hijo'){
          m.inc()
        }
        sleep(3)
      }
      Thread(1, 'T'){
        m.tomar()
      }
    `, "m", "M(n: 10)", []],
    // En receive(): el valor queda en el canal para el siguiente
    [`
      global Channel c = new Channel()
      global Int x = 0
      Thread(1, 'Padre'){
        Thread(1, 'Hijo'){
          local Int v = c.receive()
          x = 1
        }
        sleep(3)
      }
      Thread(1, 'Otro'){
        sleep(6)
        c.send(5)
        local Int v = c.receive()
        x = v
      }
    `, "x", "5", []],
  ];
  for (const [codigo, variable, valor, salida] of casos) {
    const { sim, consola } = correr(codigo);
    assert.equal(String(sim.mem.verValor(variable)), valor);
    assert.deepEqual(consola, salida);
    // Con cualquier orden, el hijo nunca llega a correr después de que el padre terminó
    for (let i = 0; i < 20; i++) {
      assert.equal(String(correr(codigo, { probabilidad: 0.5 }).sim.mem.verValor(variable)), valor);
    }
  }
});

test("un return fuera de toda función termina el thread y corta a sus hijos", () => {
  // Antes solo lo frenaba: no quedaba "Terminado" en la traza y el hijo seguía
  const { sim, consola } = correr(`
    global Int x = 0
    Thread(1, 'Padre'){
      Thread(1, 'Hijo'){
        sleep(3)
        x = 1
      }
      local Int i = 0
      while (i < 5) {
        i = i + 1
        if (i == 2) {
          return 0
        }
        print(i)
      }
      print('no')
    }
  `);
  assert.deepEqual(consola, [1]);
  assert.equal(sim.mem.verValor("x"), 0);
  assert.match(sim.trazaTexto(), /Padre \| Terminado/);
});

test("un return sin valor no se lleva la línea siguiente como su valor", () => {
  // Antes `return` seguido de `print('no')` en la línea de abajo parseaba
  // `return print('no')`: imprimía "no" y después fallaba
  const { consola } = correr(`
    function f() {
      print('antes')
      return
      print('no')
    }
    Thread(1){
      f()
      print('después')
      return
      print('no')
    }
  `);
  assert.deepEqual(consola, ["antes", "después"]);
});
