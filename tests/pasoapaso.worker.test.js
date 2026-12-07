import { test } from "node:test";
import assert from "node:assert/strict";
import Explorador from "../explorador.js";

// pasoapaso.worker.js se comunica por self.onmessage / self.postMessage: acá
// se lo corre en Node con un `self` mínimo que junta los mensajes que manda.
const mensajes = [];
globalThis.self = { postMessage: (mensaje) => mensajes.push(mensaje) };
await import("../pasoapaso.worker.js");
const enviar = (data) => self.onmessage({ data });

const CRUZADO = `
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

// Avanza de a un paso, como el botón "Siguiente", hasta que la ejecución termina.
function avanzarHastaElFinal() {
  for (let i = 0; i < 1000; i++) {
    if (mensajes.some(m => m.tipo === "error" || m.tipo === "fin")) return;
    enviar({ cmd: "siguiente" });
  }
  throw new Error("la ejecución no terminó en 1000 pasos");
}

test("Paso a paso reproduce hasta el deadlock cada camino encontrado por Verificar", () => {
  const { deadlocks } = new Explorador(CRUZADO).explorar();
  assert.ok(deadlocks.length > 0);

  for (const { secuencia, mensaje } of deadlocks) {
    mensajes.length = 0;
    // Probabilidad alta a propósito: al reproducir, el scheduler no sortea
    enviar({ cmd: "iniciar", codigo: CRUZADO, limiteRepeticiones: 10, probabilidad: 0.5, secuencia });
    enviar({ cmd: "pausa" }); // pausar tampoco debe volver a sortear
    avanzarHastaElFinal();

    const error = mensajes.find(m => m.tipo === "error");
    assert.ok(error, "debería terminar en deadlock");
    assert.equal(error.error.message, mensaje);

    // Al terminar con error no se vuelve a mandar el último paso ya mostrado
    const numerosDePaso = mensajes.filter(m => m.tipo === "paso" && m.paso).map(m => m.numeroPaso);
    assert.deepEqual(numerosDePaso, numerosDePaso.map((_, i) => i + 1), "cada paso se muestra una sola vez");
  }
});

// Lo que la UI tendría en pantalla: la traza mostrada y el último estado de
// variables y consola
function pantalla() {
  const conEstado = mensajes.filter(m => m.variables);
  return {
    pasos: mensajes.filter(m => m.tipo === "paso" && m.paso).map(m => m.paso),
    variables: conEstado.at(-1)?.variables,
    consola: conEstado.at(-1)?.consolaLines ?? [],
  };
}

test("Anterior vuelve exactamente al paso anterior y se puede seguir desde ahí", () => {
  const codigo = `
    global Int n = 0
    Thread(3){
      n = n + 1
      print(n)
    }
  `;
  mensajes.length = 0;
  enviar({ cmd: "iniciar", codigo, limiteRepeticiones: 10, probabilidad: 0.5 });
  // Lo que se ve después de cada "Siguiente" que mostró algo
  const despuesDe = [];
  while (despuesDe.length < 8) {
    const antes = pantalla().pasos.length;
    enviar({ cmd: "siguiente" });
    if (pantalla().pasos.length > antes) despuesDe.push(pantalla());
  }

  for (const esperado of [despuesDe[6], despuesDe[5]]) {
    mensajes.length = 0;
    enviar({ cmd: "atras" });
    const retroceso = mensajes.find(m => m.tipo === "retroceso");
    assert.ok(retroceso, "debería responder con el estado al que volvió");
    assert.deepEqual(retroceso.pasos, esperado.pasos);
    assert.deepEqual(retroceso.variables, esperado.variables);
    assert.deepEqual(retroceso.consolaLines.map(String), esperado.consola.map(String));
    assert.equal(retroceso.numeroPaso, esperado.pasos.length);
  }

  mensajes.length = 0;
  avanzarHastaElFinal();
  assert.ok(mensajes.some(m => m.tipo === "fin"), "después de volver se puede seguir hasta el final");
});

test("Anterior después de un deadlock reproducido vuelve al paso previo, y avanzar llega al mismo deadlock", () => {
  const { deadlocks } = new Explorador(CRUZADO).explorar();
  const { secuencia, mensaje } = deadlocks[0];
  mensajes.length = 0;
  enviar({ cmd: "iniciar", codigo: CRUZADO, limiteRepeticiones: 10, probabilidad: 0.5, secuencia });
  avanzarHastaElFinal();
  const pasosHastaDeadlock = pantalla().pasos;

  mensajes.length = 0;
  enviar({ cmd: "atras" });
  const retroceso = mensajes.find(m => m.tipo === "retroceso");
  assert.ok(retroceso.pasos.length < pasosHastaDeadlock.length);
  assert.deepEqual(retroceso.pasos, pasosHastaDeadlock.slice(0, retroceso.pasos.length));

  mensajes.length = 0;
  avanzarHastaElFinal();
  assert.equal(mensajes.find(m => m.tipo === "error")?.error.message, mensaje);
});

test("Anterior sin pasos dados no hace nada", () => {
  mensajes.length = 0;
  enviar({ cmd: "iniciar", codigo: CRUZADO, limiteRepeticiones: 10, probabilidad: 0.5 });
  mensajes.length = 0;
  enviar({ cmd: "atras" });
  assert.deepEqual(mensajes, []);
});

test("Paso a paso reproduce el camino que lleva a cada valor final encontrado por Verificar", () => {
  const RACE = `
    global Int n = 0
    Thread(2){
      n = n + 1
    }
  `;
  const { caminoPorValor } = new Explorador(RACE).explorar();
  for (const [valor, secuencia] of caminoPorValor.n) {
    mensajes.length = 0;
    enviar({ cmd: "iniciar", codigo: RACE, limiteRepeticiones: 10, probabilidad: 0.5, secuencia });
    avanzarHastaElFinal();
    assert.ok(mensajes.some(m => m.tipo === "fin"), "debería terminar normalmente");
    const ultimasVariables = mensajes.filter(m => m.variables).at(-1).variables;
    assert.deepEqual(ultimasVariables, [`n: ${valor}`]);
  }
});

test("Paso a paso reproduce el camino que deja cada salida de consola encontrada por Verificar", () => {
  const INTERLEAVING = `
    Thread(2){
      print('rojo')
    }
    Thread(1){
      print('azul')
    }
  `;
  const { salidasConsola } = new Explorador(INTERLEAVING).explorar();
  assert.equal(salidasConsola.size, 3);
  for (const [salida, { secuencia }] of salidasConsola) {
    mensajes.length = 0;
    enviar({ cmd: "iniciar", codigo: INTERLEAVING, limiteRepeticiones: 10, probabilidad: 0.5, secuencia });
    avanzarHastaElFinal();
    assert.ok(mensajes.some(m => m.tipo === "fin"), "debería terminar normalmente");
    const consola = mensajes.filter(m => m.consolaLines).at(-1).consolaLines;
    assert.equal(consola.join("\n"), salida);
  }
});

test("Paso a paso: imprimir un monitor con su lock tomado no rompe los mensajes a la UI", () => {
  // La consola guardaba el objeto, y con el lock tomado llegaba hasta el
  // thread y sus funciones: postMessage tiraba DataCloneError en el navegador.
  // Acá se comprueba con structuredClone, que es lo que hace postMessage.
  mensajes.length = 0;
  enviar({ cmd: "iniciar", codigo: `
    monitor M {
      local Int n = 0
      function f() {
        n = n + 1
        print(this)
        n = n + 1
      }
    }
    global M m = new M()
    Thread(1){
      m.f()
    }
  `, limiteRepeticiones: 10, probabilidad: 0 });
  avanzarHastaElFinal();
  for (const m of mensajes) assert.doesNotThrow(() => structuredClone(m));
  assert.deepEqual(pantalla().consola, ["M(n: 1)"]);
});
