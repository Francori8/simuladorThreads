import Memoria from "./memoria.js";
import EstadoGlobal from "./estadoGlobal.js";
import { parsear } from "./parser.js";
import { chocan, reiniciarIdsRecurso } from "./dependencias.js";

// Muestreo al azar dentro de explorar(): desde cuántos caminos, y cada cuántos
const MUESTREO_DESDE = 500;
const MUESTREO_CADA  = 10;

// Explorador: corre el mismo motor de ejecución que Simulador/pasoapaso, pero
// en vez de dejar que el scheduler elija al azar, fuerza una secuencia de
// elecciones (threadIdForzado) predeterminada. Es la base de la exploración
// exhaustiva (DPOR, ver explorar): cada ejecución se corre re-parseando el
// código desde cero y forzando el prefijo de elecciones que lleva a ella.
//
// Ver README.md, sección "Model checking — modo 'Verificar'" para el porqué
// de este enfoque (re-ejecución en vez de clonado de estado).
export default class Explorador {
  constructor(codigo, limiteRepeticiones = 10) {
    this.codigo = codigo;
    this.limiteRepeticiones = limiteRepeticiones;
  }

  // Corre una única ejecución forzando, en cada punto de decisión, el id de
  // thread indicado por `secuencia` (en orden). Si la secuencia se agota antes
  // de que termine el programa, sigue tomando el primer thread preparado
  // (determinista, mismo orden que el parseo) — salvo que `detenerEnBifurcacion`
  // esté activo, en cuyo caso corta ahí mismo apenas encuentra más de un
  // thread preparado sin secuencia forzada que lo resuelva (ver `explorar`).
  //
  // `secuencia` tiene un id por cada next() del generador, contando también los
  // pasos donde no había elección (un solo preparado): así cada posición cae
  // siempre en el mismo punto de la ejecución.
  //
  // Devuelve:
  //   - valoresFinales: resultado de mem.mostrarMemoria() al terminar (o al cortar)
  //   - salida: lo que quedó impreso en la consola, las líneas unidas con "\n"
  //   - deadlock: mensaje de error si la ejecución terminó en deadlock, si no null
  //   - bifurcacion: { secuencia, idsPreparados } del primer punto de decisión no
  //     resuelto por `secuencia` (null si la secuencia alcanzó para llegar al
  //     final). Su `secuencia` es la que lleva hasta ese punto: la recibida más
  //     los pasos sin elección que se dieron después — la base de las ramas hijas.
  ejecutarSecuencia(secuencia = [], { detenerEnBifurcacion = false } = {}) {
    const mem = new Memoria();
    const consolaVirtual = { lines: [], log(msg) { this.lines.push(msg); } };
    const threads = parsear(this.codigo, mem, consolaVirtual, this.limiteRepeticiones);
    const estadoGlobal = new EstadoGlobal(threads);
    estadoGlobal.usarReglasDeterministas(); // no sortear: siempre se fuerza o se toma el primero preparado

    const generador = estadoGlobal.resolverGen();
    let indice = 0;
    let deadlock = null;
    let bifurcacion = null;
    const pasosSinEleccion = [];

    try {
      let result = generador.next();
      while (!result.done) {
        if (indice < secuencia.length) {
          estadoGlobal.threadIdForzado = secuencia[indice];
          indice++;
        } else if (detenerEnBifurcacion) {
          const preparados = estadoGlobal.threadPreparados();
          if (preparados.length > 1) {
            bifurcacion = { secuencia: [...secuencia, ...pasosSinEleccion], idsPreparados: preparados.map(th => th.id) };
            break;
          }
          // Sin elección: corre el único preparado (o ninguno, null). Se anota
          // igual para que las ramas hijas no apliquen su elección antes de tiempo.
          pasosSinEleccion.push(preparados[0]?.id ?? null);
        }
        result = generador.next();
      }
    } catch (e) {
      if (e?.esSimulador && /Deadlock/.test(e.message)) {
        deadlock = e.message;
      } else {
        throw e;
      }
    }

    return {
      valoresFinales: mem.mostrarMemoria(),
      salida: consolaVirtual.lines.join("\n"),
      deadlock,
      bifurcacion,
      estadoGlobal,
      mem,
    };
  }

