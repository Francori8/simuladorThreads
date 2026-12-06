import { Lexer, TK } from "./lexer.js";
import Memoria from "./memoria.js";
import Hilo from "./hilos.js";
import { Semaphore } from "./semaforo.js";
import { ErrorSimulador } from "./errores.js";
import { Clase } from "./clase.js";
import { Monitor } from "./monitor.js";
import {
  Sumar, Restar, Multiplicar, Dividir, Modulo,
  Imprimir, ValorFijo, Literal, ListaLiteral, AccesoMetodo,
  Escritura, Lectura,
  Igualdad, Desigualdad, FinDeBloque, Condicional, Else,
  DeclaracionVariableLocal, InicializarLocal,
  While, Mayor, MayorOIgual, Menor, MenorOIgual,
  YLogico, OLogico, Repeat, For, ForEach,
  LecturaIndexada, EscrituraIndexada, Maximo, Negacion, GetId, GetIndex,
  LlamadaFuncion, LlamadaMetodo, NuevaInstancia, LecturaThis, Return,
  Acquire, Release,
  EntradaMonitor, SalidaMonitor, Wait, Notify, NotifyAll, LecturaCondicion,
  Send, Receive, NuevoCanal, NuevoRequest, LecturaCampo, EscrituraCampo,
  LanzarThreads, Sleep,
} from "./instrucciones.js";
import { Canal } from "./canal.js";

// ─── Nombres legibles para tokens ────────────────────────────────────────────

const NOMBRES_TOKEN = {
  LPAREN:         '"("',
  RPAREN:         '")"',
  LBRACE:         '"{"',
  RBRACE:         '"}"',
  LBRACKET:       '"["',
  RBRACKET:       '"]"',
  COMMA:          '","',
  DOT:            '"."',
  SEMICOLON:      '";"',
  ASSIGN:         '"="',
  EQ:             '"=="',
  NEQ:            '"!="',
  LT:             '"<"',
  GT:             '">"',
  LTE:            '"<="',
  GTE:            '">="',
  PLUS:           '"+"',
  MINUS:          '"-"',
  STAR:           '"*"',
  SLASH:          '"/"',
  PERCENT:        '"%"',
  AND:            '"&&"',
  OR:             '"||"',
  NOT:            '"!"',
  IDENT:          "un identificador",
  NUMBER:         "un número",
  STRING:         "un texto",
  BOOL:           '"true" o "false"',
  TYPE_INT:       '"Int"',
  TYPE_BOOL:      '"Bool"',
  TYPE_STRING:    '"String"',
  TYPE_LIST:      '"List"',
  TYPE_SEMAPHORE: '"Semaphore"',
  NEW:            '"new"',
  GLOBAL:         '"global"',
  LOCAL:          '"local"',
  IF:             '"if"',
  ELSE:           '"else"',
  WHILE:          '"while"',
  FOR:            '"for"',
  REPEAT:         '"repeat"',
  RETURN:         '"return"',
  THREAD:         '"Thread"',
  FUNCTION:       '"function"',
  EOF:            "fin del programa",
};

function legible(tipo) {
  return NOMBRES_TOKEN[tipo] ?? `'${tipo}'`;
}

// ─── Valores calculables antes de que arranquen los threads ──────────────────

const SIN_VALOR = Symbol("sin valor");

// Valor de una expresión que se puede calcular al declarar, antes de que haya
// threads (valores iniciales de globales y atributos, constructores de
// instancias globales): literales, listas, operaciones, y nombres que estén en
// `conocidos` (globales declaradas más arriba, parámetros...). SIN_VALOR si no.
function valorConstante(expr, conocidos) {
  if (expr instanceof Literal) return expr.valor;
  if (expr instanceof Lectura) return conocidos.has(expr.variable) ? conocidos.get(expr.variable) : SIN_VALOR;
  if (expr instanceof ListaLiteral) {
    const valores = expr.elementos.map(e => valorConstante(e, conocidos));
    return valores.includes(SIN_VALOR) ? SIN_VALOR : valores;
  }
  if (expr instanceof Negacion) {
    const valor = valorConstante(expr.expr, conocidos);
    return valor === SIN_VALOR ? SIN_VALOR : !valor;
  }
  if (typeof expr.operar === "function") { // operaciones aritméticas, comparaciones, && y ||
    const a = valorConstante(expr.izq, conocidos);
    const b = valorConstante(expr.der, conocidos);
    return a === SIN_VALOR || b === SIN_VALOR ? SIN_VALOR : expr.operar(a, b);
  }
  return SIN_VALOR;
}

// Parser.declarados() por lista de tokens (que se reusa, ver tokenizar)
const declaradosPorTokens = new WeakMap();

// ─── Parser recursivo descendente ────────────────────────────────────────────

class Parser {
  constructor(tokens, mem, consola, limite, funciones = {}, clases = {}, monitores = {}, textoRaw = null, fuente = textoRaw) {
    this.tokens    = tokens;
    this.pos       = 0;
    this.mem       = mem;
    this.consola   = consola;
    this.limite    = limite;
    this.funciones = funciones; // tabla compartida: nombre -> { params, instrucciones }
    this.clases    = clases;    // tabla compartida: nombre -> Clase
    this.monitores = monitores; // tabla compartida: nombre -> Monitor
    this.textoRaw  = textoRaw;  // programa completo: de ahí salen las definiciones al re-parsear threads dinámicos
    this.fuente    = fuente;    // texto del que salieron estos tokens (el programa, o el bloque de un thread dinámico)
    this.globalesConocidas = new Map(); // globales ya declaradas: nombre -> valor inicial (ver valorConstante)
    this.tipoActual = null;             // clase o monitor cuyo cuerpo se está parseando
  }

