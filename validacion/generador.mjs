// Programas al azar (con semilla) que mezclan sincronización, para comparar
// explorar() contra los oráculos. Chicos a propósito: los oráculos tienen que
// poder recorrer todos los entrelazados de micro-pasos.
//   - grande: más threads y más sentencias por thread
//   - conHijos: casi todos los threads lanzan hilos hijos (a veces dos, a
//     veces con un nieto) en cualquier punto de su cuerpo, y aparece un
//     `local` que se llama como la global x
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generar(semilla, { grande = false, conHijos = false } = {}) {
  const azar = mulberry32(semilla);
  const elegir = (xs) => xs[Math.floor(azar() * xs.length)];
  const usa = new Set();
  let locales = 0;

  const sentencias = [
    () => { usa.add("x"); return ["x = x + 1"]; },
    () => { usa.add("x"); usa.add("y"); return ["y = x"]; },
    () => ["print('" + elegir(["a", "b"]) + "')"],
    () => { usa.add("x"); return ["print(x)"]; },
    () => { usa.add("w"); return ["w.acquire()"]; },
    () => { usa.add("w"); return ["w.release()"]; },
    () => { usa.add("f"); return ["f.acquire()"]; },
    () => { usa.add("f"); return ["f.release()"]; },
    () => { usa.add("w"); usa.add("x"); return ["w.acquire()", "x = x + 1", "w.release()"]; },
    () => { usa.add("m"); return ["m.inc()"]; },
    () => { usa.add("m"); return ["m.esperar()"]; },
    () => { usa.add("m"); return ["m.avisar()"]; },
    () => { usa.add("m"); return ["m.todos()"]; },
    () => { usa.add("m"); return ["m.ver()"]; },
    () => { usa.add("m"); usa.add("x"); return ["m.sumarX()"]; },
    () => { usa.add("m"); usa.add("y"); return ["y = m.valor()"]; },
    () => ["sleep(1)"],
    () => { usa.add("c"); return ["c.send(" + elegir([1, 2]) + ")"]; },
    () => { usa.add("c"); return [`local Int v${locales++} = c.receive()`]; },
  ];
  if (conHijos) sentencias.push(() => { usa.add("x"); return ["local Int x = 7"]; });
  const sentencia = () => elegir(sentencias)();

  const hilos = [];
  const cantHilos = grande ? elegir([3, 3, 4]) : elegir([2, 2, 3]);
  for (let h = 0; h < cantHilos; h++) {
    const cuerpo = [];
    const n = grande ? elegir([2, 3, 3]) : elegir([1, 1, 2]);
    for (let i = 0; i < n; i++) cuerpo.push(...sentencia());
    if (conHijos) {
      // Un repeat alrededor lanzaría los hijos dos veces: demasiados threads
      if (azar() < 0.7) {
        const hijo = [...sentencia(), ...(azar() < 0.3 ? sentencia() : [])];
        if (azar() < 0.15) hijo.splice(Math.floor(azar() * (hijo.length + 1)), 0, "Thread(1){", ...sentencia().map(s => "  " + s), "}");
        const bloque = ["Thread(" + (azar() < 0.15 ? 2 : 1) + "){", ...hijo.map(s => "  " + s), "}"];
        cuerpo.splice(Math.floor(azar() * (cuerpo.length + 1)), 0, ...bloque);
      }
    } else {
      if (azar() < 0.1) {
        cuerpo.unshift("repeat(2){");
        cuerpo.push("}");
      }
      // Un hijo, que el padre puede cortar al terminar
      if (azar() < 0.15) cuerpo.push("Thread(1){", ...sentencia().map(s => "  " + s), "}");
    }
    hilos.push(`Thread(1, 'T${h}'){\n` + cuerpo.map(s => "  " + s).join("\n") + "\n}");
  }

  const decl = [];
  if (usa.has("x")) decl.push("global Int x = 0");
  if (usa.has("y")) decl.push("global Int y = 0");
  if (usa.has("w")) decl.push(`global Semaphore w = new Semaphore(${elegir([0, 1])})`);
  if (usa.has("f")) decl.push(`global Semaphore f = new Semaphore(${elegir([0, 1])}, true)`);
  if (usa.has("c")) decl.push("global Channel c = new Channel()");
  if (usa.has("m")) {
    decl.unshift(`monitor M {
  local Int n = ${elegir([0, 1])}
  function inc() {
    n = n + 1
  }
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
  function todos() {
    n = n + 1
    notifyAll()
  }
  function ver() {
    print(n)
  }
  function sumarX() {
    n = n + x
  }
  function valor() {
    return n
  }
}`);
    decl.push("global M m = new M()");
  }
  return decl.join("\n") + "\n" + hilos.join("\n");
}
