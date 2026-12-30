import Memoria from "./memoria.js";
import EstadoGlobal from "./estadoGlobal.js";
import { parsear } from "./parser.js";
import { chocan, reiniciarIdsRecurso } from "./dependencias.js";
import { huella } from "./huella.js";
import { Escritura, EscrituraIndexada, LanzarThreads } from "./instrucciones.js";

// Muestreo al azar dentro de explorar(): desde cuántos caminos, y cada cuántos
const MUESTREO_DESDE = 50000;
const MUESTREO_CADA  = 10;

// Estados guardados en la caché de explorar(), como mucho: pasado eso no se
// guardan más (solo se pierde poda, nunca un resultado). Pone un techo a la
// memoria en programas que no terminan; Lectores-Escritores usa unos 80.000.
const MAX_EXPLORADOS = 300000;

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

  // Corre una ejecución entera con las reglas deterministas. La ejecución
  // avanza de a pasos (ver #sigueSolo): en cada uno corre un thread, que
  // puede dar varios micro-pasos seguidos. Fuerza `prefijo` (un id de thread
  // por paso) y después le pide a `elegir(paso, habilitados, eventoAnterior,
  // sinEleccion, huellaActual)` qué thread corre; si devuelve undefined, la
  // ejecución se corta ahí. `sinEleccion` es lo que corre si no hay ningún
  // habilitado: un thread que solo va a esperar (ver #clasificar), o null (el
  // scheduler solo despierta a los que dormían). `huellaActual()` da la
  // huella del estado (ver huella.js). `conocidos`: los eventos de los primeros
  // pasos, si ya se conocen de una ejecución anterior con el mismo principio
  // (ver explorar): esos pasos se repiten sin volver a anotar nada, que es lo caro.
  // `noProtegidos`: memorias de monitores que alguien lee sin su lock (ver #sigueSolo).
  // `inmutables`: globales que nadie escribe (ver #globalesInmutables).
  // Devuelve un evento por paso con quién corrió, cuántos micro-pasos dio,
  // qué recursos compartidos tocó (ver dependencias.js), qué threads estaban
  // habilitados antes, a cuáles habilitó (despertó, creó o les liberó lo que
  // esperaban) o cortó (el padre que termina a sus hijos), y qué esperaba cada
  // thread que quedó esperando un recurso ocupado.
  #correr(prefijo, elegir, { conocidos = [], noProtegidos = new Set(), inmutables = new Set() } = {}) {
    reiniciarIdsRecurso(); // mismos objetos, mismos ids en todas las ejecuciones con el mismo principio
    const mem = new Memoria();
    const consolaVirtual = { lines: [], log(msg) { this.lines.push(msg); } };
    const threads = parsear(this.codigo, mem, consolaVirtual, this.limiteRepeticiones);
    const estadoGlobal = new EstadoGlobal(threads);
    estadoGlobal.usarReglasDeterministas();
    const huellaActual = () => huella(estadoGlobal.threads, mem, consolaVirtual.lines, estadoGlobal.finalizacion === "limite");

    const generador = estadoGlobal.resolverGen();
    const eventos = [];
    let deadlock = null;
    let cortada = false;
    try {
      let result = generador.next();
      let estado = null;
      while (!result.done) {
        const paso = eventos.length;
        const conocido = conocidos[paso];
        if (conocido) {
          for (let i = 0; i < conocido.pasos; i++) {
            estadoGlobal.threadIdForzado = conocido.hilo;
            result = generador.next();
          }
          eventos.push(conocido);
          estado = null;
          continue;
        }
        estado ??= Explorador.#clasificar(estadoGlobal);
        const { habilitados, esperan } = estado;
        const sinEleccion = esperan.keys().next().value ?? null;
        const elegido = paso < prefijo.length ? prefijo[paso] : elegir(paso, habilitados, eventos[paso - 1], sinEleccion, huellaActual);
        if (elegido === undefined) {
          cortada = true;
          break;
        }
        const evento = { hilo: null, pasos: 0, accesos: [], habilitados, habilito: [], corto: [], esperan };
        let micro;
        do {
          const antes = estado;
          const pasosAntes = estadoGlobal.threads.map(th => th.pasosEjecutados);
          estadoGlobal.threadIdForzado = elegido;
          result = generador.next();
          estado = Explorador.#clasificar(estadoGlobal);
          micro = Explorador.#microPaso(estadoGlobal, pasosAntes, antes, estado, inmutables);
          evento.hilo = micro.hilo;
          evento.pasos++;
          evento.accesos.push(...micro.accesos);
          evento.habilito.push(...micro.habilito);
          evento.corto.push(...micro.corto);
        } while (!result.done && Explorador.#sigueSolo(estadoGlobal, micro, estado, noProtegidos));
        evento.esperan = estado.esperan;
        // Los que habilitó el paso entero: no estaban habilitados al empezar y
        // lo están al terminar. Un paso agrupado puede deshabilitar a otro a
        // mitad de camino y volver a habilitarlo (toma el lock que el otro
        // espera en la puerta, y lo suelta): visto de afuera no lo habilitó, y
        // anotarlo como su habilitador agregaba un happens-before falso que
        // ocultaba la carrera entre los dos.
        evento.habilito = [...new Set(evento.habilito)].filter(h => !habilitados.includes(h) && estado.habilitados.includes(h));
        // Un paso que termina con el thread en la puerta (lo que sigue es tomar
        // un recurso ocupado, ver #clasificar) es más corto que el que daría
        // ese mismo thread con el recurso libre, donde sigue de largo. Para
        // DPOR el próximo paso de un thread tiene que ser uno solo, así que se
        // le anota también el acceso de tomarlo: si no, el acercamiento sin
        // accesos parecía conmutar con todo (en un sleep set no se despertaba,
        // y se lo elegía para adelantar algo que con el recurso libre no
        // hace).
        if (evento.hilo !== null && estado.esperan.has(evento.hilo)) evento.accesos.push(estado.esperan.get(evento.hilo));
        if (evento.hilo !== null) evento.accesos = Explorador.#seccionesCompletas(evento.accesos, estadoGlobal.threads[evento.hilo]);
        eventos.push(evento);
      }
    } catch (e) {
      if (e?.esSimulador && /Deadlock/.test(e.message)) {
        deadlock = e.message;
      } else {
        throw e;
      }
    }
    // cicloCortado: algún ciclo llegó al límite de vueltas y se cortó (ver explorar)
    return { eventos, deadlock, cortada, cicloCortado: estadoGlobal.finalizacion === "limite", valoresFinales: mem.mostrarMemoria(), salida: consolaVirtual.lines.join("\n") };
  }

  // Los threads preparados se separan en habilitados y los que esperan: un
  // thread cuyo próximo paso solo lo dejaría esperando un recurso ocupado (el
  // permiso de un semáforo débil, el lock de un monitor) no cambia nada que
  // vean los demás. Que espere y lo despierten, o que llegue después y lo
  // encuentre libre, termina igual; así que para DPOR un thread así está
  // deshabilitado, como en el modelo clásico de locks, y corre (se bloquea)
  // recién cuando no queda ningún habilitado. Si no, cada espera sería un
  // orden más de pasos que chocan (multiplicaba los caminos en Split mutex y
  // Lectores-Escritores). `esperan`: id -> el acceso que haría al tomar el
  // recurso, para buscar carreras con quien se lo ocupó (ver #agendarCarreras).
  //
  // No vale para un hijo que su padre todavía puede cortar. Que muera
  // esperando o sin haber llegado da lo mismo (sale de la cola, ver
  // EstadoGlobal.terminarHilosHijos), pero el final del padre está en carrera
  // con que el hijo tome el recurso cuando se libere, y para probar ese orden
  // DPOR tiene que poder elegir al hijo (ver `corto` en #agendarCarreras):
  // elegir a uno que solo se anota para esperar es un paso sin accesos, que
  // en un sleep set no se despierta nunca, y se perdía, por ejemplo, el
  // deadlock de un hijo que muere con el lock tomado.
  static #clasificar(estadoGlobal) {
    const habilitados = [];
    const esperan = new Map();
    for (const th of estadoGlobal.threadPreparados()) {
      const acceso = Explorador.#cortable(th) ? null : th.proximaInstruccion?.recursoEsperado?.(th);
      if (acceso) esperan.set(th.id, acceso);
      else habilitados.push(th.id);
    }
    return { habilitados, esperan };
  }

  // Un hijo cuyo padre todavía no terminó (cuando termine, lo corta)
  static #cortable(hilo) {
    const vivo = (th) => th.estaPreparado() || th.estaBloqueado() || th.estaDurmiendo();
    return Boolean(hilo.padre) && vivo(hilo) && vivo(hilo.padre);
  }

  static #microPaso(estadoGlobal, pasosAntes, antes, despues, inmutables) {
    // En un turno corre un solo thread (o ninguno: el scheduler solo despierta a los que dormían)
    const corrio = estadoGlobal.threads.find((th, i) => th.pasosEjecutados !== pasosAntes[i]) ?? null;
    const id = corrio?.id ?? null;
    // Un thread que solo se anotó para esperar: para DPOR no es un paso (ver #clasificar)
    const soloEspero = antes.esperan.has(id);
    // Los que estaban preparados y ya no: los cortó su padre al terminar
    const corto = [];
    for (const h of [...antes.habilitados, ...antes.esperan.keys()]) {
      if (h !== id && !estadoGlobal.threads[h].estaPreparado()) corto.push(h);
    }
    return {
      hilo: id,
      soloEspero,
      // Leer una global que nadie escribe no choca con nada
      accesos: corrio && !soloEspero ? corrio.dependencias.delTurno().filter(a => a.escritura || !inmutables.has(a.base)) : [],
      habilito: despues.habilitados.filter(h => h !== id && !antes.habilitados.includes(h)),
      corto,
    };
  }

  // Un paso que toma el lock de un monitor y lo vuelve a soltar (una sección
  // crítica entera, ver #sigueSolo) empieza y termina con el lock libre: otro
  // paso así sobre el mismo monitor da el mismo resultado antes o después, si
  // no chocan en los atributos o las variables de condición. Así que sus
  // accesos al monitor mismo (el lock, la cola) cuentan como una lectura del
  // monitor entero: no chocan entre sí, pero sí con todo lo que lo escribe —
  // quien lo toma y lo retiene entre pasos (eso deshabilita a los demás) y lo
  // que haría quien lo espera. Sin esto, cada par de llamadas al monitor es un
  // orden más para explorar aunque no compartan nada.
  static #seccionesCompletas(accesos, hilo) {
    const tomados = new Set(hilo.monitoresTomados().map(m => m.idRecurso));
    const completas = new Set(accesos.filter(a => a.sub === "lock" && a.escritura && !tomados.has(a.base)).map(a => a.base));
    if (completas.size === 0) return accesos;
    return [
      ...accesos.filter(a => !completas.has(a.base)),
      ...[...completas].map(base => ({ base, sub: undefined, escritura: false })),
    ];
  }

  // Si el thread que acaba de dar `micro` sigue corriendo en el mismo paso,
  // sin que haga falta probar a otro en el medio: cuando lo que hizo no lo
  // puede ver ningún otro thread. Así los puntos de elección quedan solo
  // donde el orden puede importar, y los estados a los que se llega por
  // caminos distintos se parecen más (ver la caché en explorar).
  //  - Un micro-paso sin accesos compartidos (variables locales, cuentas,
  //    llamadas) no choca con nada: da igual cuándo pase. En un hilo hijo,
  //    cada paso lee su propia vida (ver Hilo.ejecutarPaso), pero si no toca
  //    nada más da igual que el padre lo corte antes o después de él.
  //  - Los accesos a lo que protege un lock que el thread tiene (atributos y
  //    variables de condición de un monitor en cuyo método está) tampoco:
  //    nadie más puede tocarlos hasta que lo suelte. Es la reducción de
  //    Lipton: toda la sección crítica puede correr de una vez. El paso
  //    termina cuando lo suelta o hace algo no protegido (un print, una
  //    global). Un hilo hijo no agrupa su sección: la lectura de su vida no
  //    la protege ningún lock, y así el padre puede terminar a mitad de la
  //    sección (el hijo muere con el lock tomado y los atributos a medio
  //    cambiar). Tampoco se agrupan los atributos de un monitor que alguien
  //    lee sin su lock (al pasarlo a texto, `noProtegidos`): ese puede ver la
  //    sección a medias.
  // Y nunca sigue si habilitó o cortó a otro thread, o si ya no está
  // habilitado. Ni antes de tomar un segundo lock: entre tener uno y pedir
  // otro tiene que poder correr otro thread, o se pierde la espera circular
  // de dos monitores tomados en orden cruzado.
  static #sigueSolo(estadoGlobal, micro, estado, noProtegidos) {
    if (micro.hilo === null || micro.soloEspero || micro.habilito.length > 0 || micro.corto.length > 0) return false;
    if (!estado.habilitados.includes(micro.hilo)) return false;
    const hilo = estadoGlobal.threads[micro.hilo];
    const proximoLock = hilo.proximaInstruccion?.monitorQueToma?.(hilo);
    if (proximoLock && proximoLock.lock !== hilo && hilo.monitoresTomados().length > 0) return false;
    if (micro.accesos.every(a => a.base === hilo.idRecurso && !a.escritura)) return true;
    const protegidos = new Set(hilo.monitoresTomados().flatMap(m => m.recursosProtegidos()));
    return micro.accesos.every(a => protegidos.has(a.base) && !noProtegidos.has(a.base));
  }

  // Globales que ninguna instrucción del programa puede escribir: valen siempre
  // lo mismo, así que leerlas no choca con nada (ej. el monitor `db` de
  // Lectores-Escritores, que todos leen antes de cada llamada: sin esto cada
  // lectura era un punto de elección más). Una global solo cambia por una
  // asignación (`x = …`, `l[i] = …`; un `local x` declara otra variable, ver
  // Hilo.declararLocal); se buscan en todas las instrucciones —threads,
  // funciones, métodos, constructores e hilos hijos, que se parsean al
  // lanzarlos—, y alcanza con que el nombre coincida, aunque sea otra variable.
  #globalesInmutables() {
    const mem = new Memoria();
    const threads = parsear(this.codigo, mem, { log() {} }, this.limiteRepeticiones);
    const asignadas = new Set();
    const vistos = new Set();
    const recorrer = (v) => {
      if (v === null || typeof v !== "object" || vistos.has(v)) return;
      vistos.add(v);
      if (v instanceof Escritura || v instanceof EscrituraIndexada) asignadas.add(v.nombre);
      if (v instanceof LanzarThreads) v.threadDefs.forEach(def => recorrer(def.instruccionesFn()));
      for (const x of Array.isArray(v) ? v : Object.values(v)) recorrer(x);
    };
    recorrer(threads);
    return new Set(mem.contenido.map(v => v.nombre).filter(nombre => !asignadas.has(nombre)));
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
  // Con caché de estados: órdenes distintos de pasos que chocan pueden llegar
  // al mismo estado (dos lectores que entran a un monitor en un orden u otro
  // dejan nLectores en 2 igual), y desde ahí todo lo que sigue es lo mismo.
  // Cada estado con más de un thread habilitado se identifica por su huella
  // (huella.js); cuando una ejecución llega a uno que ya se terminó de
  // explorar, se corta ahí. Combinar caché con DPOR tiene una trampa conocida
  // (Yang, Chen, Gopalakrishnan y Kirby, SPIN 2008): las carreras entre los
  // pasos de antes del estado y los que siguen después también agendan
  // ramas, y al cortar no se ven. Por eso cada estado guarda un resumen de
  // los pasos que pasaron debajo (ver #resumir) y al cortar se buscan las
  // carreras contra ese resumen. Y con los sleep sets (Godefroid): solo se
  // corta si los threads que dormían cuando se exploró el estado duermen
  // también ahora; si no, lo que no se probó entonces falta.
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
  //   - caminosExplorados: ejecuciones que llegaron hasta el final (las que se
  //     cortan por redundantes, o en un estado ya explorado, no cuentan)
  //   - deadlocks: [{ secuencia, mensaje }]; la secuencia tiene un id de thread
  //     por paso, para reproducirla en Paso a paso (pasoapaso.worker.js)
  //   - valoresPorVariable: { nombreVar: Map<valorString, cantidadDeCaminos> }
  //   - caminoPorValor: { nombreVar: Map<valorString, secuencia> }, un camino
  //     que termina con cada valor, también para reproducirlo en Paso a paso
  //   - salidasConsola: Map<salida, { cantidad, secuencia, cicloCortado }>: lo
  //     que pudo quedar impreso en la consola (las líneas unidas con "\n"), con
  //     un camino para cada una
  //   - caminosConCicloCortado y valoresConCicloCortado: { nombreVar:
  //     Set<valorString> }. Cuando un ciclo llega al límite de vueltas se corta
  //     y el thread sigue con lo de después, como en Ejecutar: lo que pasa
  //     desde ahí no es lo que haría el programa sin el límite (en una espera
  //     activa, como en Peterson, entra a la sección crítica sin permiso). Los
  //     deadlocks y salidas que solo aparecen en caminos así llevan
  //     `cicloCortado`, y los valores van en valoresConCicloCortado. Para
  //     reproducir, se prefiere un camino sin ciclo cortado.
  explorar({ maxCaminos = 100000, maxProfundidad = 500, onProgreso = null } = {}) {
    const resultado = {
      caminosExplorados: 0,
      truncado: false,
      deadlocks: [],
      valoresPorVariable: {},
      caminoPorValor: {},
      salidasConsola: new Map(),
      caminosConCicloCortado: 0,
      valoresConCicloCortado: {},
    };
    const valoresSinCorte = {}; // nombreVar -> valores vistos en algún camino sin ciclo cortado
    const caminoConCorte = new Set(); // "nombre\0valor" cuyo camino guardado cortó un ciclo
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
      if (r.cicloCortado && !r.cortada) resultado.caminosConCicloCortado++;
      // Un id de thread por micro-paso, como lo reproduce ejecutarSecuencia
      const secuencia = () => r.eventos.flatMap(e => Array(e.pasos).fill(e.hilo));
      if (r.cortada) {
        resultado.truncado = true;
      } else if (r.deadlock) {
        resultado.deadlocks.push({ secuencia: secuencia(), mensaje: r.deadlock, cicloCortado: r.cicloCortado });
      } else {
        for (const linea of r.valoresFinales) {
          const separador = linea.indexOf(": ");
          const nombre = linea.slice(0, separador);
          const valor = linea.slice(separador + 2);
          if (!resultado.valoresPorVariable[nombre]) {
            resultado.valoresPorVariable[nombre] = new Map();
            resultado.caminoPorValor[nombre] = new Map();
            valoresSinCorte[nombre] = new Set();
          }
          const mapa = resultado.valoresPorVariable[nombre];
          mapa.set(valor, (mapa.get(valor) ?? 0) + 1);
          if (!r.cicloCortado) valoresSinCorte[nombre].add(valor);
          // Un camino que terminó con este valor, para mostrarlo en Paso a paso:
          // el primero, o el primero sin ciclo cortado si aparece después
          const clave = `${nombre}\0${valor}`;
          if (!resultado.caminoPorValor[nombre].has(valor) || (caminoConCorte.has(clave) && !r.cicloCortado)) {
            resultado.caminoPorValor[nombre].set(valor, secuencia());
            if (r.cicloCortado) caminoConCorte.add(clave);
            else caminoConCorte.delete(clave);
          }
        }
        const salida = resultado.salidasConsola.get(r.salida);
        if (!salida) {
          resultado.salidasConsola.set(r.salida, { cantidad: 1, secuencia: secuencia(), cicloCortado: r.cicloCortado });
        } else {
          salida.cantidad++;
          if (salida.cicloCortado && !r.cicloCortado) Object.assign(salida, { secuencia: secuencia(), cicloCortado: false });
        }
      }
    };

    // Un nodo por paso de la ejecución en curso (el estado antes de ese paso):
    // los threads habilitados ahí, cuál se eligió, cuáles hay que probar
    // (backtrack, lo llena el análisis de carreras), cuáles ya se probaron (con
    // lo que tocó su paso) y cuáles duermen (sleep set). Los que tienen más de
    // un habilitado guardan además su huella y el resumen de lo que pasa debajo.
    const nodos = [];
    // Estados ya explorados: huella -> [{ dormidos, resumen }], uno por cada
    // vez que se exploró con otros threads dormidos
    const explorados = new Map();
    const unicas = new Map(); // entradas de resumen distintas (ver entradaUnica)
    const noProtegidos = new Set(); // memorias de monitores leídas sin su lock (ver #sigueSolo)
    const inmutables = this.#globalesInmutables();
    let prefijo = [];
    // Si una ejecución lee los atributos de un monitor sin tener su lock, lo
    // explorado hasta ahí agrupó sus secciones críticas suponiendo que nadie
    // las podía ver a medias: se vuelve a empezar sin agruparlas. Lo que se
    // encontró sigue valiendo (son ejecuciones reales).
    const leyoSinLock = (r) => {
      let nueva = false;
      for (const e of r.eventos) {
        for (const a of e.accesos) {
          if (a.sinLock && !noProtegidos.has(a.base)) {
            noProtegidos.add(a.base);
            nueva = true;
          }
        }
      }
      if (nueva) {
        nodos.length = 0;
        prefijo = [];
        explorados.clear();
        unicas.clear();
      }
      return nueva;
    };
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
      // garantía exhaustiva (que de todos modos ya no se iba a cumplir). El
      // umbral es alto porque con la caché hay programas que terminan después
      // de miles de ejecuciones (Lectores-Escritores, unas 35.000): ahí el
      // muestreo solo sumaba tiempo.
      if (corridas > MUESTREO_DESDE && corridas % MUESTREO_CADA === 0) {
        let eleccionesAlAzar = 0;
        const alAzar = this.#correr([], (_, habilitados, __, sinEleccion) => {
          if (habilitados.length > 1 && ++eleccionesAlAzar > maxProfundidad) return undefined;
          return habilitados.length > 0 ? habilitados[Math.floor(Math.random() * habilitados.length)] : sinEleccion;
        }, { noProtegidos, inmutables });
        registrar(alAzar);
        leyoSinLock(alAzar);
        avisarProgreso();
        continue;
      }

      let elecciones = nodos.slice(0, prefijo.length).filter(n => n.habilitados.length > 1).length;
      let redundante = false;
      let yaExplorado = null; // el estado ya explorado donde se cortó la ejecución
      // Los eventos del prefijo ya se conocen, salvo el último (la rama nueva)
      const conocidos = nodos.slice(0, prefijo.length - 1).map(n => n.evento);
      const r = this.#correr(prefijo, (paso, habilitados, anterior, sinEleccion, huellaActual) => {
        if (habilitados.length > 1 && ++elecciones > maxProfundidad) return undefined;
        const dormidos = paso === 0 ? new Map() : Explorador.#dormidosDespues(nodos[paso - 1], anterior);
        const despiertos = habilitados.filter(h => !dormidos.has(h));
        if (habilitados.length > 0 && despiertos.length === 0) {
          // Todos duermen: cualquier continuación ya se exploró por otra rama
          redundante = true;
          return undefined;
        }
        let huellaNodo = null;
        if (habilitados.length > 1) {
          huellaNodo = huellaActual();
          yaExplorado = explorados.get(huellaNodo)?.find(v => [...v.dormidos].every(h => dormidos.has(h))) ?? null;
          if (yaExplorado) return undefined;
        }
        // Orden al azar del primer intento: no cambia qué se encuentra si la
        // exploración termina, pero reparte mejor la cobertura si se corta
        // por maxCaminos.
        const elegido = despiertos.length > 0 ? Explorador.#barajar(despiertos)[0] : sinEleccion;
        nodos[paso] = {
          habilitados, elegido, dormidos,
          backtrack: new Set([elegido]), probados: new Map([[elegido, null]]),
          huella: huellaNodo, resumen: huellaNodo ? new Map() : null,
        };
        return elegido;
      }, { conocidos, noProtegidos, inmutables });
      if (!redundante && !yaExplorado) registrar(r);
      avisarProgreso();
      if (leyoSinLock(r)) continue;

      // Lo que tocó cada paso: lo usan los sleep sets de las ramas hermanas
      r.eventos.forEach((e, paso) => {
        nodos[paso].evento = e;
        nodos[paso].probados.set(nodos[paso].elegido, e.accesos);
      });
      Explorador.#agendarCarreras(r.eventos, nodos, yaExplorado?.resumen ?? [], prefijo.length - 1);
      Explorador.#resumir(r.eventos, nodos, prefijo.length - 1, yaExplorado, unicas);

      // La próxima ejecución sale del nodo más profundo con algo agendado sin probar
      let k = nodos.length - 1;
      let siguiente;
      while (k >= 0 && (siguiente = Explorador.#pendiente(nodos[k])) === undefined) k--;
      // Los de más abajo ya se terminaron de explorar: pasan a la caché
      for (let i = nodos.length - 1; i > k; i--) Explorador.#guardar(nodos, i, r.eventos, explorados, unicas);
      if (k < 0) break;
      nodos[k].probados.set(siguiente, null);
      nodos[k].elegido = siguiente;
      nodos.length = k + 1;
      prefijo = nodos.map(n => n.elegido);
    }
    for (const [nombre, mapa] of Object.entries(resultado.valoresPorVariable)) {
      const solo = [...mapa.keys()].filter(v => !valoresSinCorte[nombre].has(v));
      if (solo.length) resultado.valoresConCicloCortado[nombre] = new Set(solo);
    }
    return resultado;
  }

  // El resumen de un estado: los pasos que corrieron debajo de él en alguna
  // ejecución (y el próximo paso de los threads que quedaron esperando un
  // recurso, que también puede estar en carrera: ver #agendarCarreras). Para
  // cada uno, por thread y accesos, alcanza con saber qué pasa antes que él
  // desde ese estado: qué threads (previos) y qué accesos (accesosPrevios) de
  // los pasos de debajo que lo preceden en happens-before. Con eso, al cortar
  // otra ejecución en ese estado, se ve qué pasos de antes del corte quedan en
  // carrera con él, igual que si la ejecución hubiera seguido. Si un mismo paso
  // aparece en varias ejecuciones con distintos antecedentes, se guarda cada
  // variante (ver fusionar).
  //
  // Cada nodo junta lo que pasa debajo de él hasta el próximo nodo con resumen,
  // y cuando ese se termina de explorar le pasa el suyo (ver #guardar).
  // `desde`: los eventos anteriores ya se resumieron en ejecuciones anteriores.
  static #resumir(eventos, nodos, desde, yaExplorado, unicas) {
    // dueno[j]: el nodo con resumen más cercano en o antes de j
    const dueno = [];
    let ultimo = -1;
    for (let j = 0; j <= eventos.length; j++) {
      if (nodos[j]?.resumen) ultimo = j;
      dueno[j] = ultimo;
    }
    const agregar = (posicion, entrada) => {
      const d = dueno[posicion];
      if (d >= 0) fusionar(nodos[d].resumen, antecedentes(entrada, eventos, d, posicion, unicas));
    };
    eventos.forEach((e, j) => {
      if (j >= desde && e.hilo !== null && e.accesos.length > 0) agregar(j, nuevaEntrada(unicas, e.hilo, e.accesos));
      // El próximo paso de los que esperan, donde #agendarCarreras lo compara
      if (j + 1 >= desde) {
        for (const [hilo, acceso] of e.esperan) {
          if (Explorador.#empiezaAEsperarOChoca(eventos, j, hilo, acceso)) agregar(j + 1, nuevaEntrada(unicas, hilo, [acceso]));
        }
      }
    });
    // Si se cortó en un estado ya explorado, lo que pasa debajo de él también pasa debajo de estos nodos
    if (yaExplorado) for (const entrada of yaExplorado.resumen) agregar(eventos.length, entrada);
  }

  // Un nodo terminado: guarda su resumen en la caché y se lo pasa al nodo con
  // resumen de arriba, sumando los antecedentes que están entre los dos.
  static #guardar(nodos, i, eventos, explorados, unicas) {
    const nodo = nodos[i];
    if (!nodo.resumen) return;
    const resumen = [...nodo.resumen.values()].flat();
    if (explorados.size < MAX_EXPLORADOS) {
      if (!explorados.has(nodo.huella)) explorados.set(nodo.huella, []);
      explorados.get(nodo.huella).push({ dormidos: new Set(nodo.dormidos.keys()), resumen });
    }
    let arriba = i - 1;
    while (arriba >= 0 && !nodos[arriba].resumen) arriba--;
    if (arriba < 0) return;
    for (const entrada of resumen) fusionar(nodos[arriba].resumen, antecedentes(entrada, eventos, arriba, i, unicas));
  }

  static #empiezaAEsperarOChoca(eventos, j, hilo, acceso) {
    const yaEsperaba = j > 0 && eventos[j - 1].esperan.has(hilo);
    return !yaEsperaba || eventos[j].accesos.some(a => chocan(a, acceso));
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
  //
  // `virtuales`: si la ejecución se cortó en un estado ya explorado, las
  // entradas de su resumen (ver #resumir): pasos que vienen después del corte.
  // Se buscan sus carreras con los de antes como si la ejecución hubiera
  // seguido: lo que pasa antes que cada uno sale de sus antecedentes.
  //
  // Los eventos antes de `desde` ya se analizaron en una ejecución anterior
  // con el mismo principio (sus carreras dependen solo de los anteriores, que
  // son los mismos): de esos solo se reconstruye el registro de accesos.
  static #agendarCarreras(eventos, nodos, virtuales, desde) {
    const relojes = [];                  // por paso: hilo -> último paso de ese hilo que pasa antes (o es) éste
    const ultimoDelHilo = [];            // hilo -> su último paso
    const habilitadoPor = new Map();     // hilo -> paso que lo habilitó después de su último paso
    const accesosPorRecurso = new Map(); // base -> Map(hilo -> sus últimos accesos, ver registrarAcceso)

    // En el estado anterior al paso i, agenda lo necesario para que el paso
    // de `hilo` en la posición j (con reloj `reloj`) corra antes que i. Como
    // en source-DPOR (Abdulla, Aronis, Jonsson y Sagonas, 2014): v son los
    // pasos entre i y j que pasan antes que el de `hilo` pero no después de i,
    // y alcanza con agendar uno de sus iniciales (un thread cuyo primer paso
    // en v no depende de otro de v): empezando por él, se puede llegar al de
    // `hilo` sin pasar por i. No alcanza con agendar a `hilo`: su próximo
    // paso en ese estado puede no ser el que está en carrera, y si duerme
    // ahí (sleep set) la rama se pierde.
    // `deAbajo`: si el paso viene del resumen de un estado ya explorado (ver
    // #resumir), parte de v puede estar debajo del corte; si la parte de
    // arriba está vacía, los iniciales salen de ahí, y se agregan todos los
    // threads que pueden serlo.
    const agendarInverso = (i, hilo, reloj, j, deAbajo = null) => {
      const nodo = nodos[i];
      const deI = eventos[i].hilo;
      const v = [];
      const iniciales = new Set();
      for (let x = i + 1; x < j && x < eventos.length; x++) {
        const e = eventos[x];
        if (e.hilo === null) continue;
        if ((relojes[x][deI] ?? -1) >= i) continue; // pasa después de i
        if ((reloj[e.hilo] ?? -1) < x) continue;    // no lleva al paso de `hilo`
        if (!v.some(y => (relojes[x][eventos[y].hilo] ?? -1) >= y)) iniciales.add(e.hilo);
        v.push(x);
      }
      if (v.length === 0) for (const h of deAbajo ?? [hilo]) iniciales.add(h);
      const posibles = [...iniciales].filter(h => nodo.habilitados.includes(h));
      if (posibles.length === 0) {
        // Ninguno habilitado ahí: se prueban todos
        nodo.habilitados.forEach(h => nodo.backtrack.add(h));
      } else if (v.length === 0 && deAbajo) {
        posibles.forEach(h => nodo.backtrack.add(h));
      } else if (!posibles.some(h => nodo.backtrack.has(h))) {
        nodo.backtrack.add(posibles.find(h => !nodo.dormidos.has(h)) ?? posibles[0]);
      }
    };

    // Agenda las carreras de un paso de `hilo` con `accesos` que va en la
    // posición j, después de todos los ya registrados, y devuelve su reloj.
    const buscarCarreras = (hilo, accesos, j) => {
      const habilitador = habilitadoPor.get(hilo);
      // El último paso de cada otro thread que choca con éste
      const choques = new Map();
      for (const acceso of accesos) {
        for (const [otro, registro] of accesosPorRecurso.get(acceso.base) ?? []) {
          if (otro === hilo) continue;
          const i = ultimoChoque(registro, acceso);
          if (i > (choques.get(otro) ?? -1)) choques.set(otro, i);
        }
      }
      const fuentes = [ultimoDelHilo[hilo], habilitador, ...choques.values()].filter(i => i !== undefined);
      const reloj = unirRelojes(fuentes.map(i => relojes[i]));
      reloj[hilo] = j;

      for (const [otro, i] of choques) {
        if (i === habilitador) continue; // este paso solo fue posible porque i habilitó a su thread
        const ordenadosPorOtroLado = fuentes.some(f => f !== i && (relojes[f][otro] ?? -1) >= i);
        if (!ordenadosPorOtroLado) agendarInverso(i, hilo, reloj, j);
      }
      return reloj;
    };

    const carrerasVirtuales = (entradas, fin) => {
      for (const v of entradas) {
        // Lo que pasa antes de v sin ser un choque directo: los pasos de los
        // threads que corren antes que v debajo de ese estado (y quién los
        // habilitó), y los últimos que chocan con lo que esos pasos tocan
        const fuentes = [];
        v.hilosAntes ??= [...v.previos, v.hilo];
        v.listaPrevios ??= [...v.accesosPrevios.values()];
        for (const hilo of v.hilosAntes) {
          if (ultimoDelHilo[hilo] !== undefined) fuentes.push(ultimoDelHilo[hilo]);
          if (habilitadoPor.has(hilo)) fuentes.push(habilitadoPor.get(hilo));
        }
        for (const acceso of v.listaPrevios) {
          for (const [, registro] of accesosPorRecurso.get(acceso.base) ?? []) {
            const i = ultimoChoque(registro, acceso);
            if (i >= 0) fuentes.push(i);
          }
        }
        // El último paso de cada otro thread que choca con v. Los de los
        // threads de previos ya pasan antes que v por sus pasos de debajo.
        const choques = new Map();
        for (const acceso of v.accesos) {
          for (const [otro, registro] of accesosPorRecurso.get(acceso.base) ?? []) {
            if (otro === v.hilo || v.previos.has(otro)) continue;
            const i = ultimoChoque(registro, acceso);
            if (i > (choques.get(otro) ?? -1)) choques.set(otro, i);
          }
        }
        const todas = [...fuentes, ...choques.values()];
        const reloj = unirRelojes(todas.map(i => relojes[i]));
        for (const hilo of v.previos) reloj[hilo] = fin; // corren después
        // Si es el primer paso de su thread debajo de ese estado, quién lo habilitó
        const habilitador = v.previos.has(v.hilo) ? undefined : habilitadoPor.get(v.hilo);
        for (const [otro, i] of choques) {
          if (i === habilitador) continue;
          if (eventos[i].accesos.some(a => v.listaPrevios.some(b => chocan(a, b)))) continue; // pasa antes por un paso de debajo
          const ordenadosPorOtroLado = todas.some(f => f !== i && (relojes[f][otro] ?? -1) >= i);
          if (!ordenadosPorOtroLado) agendarInverso(i, v.hilo, reloj, fin, v.hilosAntes);
        }
      }
    };

    eventos.forEach((e, j) => {
      const analizado = j < desde;
      if (e.hilo === null) {
        // El scheduler despertando a los que dormían: pasa después de todo lo anterior
        relojes[j] = analizado ? nodos[j].reloj : unirRelojes(ultimoDelHilo.filter(i => i !== undefined).map(i => relojes[i]));
      } else {
        relojes[j] = analizado ? nodos[j].reloj : buscarCarreras(e.hilo, e.accesos, j);
        for (const acceso of e.accesos) registrarAcceso(accesosPorRecurso, acceso, e.hilo, j);
        ultimoDelHilo[e.hilo] = j;
        habilitadoPor.delete(e.hilo);
      }
      for (const hilo of e.habilito) habilitadoPor.set(hilo, j);
      nodos[j].reloj = relojes[j];
      if (analizado) return;
      // Cortar a un thread habilitado choca con el paso que ya no va a dar:
      // probar dárselo antes. Si ahí dormía, ese orden ya se vio por otra
      // rama, pero el que falta puede necesitar que antes corra otro (por
      // ejemplo, un print que tiene que salir antes que el del hijo): como
      // en Flanagan y Godefroid cuando no se puede agregar al thread, se
      // prueban todos los habilitados.
      for (const hilo of e.corto) {
        if (nodos[j].dormidos.has(hilo)) nodos[j].habilitados.forEach(h => nodos[j].backtrack.add(h));
        else nodos[j].backtrack.add(hilo);
      }

      // Un thread que espera un recurso ocupado está deshabilitado, pero su
      // próximo paso (tomarlo) puede estar en carrera con quien se lo ocupó: si
      // hubiera corrido antes, lo tomaba él. Flanagan y Godefroid buscan
      // carreras también para el próximo paso de los threads deshabilitados.
      // Solo hace falta cuando empieza a esperar o cuando este paso tocó el recurso.
      for (const [hilo, acceso] of e.esperan) {
        if (Explorador.#empiezaAEsperarOChoca(eventos, j, hilo, acceso)) buscarCarreras(hilo, [acceso], j + 1);
      }
    });

    carrerasVirtuales(virtuales, eventos.length);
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

// Una entrada del resumen de un estado (ver Explorador.#resumir): un paso de
// `hilo` con `accesos`, y lo que pasa antes que él debajo del estado: qué
// threads (previos) y qué accesos (accesosPrevios). Las entradas son únicas
// (`unicas`: todo eso -> la entrada): hay muy pocas distintas y se repiten en
// miles de estados (en Lectores-Escritores, unas 6.500 para más de un millón
// de usos), así que se comparten, y lo que se calcula sobre una queda en ella.
function entradaUnica(unicas, hilo, accesos, clave, previos, accesosPrevios) {
  const completa = clave + "/" + [...previos].sort().join(",") + "/" + [...accesosPrevios.keys()].sort().join(",");
  let entrada = unicas.get(completa);
  if (!entrada) unicas.set(completa, entrada = { hilo, accesos, clave, previos, accesosPrevios, vistas: new Map() });
  return entrada;
}

function nuevaEntrada(unicas, hilo, accesos) {
  const clave = hilo + "/" + accesos.map(claveAcceso).sort().join(",");
  return entradaUnica(unicas, hilo, accesos, clave, new Set(), new Map());
}

function claveAcceso(a) {
  return `${a.base}|${a.sub ?? ""}|${a.escritura ? "e" : "l"}`;
}

// La entrada vista desde antes del evento e: si e pasa antes que ella —es un
// paso de un thread que pasa antes, choca con algo que pasa antes, o habilitó
// a un thread que pasa antes—, se le suman su thread y sus accesos. Los ticks
// del scheduler no se miran: saber menos orden solo agrega carreras. Depende
// solo de lo que hizo e (su firma), que se repite mucho entre ejecuciones.
function vistaDesdeAntes(entrada, e, unicas) {
  e.firma ??= `${e.hilo}:${e.accesos.map(claveAcceso).join(",")}:${e.habilito.join(",")}`;
  let vista = entrada.vistas.get(e.firma);
  if (vista) return vista;
  const pasaAntes = (h) => h === entrada.hilo || entrada.previos.has(h);
  const previos = [...entrada.accesosPrevios.values()];
  const chocaConAlgo = (a) => entrada.accesos.some(b => chocan(a, b)) || previos.some(b => chocan(a, b));
  if (e.hilo === null || (!pasaAntes(e.hilo) && !e.habilito.some(pasaAntes) && !e.accesos.some(chocaConAlgo))) {
    vista = entrada;
  } else {
    const accesosPrevios = new Map(entrada.accesosPrevios);
    for (const a of e.accesos) accesosPrevios.set(claveAcceso(a), a);
    vista = entradaUnica(unicas, entrada.hilo, entrada.accesos, entrada.clave, new Set(entrada.previos).add(e.hilo), accesosPrevios);
  }
  entrada.vistas.set(e.firma, vista);
  return vista;
}

// La entrada vista desde un estado anterior, `desde`: un evento a la vez,
// desde `hasta` para atrás.
function antecedentes(entrada, eventos, desde, hasta, unicas) {
  for (let x = hasta - 1; x >= desde; x--) entrada = vistaDesdeAntes(entrada, eventos[x], unicas);
  return entrada;
}

// Suma una entrada a un resumen (clave del paso -> sus variantes). Si el mismo
// paso ya estaba con otros antecedentes, quedan las dos variantes: para
// agendar la inversa de una carrera hacen falta los antecedentes exactos de
// cada una (ver agendarInverso).
function fusionar(resumen, entrada) {
  const variantes = resumen.get(entrada.clave);
  if (!variantes) resumen.set(entrada.clave, [entrada]);
  else if (!variantes.includes(entrada)) variantes.push(entrada);
}