  // Funciones y métodos declarados en todo el programa, juntados antes de
  // parsear los cuerpos: así una función se puede llamar desde más arriba de
  // donde se declara, y un método puede llamar a otro del mismo objeto sin `this.`
  declarados() {
    let declarados = declaradosPorTokens.get(this.tokens);
    if (!declarados) {
      declarados = { funciones: new Set(), metodos: new Map() }; // metodos: tipo -> Set de nombres
      let profundidad = 0;
      let tipo = null;
      this.tokens.forEach((tok, i) => {
        if (tok.type === TK.LBRACE) profundidad++;
        else if (tok.type === TK.RBRACE && --profundidad === 0) tipo = null;
        else if ((tok.type === TK.CLASS || tok.type === TK.MONITOR) && profundidad === 0) {
          tipo = this.tokens[i + 1]?.value;
          declarados.metodos.set(tipo, new Set());
        } else if (tok.type === TK.FUNCTION) {
          const posNombre = this.isType(this.tokens[i + 1]?.type) ? i + 2 : i + 1; // tipo de retorno opcional
          const nombre = this.tokens[posNombre]?.value;
          if (profundidad === 0) declarados.funciones.add(nombre);
          else if (profundidad === 1 && tipo) declarados.metodos.get(tipo).add(nombre);
        }
      });
      declaradosPorTokens.set(this.tokens, declarados);
    }
    return declarados;
  }

  // Expresión que tiene que poder calcularse antes de que arranquen los
  // threads (ver valorConstante). `que`: para el mensaje de error.
  parseValorConstante(que, conocidos = this.globalesConocidas) {
    const tok = this.peek();
    const valor = valorConstante(this.parseExpr(), conocidos);
    if (valor === SIN_VALOR) {
      throw ErrorSimulador.parse(
        `${que} tiene que poder calcularse antes de que arranquen los threads: solo valen literales, operaciones y globales declaradas más arriba`,
        tok.line
      );
    }
    return valor;
  }

  // Argumentos de una llamada, con el "(" ya consumido: hasta el ")" inclusive
  parseArgumentos() {
    const args = [];
    while (!this.check(TK.RPAREN) && !this.check(TK.EOF)) {
      args.push(this.parseExpr());
      this.match(TK.COMMA);
    }
    this.expect(TK.RPAREN);
    return args;
  }

  // ── Utilidades de navegación ───────────────────────────────────────────────

  peek()    { return this.tokens[this.pos]; }
  peekAt(n) { return this.tokens[this.pos + n]; }
  advance() { return this.tokens[this.pos++]; }
  check(type) { return this.peek().type === type; }

  match(...types) {
    if (types.includes(this.peek().type)) return this.advance();
    return null;
  }

  expect(type) {
    const tok = this.peek();
    if (tok.type !== type)
      throw ErrorSimulador.parse(
        `Se esperaba ${legible(type)} pero se encontró ${legible(tok.type)} (${JSON.stringify(tok.value)})`,
        tok.line
      );
    return this.advance();
  }

  isType(type) {
    return type === TK.TYPE_INT || type === TK.TYPE_BOOL ||
           type === TK.TYPE_STRING || type === TK.TYPE_LIST ||
           type === TK.TYPE_SEMAPHORE || type === TK.TYPE_CHANNEL;
  }

  isSemaphoreType() {
    return this.check(TK.TYPE_SEMAPHORE);
  }

  // ── Top-level ──────────────────────────────────────────────────────────────

  parseProgram() {
    const globals  = [];
    const threads  = [];

    while (!this.check(TK.EOF)) {
      if (this.check(TK.GLOBAL)) {
        this.advance();
        const global = this.parseGlobalDecl();
        this.globalesConocidas.set(global.name, global.value);
        globals.push(global);
      } else if (this.check(TK.THREAD)) {
        threads.push(this.parseThread());
      } else if (this.check(TK.FUNCTION) || this.check(TK.ATOMIC)) {
        this.parseFunction();
      } else if (this.check(TK.CLASS)) {
        this.parseClass();
      } else if (this.check(TK.MONITOR)) {
        this.parseMonitor();
      } else if (this.check(TK.PROCESS)) {
        threads.push(this.parseProcess());
      } else if (!this.match(TK.SEMICOLON)) {
        const tok = this.peek();
        throw ErrorSimulador.parse(
          `No se esperaba ${tok.type === TK.IDENT ? `"${tok.value}"` : legible(tok.type)} acá: el programa se arma con global, Thread, process, function, class y monitor`,
          tok.line
        );
      }
    }

    return { globals, threads };
  }

  // class NombreClase { atributos, constructor, métodos }
  parseClass() {
    this.expect(TK.CLASS);
    const nombre = this.expect(TK.IDENT).value;
    this.expect(TK.LBRACE);
    this.tipoActual = nombre;

    const atributosDefault = {};
    const metodos = {};
    let constructorDef = null;

    while (!this.check(TK.RBRACE) && !this.check(TK.EOF)) {
      if (this.check(TK.LOCAL)) {
        // Atributo: local Tipo nombre = valorDefault
        // El tipo puede ser primitivo (Int, Bool, etc.) o el nombre de una clase
        this.advance();
        let tipoClaseAtributo = null;
        if (this.isType(this.peek().type)) {
          this.advance(); // tipo primitivo, ignorar
        } else if (this.check(TK.IDENT) && this.clases[this.peek().value]) {
          tipoClaseAtributo = this.peek().value; // nombre de clase
          this.advance();
        }
        const attrNombre = this.expect(TK.IDENT).value;
        let valorDefault = null;
        if (this.match(TK.ASSIGN)) {
          if (tipoClaseAtributo && this.check(TK.NEW)) {
            // local NombreClase attr = new NombreClase(args)
            valorDefault = this._parseNewInstanciaEager(this.clases[tipoClaseAtributo]);
          } else {
            valorDefault = this.parseValorConstante(`El valor inicial del atributo "${attrNombre}"`);
          }
        }
        this.match(TK.SEMICOLON);
        atributosDefault[attrNombre] = valorDefault;

      } else if (this.check(TK.CONSTRUCTOR)) {
        // constructor(params) { cuerpo }
        this.advance();
        this.expect(TK.LPAREN);
        const params = [];
        while (!this.check(TK.RPAREN) && !this.check(TK.EOF)) {
          if (this.isType(this.peek().type)) this.advance();
          params.push(this.expect(TK.IDENT).value);
          this.match(TK.COMMA);
        }
        this.expect(TK.RPAREN);
        this.expect(TK.LBRACE);
        const instrucciones = this.parseBody();
        constructorDef = { params, instrucciones };

      } else if (this.check(TK.FUNCTION)) {
        // function TipoOpc nombreMetodo(params) { cuerpo }
        this.advance();
        if (this.isType(this.peek().type)) this.advance();
        const metodoNombre = this.expect(TK.IDENT).value;
        this.expect(TK.LPAREN);
        const params = [];
        while (!this.check(TK.RPAREN) && !this.check(TK.EOF)) {
          if (this.isType(this.peek().type)) this.advance();
          params.push(this.expect(TK.IDENT).value);
          this.match(TK.COMMA);
        }
        this.expect(TK.RPAREN);
        this.expect(TK.LBRACE);
        const instrucciones = this.parseBody();
        metodos[metodoNombre] = { params, instrucciones };

      } else {
        this.errorEnCuerpoDeTipo("una clase");
      }
    }
    this.expect(TK.RBRACE);
    this.tipoActual = null;

    this.clases[nombre] = new Clase(nombre, atributosDefault, metodos, constructorDef);
  }

