# Simulador de Threads

Simulador interactivo de concurrencia para uso educativo. Permite escribir pseudocódigo con múltiples threads y observar cómo la ejecución no-determinística puede generar condiciones de carrera, pérdida de escrituras y otros problemas clásicos de concurrencia.

## Idea

El objetivo es hacer visible lo que normalmente es invisible: el scheduler puede interrumpir un thread en cualquier punto entre instrucciones. Cada instrucción es atómica por sí sola (una lectura, una escritura, una operación), pero no las secuencias. La traza de ejecución muestra paso a paso qué hizo cada thread, en qué orden, y sobre qué valor operó.

El slider de **probabilidad** es la probabilidad de que el scheduler cambie de thread en cada paso (eligiendo otro thread preparado al azar). En 0 cada thread corre hasta bloquearse o terminar (ejecución secuencial); en el máximo cambia de thread en cada paso. Arranca en el primer nivel (1/6): con dos threads incrementando la misma variable sin sincronizar, la pérdida de escritura aparece en alrededor de 4 de cada 10 ejecuciones.

---

## Sintaxis del pseudocódigo

```
global Int contador = 0

Thread(2){
    contador = contador + 1
}
```

- `Thread(N)` crea N instancias del mismo bloque
- `Thread(N, 'nombre')` crea N instancias con nombre — la traza muestra `TH N : Nombre`
- `global Tipo nombre = valor` declara una variable compartida entre todos los threads. El valor inicial se calcula antes de que arranquen los threads: puede ser una expresión con literales, listas y globales declaradas más arriba (`global Int n = a * 3 + 1`)
- `local Tipo nombre = valor` declara una variable local al thread
- Tipos disponibles: `Int`, `String`, `Bool`, `List`, `Semaphore`
- `getId()` — id único del thread (el `N` de `TH N` en la traza)
- `getIndex()` — posición del thread entre los N que creó su `Thread(N)` (de 0 a N-1); en un `process`, 0

## Operaciones implementadas

| Categoría     | Operadores                  |
|---------------|-----------------------------|
| Aritméticas   | `+`  `-`  `*`  `/`          |
| Comparación   | `==`  `!=`  `>`  `>=`  `<`  `<=`  |
| Lógicas       | `&&`  `\|\|`  `!`           |
| Agrupación    | `( )`                       |

## Control de flujo implementado

- `if (condicion) { ... } else { ... }`
- `while (condicion) { ... }` — con límite de ciclos configurable
- `repeat(n) { ... }` — repite el bloque `n` veces
- `for(local Int i = 0; i < n; i = i + 1) { ... }`
- `for(x : lista) { ... }` — for-each
- `print(expresion)`
- `sleep(n)` — pausa el thread `n` pasos del scheduler; otros threads siguen ejecutando

## Funciones

```
function Int nombreFuncion(Int param1, Int param2) {
    return param1 + param2
}
```

- El tipo de retorno es opcional
- Los parámetros pueden llevar tipo o no
- El interleaving puede ocurrir entre instrucciones de la función
- Una función se puede llamar desde más arriba de donde está declarada; llamar a una que no existe es un error de sintaxis

## Semáforos

```
global Semaphore s = new Semaphore(1)          // débil, 1 permiso
global Semaphore s = new Semaphore(1, true)    // fuerte (FIFO), 1 permiso
global Semaphore[] sems = new Semaphore[5](1)  // array de 5 semáforos débiles
global Semaphore[] sems = new Semaphore[5](1, true)  // array de 5 semáforos fuertes
```

- `s.acquire()` — pide un permiso. Si hay permisos disponibles (> 0), decrementa y sigue. Si no hay, bloquea el thread.
- `s.release()` — libera un permiso.
- **Débil** (default): suma el permiso y despierta a todos los que esperaban, que compiten por él: lo toma el primero que corre y los demás vuelven a esperar. Quién gana lo decide el scheduler (al azar en Ejecutar; Verificar explora a cada uno ganando)
- **Fuerte** (`true`): cola FIFO — si hay threads esperando, el permiso pasa directo (sin incrementar el contador) al que lleva más tiempo esperando
- Los semáforos no pueden tener contador negativo
- El contador no es visible desde el pseudocódigo

---

## Clases