  // Corre una ejecución entera con las reglas deterministas: fuerza `prefijo`
  // (un id de thread por cada next() del generador) y después le pide a
  // `elegir(paso, habilitados, eventoAnterior)` qué thread corre; si devuelve
  // undefined, la ejecución se corta ahí. Devuelve un evento por paso
  // con quién corrió, qué recursos compartidos tocó (ver dependencias.js), qué
  // threads estaban habilitados antes, y a cuáles habilitó (despertó o creó) o
  // cortó (el padre que termina a sus hijos).
  #correr(prefijo, elegir) {
    reiniciarIdsRecurso(); // mismos objetos, mismos ids en todas las ejecuciones con el mismo principio
    const mem = new Memoria();
    const consolaVirtual = { lines: [], log(msg) { this.lines.push(msg); } };
    const threads = parsear(this.codigo, mem, consolaVirtual, this.limiteRepeticiones);
    const estadoGlobal = new EstadoGlobal(threads);
    estadoGlobal.usarReglasDeterministas();

    const generador = estadoGlobal.resolverGen();
    const eventos = [];
    let deadlock = null;
    let cortada = false;
    try {
      let result = generador.next();
      while (!result.done) {
        const paso = eventos.length;
        const habilitados = estadoGlobal.threadPreparados().map(th => th.id);
        const elegido = paso < prefijo.length ? prefijo[paso] : elegir(paso, habilitados, eventos[paso - 1]);
        if (elegido === undefined) {
          cortada = true;
          break;
        }
        const antes = estadoGlobal.threads.map(th => ({ hilo: th, pasos: th.pasosEjecutados, preparado: th.estaPreparado() }));
        estadoGlobal.threadIdForzado = elegido;
        result = generador.next();
        eventos.push(Explorador.#evento(estadoGlobal, antes, habilitados));
      }
    } catch (e) {
      if (e?.esSimulador && /Deadlock/.test(e.message)) {
        deadlock = e.message;
      } else {
        throw e;
      }
    }
    return { eventos, deadlock, cortada, valoresFinales: mem.mostrarMemoria(), salida: consolaVirtual.lines.join("\n") };
  }