  // monitor NombreMonitor { condition cond; atributos; constructor; métodos }
  parseMonitor() {
    this.expect(TK.MONITOR);
    const nombre = this.expect(TK.IDENT).value;
    this.expect(TK.LBRACE);
    this.tipoActual = nombre;

    const atributosDefault = {};
    const metodos          = {};
    const condiciones      = []; // nombres de variables de condición explícitas
    let   constructorDef   = null;

    while (!this.check(TK.RBRACE) && !this.check(TK.EOF)) {
      if (this.check(TK.CONDITION)) {
        // condition nombreVar
        this.advance();
        condiciones.push(this.expect(TK.IDENT).value);
        this.match(TK.SEMICOLON);

      } else if (this.check(TK.LOCAL)) {
        this.advance();
        if (this.isType(this.peek().type)) this.advance();
        const attrNombre = this.expect(TK.IDENT).value;
        let valorDefault = null;
        if (this.match(TK.ASSIGN)) valorDefault = this.parseValorConstante(`El valor inicial del atributo "${attrNombre}"`);
        this.match(TK.SEMICOLON);
        atributosDefault[attrNombre] = valorDefault;

      } else if (this.check(TK.CONSTRUCTOR)) {
        this.advance();
        this.expect(TK.LPAREN);
        const params = [];
        while (!this.check(TK.RPAREN) && !this.check(TK.EOF)) {
          if (this.isType(this.peek().type)) this.advance();
          params.push(this.expect(TK.IDENT).value);
          this.match(TK.COMMA);
        }
        this.expect(TK.RPAREN);
        this.expect(TK.LBRACE);
        constructorDef = { params, instrucciones: this.parseBody() };

      } else if (this.check(TK.FUNCTION)) {
        this.advance();
        if (this.isType(this.peek().type)) this.advance();
        const metodoNombre = this.expect(TK.IDENT).value;
        this.expect(TK.LPAREN);
        const params = [];
        while (!this.check(TK.RPAREN) && !this.check(TK.EOF)) {
          if (this.isType(this.peek().type)) this.advance();
          params.push(this.expect(TK.IDENT).value);
          this.match(TK.COMMA);
        }
        this.expect(TK.RPAREN);
        this.expect(TK.LBRACE);
        metodos[metodoNombre] = { params, instrucciones: this.parseBody() };

      } else {
        this.errorEnCuerpoDeTipo("un monitor");
      }
    }
    this.expect(TK.RBRACE);
    this.tipoActual = null;

    this.monitores[nombre] = new Monitor(nombre, atributosDefault, metodos, constructorDef, condiciones);
  }

  errorEnCuerpoDeTipo(queEs) {
    const tok = this.peek();
    throw ErrorSimulador.parse(
      `No se esperaba ${tok.type === TK.IDENT ? `"${tok.value}"` : legible(tok.type)} acá: dentro de ${queEs} van atributos (local), constructor y métodos (function)`,
      tok.line
    );
  }

  parseGlobalDecl() {
    const typeTok = this.advance(); // consume type keyword

    // global Channel c = new Channel()
    if (typeTok.type === TK.TYPE_CHANNEL) {
      const name = this.expect(TK.IDENT).value;
      this.expect(TK.ASSIGN);
      this.expect(TK.NEW);
      this.expect(TK.TYPE_CHANNEL);
      this.expect(TK.LPAREN);
      this.expect(TK.RPAREN);
      this.match(TK.SEMICOLON);
      return { name, value: new Canal() };
    }

    // global Semaphore s = new Semaphore(n, bool?)
    // global Semaphore[] sems = new Semaphore[k](n, bool?)
    if (typeTok.type === TK.TYPE_SEMAPHORE) {
      const esArray = !!this.match(TK.LBRACKET);
      if (esArray) this.expect(TK.RBRACKET);
      const name = this.expect(TK.IDENT).value;
      this.expect(TK.ASSIGN);
      const value = esArray
        ? this.parseNewSemaphoreArray()
        : this.parseNewSemaphore();
      this.match(TK.SEMICOLON);
      return { name, value };
    }

    // global NombreClase c = new NombreClase(args)
    if (typeTok.type === TK.IDENT && this.clases[typeTok.value]) {
      const nombreClase = typeTok.value;
      const clase       = this.clases[nombreClase];
      const name        = this.expect(TK.IDENT).value;
      this.expect(TK.ASSIGN);
      const instancia = this._parseNewInstanciaEager(clase);
      this.match(TK.SEMICOLON);
      return { name, value: instancia };
    }

    // global NombreMonitor m = new NombreMonitor(args)
    if (typeTok.type === TK.IDENT && this.monitores[typeTok.value]) {
      const nombreMonitor = typeTok.value;
      const monitor       = this.monitores[nombreMonitor];
      const name          = this.expect(TK.IDENT).value;
      this.expect(TK.ASSIGN);
      const instancia = this._parseNewMonitorEager(monitor);
      this.match(TK.SEMICOLON);
      return { name, value: instancia };
    }

    const name = this.expect(TK.IDENT).value;
    let value;
    if (this.match(TK.ASSIGN)) value = this.parseValorConstante(`El valor inicial de "${name}"`);
    this.match(TK.SEMICOLON);
    return { name, value };
  }

