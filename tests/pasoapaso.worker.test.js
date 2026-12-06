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
