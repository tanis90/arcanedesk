/**
 * Zero-RCE recursive-descent sandbox parser for clean-room D&D 5e automation DSL.
 * Uses pure tokenization and whitelisted constructor dispatch only.
 */
import * as dslNamespace from "../dsl.mjs";
import {
  ALLOWED_DSL_FUNCTIONS,
  classifyCompilerError,
  createDiagnostic,
  suggestClosest,
} from "../diagnostics/diagnostics.mjs";

const MAX_RECURSION_DEPTH = 64;
const MAX_COLLECTION_ELEMENTS = 4096;
const MAX_SOURCE_LENGTH = 512 * 1024;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const FORBIDDEN_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "continue",
  "debugger",
  "delete",
  "do",
  "else",
  "eval",
  "finally",
  "for",
  "function",
  "if",
  "in",
  "instanceof",
  "let",
  "new",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

const FORBIDDEN_GLOBALS = new Set([
  "Function",
  "Object",
  "Array",
  "Proxy",
  "Reflect",
  "Promise",
  "Symbol",
  "global",
  "globalThis",
  "window",
  "document",
  "process",
  "require",
  "module",
  "exports",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "Buffer",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "queueMicrotask",
]);

const OPERATION_FUNCTION_CONFUSIONS = Object.freeze({
  damage: `operation("damage", { id: "cast:damage", target: "target:cast", formula: dice(1, 8), damageTypes: ["fire"] })`,
  healing: `operation("healing", { id: "use:heal", target: "target:self", formula: dice(1, 10), healingTypes: ["healing"] })`,
  heal: `operation("healing", { id: "use:heal", target: "target:self", formula: dice(1, 10), healingTypes: ["healing"] })`,
  savingThrow: `operation("saving-throw", { id: "cast:save", target: "target:cast", ability: ["dex"], onSave: "half" })`,
  save: `operation("saving-throw", { id: "cast:save", target: "target:cast", ability: ["dex"], onSave: "half" })`,
  attackRoll: `operation("attack-roll", { id: "cast:attack", target: "target:cast", attack: { source: "spellcasting", range: "ranged" } })`,
  attack: `operation("attack-roll", { id: "cast:attack", target: "target:cast", attack: { source: "spellcasting", range: "ranged" } })`,
  applyArtifact: `operation("apply-artifact", { id: "cast:apply", artifactId: "my-effect", target: "target:cast" })`,
  createArtifact: `operation("create-artifact", { id: "cast:create", artifactId: "my-zone", target: "target:zone" })`,
  grantTemporaryHp: `operation("grant-temporary-hp", { id: "use:temphp", target: "target:self", formula: constant(5) })`,
});

const WHITELISTED_FUNCTIONS = new Map(
  Object.entries(dslNamespace).filter(([, fn]) => typeof fn === "function"),
);

export class DslParseError extends Error {
  constructor(diagnostic) {
    super(diagnostic.message);
    this.name = "DslParseError";
    this.stage = diagnostic.stage ?? "parse";
    this.code = diagnostic.code;
    this.path = diagnostic.path;
    this.diagnostics = [diagnostic];
  }
}

function throwParseDiagnostic({
  stage = "parse",
  line,
  column,
  path,
  code,
  message,
  didYouMean,
  allowedValues,
  fixHint,
}) {
  const locationSuffix = line !== undefined && column !== undefined
    ? ` (line ${line}, col ${column})`
    : "";
  const effectivePath = path ?? (
    line !== undefined && column !== undefined
      ? `$:L${line}:C${column}`
      : "$"
  );
  throw new DslParseError(
    createDiagnostic({
      stage,
      path: effectivePath,
      code,
      message: `${message}${locationSuffix}`,
      didYouMean,
      allowedValues,
      fixHint,
    }),
  );
}

function stripOptionalMarkdownFence(raw) {
  const match = /^(\s*)```(?:js|javascript|mjs|ts|typescript)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```\s*$/.exec(raw);
  if (!match) return raw;
  // Preserve line numbering by keeping the leading newline structure
  const leadingNewlines = (match[1].match(/\n/g) ?? []).length + 1;
  return `${"\n".repeat(leadingNewlines)}${match[2]}\n`;
}

function isIdentifierStart(ch) {
  return (
    (ch >= "A" && ch <= "Z")
    || (ch >= "a" && ch <= "z")
    || ch === "_"
    || ch === "$"
  );
}

function isIdentifierPart(ch) {
  return isIdentifierStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch) {
  return ch >= "0" && ch <= "9";
}