  // new NombreClase(args) para una instancia global (o el valor inicial de un
  // atributo): se crea en el momento de declararla, antes de que arranquen
  // los threads, y su constructor corre ahí mismo (ver _ejecutarConstructorEager).
  _parseNewInstanciaEager(clase) {
    const linea = this.expect(TK.NEW).line;
    this.expect(TK.IDENT); // consume el nombre de la clase otra vez
    this.expect(TK.LPAREN);
    const args = this._parseArgumentosConstantes(clase.nombre);
    const instancia = clase.instanciar();
    if (clase.constructorDef) this._ejecutarConstructorEager(clase.constructorDef, args, instancia.memoriaInstancia, clase.nombre, linea);
    return instancia;
  }

  // new NombreMonitor(args) para un monitor global: igual que una instancia global
  _parseNewMonitorEager(monitor) {
    const linea = this.expect(TK.NEW).line;
    this.expect(TK.IDENT); // consume el nombre del monitor
    this.expect(TK.LPAREN);
    const args = this._parseArgumentosConstantes(monitor.nombre);
    const instancia = monitor.instanciar();
    if (monitor.constructorDef) this._ejecutarConstructorEager(monitor.constructorDef, args, instancia.memoriaInstancia, monitor.nombre, linea);
    return instancia;
  }

  _parseArgumentosConstantes(nombreTipo) {
    const args = [];
    while (!this.check(TK.RPAREN) && !this.check(TK.EOF)) {
      args.push(this.parseValorConstante(`Cada argumento de new ${nombreTipo}(...)`));
      this.match(TK.COMMA);
    }
    this.expect(TK.RPAREN);
    return args;
  }

  // Corre el constructor de una instancia global al declararla. Como todavía
  // no hay threads, solo puede asignar atributos y variables locales con
  // valores calculables en ese momento (ver valorConstante).
  _ejecutarConstructorEager(def, args, memInstancia, nombreTipo, linea) {
    const conocidos = new Map(this.globalesConocidas);
    for (const variable of memInstancia.contenido) conocidos.set(variable.nombre, variable.valor);
    def.params.forEach((p, i) => conocidos.set(p, args[i] ?? null));

    for (const instr of def.instrucciones) {
      const asigna = instr instanceof Escritura || instr instanceof InicializarLocal;
      const valor = asigna ? valorConstante(instr instanceof Escritura ? instr.valor : instr.expresion, conocidos) : SIN_VALOR;
      if (valor === SIN_VALOR) {
        throw ErrorSimulador.parse(
          `El constructor de ${nombreTipo} corre antes de que arranquen los threads (la instancia es global), así que solo puede asignar atributos con valores calculables en ese momento: "${instr}" no se puede`,
          linea
        );
      }
      conocidos.set(instr.nombre, valor);
      if (instr instanceof Escritura && memInstancia.hayVariable(instr.nombre)) memInstancia.agregarVariable(instr.nombre, valor);
    }
  }

  // new Semaphore(permisos, fuerte?)
  parseNewSemaphore() {
    this.expect(TK.NEW);
    this.expect(TK.TYPE_SEMAPHORE);
    this.expect(TK.LPAREN);
    const permisos = this.expect(TK.NUMBER).value;
    let fuerte = false;
    if (this.match(TK.COMMA)) {
      fuerte = this.expect(TK.BOOL).value;
    }
    this.expect(TK.RPAREN);
    return new Semaphore(permisos, fuerte);
  }

  // new Semaphore[k](permisos, fuerte?)
  parseNewSemaphoreArray() {
    this.expect(TK.NEW);
    this.expect(TK.TYPE_SEMAPHORE);
    this.expect(TK.LBRACKET);
    const cantidad = this.expect(TK.NUMBER).value;
    this.expect(TK.RBRACKET);
    this.expect(TK.LPAREN);
    const permisos = this.expect(TK.NUMBER).value;
    let fuerte = false;
    if (this.match(TK.COMMA)) {
      fuerte = this.expect(TK.BOOL).value;
    }
    this.expect(TK.RPAREN);
    return Array.from({ length: cantidad }, () => new Semaphore(permisos, fuerte));
  }

  parseFunction() {
    // atomic function ... o function ...
    const esAtomica = this.match(TK.ATOMIC);
    this.expect(TK.FUNCTION);

    // Tipo de retorno opcional: function Int foo(...) o function foo(...)
    if (this.isType(this.peek().type)) this.advance();

    const nombre = this.expect(TK.IDENT).value;
    this.expect(TK.LPAREN);

    // Parámetros: tipo? nombre, tipo? nombre, ...
    const params = [];
    while (!this.check(TK.RPAREN) && !this.check(TK.EOF)) {
      if (this.isType(this.peek().type)) this.advance(); // consume tipo opcional
      params.push(this.expect(TK.IDENT).value);
      this.match(TK.COMMA);
    }
    this.expect(TK.RPAREN);
    this.expect(TK.LBRACE);

    const instrucciones = this.parseBody(); // sin FinDeBloque — el Return lo termina

    this.funciones[nombre] = { params, instrucciones, atomic: !!esAtomica };
  }

  // process Nombre(c1, c2) { ... }
  // Crea exactamente 1 hilo con los canales pasados como variables locales.
  // Los Thread(N){...} dentro del proceso se parsean inline como statements normales.
  parseProcess() {
    this.expect(TK.PROCESS);
    const nombre = this.expect(TK.IDENT).value;
    this.expect(TK.LPAREN);
    const params = [];
    while (!this.check(TK.RPAREN) && !this.check(TK.EOF)) {
      params.push(this.expect(TK.IDENT).value);
      this.match(TK.COMMA);
    }
    this.expect(TK.RPAREN);
    this.expect(TK.LBRACE);

    const instrucciones = this.parseBody();
    instrucciones.push(new FinDeBloque());

    return { tipo: 'process', nombre, params, instrucciones };
  }