```
class Contador {
    local Int valor = 0

    constructor(Int valorInicial) {
        valor = valorInicial
    }

    function incrementar() {
        valor = valor + 1
    }

    function getValor() {
        return valor
    }
}

global Contador c = new Contador(10)

Thread(2){
    c.incrementar()
    print(c.getValor())
}
```

- `class NombreClase { ... }` define una clase con atributos, constructor y métodos
- `local Tipo nombre = valor` dentro de la clase declara un atributo con valor inicial
- `constructor(params) { ... }` se ejecuta al crear la instancia — puede recibir parámetros. En una instancia global (o un monitor global) corre al declararla, antes de que arranquen los threads, así que solo puede asignar valores calculables en ese momento
- `function nombre(params) { ... }` dentro de la clase define un método
- `global NombreClase c = new NombreClase(args)` crea una instancia global compartida entre todos los threads
- `local NombreClase c = new NombreClase(args)` crea una instancia local al thread — no se comparte
- `c.metodo(args)` llama a un método sobre una instancia — el interleaving puede ocurrir entre instrucciones del método
- `this.metodo(args)` (o directamente `metodo(args)`) dentro de un método llama a otro método de la misma instancia; en un monitor, eso es una re-entrada

#### Modelo de memoria

Cuando un método accede a una variable, el orden de búsqueda es:
1. Variables locales del método
2. Atributos de la instancia
3. Variables globales

Los atributos pertenecen a la **instancia**, no a la clase. Si dos threads referencian la misma instancia global, ven los mismos atributos — posible race condition. Si cada thread crea su propia instancia con `local`, no hay memoria compartida.

#### Arquitectura de clases

- `clase.js` — `Clase` (definición: atributos default, métodos, constructor) e `Instancia` (memoria propia de atributos + referencia al nombre de clase)
- Cada hilo re-parsea sus propias instrucciones de métodos para evitar estado compartido entre hilos (`resueldo`, `resultado`)
- El lookup de métodos va: `hilo.clases[instancia.nombreClase].getMetodo(nombre)` — así cada hilo usa sus propias instrucciones frescas pero la instancia (y sus atributos) es compartida correctamente

---

## Monitores

```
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

Thread(1, 'Productor'){
    b.depositar(42)
}

Thread(1, 'Consumidor'){
    print(b.retirar())
}
```

- `monitor NombreMonitor { ... }` define un monitor — como una clase pero con exclusión mutua implícita
- Solo un thread puede ejecutar un método del monitor a la vez; los demás quedan bloqueados hasta que el primero termine
- `local Tipo nombre = valor` dentro del monitor declara un atributo
- `constructor(params) { ... }` opcional, se ejecuta al instanciar
- `function nombre(params) { ... }` define un método con exclusión mutua automática
- `global NombreMonitor m = new NombreMonitor()` crea una instancia global del monitor

#### Variables de condición

Los monitores soportan variables de condición para sincronización más precisa:

```
condition nombreCondicion
```

- `wait()` — el thread libera el lock del monitor y se bloquea en la variable de condición default
- `notify()` — despierta al primero en esperar en la condición (FIFO)
- `notifyAll()` — despierta a todos los que esperan en la condición
- `condicion.wait()` — bloquea en una variable de condición explícita
- `condicion.notify()` — notifica la primera en esa condición
- `condicion.notifyAll()` — notifica todas en esa condición

**Semántica:**
- Las colas de variables de condición son **FIFO**
- Cuando se suelta el lock, todos los que esperaban para entrar (incluidos los ya notificados) se despiertan y **compiten**: entra el primero que elige el scheduler y los demás vuelven a esperar (semántica Mesa). En Ejecutar el ganador es al azar; Verificar explora todos los ganadores posibles
- El monitor es **re-entrante**: si un método llama a otro método del mismo monitor, el lock no se suelta — se mantiene hasta que el método más externo termine. Un `wait()` suelta el lock entero y, al recuperarlo, vuelve al mismo nivel de re-entrada
- Se recomienda usar `while` en lugar de `if` para re-verificar la condición al despertar (patrón estándar de monitores)

#### Arquitectura de monitores

