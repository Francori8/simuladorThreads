// Programas armados a mano para validar explorar() contra los oráculos: cada
// uno toca un mecanismo donde la exploración se equivocó alguna vez, o que es
// fácil de equivocar. Chicos, para que los oráculos terminen.

// Dos monitores con un método que llama a otro monitor (llega por parámetro)
const dosMonitores = (cuerpoM, cuerpoN) => `
monitor M {
  local Int n = 0
  function f(otro) {
    ${cuerpoM}
  }
  function g() {
    n = n + 1
  }
}
monitor N {
  local Int n = 0
  function f(otro) {
    ${cuerpoN}
  }
  function g() {
    n = n + 1
  }
}
global M m = new M()
global N k = new N()
`;

export default {
  // --- Básicos
  raceDosThreads: `
global Int n = 0
Thread(2){
  n = n + 1
}`,
  mutexDebil: `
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
  semaforoFuerteCola: `
global Semaphore s = new Semaphore(0, true)
Thread(3){
  s.acquire()
  print(getId())
}
Thread(1, 'L'){
  s.release()
  s.release()
  s.release()
}`,
  deadlockCruzado: `
global Semaphore a = new Semaphore(1)
global Semaphore b = new Semaphore(1)
Thread(1, 'A'){
  a.acquire()
  b.acquire()
  b.release()
  a.release()
}
Thread(1, 'B'){
  b.acquire()
  a.acquire()
  a.release()
  b.release()
}`,
  // El orden A·B·C se perdía con algunos órdenes al azar (sleep set)
  tresThreadsDosSemaforos: `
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
  canalYSleep: `
global Channel c = new Channel()
global Int x = 0
Thread(1, 'A'){
  sleep(1)
  c.send(1)
  c.send(2)
}
Thread(1, 'B'){
  local Int v = c.receive()
  x = x * 10 + v
}
Thread(1, 'C'){
  local Int v = c.receive()
  x = x * 10 + v
}`,

  // Con límite 3, las esperas activas llegan al límite: el thread sale del
  // ciclo y entra sin permiso. seccionCritica = 1 solo pasa así
  esperaActivaPeterson: `
global Bool flag0 = false
global Bool flag1 = false
global Int turno = 0
global Int seccionCritica = 0
Thread(1, 'T0'){
  flag0 = true
  turno = 1
  while (flag1 == true && turno == 1) {
  }
  seccionCritica = seccionCritica + 1
  flag0 = false
}
Thread(1, 'T1'){
  flag1 = true
  turno = 0
  while (flag0 == true && turno == 0) {
  }
  seccionCritica = seccionCritica + 1
  flag1 = false
}`,
  // Todos los caminos cortan el while(true)
  whileTrue: `
global Semaphore a = new Semaphore(1)
global Semaphore b = new Semaphore(0)
Thread(1, 'A'){
  while (true) {
    a.acquire()
    print('A')
    b.release()
  }
}
Thread(1, 'B'){
  while (true) {
    b.acquire()
    print('B')
    a.release()
  }
}`,

  // --- Monitores
  notifyPerdido: `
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
Thread(2, 'E'){
  m.esperar()
}
Thread(1, 'A'){
  m.avisar()
}`,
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
  // Pasar un monitor a texto lo lee sin su lock: puede verlo a medias
  printMonitorAMedias: `
monitor M {
  local Int a = 0
  local Int b = 0
  function f() {
    a = a + 1
    b = b + 1
  }
}
global M m = new M()
Thread(1, 'A'){
  m.f()
}
Thread(1, 'B'){
  print(m)
}`,
  // El print parte la sección de valor: T2 puede quedar en la puerta mientras
  // T3 tiene el lock. Después, la sección agrupada de T1 lo deshabilitaba y lo
  // volvía a habilitar, y eso se anotaba como si T1 lo hubiera habilitado
  printEnSeccion: `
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
}`,
  printSemaforoYConcatenar: `
global Semaphore s = new Semaphore(0)
Thread(1, 'A'){
  s.release()
}
Thread(1, 'B'){
  print('s: ' + s)
}`,
  cruzadosParametro: dosMonitores("otro.g()", "otro.g()") + `
Thread(1, 'A'){
  m.f(k)
}
Thread(1, 'B'){
  k.f(m)
}`,
  mismoOrden: dosMonitores("otro.g()", "otro.g()") + `
Thread(1, 'A'){
  m.f(k)
}
Thread(1, 'B'){
  m.f(k)
}`,
  cruzadosConEscritura: dosMonitores("n = n + 1\n    otro.g()", "n = n + 10\n    otro.g()") + `
Thread(1, 'A'){
  m.f(k)
}
Thread(1, 'B'){
  k.f(m)
}`,
  anidadoConWait: `
monitor Interno {
  local Bool listo = false
  function esperar() {
    while (listo == false) {
      wait()
    }
  }
  function avisar() {
    listo = true
    notifyAll()
  }
}
monitor Externo {
  local Int n = 0
  function entrar(i) {
    i.esperar()
    n = n + 1
  }
}
global Interno i = new Interno()
global Externo e = new Externo()
Thread(1, 'A'){
  e.entrar(i)
}
Thread(1, 'B'){
  i.avisar()
}`,

  // --- Hilos hijos (su padre los corta al terminar, estén como estén)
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
  // Si el hijo muere con el lock tomado, T lo espera para siempre
  hijoMuereConLock: `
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
}`,
  hijoEnWait: `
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
}`,
  nietoBloqueado: `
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
}`,
  // 'b' después del print de T1 se perdía cuando el hijo cortado dormía (sleep set)
  hijoCortadoDormido: `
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
}`,
  // "0·1" se perdía: el hijo deja a T2 en la puerta, y la sección agrupada de
  // T1 lo deshabilitaba y lo volvía a habilitar (como printEnSeccion)
  hijoUsaMonitor: `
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
}`,
  localTapaGlobal: `
global Int x = 0
Thread(1, 'A'){
  local Int x = 5
  x = x + 1
}
Thread(1, 'B'){
  print(x)
}`,
};