  parseThread() {
    this.expect(TK.THREAD);
    this.expect(TK.LPAREN);

    const numTok = this.advance();
    const rawNum = numTok.value;

    let nombre = null;
    if (this.match(TK.COMMA)) {
      nombre = this.advance().value; // STRING o IDENT
    }

    this.expect(TK.RPAREN);
    this.expect(TK.LBRACE);
    const instrucciones = this.parseBlock(); // FinDeBloque sentinel al final
    return { rawNum, nombre, instrucciones };
  }

  // Como parseThread pero además captura el rango de líneas del bloque para re-parseo dinámico
  parseThreadConTexto() {
    this.expect(TK.THREAD);
    this.expect(TK.LPAREN);

    const numTok = this.advance();
    const rawNum = numTok.value;

    let nombre = null;
    if (this.match(TK.COMMA)) {
      nombre = this.advance().value; // STRING o IDENT
    }

    this.expect(TK.RPAREN);
    this.expect(TK.LBRACE);

    // Contar llaves para encontrar el RBRACE que cierra este bloque
    const posInicio = this.pos;
    let depth = 1, posFin = this.pos;
    while (depth > 0 && posFin < this.tokens.length) {
      if (this.tokens[posFin].type === TK.LBRACE) depth++;
      if (this.tokens[posFin].type === TK.RBRACE) depth--;
      posFin++;
    }
    // El texto entre las llaves, recortado del texto del que salieron estos
    // tokens (no del programa completo: si este thread está dentro de otro
    // thread dinámico, los tokens salen del bloque re-parseado de ese)
    const cierre = this.tokens[posFin - 1];
    const textoBloque = this.fuente ? this.fuente.slice(this.tokens[posInicio].inicio, cierre.inicio) : '';

    const instrucciones = this.parseBlock(); // FinDeBloque sentinel al final
    return { rawNum, nombre, instrucciones, textoBloque };
  }

  // Parsea statements hasta RBRACE, consume el RBRACE
  parseBody() {
    const result = [];
    while (!this.check(TK.RBRACE) && !this.check(TK.EOF)) {
      result.push(...this.parseStatement());
    }
    this.match(TK.RBRACE);
    return result;
  }

  // Como parseBody pero agrega FinDeBloque al final (para bloques de control)
  parseBlock() {
    const result = this.parseBody();
    result.push(new FinDeBloque());
    return result;
  }

  // ── Statements ─────────────────────────────────────────────────────────────

  parseStatement() {
    const tok = this.peek();

    switch (tok.type) {
      case TK.LOCAL:   return this.parseLocal();
      case TK.IF:      return this.parseIf();
      case TK.ELSE:    return this.parseElse();
      case TK.WHILE:   return this.parseWhile();
      case TK.FOR:     return this.parseFor();
      case TK.FOREACH: return this.parseForeach();
      case TK.REPEAT:  return this.parseRepeat();
      case TK.RETURN:  return this.parseReturn();
      case TK.THREAD:  return this.parseLanzarThreads();
      default:         return this.parseExprStatement();
    }
  }

  // Thread(N) { } o Thread(N, 'nombre') { } como statement — se ejecuta en runtime
  parseLanzarThreads() {
    const { rawNum, nombre, textoBloque } = this.parseThreadConTexto();
    const mem      = this.mem;
    const consola  = this.consola;
    const limite   = this.limite;
    const textoRaw = this.textoRaw;

    // instruccionesFn re-parsea el bloque cada vez → instrucciones frescas por hijo
    // Wrapeamos en "Thread(1){ <bloque> }" para poder parsearlo como programa completo
    const instruccionesFn = () => {
      const wrapper = `Thread(1){\n${textoBloque}\n}`;
      const tk2 = tokenizar(wrapper);
      const fc2 = {}, cl2 = {}, mo2 = {};
      // Heredar definiciones de clases/monitores/funciones del contexto actual
      if (textoRaw) {
        const tkCtx = tokenizar(textoRaw);
        new Parser(tkCtx, mem, consola, limite, fc2, cl2, mo2, textoRaw).parseProgram();
      }
      const p2 = new Parser(tk2, mem, consola, limite, fc2, cl2, mo2, textoRaw, wrapper);
      const { threads: t2 } = p2.parseProgram();
      return t2[0]?.instrucciones ?? [];
    };

    return [new LanzarThreads([{ rawNum, nombre, instruccionesFn }])];
  }

  parseLocal() {
    this.expect(TK.LOCAL);

    // local Channel c = new Channel()
    if (this.check(TK.TYPE_CHANNEL)) {
      this.advance();
      const name = this.expect(TK.IDENT).value;
      this.expect(TK.ASSIGN);
      this.expect(TK.NEW);
      this.expect(TK.TYPE_CHANNEL);
      this.expect(TK.LPAREN);
      this.expect(TK.RPAREN);
      this.match(TK.SEMICOLON);
      return [new InicializarLocal(name, new NuevoCanal())];
    }

    // Detectar si el tipo es un nombre de clase: local NombreClase c = new NombreClase(args)
    if (this.check(TK.IDENT) && this.clases[this.peek().value]) {
      const nombreClase = this.advance().value;
      const name        = this.expect(TK.IDENT).value;
      this.expect(TK.ASSIGN);
      const expr = this._parseNewInstanciaExpr(nombreClase);
      this.match(TK.SEMICOLON);
      return [new InicializarLocal(name, expr)];
    }

    // Consume tipo simple opcional
    if (this.isType(this.peek().type)) this.advance();

    const name = this.expect(TK.IDENT).value;

    if (this.match(TK.ASSIGN)) {
      const expr = this.parseExpr();
      this.match(TK.SEMICOLON);
      return [new InicializarLocal(name, expr)];
    }

    this.match(TK.SEMICOLON);
    return [new InicializarLocal(name, new Literal(0))];
  }