function tokenizeDsl(source) {
  const tokens = [];
  const length = source.length;
  let index = 0;
  let line = 1;
  let column = 1;

  const advance = () => {
    const ch = source[index];
    index += 1;
    if (ch === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
    return ch;
  };

  const peek = (offset = 0) => source[index + offset] ?? "";

  const readEscapeSequence = (startLine, startCol) => {
    const esc = advance();
    switch (esc) {
      case "n": return "\n";
      case "r": return "\r";
      case "t": return "\t";
      case "b": return "\b";
      case "f": return "\f";
      case "v": return "\v";
      case "0": return "\0";
      case "\\": return "\\";
      case "'": return "'";
      case '"': return '"';
      case "`": return "`";
      case "$": return "$";
      case "x": {
        const hex = source.slice(index, index + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
          throwParseDiagnostic({
            line: startLine,
            column: startCol,
            code: "INVALID_STRING_ESCAPE",
            message: `Invalid \\x escape sequence in string literal`,
          });
        }
        advance();
        advance();
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      case "u": {
        if (peek() === "{") {
          advance(); // '{'
          let hex = "";
          while (index < length && peek() !== "}") {
            hex += advance();
          }
          if (peek() !== "}" || !/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            throwParseDiagnostic({
              line: startLine,
              column: startCol,
              code: "INVALID_UNICODE_ESCAPE",
              message: `Invalid \\u{...} unicode escape sequence in string literal`,
            });
          }
          advance(); // '}'
          const codePoint = Number.parseInt(hex, 16);
          if (codePoint > 0x10ffff) {
            throwParseDiagnostic({
              line: startLine,
              column: startCol,
              code: "INVALID_UNICODE_ESCAPE",
              message: `Unicode code point out of range in string literal`,
            });
          }
          return String.fromCodePoint(codePoint);
        }
        const hex = source.slice(index, index + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throwParseDiagnostic({
            line: startLine,
            column: startCol,
            code: "INVALID_UNICODE_ESCAPE",
            message: `Invalid \\uHHHH escape sequence in string literal`,
          });
        }
        for (let k = 0; k < 4; k += 1) advance();
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      default:
        return esc;
    }
  };

  while (index < length) {
    const ch = peek();

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance();
      continue;
    }

    // Single-line comment
    if (ch === "/" && peek(1) === "/") {
      advance();
      advance();
      while (index < length && peek() !== "\n") {
        advance();
      }
      continue;
    }

    // Multi-line comment
    if (ch === "/" && peek(1) === "*") {
      const startLine = line;
      const startCol = column;
      advance();
      advance();
      let closed = false;
      while (index < length) {
        if (peek() === "*" && peek(1) === "/") {
          advance();
          advance();
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        throwParseDiagnostic({
          line: startLine,
          column: startCol,
          code: "UNTERMINATED_COMMENT",
          message: "Unterminated block comment /* ... */",
        });
      }
      continue;
    }

    const startLine = line;
    const startCol = column;

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = advance();
      let value = "";
      let closed = false;
      while (index < length) {
        const cur = peek();
        if (cur === quote) {
          advance();
          closed = true;
          break;
        }
        if (cur === "\n" || cur === "\r") {
          throwParseDiagnostic({
            line: startLine,
            column: startCol,
            code: "UNTERMINATED_STRING",
            message: "Unterminated string literal before newline",
          });
        }
        if (cur === "\\") {
          advance();
          value += readEscapeSequence(line, column);
        } else {
          value += advance();
        }
      }
      if (!closed) {
        throwParseDiagnostic({
          line: startLine,
          column: startCol,
          code: "UNTERMINATED_STRING",
          message: "Unterminated string literal",
        });
      }
      tokens.push({ type: "string", value, line: startLine, column: startCol });
      continue;
    }

    // Static template literal `...`
    if (ch === "`") {
      advance();
      let value = "";
      let closed = false;
      while (index < length) {
        const cur = peek();
        if (cur === "`") {
          advance();
          closed = true;
          break;
        }
        if (cur === "$" && peek(1) === "{") {
          throwParseDiagnostic({
            line,
            column,
            code: "DYNAMIC_TEMPLATE_FORBIDDEN",
            message: "Template literal interpolation (${...}) is forbidden in clean-room DSL",
            fixHint: "Use static string literals or DSL ValueExpressions (e.g. add(), dice(), classLevel()) instead of ${...} interpolation.",
          });
        }
        if (cur === "\\") {
          advance();
          value += readEscapeSequence(line, column);
        } else {
          value += advance();
        }
      }
      if (!closed) {
        throwParseDiagnostic({
          line: startLine,
          column: startCol,
          code: "UNTERMINATED_TEMPLATE_STRING",
          message: "Unterminated template literal",
        });
      }
      tokens.push({ type: "string", value, line: startLine, column: startCol });
      continue;
    }

    // Numbers
    if (isDigit(ch)) {
      let raw = "";
      while (index < length && (isDigit(peek()) || peek() === "_")) {
        const c = advance();
        if (c !== "_") raw += c;
      }
      if (peek() === "." && isDigit(peek(1))) {
        raw += advance(); // '.'
        while (index < length && (isDigit(peek()) || peek() === "_")) {
          const c = advance();
          if (c !== "_") raw += c;
        }
      }
      if (peek() === "e" || peek() === "E") {
        raw += advance();
        if (peek() === "+" || peek() === "-") raw += advance();
        if (!isDigit(peek())) {
          throwParseDiagnostic({
            line: startLine,
            column: startCol,
            code: "INVALID_NUMBER",
            message: `Invalid numeric exponent in ${raw}`,
          });
        }
        while (index < length && isDigit(peek())) {
          raw += advance();
        }
      }
      if (isIdentifierStart(peek())) {
        throwParseDiagnostic({
          line: startLine,
          column: startCol,
          code: "INVALID_NUMBER",
          message: `Unexpected identifier character immediately after number literal ${raw}`,
        });
      }
      const numeric = Number(raw);
      if (!Number.isFinite(numeric)) {
        throwParseDiagnostic({
          line: startLine,
          column: startCol,
          code: "INVALID_NUMBER",
          message: `Non-finite numeric literal ${raw}`,
        });
      }
      tokens.push({ type: "number", value: numeric, line: startLine, column: startCol });
      continue;
    }

    // Identifiers and keywords
    if (isIdentifierStart(ch)) {
      let value = "";
      while (index < length && isIdentifierPart(peek())) {
        value += advance();
      }
      tokens.push({ type: "ident", value, line: startLine, column: startCol });
      continue;
    }

    // Multi-char punctuation
    if (ch === "." && peek(1) === "." && peek(2) === ".") {
      advance();
      advance();
      advance();
      tokens.push({ type: "punct", value: "...", line: startLine, column: startCol });
      continue;
    }
    if (ch === "=" && peek(1) === ">") {
      advance();
      advance();
      tokens.push({ type: "punct", value: "=>", line: startLine, column: startCol });
      continue;
    }

    // Single-char punctuation
    if ("()[]{},:;=.+-".includes(ch)) {
      advance();
      tokens.push({ type: "punct", value: ch, line: startLine, column: startCol });
      continue;
    }

    // Forbidden operators (*, /, ?, !, &, |, <, >, etc.)
    const badChar = advance();
    const arithmeticHint = "*%/".includes(badChar)
      ? "JavaScript arithmetic operators (*, /, %) are not allowed in clean-room DSL; use multiply(...) or roundDown(...) DSL ValueExpressions instead."
      : "Only declarative DSL function calls, object/array literals, static primitives, and const bindings are allowed in clean-room DSL.";
    throwParseDiagnostic({
      line: startLine,
      column: startCol,
      code: "FORBIDDEN_SYNTAX",
      message: `Unsupported operator or character ${JSON.stringify(badChar)} in clean-room DSL`,
      fixHint: arithmeticHint,
    });
  }

  tokens.push({ type: "eof", value: "", line, column });
  return tokens;
}

function defineSafeProperty(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function parseDslSource(dslSource) {
  if (typeof dslSource !== "string") {
    throwParseDiagnostic({
      code: "INVALID_DSL_SOURCE",
      message: "dslSource must be a string",
    });
  }
  if (dslSource.length > MAX_SOURCE_LENGTH) {
    throwParseDiagnostic({
      code: "DSL_SOURCE_TOO_LARGE",
      message: `dslSource exceeds maximum size of ${MAX_SOURCE_LENGTH} characters`,
    });
  }

  const normalizedSource = stripOptionalMarkdownFence(dslSource);
  const tokens = tokenizeDsl(normalizedSource);
  let cursor = 0;
  let totalElements = 0;

  const fnScope = new Map(WHITELISTED_FUNCTIONS);
  const constEnv = new Map();

  const current = () => tokens[cursor];
  const peekToken = (offset = 1) => tokens[cursor + offset] ?? tokens[tokens.length - 1];
  const next = () => {
    const tok = tokens[cursor];
    if (tok.type !== "eof") cursor += 1;
    return tok;
  };

  const matchPunct = value => {
    if (current().type === "punct" && current().value === value) {
      next();
      return true;
    }
    return false;
  };

  const expectPunct = (value, hint) => {
    const tok = current();
    if (tok.type !== "punct" || tok.value !== value) {
      if (tok.type === "punct" && tok.value === "=>") {
        throwParseDiagnostic({
          line: tok.line,
          column: tok.column,
          code: "ARROW_FUNCTION_FORBIDDEN",
          message: "Arrow functions (=>) are forbidden in clean-room DSL",
          fixHint: "Clean-room DSL is purely declarative; remove custom functions and compose whitelisted DSL constructors.",
        });
      }
      throwParseDiagnostic({
        line: tok.line,
        column: tok.column,
        code: "DSL_SYNTAX_ERROR",
        message: `Expected ${JSON.stringify(value)} but found ${tok.type === "eof" ? "end of input" : JSON.stringify(tok.value)}`,
        fixHint: hint,
      });
    }
    return next();
  };

  const expectIdent = purpose => {
    const tok = current();
    if (tok.type !== "ident") {
      throwParseDiagnostic({
        line: tok.line,
        column: tok.column,
        code: "DSL_SYNTAX_ERROR",
        message: `Expected ${purpose} identifier but found ${tok.type === "eof" ? "end of input" : JSON.stringify(tok.value)}`,
      });
    }
    return next();
  };

  const consumeOptionalSemicolons = () => {
    while (matchPunct(";")) {
      // skip extra semicolons
    }
  };

  const bumpElementBudget = tok => {
    totalElements += 1;
    if (totalElements > MAX_COLLECTION_ELEMENTS) {
      throwParseDiagnostic({
        line: tok.line,
        column: tok.column,
        code: "COLLECTION_LIMIT_EXCEEDED",
        message: `DSL evaluation exceeded maximum collection element budget (${MAX_COLLECTION_ELEMENTS})`,
      });
    }
  };

  const assertNoForbiddenPostfix = () => {
    const tok = current();
    if (tok.type === "punct" && tok.value === ".") {
      throwParseDiagnostic({
        line: tok.line,
        column: tok.column,
        code: "PROPERTY_ACCESS_FORBIDDEN",
        message: "Property access (.) is forbidden in clean-room DSL",
        fixHint: "Pass plain objects and whitelisted DSL function calls directly without accessing object properties or methods.",
      });
    }
    if (tok.type === "punct" && tok.value === "[") {
      throwParseDiagnostic({
        line: tok.line,
        column: tok.column,
        code: "INDEX_ACCESS_FORBIDDEN",
        message: "Computed member/index access ([...]) is forbidden in clean-room DSL",
      });
    }
    if (tok.type === "punct" && tok.value === "(") {
      throwParseDiagnostic({
        line: tok.line,
        column: tok.column,
        code: "DYNAMIC_CALL_FORBIDDEN",
        message: "Dynamic or chained function invocation is forbidden in clean-room DSL",
        fixHint: "Only direct calls to whitelisted DSL constructors are permitted.",
      });
    }
    if (tok.type === "punct" && tok.value === "=>") {
      throwParseDiagnostic({
        line: tok.line,
        column: tok.column,
        code: "ARROW_FUNCTION_FORBIDDEN",
        message: "Arrow functions (=>) are forbidden in clean-room DSL",
      });
    }
    if (tok.type === "punct" && (tok.value === "+" || tok.value === "-")) {
      throwParseDiagnostic({
        line: tok.line,
        column: tok.column,
        code: "BINARY_ARITHMETIC_FORBIDDEN",
        message: `Binary operator ${JSON.stringify(tok.value)} is forbidden in clean-room DSL`,
        fixHint: tok.value === "+"
          ? "Use add(exprA, exprB) instead of binary +."
          : "Use add(exprA, multiply(constant(-1), exprB)) instead of binary -.",
      });
    }
  };

  function parseExpression(depth = 0) {
    if (depth > MAX_RECURSION_DEPTH) {
      const tok = current();
      throwParseDiagnostic({
        line: tok.line,
        column: tok.column,
        code: "MAX_DEPTH_EXCEEDED",
        message: `DSL expression nesting exceeds maximum depth (${MAX_RECURSION_DEPTH})`,
      });
    }
    const value = parsePrimary(depth);
    assertNoForbiddenPostfix();
    return value;
  }

  function parsePrimary(depth) {
    const tok = current();

    if (tok.type === "string" || tok.type === "number") {
      next();
      return tok.value;
    }

    // Unary - or +
    if (tok.type === "punct" && (tok.value === "-" || tok.value === "+")) {
      const op = next();
      const operand = parsePrimary(depth + 1);
      if (typeof operand !== "number" || !Number.isFinite(operand)) {
        throwParseDiagnostic({
          line: op.line,
          column: op.column,
          code: "INVALID_UNARY_OPERAND",
          message: `Unary ${op.value} requires a numeric literal`,
          fixHint: "To negate a DSL ValueExpression, use multiply(constant(-1), expr) or constant(-n).",
        });
      }
      return op.value === "-" ? -operand : operand;
    }

    // Reject parenthesized expressions / arrow functions `(...) => ...` or `(expr)`
    if (tok.type === "punct" && tok.value === "(") {
      next(); // '('
      if (matchPunct(")") && current().type === "punct" && current().value === "=>") {
        throwParseDiagnostic({
          line: tok.line,
          column: tok.column,
          code: "ARROW_FUNCTION_FORBIDDEN",
          message: "Arrow functions (() => ...) are forbidden in clean-room DSL",
        });
      }
      const inner = parseExpression(depth + 1);
      expectPunct(")");
      if (current().type === "punct" && current().value === "=>") {
        throwParseDiagnostic({
          line: tok.line,
          column: tok.column,
          code: "ARROW_FUNCTION_FORBIDDEN",
          message: "Arrow functions (=>) are forbidden in clean-room DSL",
        });
      }
      if (current().type === "punct" && current().value === "(") {
        throwParseDiagnostic({
          line: current().line,
          column: current().column,
          code: "DYNAMIC_CALL_FORBIDDEN",
          message: "Calling a parenthesized expression is forbidden in clean-room DSL",
        });
      }
      return inner;
    }

    // Array literal `[ ... ]`
    if (tok.type === "punct" && tok.value === "[") {
      return parseArrayLiteral(depth + 1);
    }

    // Object literal `{ ... }`
    if (tok.type === "punct" && tok.value === "{") {
      return parseObjectLiteral(depth + 1);
    }

    // Identifier, literal keyword, or DSL function call
    if (tok.type === "ident") {
      next();
      const name = tok.value;

      if (name === "true") return true;
      if (name === "false") return false;
      if (name === "null") return null;
      if (name === "undefined") return undefined;

      if (name === "import" && current().type === "punct" && current().value === "(") {
        throwParseDiagnostic({
          line: tok.line,
          column: tok.column,
          code: "DYNAMIC_IMPORT_FORBIDDEN",
          message: "Dynamic import(...) is forbidden in clean-room DSL",
        });
      }

      if (FORBIDDEN_KEYS.has(name)) {
        throwParseDiagnostic({
          line: tok.line,
          column: tok.column,
          code: "PROTOTYPE_POLLUTION_FORBIDDEN",
          message: `Identifier ${JSON.stringify(name)} is forbidden in clean-room DSL`,
        });
      }

      if (FORBIDDEN_KEYWORDS.has(name)) {
        throwParseDiagnostic({
          line: tok.line,
          column: tok.column,
          code: "FORBIDDEN_KEYWORD",
          message: `JavaScript keyword ${JSON.stringify(name)} is forbidden in clean-room DSL`,
          fixHint: name === "let" || name === "var"
            ? "Use const for local bindings in clean-room DSL."
            : "Clean-room DSL allows only declarative data literals, const bindings, and whitelisted DSL function calls.",
        });
      }

      if (FORBIDDEN_GLOBALS.has(name)) {
        throwParseDiagnostic({
          line: tok.line,
          column: tok.column,
          code: "FORBIDDEN_GLOBAL",
          message: `Global identifier ${JSON.stringify(name)} is forbidden in clean-room DSL`,
        });
      }

      if (current().type === "punct" && current().value === "=>") {
        throwParseDiagnostic({
          line: tok.line,
          column: tok.column,
          code: "ARROW_FUNCTION_FORBIDDEN",
          message: "Arrow functions (=>) are forbidden in clean-room DSL",
        });
      }

      // Function call: `ident(...)`
      if (current().type === "punct" && current().value === "(") {
        return parseCallArgumentsAndInvoke(name, tok, depth + 1);
      }

      // Bare identifier lookup in constEnv
      if (constEnv.has(name)) {
        return constEnv.get(name);
      }

      if (fnScope.has(name)) {
        throwParseDiagnostic({
          line: tok.line,
          column: tok.column,
          code: "UNINVOKED_DSL_FUNCTION",
          message: `DSL primitive ${JSON.stringify(name)} must be called as a function, not referenced as a bare value`,
          fixHint: `Add parentheses: ${name}(...).`,
        });
      }

      const candidates = [...constEnv.keys(), ...ALLOWED_DSL_FUNCTIONS];
      const didYouMean = suggestClosest(name, candidates);
      throwParseDiagnostic({
        line: tok.line,
        column: tok.column,
        code: "UNKNOWN_IDENTIFIER",
        message: `Unknown identifier ${JSON.stringify(name)}`,
        didYouMean,
        fixHint: didYouMean
          ? `Did you mean ${fnScope.has(didYouMean) ? `${didYouMean}(...)` : didYouMean}?`
          : "Declare local helpers with const <name> = <expr> before referencing them, or call a whitelisted DSL constructor.",
      });
    }

    throwParseDiagnostic({
      line: tok.line,
      column: tok.column,
      code: "DSL_SYNTAX_ERROR",
      message: `Unexpected token ${tok.type === "eof" ? "end of input" : JSON.stringify(tok.value)}`,
    });
  }

  function parseArrayLiteral(depth) {
    expectPunct("[");
    const items = [];
    while (current().type !== "eof" && !(current().type === "punct" && current().value === "]")) {
      if (matchPunct("...")) {
        const spreadTok = tokens[cursor - 1];
        const spreadVal = parseExpression(depth + 1);
        if (!Array.isArray(spreadVal)) {
          throwParseDiagnostic({
            line: spreadTok.line,
            column: spreadTok.column,
            code: "INVALID_ARRAY_SPREAD",
            message: "Spread (...expr) inside an array literal requires an array value",
          });
        }
        for (const entry of spreadVal) {
          bumpElementBudget(spreadTok);
          items.push(entry);
        }
      } else {
        bumpElementBudget(current());
        items.push(parseExpression(depth + 1));
      }
      if (!matchPunct(",")) break;
    }
    expectPunct("]", "Close array literals with ']' and separate elements with ','.");
    return items;
  }

  function parseObjectLiteral(depth) {
    expectPunct("{");
    const obj = {};
    while (current().type !== "eof" && !(current().type === "punct" && current().value === "}")) {
      if (matchPunct("...")) {
        const spreadTok = tokens[cursor - 1];
        const spreadVal = parseExpression(depth + 1);
        if (!spreadVal || typeof spreadVal !== "object" || Array.isArray(spreadVal)) {
          throwParseDiagnostic({
            line: spreadTok.line,
            column: spreadTok.column,
            code: "INVALID_OBJECT_SPREAD",
            message: "Spread (...expr) inside an object literal requires a plain object value",
          });
        }
        for (const [k, v] of Object.entries(spreadVal)) {
          if (FORBIDDEN_KEYS.has(k)) {
            throwParseDiagnostic({
              line: spreadTok.line,
              column: spreadTok.column,
              code: "PROTOTYPE_POLLUTION_FORBIDDEN",
              message: `Object key ${JSON.stringify(k)} is forbidden in clean-room DSL`,
            });
          }
          bumpElementBudget(spreadTok);
          defineSafeProperty(obj, k, v);
        }
        if (!matchPunct(",")) break;
        continue;
      }

      const keyTok = current();
      if (keyTok.type === "punct" && keyTok.value === "[") {
        throwParseDiagnostic({
          line: keyTok.line,
          column: keyTok.column,
          code: "COMPUTED_PROPERTY_FORBIDDEN",
          message: "Computed object property keys ({ [expr]: value }) are forbidden in clean-room DSL",
        });
      }

      let key;
      let isIdentKey = false;
      if (keyTok.type === "ident") {
        // Detect `{ get foo() {} }` / `{ set foo(x) {} }`
        if (
          (keyTok.value === "get" || keyTok.value === "set" || keyTok.value === "async")
          && (peekToken(1).type === "ident" || peekToken(1).type === "string")
          && peekToken(2).type === "punct"
          && peekToken(2).value === "("
        ) {
          throwParseDiagnostic({
            line: keyTok.line,
            column: keyTok.column,
            code: "OBJECT_METHOD_FORBIDDEN",
            message: "Object getters, setters, and methods are forbidden in clean-room DSL",
          });
        }
        next();
        key = keyTok.value;
        isIdentKey = true;
      } else if (keyTok.type === "string" || keyTok.type === "number") {
        next();
        key = String(keyTok.value);
      } else {
        throwParseDiagnostic({
          line: keyTok.line,
          column: keyTok.column,
          code: "DSL_SYNTAX_ERROR",
          message: `Expected object property key but found ${keyTok.type === "eof" ? "end of input" : JSON.stringify(keyTok.value)}`,
        });
      }

      if (FORBIDDEN_KEYS.has(key)) {
        throwParseDiagnostic({
          line: keyTok.line,
          column: keyTok.column,
          code: "PROTOTYPE_POLLUTION_FORBIDDEN",
          message: `Object key ${JSON.stringify(key)} is forbidden in clean-room DSL`,
        });
      }

      // Detect object method syntax `{ foo() {} }`
      if (current().type === "punct" && current().value === "(") {
        throwParseDiagnostic({
          line: current().line,
          column: current().column,
          code: "OBJECT_METHOD_FORBIDDEN",
          message: "Object methods are forbidden in clean-room DSL",
        });
      }

      bumpElementBudget(keyTok);
      if (matchPunct(":")) {
        const val = parseExpression(depth + 1);
        defineSafeProperty(obj, key, val);
      } else if (isIdentKey) {
        // Shorthand property `{ id, contract }`
        if (!constEnv.has(key)) {
          if (fnScope.has(key)) {
            throwParseDiagnostic({
              line: keyTok.line,
              column: keyTok.column,
              code: "UNINVOKED_DSL_FUNCTION",
              message: `Shorthand property ${JSON.stringify(key)} references a DSL function instead of a const binding`,
              fixHint: `Write ${key}: ${key}(...) with explicit key and parentheses.`,
            });
          }
          const didYouMean = suggestClosest(key, [...constEnv.keys()]);
          throwParseDiagnostic({
            line: keyTok.line,
            column: keyTok.column,
            code: "UNKNOWN_SHORTHAND_IDENTIFIER",
            message: `Shorthand object property ${JSON.stringify(key)} is not defined in const bindings`,
            didYouMean,
          });
        }
        defineSafeProperty(obj, key, constEnv.get(key));
      } else {
        expectPunct(":", "Object properties require 'key: value' syntax.");
      }

      if (!matchPunct(",")) break;
    }
    expectPunct("}", "Close object literals with '}' and separate properties with ','.");
    return obj;
  }

  function parseCallArgumentsAndInvoke(name, calleeTok, depth) {
    if (!fnScope.has(name)) {
      if (constEnv.has(name)) {
        throwParseDiagnostic({
          line: calleeTok.line,
          column: calleeTok.column,
          code: "NON_DSL_CALL_FORBIDDEN",
          message: `Local const binding ${JSON.stringify(name)} is a value and cannot be called as a function`,
        });
      }
      const opConfusion = OPERATION_FUNCTION_CONFUSIONS[name];
      const didYouMean = opConfusion
        ? "operation"
        : suggestClosest(name, ALLOWED_DSL_FUNCTIONS);
      throwParseDiagnostic({
        line: calleeTok.line,
        column: calleeTok.column,
        code: "UNKNOWN_DSL_FUNCTION",
        message: `Unknown DSL function ${JSON.stringify(name)}`,
        didYouMean,
        allowedValues: ALLOWED_DSL_FUNCTIONS,
        fixHint: opConfusion
          ? `"${name}" is not a standalone DSL function; write ${opConfusion}.`
          : didYouMean
            ? `Replace ${name}(...) with ${didYouMean}(...).`
            : "Call listDslPrimitivesReference() to view all whitelisted DSL constructors.",
      });
    }

    expectPunct("(");
    const args = [];
    while (current().type !== "eof" && !(current().type === "punct" && current().value === ")")) {
      if (matchPunct("...")) {
        const spreadTok = tokens[cursor - 1];
        const spreadVal = parseExpression(depth + 1);
        if (!Array.isArray(spreadVal)) {
          throwParseDiagnostic({
            line: spreadTok.line,
            column: spreadTok.column,
            code: "INVALID_CALL_SPREAD",
            message: `Spread argument (...expr) in ${name}(...) requires an array value`,
          });
        }
        for (const entry of spreadVal) {
          bumpElementBudget(spreadTok);
          args.push(entry);
        }
      } else {
        bumpElementBudget(current());
        args.push(parseExpression(depth + 1));
      }
      if (!matchPunct(",")) break;
    }
    expectPunct(")", `Close ${name}(...) arguments with ')'.`);

    const fn = fnScope.get(name);
    try {
      return fn(...args);
    } catch (error) {
      const classified = classifyCompilerError(error, "schema");
      const first = classified.diagnostics[0];
      throw new DslParseError(
        createDiagnostic({
          ...first,
          stage: "schema",
          path: first.path === "$" ? `${name}@L${calleeTok.line}:C${calleeTok.column}` : first.path,
        }),
      );
    }
  }

  function parseImportStatement(importTok) {
    // Support `import type { ... } from "..."` and `import { a, b as c } from "..."`
    if (current().type === "punct" && current().value === "(") {
      throwParseDiagnostic({
        line: importTok.line,
        column: importTok.column,
        code: "DYNAMIC_IMPORT_FORBIDDEN",
        message: "Dynamic import(...) is forbidden in clean-room DSL",
      });
    }
    let isTypeOnly = false;
    if (current().type === "ident" && current().value === "type" && peekToken(1).type === "punct" && peekToken(1).value === "{") {
      isTypeOnly = true;
      next();
    }
    if (!(current().type === "punct" && current().value === "{")) {
      throwParseDiagnostic({
        line: current().line,
        column: current().column,
        code: "UNSUPPORTED_IMPORT_SYNTAX",
        message: "Only named DSL imports (import { ... } from \"...\") are supported in clean-room DSL",
        fixHint: `Use import { cleanRoomSpell, spellContract, ... } from "@arcanedesk/automation-compiler/dsl" (or omit imports — all DSL primitives are preloaded).`,
      });
    }
    next(); // '{'
    while (current().type !== "eof" && !(current().type === "punct" && current().value === "}")) {
      let itemTypeOnly = isTypeOnly;
      if (current().type === "ident" && current().value === "type" && peekToken(1).type === "ident") {
        itemTypeOnly = true;
        next();
      }
      const imported = expectIdent("imported symbol");
      let localName = imported.value;
      if (current().type === "ident" && current().value === "as") {
        next(); // 'as'
        const alias = expectIdent("import alias");
        localName = alias.value;
      }
      if (FORBIDDEN_KEYS.has(localName)) {
        throwParseDiagnostic({
          line: imported.line,
          column: imported.column,
          code: "PROTOTYPE_POLLUTION_FORBIDDEN",
          message: `Import binding ${JSON.stringify(localName)} is forbidden`,
        });
      }
      if (!itemTypeOnly && localName !== imported.value && WHITELISTED_FUNCTIONS.has(imported.value)) {
        fnScope.set(localName, WHITELISTED_FUNCTIONS.get(imported.value));
      }
      if (!matchPunct(",")) break;
    }
    expectPunct("}");
    const fromTok = expectIdent("'from'");
    if (fromTok.value !== "from") {
      throwParseDiagnostic({
        line: fromTok.line,
        column: fromTok.column,
        code: "DSL_SYNTAX_ERROR",
        message: `Expected 'from' after import bindings but found ${JSON.stringify(fromTok.value)}`,
      });
    }
    const specTok = current();
    if (specTok.type !== "string") {
      throwParseDiagnostic({
        line: specTok.line,
        column: specTok.column,
        code: "DSL_SYNTAX_ERROR",
        message: "Expected module specifier string after 'from'",
      });
    }
    next();
    consumeOptionalSemicolons();
  }

  function parseConstDeclaration(isExported = false) {
    const nameTok = current();
    if (nameTok.type === "punct" && (nameTok.value === "{" || nameTok.value === "[")) {
      throwParseDiagnostic({
        line: nameTok.line,
        column: nameTok.column,
        code: "DESTRUCTURING_FORBIDDEN",
        message: "Destructuring const declarations are not supported in clean-room DSL",
        fixHint: "Bind individual variables directly: const target = selected(...);",
      });
    }
    const ident = expectIdent("const variable");
    if (FORBIDDEN_KEYS.has(ident.value) || FORBIDDEN_KEYWORDS.has(ident.value) || FORBIDDEN_GLOBALS.has(ident.value)) {
      throwParseDiagnostic({
        line: ident.line,
        column: ident.column,
        code: "FORBIDDEN_BINDING_NAME",
        message: `Identifier ${JSON.stringify(ident.value)} cannot be used as a const binding name`,
      });
    }
    if (constEnv.has(ident.value)) {
      throwParseDiagnostic({
        line: ident.line,
        column: ident.column,
        code: "DUPLICATE_CONST_BINDING",
        message: `Duplicate const declaration for ${JSON.stringify(ident.value)}`,
      });
    }
    expectPunct("=", `Assign a value to const ${ident.value} using '='.`);
    const value = parseExpression(0);
    constEnv.set(ident.value, value);
    consumeOptionalSemicolons();
    return isExported ? value : undefined;
  }

  // Top-level program loop
  let rootValue;
  let hasRoot = false;
  const exportedConstValues = [];

  consumeOptionalSemicolons();
  while (current().type !== "eof") {
    const tok = current();

    if (tok.type === "ident" && tok.value === "import" && peekToken(1).type !== "punct") {
      next();
      parseImportStatement(tok);
      continue;
    }
    if (tok.type === "ident" && tok.value === "import" && peekToken(1).type === "punct" && peekToken(1).value === "{") {
      next();
      parseImportStatement(tok);
      continue;
    }

    if (tok.type === "ident" && tok.value === "const") {
      next();
      parseConstDeclaration(false);
      continue;
    }

    if (tok.type === "ident" && tok.value === "export") {
      next(); // 'export'
      const afterExport = current();
      if (afterExport.type === "ident" && afterExport.value === "default") {
        next(); // 'default'
        if (hasRoot) {
          throwParseDiagnostic({
            line: tok.line,
            column: tok.column,
            code: "MULTIPLE_ROOT_EXPRESSIONS",
            message: "DSL source cannot contain multiple root definitions / default exports",
          });
        }
        rootValue = parseExpression(0);
        hasRoot = true;
        consumeOptionalSemicolons();
        continue;
      }
      if (afterExport.type === "ident" && afterExport.value === "const") {
        next(); // 'const'
        const exportedVal = parseConstDeclaration(true);
        exportedConstValues.push({ value: exportedVal, line: tok.line, column: tok.column });
        continue;
      }
      throwParseDiagnostic({
        line: afterExport.line,
        column: afterExport.column,
        code: "UNSUPPORTED_EXPORT_SYNTAX",
        message: "Use 'export default cleanRoomSpell(...)' or 'export default cleanRoomFeature(...)'",
      });
    }

    // Bare top-level expression (e.g. `cleanRoomSpell({ ... })`)
    if (hasRoot) {
      throwParseDiagnostic({
        line: tok.line,
        column: tok.column,
        code: "MULTIPLE_ROOT_EXPRESSIONS",
        message: "Unexpected extra top-level expression after root definition",
        fixHint: "Bind intermediate helpers with 'const name = ...;' and return a single cleanRoomSpell(...) or cleanRoomFeature(...).",
      });
    }
    rootValue = parseExpression(0);
    hasRoot = true;
    consumeOptionalSemicolons();
  }

  if (!hasRoot && exportedConstValues.length === 1) {
    rootValue = exportedConstValues[0].value;
    hasRoot = true;
  } else if (!hasRoot && exportedConstValues.length > 1) {
    throwParseDiagnostic({
      line: exportedConstValues[1].line,
      column: exportedConstValues[1].column,
      code: "AMBIGUOUS_NAMED_EXPORTS",
      message: "Multiple 'export const' declarations found without an 'export default'",
      fixHint: "Mark the main spell or feature definition with 'export default cleanRoomSpell(...)' or 'export default cleanRoomFeature(...)'.",
    });
  }

  if (!hasRoot) {
    throwParseDiagnostic({
      code: "MISSING_ROOT_EXPRESSION",
      message: "DSL source did not produce a root definition",
      fixHint: "End your DSL with 'export default cleanRoomSpell({ ... })' or 'export default cleanRoomFeature({ ... })'.",
    });
  }

  if (
    !rootValue
    || typeof rootValue !== "object"
    || Array.isArray(rootValue)
    || rootValue.emission?.mode !== "clean-room"
    || typeof rootValue.id !== "string"
  ) {
    throwParseDiagnostic({
      stage: "schema",
      code: "INVALID_ROOT_DEFINITION",
      message: "Top-level DSL expression must evaluate to cleanRoomSpell({ ... }) or cleanRoomFeature({ ... })",
      fixHint: "Wrap your contract and fragments in cleanRoomSpell({ id, contract: spellContract(...), fragments: [...] }) or cleanRoomFeature({ id, contract: featureContract(...), fragments: [...] }).",
    });
  }

  return rootValue;
}