- `monitor.js` — `Monitor` (definición), `InstanciaMonitor` (lock + profundidad de re-entrada + cola de espera), `VariableCondicion` (cola FIFO)
- `EntradaMonitor` — instrucción inyectada al inicio de cada método; toma el lock o bloquea
- El lock se libera en `retornarFuncion()` al detectar que el frame pertenece a un monitor, manejando correctamente tanto métodos con `return` explícito como los que terminan por agotamiento del bloque
- La re-entrada se maneja con un contador de profundidad: `liberarLock` solo suelta el lock cuando la profundidad llega a 0

---

## Canales

```
global Channel c = new Channel()

process Emisor(c) {
    c.send(42)
}

process Receptor(c) {
    local x = c.receive()
    print(x)
}
```

- `global Channel c = new Channel()` declara un canal global
- `local Channel c = new Channel()` declara un canal local
- `c.send(valor)` — **no bloqueante**: encola el valor en el buffer del canal. Si hay un receiver esperando, hace hand-off directo
- `c.receive()` — **bloqueante**: consume el primer valor del buffer. Si el buffer está vacío, bloquea el thread hasta que alguien haga `send`
- `process Nombre(c1, c2) { ... }` crea exactamente 1 thread con los canales como variables locales — semánticamente equivale a un proceso que se comunica solo por mensajes
- Los canales pueden pasarse como parámetros a funciones o enviarse por otro canal

#### Threads dinámicos dentro de procesos

```
process Servidor(c) {
    repeat(3) {
        local req = c.receive()
        Thread(1, 'Worker') {
            print(req + 1)
        }
    }
}
```

- `Thread(N) { ... }` puede aparecer en cualquier punto del flujo — dentro de `while`, `if`, `repeat`, etc.
- Se ejecuta en runtime: cada vez que el flujo llega a esa instrucción, lanza N hilos hijos
- Los hijos reciben un **snapshot** de la memoria local del padre al momento de ser lanzados — si el padre después modifica `req`, los hijos no lo ven
- Los hijos pueden leer variables del padre como si fueran propias (via `_memoriaContextoPadre`)
- Los hijos mueren cuando terminan su bloque; el padre sigue ejecutando independientemente

#### Modelo del buffer

El buffer del canal es suficientemente grande para los ejemplos de la materia — no hay límite artificial.

La semántica es FIFO: los mensajes se reciben en el orden en que fueron enviados.

#### Request

Para agrupar varios datos en un mensaje:

```
local req = new Request()
req.campo1 = valor1
req.campo2 = valor2
c.send(req)

local r = c.receive()
print(r.campo1)
```

- `new Request()` crea un objeto con campos dinámicos
- `r.campo = valor` asigna un campo
- `r.campo` lee un campo

#### Arquitectura de canales

- `canal.js` — `Canal` (buffer FIFO + cola de receivers bloqueados) y `Request` (mapa de campos dinámicos)
- `send` hace hand-off directo si hay receivers en espera; si no, encola en el buffer
- `receive` consume del buffer si hay dato; si no, bloquea el thread via `bloquearEnCanal()`
- El despertar sigue el mismo patrón que semáforos y monitores: `despertarDelCanal()` llama `resolverComoDesbloqueado(valor)` sobre la instrucción `Receive` pendiente

---

## Deadlock

Cuando todos los threads están bloqueados y ninguno puede avanzar, el simulador lo detecta automáticamente y lo muestra en el panel de error con la lista de threads bloqueados.

Ejemplos de deadlock están en la categoría **Errores**:
- Deadlock clásico con semáforos: T1 toma A y espera B, T2 toma B y espera A
- Deadlock en monitor: consumidores esperan en una condición que nadie notifica

---

## Roadmap

### Para v1

- **Verificación general** — correr todos los ejemplos y asegurarse que todo ande antes de taggear v1
- **Más ejemplos** — filósofos, sleeping barber, Dekker, pipeline, fan-out

### Ideas para v1+

- [x] **Web Worker** — implementado en `simulador.worker.js`, mueve la ejecución completa fuera del main thread
- [x] **Traza paso a paso** — implementado en `pasoapaso.js` + `pasoapaso.worker.js`

- **Otras formas de visualización** — línea de tiempo estilo Gantt, vista de memoria compartida en tiempo real

- **Muerte de hijos al morir el padre** — si un proceso padre termina, los threads hijos que lanzó dinámicamente también deberían terminar