  // Parsea new NombreClase(args) como expresión con interleaving.
  _parseNewInstanciaExpr(nombreClase) {
    this.expect(TK.NEW);
    this.expect(TK.IDENT); // consume el nombre de la clase
    this.expect(TK.LPAREN);
    const args = [];
    while (!this.check(TK.RPAREN) && !this.check(TK.EOF)) {
      args.push(this.parseExpr());
      this.match(TK.COMMA);
    }
    this.expect(TK.RPAREN);
    return new NuevaInstancia(nombreClase, args);
  }

  parseIf() {
    this.expect(TK.IF);
    this.expect(TK.LPAREN);
    const cond = this.parseExpr();
    this.expect(TK.RPAREN);
    this.expect(TK.LBRACE);
    return [new Condicional(cond), ...this.parseBlock()];
  }

  parseElse() {
    this.expect(TK.ELSE);
    this.expect(TK.LBRACE);
    return [new Else(), ...this.parseBlock()];
  }

  parseWhile() {
    this.expect(TK.WHILE);
    this.expect(TK.LPAREN);
    const cond = this.parseExpr();
    this.expect(TK.RPAREN);
    this.expect(TK.LBRACE);
    return [new While(cond, this.limite), ...this.parseBlock()];
  }

  parseFor() {
    this.expect(TK.FOR);
    this.expect(TK.LPAREN);

    // Detectar foreach: IDENT ':' expr  (sin tipo declarado)
    if (this.check(TK.IDENT) && this.peekAt(1)?.type === TK.COLON) {
      const varName = this.advance().value;
      this.advance(); // COLON
      const listaExpr = this.parseExpr();
      this.expect(TK.RPAREN);
      this.expect(TK.LBRACE);
      return [new ForEach(varName, listaExpr, this.limite), ...this.parseBlock()];
    }

    // for clásico: init ; cond ; incr
    const init = this.parseForInit();
    this.expect(TK.SEMICOLON);
    const cond = this.parseExpr();
    this.expect(TK.SEMICOLON);
    const incr = this.parseExpr();
    this.expect(TK.RPAREN);
    this.expect(TK.LBRACE);
    return [new For(init, cond, incr, this.limite), ...this.parseBlock()];
  }

  parseForeach() {
    // Si el lexer emite FOREACH como keyword separado
    this.advance();
    this.expect(TK.LPAREN);
    const varName = this.expect(TK.IDENT).value;
    this.expect(TK.COLON);
    const listaExpr = this.parseExpr();
    this.expect(TK.RPAREN);
    this.expect(TK.LBRACE);
    return [new ForEach(varName, listaExpr, this.limite), ...this.parseBlock()];
  }

  parseForInit() {
    if (this.check(TK.LOCAL)) {
      this.advance();
      if (this.isType(this.peek().type)) this.advance();
      const name = this.expect(TK.IDENT).value;
      this.expect(TK.ASSIGN);
      return new InicializarLocal(name, this.parseExpr());
    }
    return this.parseExpr();
  }

  parseReturn() {
    this.expect(TK.RETURN);
    // return sin expresión es válido (retorna null)
    if (this.check(TK.SEMICOLON) || this.check(TK.RBRACE) || this.check(TK.EOF)) {
      this.match(TK.SEMICOLON);
      return [new Return(new Literal(null))];
    }
    const expr = this.parseExpr();
    this.match(TK.SEMICOLON);
    return [new Return(expr)];
  }

  parseRepeat() {
    this.expect(TK.REPEAT);
    this.expect(TK.LPAREN);
    const expr = this.parseExpr();
    this.expect(TK.RPAREN);
    this.expect(TK.LBRACE);
    return [new Repeat(expr, this.limite), ...this.parseBlock()];
  }

  parseExprStatement() {
    const expr = this.parseExpr();
    this.match(TK.SEMICOLON);
    return [expr];
  }

  // ── Expresiones (precedencia de baja a alta) ───────────────────────────────

  parseExpr() { return this.parseAssignment(); }

  parseAssignment() {
    const saved = this.pos;

    if (this.check(TK.IDENT)) {
      const name = this.advance().value;

      // name[idx] = expr
      if (this.check(TK.LBRACKET)) {
        this.advance();
        const idx = this.parseExpr();
        this.expect(TK.RBRACKET);
        if (this.check(TK.ASSIGN)) {
          this.advance();
          return new EscrituraIndexada(name, idx, this.parseExpr());
        }
        this.pos = saved;
      // name.campo = expr  (escritura de campo de Request)
      } else if (this.check(TK.DOT)) {
        this.advance();
        const campo = this.expect(TK.IDENT).value;
        if (this.check(TK.ASSIGN)) {
          this.advance();
          return new EscrituraCampo(new Lectura(name), campo, this.parseExpr());
        }
        this.pos = saved;
      // name = expr  (solo = simple, no ==)
      } else if (this.check(TK.ASSIGN)) {
        this.advance();
        return new Escritura(name, this.parseExpr());
      } else {
        this.pos = saved;
      }
    }

    return this.parseOr();
  }

  parseOr() {
    let left = this.parseAnd();
    while (this.match(TK.OR)) left = new OLogico(left, this.parseAnd());
    return left;
  }

  parseAnd() {
    let left = this.parseEquality();
    while (this.match(TK.AND)) left = new YLogico(left, this.parseEquality());
    return left;
  }

  parseEquality() {
    let left = this.parseComparison();
    let tok;
    while ((tok = this.match(TK.EQ, TK.NEQ))) {
      const right = this.parseComparison();
      left = tok.type === TK.EQ ? new Igualdad(left, right) : new Desigualdad(left, right);
    }
    return left;
  }