  static #evento(estadoGlobal, antes, habilitados) {
    // En un turno corre un solo thread (o ninguno: el scheduler solo despierta a los que dormían)
    const corrio = antes.find(a => a.hilo.pasosEjecutados !== a.pasos)?.hilo ?? null;
    const otros = antes.filter(a => a.hilo !== corrio);
    const nuevos = estadoGlobal.threads.slice(antes.length);
    return {
      hilo: corrio?.id ?? null,
      accesos: corrio ? corrio.dependencias.delTurno() : [],
      habilitados,
      habilito: [
        ...otros.filter(a => !a.preparado && a.hilo.estaPreparado()).map(a => a.hilo.id),
        ...nuevos.filter(th => th.estaPreparado()).map(th => th.id),
      ],
      corto: otros.filter(a => a.preparado && !a.hilo.estaPreparado()).map(a => a.hilo.id),
    };
  }

  // Fisher-Yates — no muta el array de entrada.
  static #barajar(arr) {
    const copia = [...arr];
    for (let i = copia.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copia[i], copia[j]] = [copia[j], copia[i]];
    }
    return copia;
  }

  // Exploración con DPOR (dynamic partial order reduction, Flanagan y
  // Godefroid 2005) y sleep sets (Godefroid 1996). En vez de probar todos los
  // órdenes posibles, corre una ejecución completa, busca en ella los pares de
  // pasos en carrera —de threads distintos, que chocan (ver dependencias.js) y
  // que nada más ordena— y agenda probar el orden inverso de cada par desde el
  // estado anterior al primero. Repite hasta que no queda nada agendado. Los
  // pasos que no chocan dan el mismo resultado en cualquier orden, así que esto
  // alcanza para encontrar todos los deadlocks y todos los valores finales
  // posibles, corriendo una ejecución por cada orden distinto de los pasos que
  // sí chocan (no una por cada entrelazado). Los sleep sets evitan correr dos
  // veces el mismo orden por ramas distintas.
  //
  // `maxCaminos`: tope de ejecuciones a correr. `maxProfundidad`: tope de
  // pasos con más de un thread habilitado por ejecución, para no colgarse en
  // programas con loops largos. Al cortar por cualquiera de los dos,
  // `truncado` queda en true: el resultado deja de ser una garantía
  // exhaustiva y hay que comunicarlo así en la UI.
  //
  // `onProgreso(ejecucionesCorridas, maxCaminos)`: callback opcional, llamado
  // como mucho cada ~200ms (no por cada camino, para no saturar) — pensado
  // para que la UI muestre progreso en exploraciones largas.
  //
  // Devuelve { caminosExplorados, truncado, deadlocks, valoresPorVariable } donde:
  //   - caminosExplorados: ejecuciones que llegaron a un resultado (las que se
  //     abandonan por redundantes no cuentan)
  //   - deadlocks: [{ secuencia, mensaje }]; la secuencia tiene un id de thread
  //     por paso, para reproducirla en Paso a paso (pasoapaso.worker.js)
  //   - valoresPorVariable: { nombreVar: Map<valorString, cantidadDeCaminos> }
  //   - caminoPorValor: { nombreVar: Map<valorString, secuencia> }, un camino
  //     que termina con cada valor, también para reproducirlo en Paso a paso
  //   - salidasConsola: Map<salida, { cantidad, secuencia }>: lo que pudo quedar
  //     impreso en la consola (las líneas unidas con "\n"), con un camino para cada una
  explorar({ maxCaminos = 100000, maxProfundidad = 500, onProgreso = null } = {}) {
    const resultado = {
      caminosExplorados: 0,
      truncado: false,
      deadlocks: [],
      valoresPorVariable: {},
      caminoPorValor: {},
      salidasConsola: new Map(),
    };
    let corridas = 0;
    let ultimoAviso = Date.now();

    const avisarProgreso = () => {
      if (!onProgreso) return;
      const ahora = Date.now();
      if (ahora - ultimoAviso < 200) return;
      ultimoAviso = ahora;
      onProgreso(corridas, maxCaminos);
    };

    const registrar = (r) => {
      resultado.caminosExplorados++;
      if (r.cortada) {
        resultado.truncado = true;
      } else if (r.deadlock) {
        resultado.deadlocks.push({ secuencia: r.eventos.map(e => e.hilo), mensaje: r.deadlock });
      } else {
        for (const linea of r.valoresFinales) {
          const separador = linea.indexOf(": ");
          const nombre = linea.slice(0, separador);
          const valor = linea.slice(separador + 2);
          if (!resultado.valoresPorVariable[nombre]) {
            resultado.valoresPorVariable[nombre] = new Map();
            resultado.caminoPorValor[nombre] = new Map();
          }
          const mapa = resultado.valoresPorVariable[nombre];
          mapa.set(valor, (mapa.get(valor) ?? 0) + 1);
          // El primer camino que terminó con este valor, para mostrarlo en Paso a paso
          if (!resultado.caminoPorValor[nombre].has(valor)) {
            resultado.caminoPorValor[nombre].set(valor, r.eventos.map(e => e.hilo));
          }
        }
        const salida = resultado.salidasConsola.get(r.salida);
        if (salida) salida.cantidad++;
        else resultado.salidasConsola.set(r.salida, { cantidad: 1, secuencia: r.eventos.map(e => e.hilo) });
      }
    };

    // Un nodo por paso de la ejecución en curso (el estado antes de ese paso):
    // los threads habilitados ahí, cuál se eligió, cuáles hay que probar
    // (backtrack, lo llena el análisis de carreras), cuáles ya se probaron (con
    // lo que tocó su paso) y cuáles duermen (sleep set).
    const nodos = [];
    let prefijo = [];
    while (true) {
      if (corridas >= maxCaminos) {
        resultado.truncado = true;
        break;
      }
      corridas++;

      // Si la exploración no termina pronto (programa grande), DPOR recorre
      // primero las variantes del final de cada ejecución, que comparten casi
      // todo el prefijo, y puede agotar maxCaminos sin probar órdenes
      // distintos al principio — justo los que arman, por ejemplo, la espera
      // circular de Filósofos (medido: 0 deadlocks en 2.000 caminos, contra un
      // 7% de las ejecuciones al azar). Por eso, pasado un umbral, una de cada
      // MUESTREO_CADA ejecuciones es al azar de punta a punta. Son ejecuciones
      // reales: lo que encuentran es válido, aunque no forman parte de la
      // garantía exhaustiva (que de todos modos ya no se iba a cumplir).
      if (corridas > MUESTREO_DESDE && corridas % MUESTREO_CADA === 0) {
        let eleccionesAlAzar = 0;
        registrar(this.#correr([], (_, habilitados) => {
          if (habilitados.length > 1 && ++eleccionesAlAzar > maxProfundidad) return undefined;
          return habilitados.length > 0 ? habilitados[Math.floor(Math.random() * habilitados.length)] : null;
        }));
        avisarProgreso();
        continue;
      }

      let elecciones = nodos.slice(0, prefijo.length).filter(n => n.habilitados.length > 1).length;
      let redundante = false;
      const r = this.#correr(prefijo, (paso, habilitados, anterior) => {
        if (habilitados.length > 1 && ++elecciones > maxProfundidad) return undefined;
        const dormidos = paso === 0 ? new Map() : Explorador.#dormidosDespues(nodos[paso - 1], anterior);
        const despiertos = habilitados.filter(h => !dormidos.has(h));
        if (habilitados.length > 0 && despiertos.length === 0) {
          // Todos duermen: cualquier continuación ya se exploró por otra rama
          redundante = true;
          return undefined;
        }
        // Orden al azar del primer intento: no cambia qué se encuentra si la
        // exploración termina, pero reparte mejor la cobertura si se corta
        // por maxCaminos.
        const elegido = despiertos.length > 0 ? Explorador.#barajar(despiertos)[0] : null;
        nodos[paso] = { habilitados, elegido, dormidos, backtrack: new Set([elegido]), probados: new Map([[elegido, null]]) };
        return elegido;
      });
      if (!redundante) registrar(r);
      avisarProgreso();

      // Lo que tocó cada paso: lo usan los sleep sets de las ramas hermanas
      r.eventos.forEach((e, paso) => nodos[paso].probados.set(nodos[paso].elegido, e.accesos));
      Explorador.#agendarCarreras(r.eventos, nodos);

      // La próxima ejecución sale del nodo más profundo con algo agendado sin probar
      let k = nodos.length - 1;
      let siguiente;
      while (k >= 0 && (siguiente = Explorador.#pendiente(nodos[k])) === undefined) k--;
      if (k < 0) break;
      nodos[k].probados.set(siguiente, null);
      nodos[k].elegido = siguiente;
      nodos.length = k + 1;
      prefijo = nodos.map(n => n.elegido);
    }
    return resultado;
  }

  static #pendiente(nodo) {
    for (const hilo of nodo.backtrack) {
      if (!nodo.probados.has(hilo) && !nodo.dormidos.has(hilo)) return hilo;
    }
    return undefined;
  }

  // Sleep set del estado siguiente a `nodo`, después de su evento: los threads
  // que ya dormían en `nodo` más los hermanos ya explorados desde ahí —lo que
  // pueda pasar a partir de ellos ya se vio por esas ramas—, salvo los que
  // chocan con lo que se ejecutó: su próximo paso puede dar otra cosa, así que
  // se despiertan.
  static #dormidosDespues(nodo, evento) {
    const dormidos = new Map();
    const hermanos = [...nodo.probados].filter(([hilo]) => hilo !== nodo.elegido);
    for (const [hilo, accesos] of [...nodo.dormidos, ...hermanos]) {
      if (hilo === evento.hilo) continue;
      if (accesos.some(a => evento.accesos.some(b => chocan(a, b)))) continue;
      dormidos.set(hilo, accesos);
    }
    return dormidos;
  }

  // Análisis de carreras sobre una ejecución. La relación "pasa antes"
  // (happens-before) se lleva con relojes vectoriales: un paso pasa antes que
  // otro si es anterior y del mismo thread, si es anterior y chocan, si
  // habilitó al thread del otro (lo despertó o lo creó), o por transitividad.
  // Dos pasos están en carrera si son de threads distintos, chocan, y el
  // primero pasa antes que el segundo solo de forma directa: ningún otro paso
  // en el medio los ordena, y el primero no fue el que habilitó al segundo.
  static #agendarCarreras(eventos, nodos) {
    const relojes = [];                  // por paso: hilo -> último paso de ese hilo que pasa antes (o es) éste
    const ultimoDelHilo = [];            // hilo -> su último paso
    const habilitadoPor = new Map();     // hilo -> paso que lo habilitó después de su último paso
    const accesosPorRecurso = new Map(); // base -> Map(hilo -> sus últimos accesos, ver registrarAcceso)

    eventos.forEach((e, j) => {
      if (e.hilo === null) {
        // El scheduler despertando a los que dormían: pasa después de todo lo anterior
        relojes[j] = unirRelojes(ultimoDelHilo.filter(i => i !== undefined).map(i => relojes[i]));
      } else {
        const habilitador = habilitadoPor.get(e.hilo);
        // El último paso de cada otro thread que choca con éste
        const choques = new Map();
        for (const acceso of e.accesos) {
          for (const [hilo, registro] of accesosPorRecurso.get(acceso.base) ?? []) {
            if (hilo === e.hilo) continue;
            const i = ultimoChoque(registro, acceso);
            if (i > (choques.get(hilo) ?? -1)) choques.set(hilo, i);
          }
        }
        const fuentes = [ultimoDelHilo[e.hilo], habilitador, ...choques.values()].filter(i => i !== undefined);
        relojes[j] = unirRelojes(fuentes.map(i => relojes[i]));
        relojes[j][e.hilo] = j;

        for (const [hilo, i] of choques) {
          if (i === habilitador) continue; // este paso solo fue posible porque i habilitó a su thread
          const ordenadosPorOtroLado = fuentes.some(f => f !== i && (relojes[f][hilo] ?? -1) >= i);
          if (!ordenadosPorOtroLado) Explorador.#agendarInverso(nodos[i], e.hilo, i, relojes[j]);
        }

        for (const acceso of e.accesos) registrarAcceso(accesosPorRecurso, acceso, e.hilo, j);
        ultimoDelHilo[e.hilo] = j;
        habilitadoPor.delete(e.hilo);
      }
      for (const hilo of e.habilito) habilitadoPor.set(hilo, j);
      // Cortar a un thread habilitado choca con el paso que ya no va a dar: probar dárselo antes
      for (const hilo of e.corto) nodos[j].backtrack.add(hilo);
    });
  }

  // En el estado anterior al paso i, agenda lo necesario para que `hilo` (el
  // del paso en carrera con i) corra antes que i.
  static #agendarInverso(nodo, hilo, i, relojDelOtro) {
    if (nodo.habilitados.includes(hilo)) {
      nodo.backtrack.add(hilo);
      return;
    }
    // Ahí no estaba habilitado: alcanza con un thread que, después de i,
    // corra algo que pase antes del paso en carrera (lleva a habilitarlo).
    // Si no hay ninguno, se prueban todos.
    const llevan = nodo.habilitados.filter(h => (relojDelOtro[h] ?? -1) > i);
    if (llevan.length === 0) {
      nodo.habilitados.forEach(h => nodo.backtrack.add(h));
    } else if (!llevan.some(h => nodo.backtrack.has(h))) {
      nodo.backtrack.add(llevan[0]);
    }
  }
}