### Mejoras educativas de UX

- [x] **Leyenda de estados de thread** — tooltip explicando qué significa preparado/bloqueado/durmiendo/terminado en el panel paso a paso (`index.html`, `style.css`)
- [x] **Tooltips en Probabilidad y Límite** — explican qué controla cada slider/opción del header
- [x] **Sugerencias pedagógicas en errores** — `errores.js` agrega una pista (💡) según el patrón del mensaje (variable no declarada, deadlock, índice fuera de rango, etc.)
- [x] **Comparar ejecuciones distintas del mismo código** — botón "Comparar 2 ejecuciones" abre un panel con dos columnas (variables/consola/traza) corriendo el mismo código con dos schedulers independientes; cada columna tiene su propio botón "↻ Reejecutar" (`index.html`, `style.css`, `script.js`)
- [x] **Historial de cambios por variable global** — en `#variables` cada variable con 2+ escrituras muestra el valor final y un toggle (▸) para desplegar cómo fue cambiando y qué thread hizo cada escritura (`script.js`, `estadoGlobal.js`, `hilos.js`)
- [x] **Representación de objetos en variables/traza** — `Instancia.toString()` (`clase.js`) e `InstanciaMonitor.toString()` (`monitor.js`) ahora muestran los atributos internos (ej. `Contador(valor: 3)`) en vez de `[Contador]`, usando un helper común `formatearAtributos()` (`memoria.js`) con protección de recursión consistente entre ambas clases
- [ ] ~~Resaltar en el editor la línea correspondiente al pasar el mouse sobre un paso de la traza~~ — **descartado por ahora**. Investigado: el parser no propaga número de línea a las instrucciones hoy, pero sería viable agregarlo asignando `instr.linea` después de cada `new` en `parser.js` (sin tocar las ~55 clases de `instrucciones.js`). Se descarta igual porque el beneficio pedagógico es marginal (el alumno ya ve la instrucción como texto en la traza) frente al costo: tocar ~55 puntos del parser y resolver qué pasa si el código se edita después de ejecutar (la línea quedaría desincronizada)

### Model checking — modo "Verificar"

Idea: agregar un tercer modo de ejecución (junto a "Ejecutar" y "Paso a paso") que en vez de correr **un** entrelazado al azar (como hace hoy el scheduler probabilístico), **explora exhaustivamente todos los entrelazados posibles** de las instrucciones y reporta si alguno lleva a deadlock o si distintas variables globales pueden terminar con valores distintos según el orden — evidenciando race conditions sin que el usuario tenga que predecir nada de antemano.

Decisión de diseño clave: **no agregar `assert` ni ninguna instrucción nueva al pseudocódigo**. Mezclar la propiedad a verificar con el algoritmo que se está modelando iría contra el espíritu del simulador (foco en concurrencia, no en programar tests). El explorador reporta automáticamente, sin configuración del usuario:
1. **Deadlocks** — ¿existe algún camino que termine en deadlock? Si sí, guarda la secuencia exacta para poder cargarla en el visor de traza existente.
2. **Rango de valores finales de cada variable global** — el conjunto de valores distintos observados al final de la ejecución, across todos los caminos explorados, con frecuencia de cada uno (ej. "`contador` terminó en 2 el 77% de los caminos, en 1 el 23%").
3. **Salidas de consola posibles** — si los `print` de threads distintos pueden quedar en otro orden, las salidas distintas que puede dejar la consola, cada una con un botón para reproducirla en Paso a paso (ej. "Interleaving": `rojo · azul · rojo · azul`, `azul · azul · rojo · rojo`, …).

#### Motor de exploración

`Memoria.clonar()` (`memoria.js`) hoy hace **shallow clone** — comparte referencias a `Instancia`, `Semaphore`, `Canal` entre el original y la copia. Eso es correcto **a propósito** para el caso que ya existe hoy: threads dinámicos lanzados dentro de un proceso (`lanzarHiloHijo` en `estadoGlobal.js`) necesitan ver el mismo canal/semáforo/instancia que su padre — comparten el objeto de verdad, no una copia. No hay que tocar `clonar()` ni ese mecanismo.