  parseComparison() {
    let left = this.parseAdditive();
    let tok;
    while ((tok = this.match(TK.LT, TK.GT, TK.LTE, TK.GTE))) {
      const right = this.parseAdditive();
      if      (tok.type === TK.LT)  left = new Menor(left, right);
      else if (tok.type === TK.GT)  left = new Mayor(left, right);
      else if (tok.type === TK.LTE) left = new MenorOIgual(left, right);
      else                          left = new MayorOIgual(left, right);
    }
    return left;
  }

  parseAdditive() {
    let left = this.parseMultiplicative();
    let tok;
    while ((tok = this.match(TK.PLUS, TK.MINUS))) {
      const right = this.parseMultiplicative();
      left = tok.type === TK.PLUS ? new Sumar(left, right) : new Restar(left, right);
    }
    return left;
  }

  parseMultiplicative() {
    let left = this.parseUnary();
    let tok;
    while ((tok = this.match(TK.STAR, TK.SLASH, TK.PERCENT))) {
      const right = this.parseUnary();
      left = tok.type === TK.STAR    ? new Multiplicar(left, right)
           : tok.type === TK.SLASH   ? new Dividir(left, right)
           :                           new Modulo(left, right);
    }
    return left;
  }

  parseUnary() {
    if (this.match(TK.NOT))   return new Negacion(this.parseUnary());
    if (this.match(TK.MINUS)) return new Restar(new Literal(0), this.parseUnary());
    return this.parsePostfix();
  }

  parsePostfix() {
    let expr = this.parsePrimary();

    while (true) {
      if (this.check(TK.DOT)) {
        this.advance();
        const method = this.expect(TK.IDENT).value;
        let args = [];
        const tieneLlamada = !!this.match(TK.LPAREN);
        if (tieneLlamada) {
          while (!this.check(TK.RPAREN) && !this.check(TK.EOF)) {
            args.push(this.parseExpr());
            this.match(TK.COMMA);
          }
          this.expect(TK.RPAREN);
        }
        if (method === 'acquire') {
          expr = new Acquire(expr);
        } else if (method === 'release') {
          expr = new Release(expr);
        } else if (method === 'send') {
          const arg = args.length > 0 ? args[0] : new Literal(null);
          expr = new Send(expr, arg);
        } else if (method === 'receive') {
          expr = new Receive(expr);
        } else if (method === 'wait' || method === 'notify' || method === 'notifyAll') {
          // condicion.wait() usa esa variable de condición; this.wait() usa la implícita del monitor
          const condicion = new LecturaCondicion(expr instanceof Lectura ? expr.variable : '_default');
          expr = method === 'wait'   ? new Wait(condicion)
               : method === 'notify' ? new Notify(condicion)
               :                       new NotifyAll(condicion);
        } else if (tieneLlamada) {
          // Con paréntesis: puede ser método de instancia o método built-in (length, etc.)
          // LlamadaMetodo hace dispatch en runtime según el tipo del objeto
          expr = new LlamadaMetodo(expr, method, args);
        } else {
          // Sin paréntesis: propiedad (ej: lista.length)
          expr = new AccesoMetodo(expr, method, args);
        }

      } else if (this.check(TK.LBRACKET)) {
        // Lectura indexada: solo llega acá si parseAssignment no tomó el control
        this.advance();
        const idx = this.parseExpr();
        this.expect(TK.RBRACKET);
        const nombre = expr instanceof Lectura ? expr.variable : expr.toString();
        expr = new LecturaIndexada(nombre, idx);

      } else {
        break;
      }
    }

    return expr;
  }

  parsePrimary() {
    const tok = this.peek();

    if (tok.type === TK.NUMBER) { this.advance(); return new Literal(tok.value); }
    if (tok.type === TK.STRING) { this.advance(); return new Literal(tok.value); }
    if (tok.type === TK.BOOL)   { this.advance(); return new Literal(tok.value); }

    if (tok.type === TK.LPAREN) {
      this.advance();
      const expr = this.parseExpr();
      this.expect(TK.RPAREN);
      return expr;
    }

    if (tok.type === TK.THIS) {
      this.advance();
      return new LecturaThis();
    }

    // new Request()
    if (tok.type === TK.NEW) {
      this.advance();
      const typeTok = this.peek();
      if (typeTok.type === TK.IDENT && typeTok.value === 'Request') {
        this.advance();
        this.expect(TK.LPAREN);
        this.expect(TK.RPAREN);
        return new NuevoRequest();
      }
      // new Channel() como expresión (para local Channel c = new Channel() ya manejado,
      // pero por si acaso se usa en otro contexto)
      if (typeTok.type === TK.TYPE_CHANNEL) {
        this.advance();
        this.expect(TK.LPAREN);
        this.expect(TK.RPAREN);
        return new NuevoCanal();
      }
      throw ErrorSimulador.parse(`Se esperaba Request o Channel después de 'new'`, typeTok.line);
    }

    if (tok.type === TK.LBRACKET) {
      this.advance();
      const items = [];
      while (!this.check(TK.RBRACKET) && !this.check(TK.EOF)) {
        items.push(this.parseExpr());
        this.match(TK.COMMA);
      }
      this.expect(TK.RBRACKET);
      return new ListaLiteral(items);
    }

    if (tok.type === TK.IDENT) {
      this.advance();
      const name = tok.value;

      // Built-ins que se parsean como expresión
      if (this.check(TK.LPAREN)) {
        this.advance();
        if (name === 'print') {
          const arg = this.parseExpr();
          this.expect(TK.RPAREN);
          return new Imprimir(arg, this.consola);
        }
        if (name === 'maximum') {
          const arg = this.parseExpr();
          this.expect(TK.RPAREN);
          return new Maximo(arg);
        }
        if (name === 'getId') {
          this.expect(TK.RPAREN);
          return new GetId();
        }
        if (name === 'getIndex') {
          this.expect(TK.RPAREN);
          return new GetIndex();
        }
        if (name === 'sleep') {
          const n = this.parseExpr();
          this.expect(TK.RPAREN);
          return new Sleep(n);
        }
        // wait/notify/notifyAll sin receptor explícito — usan condición default
        if (name === 'wait') {
          this.expect(TK.RPAREN);
          return new Wait(new LecturaCondicion('_default'));
        }
        if (name === 'notify') {
          this.expect(TK.RPAREN);
          return new Notify(new LecturaCondicion('_default'));
        }
        if (name === 'notifyAll') {
          this.expect(TK.RPAREN);
          return new NotifyAll(new LecturaCondicion('_default'));
        }
        // Otro método del mismo objeto, llamado sin `this.` (como en Java)
        if (this.tipoActual && this.declarados().metodos.get(this.tipoActual)?.has(name)) {
          return new LlamadaMetodo(new LecturaThis(), name, this.parseArgumentos());
        }
        // Función definida por el usuario (puede estar declarada más abajo:
        // LlamadaFuncion la busca en la tabla recién al ejecutarse)
        if (this.funciones[name] || this.declarados().funciones.has(name)) {
          return new LlamadaFuncion(name, this.parseArgumentos(), this.funciones);
        }
        throw ErrorSimulador.parse(`La función "${name}" no existe`, tok.line);
      }

      return new Lectura(name);
    }

    throw ErrorSimulador.parse(
      `Token inesperado: '${tok.value}'`,
      tok.line
    );
  }
}

