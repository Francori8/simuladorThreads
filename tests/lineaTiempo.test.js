import { test } from "node:test";
import assert from "node:assert/strict";
import Simulador from "../simulador.js";
import { estadosPorPaso } from "../lineaTiempo.js";

// Códigos de estadosPorPaso: 0 nada (no existe o terminó), 1 listo, 2 corre,
// 3 bloqueado, 4 durmiendo
const correr = (codigo) => {
  const sim = new Simulador();
  sim.iniciar(codigo, { log() {} }, 10, 0);
  return sim.traza();
};
const fila = (filas, nombre) => filas.find(f => f.etiqueta.endsWith(nombre));

test("línea de tiempo: un thread bloqueado en un semáforo queda bloqueado hasta que lo despiertan", () => {
  // Con probabilidad 0: B corre primero y se bloquea; A corre, duerme, y libera
  const pasos = correr(`
    global Semaphore s = new Semaphore(0)
    Thread(1, 'B'){
      s.acquire()
      print('b')
    }
    Thread(1, 'A'){
      sleep(1)
      s.release()
    }
  `);
  const filas = estadosPorPaso(pasos);
  const b = fila(filas, "B").celdas, a = fila(filas, "A").celdas;
  const bloqueo = pasos.findIndex(p => p.operacion === "Bloqueado");
  const despierta = pasos.findIndex(p => p.operacion === "Despertado" && p.threadLabel.endsWith("B"));
  assert.ok(bloqueo >= 0 && despierta > bloqueo);
  assert.equal(b[bloqueo], 2); // el paso en que se bloquea lo corre él
  for (let i = bloqueo + 1; i <= despierta; i++) assert.equal(b[i], 3, `paso ${i}`);
  assert.equal(b[despierta + 1], 1); // después, listo (o corre)
  assert.ok(a.includes(4)); // A duerme
  // Después de su último paso, cada thread desaparece de la línea
  assert.equal(b.at(-1), pasos.at(-1).threadLabel.endsWith("B") ? 2 : 0);
});

test("línea de tiempo: un hijo cortado por su padre no corre en ese paso y desaparece", () => {
  const pasos = correr(`
    global Int x = 0
    Thread(1, 'Padre'){
      Thread(1, 'Hijo'){
        sleep(5)
        x = 1
      }
      sleep(1)
    }
  `);
  const filas = estadosPorPaso(pasos);
  const hijo = fila(filas, "Hijo").celdas;
  const corte = pasos.findIndex(p => p.operacion === "Terminado" && p.desarrollo.startsWith("padre"));
  assert.ok(corte >= 0);
  assert.equal(hijo[corte - 1], 4); // dormía
  assert.equal(hijo[corte], 4);     // el corte lo hace el padre: el hijo no corre
  assert.ok([...hijo.slice(corte + 1)].every(e => e === 0));
});