El problema del explorador es distinto y no debe resolverse con el mismo método: si dos ramas hipotéticas del árbol de exploración (ej. "elegir Thread1 primero" vs. "elegir Thread2 primero") comparten la misma instancia mutable de `Semaphore`/`Canal`, lo que muta la rama A contamina el punto de partida de la rama B — se pierde el aislamiento entre ramas. Extender o reusar `clonar()` para esto arriesgaría además romper por descuido el caso 1 si en algún momento se comparte código entre ambos mecanismos.

Por eso el enfoque elegido es **DFS por re-ejecución determinística**, sin clonar nada: para explorar una rama hermana, se re-parsea el código desde cero (barato, ya lo hace cada `iniciar()`) y se re-ejecuta el generador `resolverGen()` (`estadoGlobal.js`) forzando la secuencia de `threadIdForzado` que lleva a ese punto, más una elección nueva al final. Más costoso en CPU que clonar estado, pero mucho más seguro y no interfiere con el clonado existente.

Si en el futuro la re-ejecución resulta demasiado lenta y hace falta clonado real para acelerar el explorador, ese debería ser un método **nuevo y separado** (ej. `clonarProfundo()`), usado *solo* por `explorador.js` — nunca una modificación de `clonar()`, para no arriesgar el comportamiento ya validado de threads dinámicos.

**Reducción de orden parcial: DPOR + sleep sets (implementada)**. Probar todos los entrelazados no es viable ni en programas chicos: 3 threads con un solo `n = n + 1` cada uno ya son 34.650 órdenes. Pero casi todos son equivalentes: dos pasos de threads distintos que no tocan el mismo recurso compartido —o que solo lo leen— dan el mismo resultado en cualquier orden. `Explorador.explorar()` usa DPOR (*dynamic partial order reduction*, Flanagan y Godefroid, POPL 2005) con *sleep sets* (Godefroid, 1996), el enfoque estándar de model checking sin estado por re-ejecución (el de herramientas como CHESS o Nidhugg):

1. Corre una ejecución completa y anota, por cada paso, qué thread corrió, qué recursos compartidos tocó (y si leyó o escribió) y a qué threads habilitó (despertó o creó).
2. Busca **carreras**: pares de pasos de threads distintos que chocan y que nada más ordena. El orden lo da la relación *happens-before*, llevada con relojes vectoriales: orden dentro de un thread, choques anteriores, y quién despertó o creó a quién.
3. Por cada carrera agenda, en el estado anterior al primer paso del par, probar primero al thread del segundo.
4. Vuelve a correr desde el estado más profundo con algo agendado, hasta agotar. Los sleep sets evitan recorrer dos veces el mismo orden por ramas distintas.

Está probado que así se alcanzan todos los deadlocks y todos los estados finales, corriendo una ejecución por cada orden distinto de los pasos que chocan, no una por cada entrelazado.

**Qué cuenta como acceso compartido** (`dependencias.js`, registrado por turno: un micro-paso, o una función `atomic` entera): variables globales, distinguiendo lectura y escritura (`l` choca con `l[i]`, pero `l[0]` no choca con `l[1]`); atributos de cualquier instancia, aunque cada thread la tenga en una variable local; campos de un `Request`; operaciones de semáforos, canales y monitores, incluidos `wait`/`notify` (cambian quién tiene el lock); la consola (el orden de los `print` de threads distintos cambia la salida); y la "vida" de un hilo hijo, que decide el final de su padre (lo corte o no). Los objetos se identifican por orden de creación (`idRecurso`), con la cuenta reiniciada en cada ejecución, para poder comparar pasos de ejecuciones distintas (lo necesitan los sleep sets).

**Muestreo al azar como complemento**: si la exploración no termina en 500 ejecuciones, una de cada 10 se corre al azar de punta a punta. DPOR recorre primero las variantes del final de cada ejecución, y en un programa grande puede agotar `maxCaminos` sin probar órdenes distintos al principio. Las ejecuciones al azar son reales: lo que encuentran es válido, pero no forman parte de la garantía exhaustiva (que en ese caso ya no se cumplía).

**Verificación**: se comparó contra una exploración de fuerza bruta sin poda en los 16 programas donde la fuerza bruta termina (11 ejemplos del catálogo y 5 casos armados para tipos de acceso puntuales). Dio los mismos valores finales y los mismos deadlocks en todos; los casos armados quedaron como tests en `tests/explorador.test.js`. De los 44 ejemplos del catálogo que corren, 41 terminan la exploración completa, casi todos en milisegundos.