// Unión de relojes vectoriales: para cada hilo, el paso más reciente.
function unirRelojes(relojes) {
  const union = [];
  for (const reloj of relojes) {
    reloj.forEach((paso, hilo) => {
      if (!(union[hilo] >= paso)) union[hilo] = paso;
    });
  }
  return union;
}

// Últimos accesos de un hilo a un recurso, separados en lecturas y escrituras
// y por parte (sub), para encontrar rápido el último que choca con otro.
function registrarAcceso(accesosPorRecurso, acceso, hilo, paso) {
  let porHilo = accesosPorRecurso.get(acceso.base);
  if (!porHilo) accesosPorRecurso.set(acceso.base, porHilo = new Map());
  let registro = porHilo.get(hilo);
  if (!registro) porHilo.set(hilo, registro = { escrituras: ultimosAccesos(), lecturas: ultimosAccesos() });
  const ultimos = acceso.escritura ? registro.escrituras : registro.lecturas;
  if (acceso.sub === undefined) {
    ultimos.entero = paso;
  } else {
    ultimos.porSub.set(acceso.sub, paso);
    ultimos.algunaSub = paso;
  }
}

function ultimosAccesos() {
  return { entero: -1, algunaSub: -1, porSub: new Map() };
}

// Último paso de `registro` que choca con `acceso`, o -1. Chocan si tocan la
// misma parte del recurso (o alguno lo toca entero) y al menos uno escribe.
function ultimoChoque(registro, acceso) {
  const conQuienChoca = acceso.escritura ? [registro.escrituras, registro.lecturas] : [registro.escrituras];
  let ultimo = -1;
  for (const ultimos of conQuienChoca) {
    const deLaParte = acceso.sub === undefined ? ultimos.algunaSub : (ultimos.porSub.get(acceso.sub) ?? -1);
    ultimo = Math.max(ultimo, ultimos.entero, deLaParte);
  }
  return ultimo;
}