// ─── API pública ──────────────────────────────────────────────────────────────

// El mismo texto se tokeniza muchas veces: una por hilo en cada parseo (para
// darle a cada uno instrucciones propias), y el Explorador re-parsea en cada
// ejecución. Tokenizar es lo más caro de parsear, y el parser solo lee los
// tokens, así que se reusan.
const tokensPorTexto = new Map();
function tokenizar(texto) {
  let tokens = tokensPorTexto.get(texto);
  if (!tokens) {
    if (tokensPorTexto.size >= 32) tokensPorTexto.clear();
    tokens = new Lexer(texto).tokenize();
    tokensPorTexto.set(texto, tokens);
  }
  return tokens;
}

export function parsear(textoRaw, mem, consola, limiteRepeticiones) {
  // Primera pasada: obtener globals, threads, funciones y clases
  const tokens    = tokenizar(textoRaw);
  const funciones = {};
  const clases    = {};
  const monitores = {};
  const parser = new Parser(tokens, mem, consola, limiteRepeticiones, funciones, clases, monitores, textoRaw);
  const { globals, threads } = parser.parseProgram();

  // Inicializar variables globales (incluye instancias creadas eager)
  for (const { name, value } of globals) {
    if (value !== undefined) mem.agregarVariable(name, value);
  }

  // Crear hilos
  let idThread = 0;
  const hilos = [];

  for (let ti = 0; ti < threads.length; ti++) {
    const threadDef = threads[ti];

    // process Nombre(c1, c2) { ... } — 1 hilo, canales inyectados como locales
    if (threadDef.tipo === 'process') {
      const { nombre, params } = threadDef;
      const tokensCopia    = tokenizar(textoRaw);
      const funcionesCopia = {};
      const clasesCopia    = {};
      const monitoresCopia = {};
      const parserCopia    = new Parser(tokensCopia, mem, consola, limiteRepeticiones, funcionesCopia, clasesCopia, monitoresCopia, textoRaw);
      const { threads: threadsCopia } = parserCopia.parseProgram();
      const memLocal = new Memoria();
      // Inyectar cada canal/variable como local con el mismo nombre
      for (const p of params) {
        if (mem.hayVariable(p)) memLocal.agregarVariable(p, mem.verValor(p));
      }

      hilos.push(new Hilo(
        idThread++,
        memLocal,
        mem,
        threadsCopia[ti].instrucciones,
        funcionesCopia,
        nombre ?? null,
        clasesCopia,
        monitoresCopia,
        0, // un process es un único thread: getIndex() = 0
      ));
      continue;
    }

    // Thread(N) o Thread(N, 'nombre') — N hilos
    const { rawNum, nombre } = threadDef;
    const esNumero = typeof rawNum === 'number' || !isNaN(Number(rawNum));
    if (!esNumero && !mem.hayVariable(rawNum)) {
      throw ErrorSimulador.parse(`Thread(${rawNum}): "${rawNum}" no está declarada (tiene que ser un número o una global)`);
    }
    const num = esNumero ? Number(rawNum) : mem.verValor(rawNum);

    for (let i = 0; i < num; i++) {
      // Re-parsear por cada hilo para que cada uno tenga sus propias
      // instancias de instrucción y no compartan estado (resuelto, resultado, etc.)
      // Tanto funciones como clases se re-parsean: sus instrucciones son estado mutable.
      const tokensCopia    = tokenizar(textoRaw);
      const funcionesCopia  = {};
      const clasesCopia     = {};
      const monitoresCopia  = {};
      // textoRaw hace falta para los Thread(...) anidados: se re-parsean desde el texto fuente
      const parserCopia     = new Parser(tokensCopia, mem, consola, limiteRepeticiones, funcionesCopia, clasesCopia, monitoresCopia, textoRaw);
      const { threads: threadsCopia } = parserCopia.parseProgram();
      hilos.push(new Hilo(
        idThread++,
        new Memoria(),
        mem,
        threadsCopia[ti].instrucciones,
        funcionesCopia,
        nombre ?? null,
        clasesCopia,
        monitoresCopia,
        i,
      ));
    }
  }

  return hilos;
}

// Mantenida para compatibilidad con DeclaracionVariableLocal
export function manejarMemoria(string, mem) {
  if (string.startsWith("Int")) {
    const vari = string.substring(3).replace(";", "").split("=");
    mem.agregarVariable(vari[0], parseInt(vari[1]));
  }
  if (string.startsWith("String")) {
    const vari = string.substring(6).replace(";", "").split("=");
    mem.agregarVariable(vari[0], vari[1]);
  }
  if (string.startsWith("Bool")) {
    const vari = string.substring(4).replace(";", "").split("=");
    mem.agregarVariable(vari[0], vari[1] === "true");
  }
  if (string.startsWith("List")) {
    const vari = string.substring(4).replace(";", "").split("=");
    mem.agregarVariable(vari[0], eval(vari[1]));
  }
}