**Resultados** (caminos corridos para una exploración completa):

| Programa | Todos los órdenes | Poda anterior | DPOR + sleep sets |
|---|---|---|---|
| Race condition, 2 threads (`b2`) | 252 | 70 | 4 |
| Race condition, 3 threads | 34.650 | 34.650 (11,7 s) | 36 (36 ms) |
| Mutex, 2 threads (`s0`) | 758 | 84 | 4 |
| Deadlock cruzado (`e4`) | 2.806 | 384 | 9 |
| `repeat`/`for` con 2 threads (`c2`, `c3`) | más de 60.000 | no termina | 328 |
| Filósofos, 5 threads (`a3`, `a4`) | — | no termina (ni con 100.000) | ~1.700, en menos de 1 s (cada filósofo imprime: más de 100 salidas de consola distintas) |

**Huecos de la poda anterior** (encontrados al compararla con fuerza bruta, corregidos): no registraba que el final de un padre corta a sus hijos (perdía los caminos donde el hijo corre antes); registraba `l` y `l[i]` como recursos distintos; una lectura `l[i]` dejaba una copia local de la lista y las lecturas siguientes no se veían; de una función `atomic` solo quedaba registrado el último micro-paso; y las ramas hijas se armaban desalineadas cuando había pasos sin elección antes de la bifurcación.

**Limitaciones**:
- Programas donde los threads se bloquean y se despiertan muchas veces no terminan en el tope (en el catálogo: Split mutex y las dos versiones de Lectores-Escritores). Que un thread espere y otro le pase el permiso, o que llegue después y lo tome libre, son órdenes distintos de pasos que chocan, aunque terminen en el mismo estado; con ciclos de 10 vueltas se multiplican. No se los trata como equivalentes porque en un semáforo fuerte la posición en la cola sí importa.
- Contar la consola como recurso compartido tiene costo: un programa que imprime mucho desde varios threads explora un camino por cada orden posible de sus `print` (Barrera pasó de ~200 a ~7.700 caminos, unos 3 s). Es el precio de poder mostrar todas las salidas.
- Programas muy largos pueden cortarse por `maxCaminos` o `maxProfundidad`; en ese caso Verificar lo avisa ("exploración parcial").

#### Arquitectura propuesta

- `explorador.js` (nuevo) — motor puro sin DOM, mismo espíritu que `simulador.js`. Expone `explorar({ maxCaminos, maxProfundidad })` → `{ caminosExplorados, truncado, deadlocks: [...], valoresFinales: {...} }`.
- `explorador.worker.js` (nuevo) — mismo patrón que `simulador.worker.js`, corre la exploración en background y reporta progreso.
- UI (`script.js`, `index.html`): botón "Verificar". Resultado tipo "✅ 1.240 caminos, sin deadlock, `contador` siempre en 2" o "⚠️ `contador` varía: 1 (23%), 2 (77%)" o "❌ deadlock en 4/1.240 caminos" — con botón para cargar el camino específico (deadlock o valor particular) en el visor de traza / paso a paso existente.

#### Plan de trabajo (tareas chicas y verificables)

**Etapa 1 — motor puro, sin worker ni UI**

1. [x] `explorador.js`: `Explorador.ejecutarSecuencia(secuencia)` re-parsea y re-ejecuta forzando `threadIdForzado` en modo manual (sin sorteo — determinista). Validado con test de determinismo entre corridas repetidas.
2. [x] Bifurcación real: `ejecutarSecuencia(secuencia, { detenerEnBifurcacion })` corta apenas hay más de un thread preparado sin resolver por la secuencia forzada, y `explorar()` recursa una vez por cada elección (`explorarDesde`).
3. [x] `maxCaminos` / `maxProfundidad` con corte y flag `truncado` (default `maxCaminos: 100000` — subido desde 20.000 una vez agregado el reporte de progreso en vivo en la UI, que hace aceptable que casos grandes tarden más si el usuario puede ver que avanza y cancelar cuando quiera; ver nota de performance arriba).
4. [x] Captura de deadlock por rama: `ejecutarSecuencia` atrapa la excepción de `informarDeadlock()` y la devuelve como dato (`deadlock: mensaje`) en vez de propagarla — el DFS sigue con las demás ramas.
5. [x] Reporte de valores finales por variable global: `valoresPorVariable` acumula, por nombre de variable, un `Map<valor, cantidadDeCaminos>`.
6. [x] Poda de "no bifurcar con 1 solo preparado" — natural del punto 2 (`threadPreparados().length > 1` es la condición de bifurcación). La poda que se sumó después (`#candidatosRelevantes`) fue reemplazada por DPOR + sleep sets (ver arriba).

**Etapa 2 — tests de validación** (`tests/explorador.test.js`) — **completada con alcance ajustado**, 10 tests, todos en verde junto con la suite existente (35 tests totales, `npm test`, ~2.5s):

- [x] Determinismo de `ejecutarSecuencia([])` entre corridas repetidas.
- [x] Forzar secuencias distintas cambia el resultado de forma predecible (pérdida de escritura vs. ejecución secuencial completa).
- [x] Deadlock clásico de semáforos cruzados se detecta sin reventar la ejecución (a nivel `ejecutarSecuencia`).
- [x] `explorar()` sobre el texto **real** del ejemplo `b2` de `ejemplo.js` (race condition, 2 threads incrementando sin lock): reporta ambos valores finales posibles para `n` (`1` y `2`).
- [x] `explorar()` sobre mutex con 2 threads: reporta un único valor final (`2`) — prueba negativa, sin falsos positivos.
- [x] `explorar()` sobre deadlock cruzado de semáforos: encuentra el deadlock sin abortar el resto del árbol.
- [x] `explorar()` sobre el mismo caso pero con ambos threads tomando los semáforos en el mismo orden: cero deadlocks — prueba negativa de falsos positivos de deadlock.
- [x] `maxCaminos` bajo a propósito: `truncado: true` se reporta correctamente.

**Filósofos, ahora cubierto**: los ejemplos reales de "Filósofos" (5 threads con array de semáforos indexado) no completaban con la poda anterior. Con DPOR + sleep sets terminan la exploración completa en menos de un segundo y quedaron como test: `a3` encuentra el deadlock y `a4` confirma que no hay ninguno.

**Etapa 3 — worker + UI**

7. [x] `explorador.worker.js`: mismo patrón que `simulador.worker.js`, corre `Explorador.explorar()` y postea progreso cada N caminos (para barra de progreso) y el resultado final.
8. [x] UI mínima: botón "Verificar" en `index.html`, resultado en texto plano en un panel nuevo (reusar estilos de `panel-error` / `panel` existentes en `style.css`).
9. [x] UI: cargar un camino de deadlock en Paso a paso — `verificar.js` muestra un botón por cada uno de los 3 caminos más cortos; `pasoapaso.worker.js` recibe la `secuencia` y la fuerza con las mismas reglas que `Explorador.ejecutarSecuencia` (`EstadoGlobal.usarReglasDeterministas()`: sin sorteo del scheduler, que es lo único que sortea). Lo mismo para cada valor final distinto: si una variable puede terminar con varios valores (una race condition), un botón "variable = valor" por cada uno reproduce un camino que termina así (`Explorador.explorar` guarda el primero en `caminoPorValor`). Y para cada salida de consola distinta (hasta 6, las más frecuentes), un botón "Ver salida N" (`salidasConsola`).

Cada tarea de la Etapa 1 y 2 es commiteable por separado y verificable con `node --test`, sin depender de la UI — se puede parar en cualquier punto entre etapas y ya queda algo útil y probado.

### Fixes de code review (sesión de code-review high sobre el diff de mejoras educativas)

- [x] **Historial de variables con snapshot inmutable** — si una variable global es un objeto de clase (`Instancia`) que se muta luego vía métodos, el historial ahora guarda `valor.toString()` en el momento de la escritura (`hilos.js:escribir`), en vez de la referencia viva — antes todas las entradas pasadas del toggle mostraban el estado *final* mutado, no el histórico real
- [x] **Deduplicación del modo "Comparar 2 ejecuciones"** — se extrajo `ejecutarYRenderizar()` en `script.js`, reusada tanto por `ejecutarCodigo()` como por `ejecutarEnColumna()`; de paso se unificó el estilo del panel de error (antes con estilos inline en el modo comparar) usando la clase CSS `panel-error--error` en ambos modos, y se unificó el escape de HTML en los mensajes de consola
- [ ] ~~Resaltar en el editor la línea correspondiente al pasar el mouse sobre un paso de la traza~~ — **descartado por ahora**. Investigado: el parser no propaga número de línea a las instrucciones hoy, pero sería viable agregarlo asignando `instr.linea` después de cada `new` en `parser.js` (sin tocar las ~55 clases de `instrucciones.js`). Se descarta igual porque el beneficio pedagógico es marginal (el alumno ya ve la instrucción como texto en la traza) frente al costo: tocar ~55 puntos del parser y resolver qué pasa si el código se edita después de ejecutar (la línea quedaría desincronizada)

---

## Arquitectura

### Flujo general

```
código (texto)
   │
   ▼
lexer.js ──tokens──► parser.js ──instrucciones──► simulador.js
                                                       │
                                          crea hilos.js (uno por Thread)
                                          y coordina con estadoGlobal.js
                                          (scheduler probabilístico)
                                                       │
                                                       ▼
                                          traza + variables + consola
                                                       │
                                                       ▼
                                    script.js / pasoapaso.js (renderizan en el DOM)
```

`simulador.js` no toca el DOM: recibe código y devuelve datos (traza, variables, consola). Esto es lo que permite correrlo tanto en el hilo principal (`script.js`) como dentro de un Web Worker (`simulador.worker.js`, `pasoapaso.worker.js`) sin congelar la UI durante ejecuciones largas.

Hay dos modos de ejecución, cada uno con su propio worker:
- **Ejecución completa** (`simulador.worker.js`): corre todo el programa de una vez y devuelve la traza completa al terminar.
- **Paso a paso** (`pasoapaso.worker.js` + `pasoapaso.js`): expone un método para avanzar de a una instrucción, permitiendo pausar, ir manual o automático, volver un paso atrás (el worker anota qué thread corrió en cada paso y, para retroceder, vuelve a correr el programa de cero repitiendo esas elecciones: lo único que sortea es el scheduler, así que se reproduce exactamente la misma ejecución), y ver el estado de cada thread (preparado/bloqueado/durmiendo/terminado) en tiempo real.

### Archivos

| Archivo | Rol |
|---|---|
| `index.html` | UI: editor, controles, paneles de salida |
| `style.css` | Estilos |
| `script.js` | Punto de entrada: inicializa UI, conecta eventos y delega en `simulador.worker.js` |
| `simulador.js` | Orquesta ejecución: parseo, estado global, expone `iniciar()` y `trazaTexto()` |
| `simulador.worker.js` | Web Worker que corre `Simulador` para una ejecución completa sin bloquear la UI |
| `pasoapaso.js` | Controla el modo paso a paso desde la UI: arranca `pasoapaso.worker.js`, maneja auto/manual/pausa y renderiza cada paso |
| `pasoapaso.worker.js` | Web Worker que ejecuta el programa instrucción por instrucción y reporta el estado tras cada paso |
| `lexer.js` | Tokeniza el pseudocódigo |
| `parser.js` | Convierte tokens en instrucciones ejecutables |
| `instrucciones.js` | Clases de instrucciones (assign, if, while, semáforos, monitores, canales, sleep, etc.) |
| `hilos.js` | Lógica de ejecución de cada thread |
| `estadoGlobal.js` | Scheduler y traza — detecta deadlock, maneja sleep y threads dinámicos |
| `memoria.js` | Manejo de variables, con soporte de clonado para snapshots |
| `semaforo.js` | Clase Semaphore con acquire/release |
| `clase.js` | Clases `Clase` e `Instancia` para el modelo de objetos |
| `monitor.js` | Clases `Monitor`, `InstanciaMonitor` y `VariableCondicion` |
| `canal.js` | Clases `Canal` y `Request` para comunicación por mensajes |
| `traza.js` | Arma en el DOM las entradas de la traza (con `textContent`), para Ejecutar/Comparar y Paso a paso |
| `ejemplo.js` | Ejemplos precargados por categoría |
| `errores.js` | Clase ErrorSimulador para errores de parse y runtime |
