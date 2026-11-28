import { parse } from "@babel/parser"
import fs from "node:fs"
import path from "node:path"

const RESERVED = new Set([
  "int", "float", "number", "string", "bool", "void", "auto", "func",
  "struct", "record", "enum", "class", "extends", "super", "return", "init",
  "if", "else", "while", "for", "in", "of", "break", "continue", "extern",
  "import", "export", "from", "as", "pure", "true", "false", "null", "new",
  "is", "match", "async", "generator", "yield", "await", "throw", "try",
  "catch", "finally", "object", "this", "arguments", "JS",
])

const JS_KEEP = new Set(["fontMetricsData", "unicodeSymbols"])
const SKIP_MODULES = new Set(["types"])

function rename(name) {
  if (name == null) return name
  if (name === "match") return "matched"
  if (RESERVED.has(name)) return name + "Val"
  return name
}

function fileBase(spec) {
  return spec.replace(/^[./]+/, "").replace(/\.js$/, "")
}

function lilPath(spec) {
  const clean = spec.replace(/\/index$/, "")
  const base = path.basename(clean)
  if (JS_KEEP.has(base)) return `${clean}.js`
  return `${clean}.lil`
}

function defaultName(filePath) {
  const base = path.basename(filePath, path.extname(filePath))
  return rename(base)
}

function escapeLilString(str) {
  return JSON.stringify(str)
}

function regexToLil(pattern, flags) {
  return `JS.construct(RegExp, ${escapeLilString(pattern)}, ${escapeLilString(flags || "")})`
}

function preprocess(src) {
  return src
    .replace(/from\s+\/\*preval\*\//g, "from")
    .replace(/import\s+\/\*preval\*\//g, "import")
}

function parseFile(src, filename) {
  return parse(preprocess(src), {
    sourceType: "module",
    plugins: ["flow", "jsx", "classProperties", "classPrivateProperties"],
    sourceFilename: filename,
    allowReturnOutsideFunction: false,
  })
}

class Emitter {
  constructor(filename) {
    this.filename = filename
    this.lines = []
    this.indent = 0
    this.temp = 0
    this.imported = new Map()
    this.importedStars = new Map()
    this.moduleBindings = new Set()
    this.defaultExport = null
    this.namedExports = []
    this.hostUsed = new Set(["undef", "isUndef", "isNullish", "isFn", "isStr", "isNum", "isArr", "toStr", "toNum", "toInt", "len", "hasOwn", "inOp", "deleteKey", "instanceOf", "push", "newArray", "emptyObject", "warn", "getDocument", "getConsole", "globalDefined", "globalGet", "mathMin", "mathMax", "constructN", "apply", "objectAssign", "objectKeys", "makeError", "makeTypeError", "throwErr", "hostParseInt", "hostParseFloat", "fromCharCode", "Error", "TypeError", "Object", "Array", "Function", "String", "Number", "Math", "RegExp", "JSON", "Infinity", "NaN"])
    this.localRenames = new Map()
    this.inSwitch = 0
    this.loopUpdates = []
  }

  w(line = "") {
    if (line === "") {
      this.lines.push("")
      return
    }
    this.lines.push("  ".repeat(this.indent) + line)
  }

  tmp(prefix = "t") {
    this.temp += 1
    return `${prefix}${this.temp}`
  }

  ident(name) {
    if (this.localRenames.has(name)) return this.localRenames.get(name)
    if (this.imported.has(name)) return this.imported.get(name)
    return rename(name)
  }
}

function isTypeImport(node) {
  return node.importKind === "type" || node.exportKind === "type"
}

function collectBindings(ast) {
  const names = new Set()
  for (const node of ast.program.body) {
    if (node.type === "FunctionDeclaration" && node.id) names.add(node.id.name)
    else if (node.type === "ClassDeclaration" && node.id) names.add(node.id.name)
    else if (node.type === "VariableDeclaration") {
      for (const d of node.declarations) collectPat(d.id, names)
    } else if (node.type === "ExportNamedDeclaration") {
      if (node.declaration) {
        if (node.declaration.type === "FunctionDeclaration" && node.declaration.id) {
          names.add(node.declaration.id.name)
        } else if (node.declaration.type === "ClassDeclaration" && node.declaration.id) {
          names.add(node.declaration.id.name)
        } else if (node.declaration.type === "VariableDeclaration") {
          for (const d of node.declaration.declarations) collectPat(d.id, names)
        }
      }
    } else if (node.type === "ExportDefaultDeclaration") {
      const d = node.declaration
      if (d.type === "FunctionDeclaration" && d.id) names.add(d.id.name)
      if (d.type === "ClassDeclaration" && d.id) names.add(d.id.name)
    }
  }
  return names
}

function collectPat(pat, names) {
  if (!pat) return
  if (pat.type === "Identifier") names.add(pat.name)
  else if (pat.type === "ObjectPattern") {
    for (const p of pat.properties) {
      if (p.type === "RestElement") collectPat(p.argument, names)
      else collectPat(p.value, names)
    }
  } else if (pat.type === "ArrayPattern") {
    for (const el of pat.elements) collectPat(el, names)
  } else if (pat.type === "AssignmentPattern") collectPat(pat.left, names)
  else if (pat.type === "RestElement") collectPat(pat.argument, names)
}

function usesThis(node) {
  let found = false
  const walk = (n) => {
    if (!n || found || typeof n !== "object") return
    if (Array.isArray(n)) {
      for (const x of n) walk(x)
      return
    }
    if (n.type === "ThisExpression") {
      found = true
      return
    }
    if (n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ClassDeclaration" || n.type === "ClassExpression") {
      return
    }
    if (n.type === "ObjectMethod" || n.type === "ClassMethod") return
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "start" || k === "end" || k === "range") continue
      walk(n[k])
    }
  }
  walk(node)
  return found
}

function translate(src, filename) {
  const ast = parseFile(src, filename)
  const em = new Emitter(filename)
  const bindings = collectBindings(ast)
  for (const n of bindings) em.moduleBindings.add(rename(n))

  const imports = []
  const importStars = []
  const sideImports = []

  for (const node of ast.program.body) {
    if (node.type !== "ImportDeclaration") continue
    if (isTypeImport(node)) continue
    const spec = node.source.value
    const base = path.basename(spec).replace(/\.js$/, "")
    if (SKIP_MODULES.has(base)) continue
    if (node.specifiers.length === 0) {
      sideImports.push(spec)
      continue
    }
    const valueSpecs = node.specifiers.filter((s) => s.importKind !== "type")
    if (valueSpecs.length === 0) continue
    const dest = lilPath(spec)
    const isExtern = JS_KEEP.has(base)
    const named = []
    for (const s of valueSpecs) {
      if (s.type === "ImportDefaultSpecifier") {
        const local = rename(s.local.name)
        const imported = defaultName(spec)
        named.push({ imported, local })
        em.imported.set(s.local.name, local)
      } else if (s.type === "ImportNamespaceSpecifier") {
        const local = rename(s.local.name)
        importStars.push({ dest, local, spec, isExtern })
        em.importedStars.set(s.local.name, local)
        em.imported.set(s.local.name, local)
      } else {
        const imported = s.imported.name
        const local = rename(s.local.name)
        named.push({ imported: rename(imported) === imported ? imported : s.imported.name, local })
        if (imported === "default") {
          named.pop()
          named.push({ imported: defaultName(spec), local })
        }
        em.imported.set(s.local.name, local)
      }
    }
    if (named.length) imports.push({ dest, named, isExtern, spec })
  }

  em.w(`import { ${[...em.hostUsed].join(", ")} } from "${hostRel(filename)}";`)
  em.w()

  for (const imp of imports) {
    const items = imp.named.map((n) => {
      if (n.imported === n.local) return n.local
      return `${n.imported} as ${n.local}`
    }).join(", ")
    if (imp.isExtern) {
      const dataDest = imp.dest.replace(/fontMetricsData\.js$|unicodeSymbols\.js$/, "data.lil")
      const items2 = imp.named.map((n) => {
        const exported = n.imported === "unicodeSymbols" || n.local === "unicodeSymbols"
          ? "unicodeSymbols"
          : "fontMetricsData"
        if (exported === n.local) return n.local
        return `${exported} as ${n.local}`
      }).join(", ")
      em.w(`import { ${items2} } from "${dataDest}";`)
    } else {
      em.w(`import { ${items} } from "${imp.dest}";`)
    }
  }
  for (const star of importStars) {
    if (star.isExtern) {
      em.w(`import extern { default as ${star.local} } from "${star.dest}";`)
    } else {
      em.w(`import { __star as ${star.local} } from "${star.dest}";`)
    }
  }
  for (const spec of sideImports) {
    em.w(`import "${lilPath(spec)}";`)
  }
  if (imports.length || importStars.length || sideImports.length) em.w()

  const pre = [...bindings].map(rename)
  for (const name of pre) {
    em.w(`JsValue ${name} = undef();`)
  }
  if (pre.length) em.w()

  for (const node of ast.program.body) {
    emitStmt(em, node, true)
  }

  const starKeys = []
  for (const [exported, local] of em.namedExports) {
    starKeys.push([exported, local])
  }
  if (em.defaultExport) {
    starKeys.push(["default", em.defaultExport])
    const dn = defaultName(filename)
    if (!starKeys.some((k) => k[0] === dn)) starKeys.push([dn, em.defaultExport])
  }

  em.w(`JsValue __star = emptyObject();`)
  for (const [k, v] of starKeys) {
    em.w(`__star[${escapeLilString(k)}] = ${v};`)
  }
  em.w()

  const exportNames = new Set()
  const exportParts = ["__star"]
  for (const [exported, local] of em.namedExports) {
    if (exported === local) exportParts.push(local)
    else exportParts.push(`${local} as ${exported}`)
    exportNames.add(exported)
  }
  if (em.defaultExport) {
    const dn = defaultName(filename)
    if (!exportNames.has(dn)) exportParts.push(`${em.defaultExport} as ${dn}`)
    if (!exportNames.has("default")) {
      // named default alias for import { default as X } — Lil uses filename
    }
  }
  em.w(`export { ${exportParts.join(", ")} };`)

  return em.lines.join("\n") + "\n"
}

function hostRel(filename) {
  const dir = path.dirname(filename)
  const srcRoot = path.resolve(path.dirname(filename), ...filename.split("/").filter(() => false))
  // filename is like src/functions/sqrt.lil conceptually; compute from official path
  const parts = filename.replace(/\\/g, "/").split("/")
  const srcIdx = parts.lastIndexOf("src")
  const depth = srcIdx >= 0 ? parts.length - srcIdx - 2 : 0
  if (depth <= 0) return "./host.lil"
  return `${"../".repeat(depth)}host.lil`
}

function emitStmt(em, node, top) {
  if (!node) return
  switch (node.type) {
    case "ImportDeclaration":
    case "ExportAllDeclaration":
      return
    case "ExportNamedDeclaration":
      if (node.declaration) {
        emitStmt(em, node.declaration, top)
        if (node.declaration.type === "FunctionDeclaration" && node.declaration.id) {
          em.namedExports.push([node.declaration.id.name, rename(node.declaration.id.name)])
        } else if (node.declaration.type === "ClassDeclaration" && node.declaration.id) {
          em.namedExports.push([node.declaration.id.name, rename(node.declaration.id.name)])
        } else if (node.declaration.type === "VariableDeclaration") {
          for (const d of node.declaration.declarations) {
            if (d.id.type === "Identifier") {
              em.namedExports.push([d.id.name, rename(d.id.name)])
            }
          }
        }
      }
      if (node.specifiers) {
        for (const s of node.specifiers) {
          if (s.exportKind === "type") continue
          em.namedExports.push([s.exported.name, em.ident(s.local.name)])
        }
      }
      return
    case "ExportDefaultDeclaration": {
      const d = node.declaration
      if (d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") {
        emitStmt(em, d, top)
        em.defaultExport = rename(d.id ? d.id.name : defaultName(em.filename))
      } else if (d.type === "Identifier") {
        em.defaultExport = em.ident(d.name)
      } else {
        const name = defaultName(em.filename)
        const stmts = []
        const expr = emitExpr(em, d, stmts)
        flush(em, stmts)
        if (!em.moduleBindings.has(name)) {
          em.w(`JsValue ${name} = undef();`)
        }
        em.w(`${name} = ${expr};`)
        em.defaultExport = name
        em.moduleBindings.add(name)
      }
      return
    }
    case "FunctionDeclaration": {
      const name = rename(node.id.name)
      if (!top || !em.moduleBindings.has(name)) {
        em.w(`JsValue ${name} = undef();`)
      }
      assignFunction(em, name, node)
      return
    }
    case "ClassDeclaration": {
      assignClass(em, rename(node.id.name), node)
      return
    }
    case "VariableDeclaration": {
      for (const d of node.declarations) {
        assignPattern(em, d.id, d.init, top)
      }
      return
    }
    case "ExpressionStatement": {
      const stmts = []
      if (node.expression.type === "AssignmentExpression" || node.expression.type === "UpdateExpression") {
        emitExpr(em, node.expression, stmts)
        flush(em, stmts)
        return
      }
      const expr = emitExpr(em, node.expression, stmts)
      flush(em, stmts)
      em.w(`${expr};`)
      return
    }
    case "ReturnStatement": {
      if (!node.argument) {
        em.w("return undef();")
        return
      }
      const stmts = []
      const expr = emitExpr(em, node.argument, stmts)
      flush(em, stmts)
      em.w(`return ${expr};`)
      return
    }
    case "IfStatement": {
      const stmts = []
      const test = emitCond(em, node.test, stmts)
      flush(em, stmts)
      em.w(`if (${test}) {`)
      em.indent++
      emitBlock(em, node.consequent)
      em.indent--
      if (node.alternate) {
        em.w("} else {")
        em.indent++
        emitBlock(em, node.alternate)
        em.indent--
        em.w("}")
      } else {
        em.w("}")
      }
      return
    }
    case "WhileStatement": {
      const stmts = []
      const test = emitCond(em, node.test, stmts)
      flush(em, stmts)
      em.w(`while (${test}) {`)
      em.indent++
      emitBlock(em, node.body)
      for (const s of stmts) em.w(s)
      em.indent--
      em.w("}")
      return
    }
    case "DoWhileStatement": {
      em.w("while (true) {")
      em.indent++
      emitBlock(em, node.body)
      const stmts = []
      const test = emitCond(em, node.test, stmts)
      flush(em, stmts)
      em.w(`if (!(${test})) {`)
      em.indent++
      em.w("break;")
      em.indent--
      em.w("}")
      em.indent--
      em.w("}")
      return
    }
    case "ForStatement": {
      em.w("{")
      em.indent++
      if (node.init) {
        if (node.init.type === "VariableDeclaration") emitStmt(em, node.init, false)
        else {
          const stmts = []
          const expr = emitExpr(em, node.init, stmts)
          flush(em, stmts)
          em.w(`${expr};`)
        }
      }
      const testStmts = []
      const test = node.test ? emitCond(em, node.test, testStmts) : "true"
      flush(em, testStmts)
      em.w(`while (${test}) {`)
      em.indent++
      const emitUpdate = () => {
        if (!node.update) return
        const us = []
        const ue = emitExpr(em, node.update, us)
        flush(em, us)
        if (node.update.type !== "AssignmentExpression" && node.update.type !== "UpdateExpression") {
          em.w(`${ue};`)
        }
      }
      em.loopUpdates.push(emitUpdate)
      emitBlock(em, node.body)
      emitUpdate()
      em.loopUpdates.pop()
      em.indent--
      em.w("}")
      em.indent--
      em.w("}")
      return
    }
    case "ForOfStatement": {
      em.w("{")
      em.indent++
      const stmts = []
      const right = emitExpr(em, node.right, stmts)
      flush(em, stmts)
      const arr = em.tmp("arr")
      const i = em.tmp("i")
      const n = em.tmp("n")
      em.w(`JsValue ${arr} = ${right};`)
      em.w(`if (isStr(${arr})) {`)
      em.indent++
      em.w(`${arr} = JS.invoke(Array, "from", ${arr});`)
      em.indent--
      em.w("}")
      em.w(`int ${i} = 0;`)
      em.w(`int ${n} = len(${arr});`)
      em.w(`while (${i} < ${n}) {`)
      em.indent++
      const item = em.tmp("it")
      em.w(`JsValue ${item} = ${arr}[${i}];`)
      bindPattern(em, node.left, item)
      const emitOfUpdate = () => {
        em.w(`${i} = ${i} + 1;`)
      }
      em.loopUpdates.push(emitOfUpdate)
      emitBlock(em, node.body)
      emitOfUpdate()
      em.loopUpdates.pop()
      em.indent--
      em.w("}")
      em.indent--
      em.w("}")
      return
    }
    case "ForInStatement": {
      const stmts = []
      const right = emitExpr(em, node.right, stmts)
      flush(em, stmts)
      const obj = em.tmp("obj")
      const keys = em.tmp("keys")
      const ki = em.tmp("ki")
      const kn = em.tmp("kn")
      const key = keyName(node.left)
      em.w(`JsValue ${obj} = ${right};`)
      em.w(`JsValue ${keys} = objectKeys(${obj});`)
      em.w(`int ${ki} = 0;`)
      em.w(`int ${kn} = len(${keys});`)
      em.w(`while (${ki} < ${kn}) {`)
      em.indent++
      em.w(`JsValue ${key} = ${keys}[${ki}];`)
      const emitInUpdate = () => {
        em.w(`${ki} = ${ki} + 1;`)
      }
      em.loopUpdates.push(emitInUpdate)
      emitBlock(em, node.body)
      emitInUpdate()
      em.loopUpdates.pop()
      em.indent--
      em.w("}")
      return
    }
    case "SwitchStatement":
      emitSwitch(em, node)
      return
    case "BreakStatement":
      if (em.inSwitch > 0) return
      em.w("break;")
      return
    case "ContinueStatement":
      if (em.loopUpdates.length > 0) {
        em.loopUpdates[em.loopUpdates.length - 1]()
      }
      em.w("continue;")
      return
    case "ThrowStatement": {
      const stmts = []
      const expr = emitExpr(em, node.argument, stmts)
      flush(em, stmts)
      em.w(`throw ${expr};`)
      return
    }
    case "TryStatement": {
      em.w("try {")
      em.indent++
      emitBlock(em, node.block)
      em.indent--
      if (node.handler) {
        const param = node.handler.param ? rename(node.handler.param.name) : em.tmp("err")
        em.w(`} catch (JsValue ${param}) {`)
        em.indent++
        emitBlock(em, node.handler.body)
        em.indent--
      }
      if (node.finalizer) {
        em.w("} finally {")
        em.indent++
        emitBlock(em, node.finalizer)
        em.indent--
      }
      em.w("}")
      return
    }
    case "BlockStatement":
      for (const s of node.body) emitStmt(em, s, false)
      return
    case "EmptyStatement":
    case "DebuggerStatement":
    case "TypeAlias":
    case "InterfaceDeclaration":
    case "OpaqueType":
    case "DeclareFunction":
    case "DeclareClass":
    case "DeclareVariable":
    case "DeclareModule":
    case "DeclareExportDeclaration":
      return
    default:
      em.w(`/* skip ${node.type} */`)
  }
}

function keyName(left) {
  if (left.type === "VariableDeclaration") {
    const id = left.declarations[0].id
    if (id.type === "Identifier") return rename(id.name)
  }
  if (left.type === "Identifier") return rename(left.name)
  return "key"
}

function emitBlock(em, node) {
  if (!node) return
  if (node.type === "BlockStatement") {
    for (const s of node.body) emitStmt(em, s, false)
  } else {
    emitStmt(em, node, false)
  }
}

function flush(em, stmts) {
  for (const s of stmts) em.w(s)
}

function emitCond(em, node, stmts) {
  if (node.type === "UnaryExpression" && node.operator === "!") {
    return `!(${emitCond(em, node.argument, stmts)})`
  }
  if (node.type === "LogicalExpression" && (node.operator === "&&" || node.operator === "||")) {
    const l = emitCond(em, node.left, stmts)
    const r = emitCond(em, node.right, stmts)
    return node.operator === "&&" ? `(${l}) && (${r})` : `(${l}) || (${r})`
  }
  const expr = emitExpr(em, node, stmts)
  if (node.type === "BinaryExpression" && ["==", "===", "!=", "!==", "<", "<=", ">", ">="].includes(node.operator)) {
    return expr
  }
  if (node.type === "UnaryExpression" || node.type === "BooleanLiteral") return expr
  if (isBoolExpr(expr)) return expr
  return `${expr}.truthy()`
}

function isBoolExpr(expr) {
  return /^(JS\.(strictEqual|strictNotEqual|lessThan|lessThanOrEqual|greaterThan|greaterThanOrEqual|isNullish|isUndefined|isArray|isFalse)|isArr|isStr|isNum|isFn|isUndef|isNullish|hasOwn|inOp|instanceOf|yes)\(/.test(expr)
}

function containsBreak(node) {
  return containsStmtType(node, new Set(["BreakStatement", "ReturnStatement", "ThrowStatement"]))
}

function containsStmtType(node, types) {
  if (!node || typeof node !== "object") return false
  if (Array.isArray(node)) return node.some((n) => containsStmtType(n, types))
  if (types.has(node.type)) return true
  if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression" || node.type === "ClassMethod" || node.type === "ObjectMethod") {
    return false
  }
  for (const k of Object.keys(node)) {
    if (k === "loc" || k === "start" || k === "end" || k === "range") continue
    if (containsStmtType(node[k], types)) return true
  }
  return false
}

function emitSwitch(em, node) {
  const stmts = []
  const disc = emitExpr(em, node.discriminant, stmts)
  flush(em, stmts)
  const d = em.tmp("sw")
  em.w(`JsValue ${d} = ${disc};`)
  const groups = []
  let cur = { tests: [], body: [], hasBreak: false }
  for (const c of node.cases) {
    if (c.test) cur.tests.push(c.test)
    else cur.tests.push(null)
    const body = c.consequent.filter((s) => s.type !== "BreakStatement")
    const hasBreak = containsBreak(c.consequent)
    cur.body.push(...body)
    cur.hasBreak = hasBreak
    if (hasBreak || c === node.cases[node.cases.length - 1]) {
      groups.push(cur)
      cur = { tests: [], body: [], hasBreak: false }
    }
  }
  let first = true
  for (const g of groups) {
    const conds = []
    let isDefault = false
    for (const t of g.tests) {
      if (t == null) {
        isDefault = true
        continue
      }
      const ts = []
      const te = emitExpr(em, t, ts)
      flush(em, ts)
      conds.push(`JS.strictEqual(${d}, ${te})`)
    }
    let header
    if (isDefault && conds.length === 0) header = first ? "if (true)" : "else"
    else if (isDefault) header = first ? `if (${conds.join(" || ")} || true)` : `else if (${conds.join(" || ")} || true)`
    else header = first ? `if (${conds.join(" || ")})` : `else if (${conds.join(" || ")})`
    em.w(`${header} {`)
    em.indent++
    em.inSwitch++
    for (const s of g.body) emitStmt(em, s, false)
    em.inSwitch--
    em.indent--
    em.w("}")
    first = false
  }
}

function assignPattern(em, pat, init, top) {
  const stmts = []
  const expr = init ? emitExpr(em, init, stmts) : "undef()"
  flush(em, stmts)
  bindPattern(em, pat, expr, top)
}

function bindPattern(em, pat, expr, top) {
  if (pat.type === "VariableDeclaration") {
    bindPattern(em, pat.declarations[0].id, expr, top)
    return
  }
  if (pat.type === "Identifier") {
    let name = rename(pat.name)
    if (name === "self") {
      name = "selfRet"
      em.localRenames.set(pat.name, name)
    }
    if (top && em.moduleBindings.has(name)) {
      em.w(`${name} = ${expr};`)
    } else {
      em.w(`JsValue ${name} = ${expr};`)
    }
    return
  }
  if (pat.type === "AssignmentPattern") {
    const tmp = em.tmp("ap")
    em.w(`JsValue ${tmp} = ${expr};`)
    em.w(`if (isUndef(${tmp})) {`)
    em.indent++
    const stmts = []
    const right = emitExpr(em, pat.right, stmts)
    flush(em, stmts)
    em.w(`${tmp} = ${right};`)
    em.indent--
    em.w("}")
    bindPattern(em, pat.left, tmp, top)
    return
  }
  if (pat.type === "ObjectPattern") {
    const tmp = em.tmp("op")
    em.w(`JsValue ${tmp} = ${expr};`)
    for (const p of pat.properties) {
      if (p.type === "RestElement") {
        bindPattern(em, p.argument, tmp, top)
        continue
      }
      const key = p.key.type === "Identifier" && !p.computed ? p.key.name : null
      const access = key != null ? `${tmp}[${escapeLilString(key)}]` : `${tmp}[${emitExpr(em, p.key, [])}]`
      if (p.value.type === "AssignmentPattern") {
        const v = em.tmp("dv")
        em.w(`JsValue ${v} = ${access};`)
        em.w(`if (isUndef(${v})) {`)
        em.indent++
        const stmts = []
        const right = emitExpr(em, p.value.right, stmts)
        flush(em, stmts)
        em.w(`${v} = ${right};`)
        em.indent--
        em.w("}")
        bindPattern(em, p.value.left, v, top)
      } else {
        bindPattern(em, p.value, access, top)
      }
    }
    return
  }
  if (pat.type === "ArrayPattern") {
    const tmp = em.tmp("ap")
    em.w(`JsValue ${tmp} = ${expr};`)
    pat.elements.forEach((el, i) => {
      if (!el) return
      if (el.type === "RestElement") {
        bindPattern(em, el.argument, `JS.slice(${tmp}, ${i})`, top)
      } else {
        bindPattern(em, el, `${tmp}[${i}]`, top)
      }
    })
    return
  }
  em.w(`/* bind ${pat.type} */`)
}

function assignFunction(em, name, node) {
  const fn = functionExpr(em, node, false)
  em.w(`${name} = ${fn};`)
}

function functionExpr(em, node, asMethod) {
  const params = []
  const preamble = []
  let rest = null
  const paramNodes = node.params || []
  paramNodes.forEach((p, i) => {
    if (p.type === "RestElement") {
      rest = p.argument
      return
    }
    const pname = p.type === "Identifier" ? rename(p.name)
      : p.type === "AssignmentPattern" && p.left.type === "Identifier" ? rename(p.left.name)
      : em.tmp("p")
    params.push(pname)
    if (p.type !== "Identifier") {
      preamble.push({ pat: p, name: pname })
    }
  })
  const uses = asMethod || usesThis(node.body)
  const self = uses ? "self" : "_self"
  let wrapper
  const bodyLines = []
  const inner = {
    w(line) { bodyLines.push(line) },
    indent: 0,
    tmp: () => em.tmp(),
    ident: (n) => em.ident(n),
    filename: em.filename,
    imported: em.imported,
    importedStars: em.importedStars,
    moduleBindings: em.moduleBindings,
    namedExports: em.namedExports,
    defaultExport: em.defaultExport,
    hostUsed: em.hostUsed,
    lines: bodyLines,
  }
  // reuse emit with a nested emitter-like object — simpler: generate function text
  const fnText = buildFunction(em, node, uses)
  return fnText
}

function buildFunction(em, node, forceMethod) {
  const uses = forceMethod || usesThis(node.body)
  const params = []
  const rest = []
  const extraBind = []
  ;(node.params || []).forEach((p, i) => {
    if (p.type === "RestElement") {
      rest.push(p.argument)
      return
    }
    if (p.type === "Identifier") {
      params.push(rename(p.name))
    } else if (p.type === "AssignmentPattern" && p.left.type === "Identifier") {
      params.push(rename(p.left.name))
      extraBind.push(p)
    } else {
      const n = em.tmp("p")
      params.push(n)
      extraBind.push({ type: "alias", name: n, pat: p })
    }
  })
  const arity = params.length
  const method = uses
  const self = uses ? "self" : "_s"
  let header
  let wrapper
  if (rest.length || (uses && arity > 3)) {
    header = `(JsValue ${self}, JsValue argv)`
    wrapper = "JS.methodRest"
  } else if (method) {
    const names = [self, ...params]
    header = `(${names.map((n) => `JsValue ${n}`).join(", ")})`
    wrapper = ["JS.method0", "JS.method1", "JS.method2", "JS.method3"][Math.min(arity, 3)]
  } else {
    header = `(${params.map((n) => `JsValue ${n}`).join(", ")})`
    wrapper = null
  }

  const saved = em.lines
  const savedIndent = em.indent
  em.lines = []
  em.indent = 1
  if (wrapper === "JS.methodRest") {
    params.forEach((n, i) => {
      em.w(`JsValue ${n} = argv[${i}];`)
    })
    if (rest.length) {
      const rname = rest[0].type === "Identifier" ? rename(rest[0].name) : em.tmp("rest")
      em.w(`JsValue ${rname} = JS.slice(argv, ${params.length});`)
      if (rest[0].type !== "Identifier") bindPattern(em, rest[0], rname)
    }
  }
  for (const b of extraBind) {
    if (b.type === "alias") {
      bindPattern(em, b.pat, b.name)
    } else {
      em.w(`if (isUndef(${rename(b.left.name)})) {`)
      em.indent++
      const stmts = []
      const right = emitExpr(em, b.right, stmts)
      flush(em, stmts)
      em.w(`${rename(b.left.name)} = ${right};`)
      em.indent--
      em.w("}")
    }
  }
  if (node.body.type === "BlockStatement") {
    emitBlock(em, node.body)
    em.w("return undef();")
  } else {
    const stmts = []
    const expr = emitExpr(em, node.body, stmts)
    flush(em, stmts)
    em.w(`return ${expr};`)
  }
  const body = em.lines
  em.lines = saved
  em.indent = savedIndent
  const inner = `${header} => {\n${body.join("\n")}\n${"  ".repeat(em.indent)}}`
  if (wrapper === "JS.methodRest") return `${wrapper}(${inner})`
  if (wrapper && uses) return `${wrapper}(${inner})`
  return inner
}

function assignClass(em, name, node) {
  const ctor = node.body.body.find((m) => m.kind === "constructor")
  const methods = node.body.body.filter((m) => m.kind !== "constructor" && m.type === "ClassMethod")
  const statics = methods.filter((m) => m.static)
  const inst = methods.filter((m) => !m.static)
  const fields = node.body.body.filter((m) => m.type === "ClassProperty" || m.type === "ClassPrivateProperty")

  em.w(`${name} = JS.methodRest((JsValue self, JsValue argv) => {`)
  em.indent++
  if (ctor) {
    ctor.params.forEach((p, i) => {
      if (p.type === "Identifier") {
        em.w(`JsValue ${rename(p.name)} = argv[${i}];`)
      } else if (p.type === "AssignmentPattern" && p.left.type === "Identifier") {
        em.w(`JsValue ${rename(p.left.name)} = argv[${i}];`)
        em.w(`if (isUndef(${rename(p.left.name)})) {`)
        em.indent++
        const stmts = []
        const right = emitExpr(em, p.right, stmts)
        flush(em, stmts)
        em.w(`${rename(p.left.name)} = ${right};`)
        em.indent--
        em.w("}")
      } else {
        const tmp = em.tmp("cp")
        em.w(`JsValue ${tmp} = argv[${i}];`)
        bindPattern(em, p, tmp)
      }
    })
    emitBlock(em, ctor.body)
  }
  for (const f of fields) {
    if (f.static) continue
    const key = f.key.type === "Identifier" ? f.key.name : null
    if (key && f.value) {
      const stmts = []
      const expr = emitExpr(em, f.value, stmts)
      flush(em, stmts)
      em.w(`self[${escapeLilString(key)}] = ${expr};`)
    }
  }
  const ctorHasReturn = ctor && ctor.body && ctor.body.body && ctor.body.body.some((s) => s.type === "ReturnStatement")
  if (!ctorHasReturn) {
    em.w("return self;")
  }
  em.indent--
  em.w("});")

  for (const m of inst) {
    const key = m.key.type === "Identifier" ? m.key.name : null
    if (!key) continue
    const fn = buildFunction(em, m, true)
    em.w(`${name}["prototype"][${escapeLilString(key)}] = ${fn};`)
  }
  for (const m of statics) {
    const key = m.key.type === "Identifier" ? m.key.name : null
    if (!key) continue
    const fn = buildFunction(em, m, false)
    em.w(`${name}[${escapeLilString(key)}] = ${fn};`)
  }
  for (const f of fields) {
    if (!f.static || !f.key || f.key.type !== "Identifier") continue
    if (!f.value) continue
    const stmts = []
    const expr = emitExpr(em, f.value, stmts)
    flush(em, stmts)
    em.w(`${name}[${escapeLilString(f.key.name)}] = ${expr};`)
  }
}

function emitExpr(em, node, stmts) {
  if (!node) return "undef()"
  switch (node.type) {
    case "Identifier":
      if (node.name === "undefined") return "undef()"
      if (node.name === "Infinity") return "Infinity"
      if (node.name === "NaN") return "NaN"
      if (node.name === "arguments") return "argv"
      if (node.name === "console") return "getConsole()"
      if (node.name === "document") return "getDocument()"
      return em.ident(node.name)
    case "ThisExpression":
      return "self"
    case "Super":
      return "self"
    case "NullLiteral":
      return "null"
    case "BooleanLiteral":
      return node.value ? "true" : "false"
    case "NumericLiteral":
      return String(node.value)
    case "BigIntLiteral":
      return String(node.value)
    case "StringLiteral":
      return escapeLilString(node.value)
    case "RegExpLiteral":
      return regexToLil(node.pattern, node.flags)
    case "TemplateLiteral":
      return emitTemplate(em, node, stmts)
    case "TaggedTemplateExpression": {
      const tag = emitExpr(em, node.tag, stmts)
      const raw = node.quasi.quasis.map((q) => q.value.raw).join("")
      const cooked = node.quasi.quasis.map((q) => q.value.cooked ?? q.value.raw).join("")
      const arr = em.tmp("tg")
      stmts.push(`JsValue ${arr} = newArray();`)
      stmts.push(`JS.push(${arr}, ${escapeLilString(cooked)});`)
      stmts.push(`${arr}["raw"] = newArray();`)
      stmts.push(`JS.push(${arr}["raw"], ${escapeLilString(raw)});`)
      const args = [arr, ...node.quasi.expressions.map((e) => emitExpr(em, e, stmts))]
      return callValue(tag, "undef()", args, em, stmts)
    }
    case "UnaryExpression":
      return emitUnary(em, node, stmts)
    case "BinaryExpression":
    case "LogicalExpression":
      return emitBinary(em, node, stmts)
    case "ConditionalExpression": {
      const tmp = em.tmp("c")
      stmts.push(`JsValue ${tmp} = undef();`)
      const tstmts = []
      const test = emitCond(em, node.test, tstmts)
      for (const s of tstmts) stmts.push(s)
      stmts.push(`if (${test}) {`)
      const cs = []
      const c = emitExpr(em, node.consequent, cs)
      for (const s of cs) stmts.push("  " + s)
      stmts.push(`  ${tmp} = ${c};`)
      stmts.push("} else {")
      const as_ = []
      const a = emitExpr(em, node.alternate, as_)
      for (const s of as_) stmts.push("  " + s)
      stmts.push(`  ${tmp} = ${a};`)
      stmts.push("}")
      return tmp
    }
    case "AssignmentExpression":
      return emitAssign(em, node, stmts)
    case "UpdateExpression":
      return emitUpdate(em, node, stmts)
    case "MemberExpression":
    case "OptionalMemberExpression":
      return emitMember(em, node, stmts)
    case "CallExpression":
    case "OptionalCallExpression":
      return emitCall(em, node, stmts)
    case "NewExpression":
      return emitNew(em, node, stmts)
    case "ArrayExpression":
      return emitArray(em, node, stmts)
    case "ObjectExpression":
      return emitObject(em, node, stmts)
    case "SequenceExpression": {
      let last = "undef()"
      for (const e of node.expressions) last = emitExpr(em, e, stmts)
      return last
    }
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return buildFunction(em, node, usesThis(node.body))
    case "ClassExpression": {
      const name = em.tmp("Cls")
      stmts.push(`JsValue ${name} = undef();`)
      const saved = em.lines
      em.lines = []
      assignClass(em, name, node)
      for (const l of em.lines) stmts.push(l)
      em.lines = saved
      return name
    }
    case "AwaitExpression":
      return emitExpr(em, node.argument, stmts)
    case "YieldExpression":
      return emitExpr(em, node.argument, stmts)
    case "TypeCastExpression":
    case "TSAsExpression":
    case "TSTypeAssertion":
      return emitExpr(em, node.expression, stmts)
    case "ParenthesizedExpression":
      return emitExpr(em, node.expression, stmts)
    case "SpreadElement":
      return emitExpr(em, node.argument, stmts)
    default:
      return `/* expr ${node.type} */ undef()`
  }
}

function emitTemplate(em, node, stmts) {
  if (node.quasis.length === 1 && node.expressions.length === 0) {
    const raw = node.quasis[0].value.cooked ?? node.quasis[0].value.raw
    if (!raw.includes("\n")) return escapeLilString(raw)
    return escapeLilString(raw)
  }
  const parts = []
  node.quasis.forEach((q, i) => {
    const text = q.value.cooked ?? q.value.raw
    if (text) parts.push(escapeLilString(text))
    if (i < node.expressions.length) {
      parts.push(`toStr(${emitExpr(em, node.expressions[i], stmts)})`)
    }
  })
  if (parts.length === 0) return `""`
  return parts.join(" + ")
}

function emitUnary(em, node, stmts) {
  const arg = emitExpr(em, node.argument, stmts)
  switch (node.operator) {
    case "!":
      if (isBoolExpr(arg) || arg.startsWith("!(") || arg.endsWith(".truthy()")) {
        return `!(${arg})`
      }
      return `!(${arg}.truthy())`
    case "-":
      return `JS.number(0) - toNum(${arg})`
    case "+":
      return `toNum(${arg})`
    case "~":
      return `~toInt(${arg})`
    case "typeof":
      return `JS.typeOf(${arg})`
    case "void":
      stmts.push(`${arg};`)
      return "undef()"
    case "delete": {
      if (node.argument.type === "MemberExpression") {
        const obj = emitExpr(em, node.argument.object, stmts)
        const key = memberKey(em, node.argument, stmts)
        stmts.push(`deleteKey(${obj}, ${key});`)
        return "true"
      }
      return "true"
    }
    default:
      return arg
  }
}

function emitBinary(em, node, stmts) {
  if (node.operator === "&&" || node.operator === "||") {
    const l = emitExpr(em, node.left, stmts)
    const tmp = em.tmp(node.operator === "&&" ? "and" : "or")
    stmts.push(`JsValue ${tmp} = ${l};`)
    if (node.operator === "&&") {
      stmts.push(`if (${tmp}.truthy()) {`)
    } else {
      stmts.push(`if (!(${tmp}.truthy())) {`)
    }
    const rs = []
    const r = emitExpr(em, node.right, rs)
    for (const s of rs) stmts.push("  " + s)
    stmts.push(`  ${tmp} = ${r};`)
    stmts.push("}")
    return tmp
  }
  const l = emitExpr(em, node.left, stmts)
  const r = emitExpr(em, node.right, stmts)
  switch (node.operator) {
    case "===":
      return `JS.strictEqual(${l}, ${r})`
    case "!==":
      return `JS.strictNotEqual(${l}, ${r})`
    case "==":
      if (isNullishLiteral(node.right)) return `isNullish(${l})`
      if (isNullishLiteral(node.left)) return `isNullish(${r})`
      return `JS.strictEqual(${l}, ${r})`
    case "!=":
      if (isNullishLiteral(node.right)) return `!isNullish(${l})`
      if (isNullishLiteral(node.left)) return `!isNullish(${r})`
      return `JS.strictNotEqual(${l}, ${r})`
    case "<":
      return `JS.lessThan(${l}, ${r})`
    case "<=":
      return `JS.lessThanOrEqual(${l}, ${r})`
    case ">":
      return `JS.greaterThan(${l}, ${r})`
    case ">=":
      return `JS.greaterThanOrEqual(${l}, ${r})`
    case "+":
      return `JS.add(${l}, ${r})`
    case "-":
      return `(toNum(${l}) - toNum(${r}))`
    case "*":
      return `(toNum(${l}) * toNum(${r}))`
    case "/":
      return `(toNum(${l}) / toNum(${r}))`
    case "%":
      return `JS.mod(${l}, ${r})`
    case "**":
      return `JS.invoke(Math, "pow", ${l}, ${r})`
    case "&":
      return `(toInt(${l}) & toInt(${r}))`
    case "|":
      return `(toInt(${l}) | toInt(${r}))`
    case "^":
      return `(toInt(${l}) ^ toInt(${r}))`
    case "<<":
      return `(toInt(${l}) << toInt(${r}))`
    case ">>":
      return `(toInt(${l}) >> toInt(${r}))`
    case ">>>":
      return `(toInt(${l}) >>> toInt(${r}))`
    case "in":
      return `inOp(${l}, ${r})`
    case "instanceof":
      return `instanceOf(${l}, ${r})`
    case "&&":
    case "||":
      return l
    case "??": {
      const tmp = em.tmp("nc")
      stmts.push(`JsValue ${tmp} = ${l};`)
      stmts.push(`if (isNullish(${tmp})) {`)
      stmts.push(`  ${tmp} = ${r};`)
      stmts.push("}")
      return tmp
    }
    default:
      return `JS.add(${l}, ${r})`
  }
}

function isNullishLiteral(node) {
  return node && (node.type === "NullLiteral" || (node.type === "Identifier" && node.name === "undefined"))
}

function emitAssign(em, node, stmts) {
  const right = emitExpr(em, node.right, stmts)
  const op = node.operator
  if (node.left.type === "Identifier") {
    const name = em.ident(node.left.name)
    if (op === "=") {
      stmts.push(`${name} = ${right};`)
      return name
    }
    const bin = { "+=": "+", "-=": "-", "*=": "*", "/=": "/", "%=": "%", "&&=": "&&", "||=": "||", "??=": "??" }[op]
    if (bin) {
      const expr = emitBinary(em, { type: "BinaryExpression", operator: bin, left: node.left, right: node.right }, stmts)
      stmts.push(`${name} = ${expr};`)
      return name
    }
    stmts.push(`${name} = ${right};`)
    return name
  }
  if (node.left.type === "ArrayPattern") {
    const tmp = em.tmp("ad")
    stmts.push(`JsValue ${tmp} = ${right};`)
    node.left.elements.forEach((el, i) => {
      if (!el) return
      if (el.type === "Identifier") {
        stmts.push(`${em.ident(el.name)} = ${tmp}[${i}];`)
      }
    })
    return tmp
  }
  if (node.left.type === "ObjectPattern") {
    const tmp = em.tmp("ad")
    stmts.push(`JsValue ${tmp} = ${right};`)
    for (const p of node.left.properties) {
      if (p.type !== "ObjectProperty" && p.type !== "Property") continue
      const key = p.key.type === "Identifier" && !p.computed ? p.key.name : null
      if (p.value.type === "Identifier" && key != null) {
        stmts.push(`${em.ident(p.value.name)} = ${tmp}[${escapeLilString(key)}];`)
      }
    }
    return tmp
  }
  if (node.left.type === "MemberExpression") {
    const obj = emitExpr(em, node.left.object, stmts)
    const key = memberKey(em, node.left, stmts)
    if (op === "=") {
      stmts.push(`${obj}[${key}] = ${right};`)
      return right
    }
    const cur = em.tmp("as")
    stmts.push(`JsValue ${cur} = ${obj}[${key}];`)
    const bin = { "+=": "+", "-=": "-", "*=": "*", "/=": "/", "%=": "%" }[op] || "+"
    const next = emitBinary(em, { type: "BinaryExpression", operator: bin, left: { type: "Identifier", name: cur }, right: node.right }, stmts)
    stmts.push(`${obj}[${key}] = ${next};`)
    return next
  }
  return right
}

function emitUpdate(em, node, stmts) {
  const arg = node.argument
  if (arg.type === "Identifier") {
    const name = em.ident(arg.name)
    const tmp = em.tmp("u")
    if (node.prefix) {
      stmts.push(`${name} = JS.add(${name}, ${node.operator === "++" ? "1" : "-1"});`)
      return name
    }
    stmts.push(`JsValue ${tmp} = ${name};`)
    stmts.push(`${name} = JS.add(${name}, ${node.operator === "++" ? "1" : "-1"});`)
    return tmp
  }
  if (arg.type === "MemberExpression") {
    const obj = emitExpr(em, arg.object, stmts)
    const key = memberKey(em, arg, stmts)
    const cur = em.tmp("u")
    stmts.push(`JsValue ${cur} = ${obj}[${key}];`)
    const next = `JS.add(${cur}, ${node.operator === "++" ? "1" : "-1"})`
    stmts.push(`${obj}[${key}] = ${next};`)
    return node.prefix ? next : cur
  }
  return emitExpr(em, arg, stmts)
}

function memberKey(em, node, stmts) {
  if (!node.computed && node.property.type === "Identifier") {
    return escapeLilString(node.property.name)
  }
  return emitExpr(em, node.property, stmts)
}

function emitMember(em, node, stmts) {
  if (node.object.type === "Identifier" && node.object.name === "JS") {
    return `JS`
  }
  const obj = emitExpr(em, node.object, stmts)
  const key = memberKey(em, node, stmts)
  if (node.optional) {
    const tmp = em.tmp("om")
    stmts.push(`JsValue ${tmp} = undef();`)
    stmts.push(`if (!isNullish(${obj})) {`)
    stmts.push(`  ${tmp} = ${obj}[${key}];`)
    stmts.push("}")
    return tmp
  }
  return `${obj}[${key}]`
}

function emitCall(em, node, stmts) {
  const callee = node.callee
  if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {
    if (callee.object.type === "Identifier" && callee.object.name === "Math") {
      const args = node.arguments.map((a) => emitArg(em, a, stmts))
      const method = callee.property.name
      return invoke("Math", method, args, em, stmts)
    }
    if (callee.object.type === "Identifier" && callee.object.name === "Object") {
      const args = node.arguments.map((a) => emitArg(em, a, stmts))
      const method = !callee.computed && callee.property.type === "Identifier" ? callee.property.name : null
      if (method === "assign") return `objectAssign(${args[0]}, ${args[1] || "emptyObject()"})`
      if (method === "keys") return `objectKeys(${args[0]})`
      if (method === "create") return `JS.invoke(Object, "create", ${args.join(", ")})`
      return invoke("Object", method || emitExpr(em, callee.property, stmts), args, em, stmts)
    }
    if (callee.object.type === "Identifier" && callee.object.name === "Array") {
      const args = node.arguments.map((a) => emitArg(em, a, stmts))
      const method = callee.property.name
      if (method === "isArray") return `isArr(${args[0]})`
      return invoke("Array", method, args, em, stmts)
    }
    if (callee.object.type === "Identifier" && callee.object.name === "String") {
      const args = node.arguments.map((a) => emitArg(em, a, stmts))
      return invoke("String", callee.property.name, args, em, stmts)
    }
    if (callee.object.type === "Identifier" && callee.object.name === "Number") {
      const args = node.arguments.map((a) => emitArg(em, a, stmts))
      return invoke("Number", callee.property.name, args, em, stmts)
    }
    if (callee.object.type === "Identifier" && callee.object.name === "JSON") {
      const args = node.arguments.map((a) => emitArg(em, a, stmts))
      return invoke("JSON", callee.property.name, args, em, stmts)
    }
    if (callee.object.type === "Identifier" && callee.object.name === "console") {
      const args = node.arguments.map((a) => emitArg(em, a, stmts))
      const method = callee.property.type === "Identifier" ? callee.property.name : "log"
      if (method === "warn") {
        em.hostUsed.add("warn")
        return `warn(${args[0] || `""`})`
      }
      if (method === "error") {
        em.hostUsed.add("consoleError")
        return `consoleError(${args[0] || `""`})`
      }
      em.hostUsed.add("consoleLog")
      return `consoleLog(${args[0] || `""`})`
    }
    if (callee.property.type === "Identifier" && callee.property.name === "call") {
      const obj = emitExpr(em, callee.object, stmts)
      const args = node.arguments.map((a) => emitArg(em, a, stmts))
      const self = args[0] || "undef()"
      const rest = args.slice(1)
      return callValue(obj, self, rest, em, stmts)
    }
    if (callee.property.type === "Identifier" && callee.property.name === "apply") {
      const obj = emitExpr(em, callee.object, stmts)
      const args = node.arguments.map((a) => emitArg(em, a, stmts))
      return `apply(${obj}, ${args[0] || "undef()"}, ${args[1] || "newArray()"})`
    }
    if (callee.property.type === "Identifier" && callee.property.name === "hasOwnProperty") {
      const obj = emitExpr(em, callee.object, stmts)
      const args = node.arguments.map((a) => emitArg(em, a, stmts))
      return `hasOwn(${obj}, ${args[0]})`
    }
    const obj = emitExpr(em, callee.object, stmts)
    const method = !callee.computed && callee.property.type === "Identifier" ? callee.property.name : null
    const packed = emitCallArgs(em, node.arguments, stmts)
    if (packed.spread) {
      const fn = method ? `${obj}[${escapeLilString(method)}]` : `${obj}[${emitExpr(em, callee.property, stmts)}]`
      return `apply(${fn}, ${obj}, ${packed.arr})`
    }
    if (method) return invoke(obj, method, packed.args, em, stmts)
    const fn = `${obj}[${emitExpr(em, callee.property, stmts)}]`
    return callValue(fn, obj, packed.args, em, stmts)
  }
  if (callee.type === "Identifier") {
    if (callee.name === "Boolean") {
      const a = emitArg(em, node.arguments[0], stmts)
      return `${a}.truthy()`
    }
    if (callee.name === "String") {
      return `toStr(${emitArg(em, node.arguments[0], stmts)})`
    }
    if (callee.name === "Number") {
      return `toNum(${emitArg(em, node.arguments[0], stmts)})`
    }
    if (callee.name === "parseInt") {
      return `hostParseInt(${emitArg(em, node.arguments[0], stmts)})`
    }
    if (callee.name === "parseFloat") {
      return `hostParseFloat(${emitArg(em, node.arguments[0], stmts)})`
    }
    if (callee.name === "isNaN") {
      return `JS.invoke(Number, "isNaN", ${emitArg(em, node.arguments[0], stmts)})`
    }
    if (callee.name === "isFinite") {
      return `JS.invoke(Number, "isFinite", ${emitArg(em, node.arguments[0], stmts)})`
    }
    if (callee.name === "defineFunction" || callee.name === "defineEnvironment" || callee.name === "defineMacro" || callee.name === "defineFunctionBuilders") {
      const args = node.arguments.map((a) => emitArg(em, a, stmts))
      return callValue(em.ident(callee.name), "undef()", args, em, stmts)
    }
  }
  const fn = emitExpr(em, callee, stmts)
  const args = node.arguments.map((a) => emitArg(em, a, stmts))
  return callValue(fn, "undef()", args, em, stmts)
}

function emitArg(em, node, stmts) {
  if (node.type === "SpreadElement") return emitExpr(em, node.argument, stmts)
  return emitExpr(em, node, stmts)
}

function emitCallArgs(em, argNodes, stmts) {
  const hasSpread = argNodes.some((a) => a && a.type === "SpreadElement")
  if (!hasSpread) {
    return { spread: false, args: argNodes.map((a) => emitArg(em, a, stmts)) }
  }
  const arr = em.tmp("sa")
  stmts.push(`JsValue ${arr} = newArray();`)
  for (const a of argNodes) {
    if (a && a.type === "SpreadElement") {
      const src = em.tmp("ss")
      const i = em.tmp("si")
      const n = em.tmp("sn")
      stmts.push(`JsValue ${src} = ${emitExpr(em, a.argument, stmts)};`)
      stmts.push(`int ${i} = 0;`)
      stmts.push(`int ${n} = len(${src});`)
      stmts.push(`while (${i} < ${n}) {`)
      stmts.push(`  JS.push(${arr}, ${src}[${i}]);`)
      stmts.push(`  ${i} = ${i} + 1;`)
      stmts.push("}")
    } else {
      stmts.push(`JS.push(${arr}, ${emitArg(em, a, stmts)});`)
    }
  }
  return { spread: true, arr, args: [arr] }
}

function callValue(fn, self, args, em, stmts) {
  if (args.length <= 5) {
    return `JS.call(${[fn, self, ...args].join(", ")})`
  }
  const arr = em.tmp("ca")
  stmts.push(`JsValue ${arr} = newArray();`)
  for (const a of args) stmts.push(`JS.push(${arr}, ${a});`)
  return `apply(${fn}, ${self}, ${arr})`
}

function invoke(obj, method, args, em, stmts) {
  if (args.length <= 5) {
    return `JS.invoke(${[obj, escapeLilString(method), ...args].join(", ")})`
  }
  const arr = em.tmp("ia")
  stmts.push(`JsValue ${arr} = newArray();`)
  for (const a of args) stmts.push(`JS.push(${arr}, ${a});`)
  return `apply(${obj}[${escapeLilString(method)}], ${obj}, ${arr})`
}

function emitNew(em, node, stmts) {
  const ctor = emitExpr(em, node.callee, stmts)
  const args = node.arguments.map((a) => emitArg(em, a, stmts))
  if (node.callee.type === "Identifier" && node.callee.name === "Error") {
    return `makeError(toStr(${args[0] || `""`}))`
  }
  if (node.callee.type === "Identifier" && node.callee.name === "TypeError") {
    return `makeTypeError(toStr(${args[0] || `""`}))`
  }
  if (node.callee.type === "Identifier" && node.callee.name === "RegExp") {
    return `JS.construct(RegExp, ${args.join(", ")})`
  }
  if (args.length <= 6) {
    return `JS.construct(${[ctor, ...args].join(", ")})`
  }
  const arr = em.tmp("na")
  stmts.push(`JsValue ${arr} = newArray();`)
  for (const a of args) stmts.push(`JS.push(${arr}, ${a});`)
  return `constructN(${ctor}, ${arr})`
}

function emitArray(em, node, stmts) {
  const tmp = em.tmp("a")
  stmts.push(`JsValue ${tmp} = newArray();`)
  for (const el of node.elements) {
    if (!el) {
      stmts.push(`JS.push(${tmp}, undef());`)
      continue
    }
    if (el.type === "SpreadElement") {
      const inner = emitExpr(em, el.argument, stmts)
      const i = em.tmp("si")
      const n = em.tmp("sn")
      const src = em.tmp("ss")
      stmts.push(`JsValue ${src} = ${inner};`)
      stmts.push(`int ${i} = 0;`)
      stmts.push(`int ${n} = len(${src});`)
      stmts.push(`while (${i} < ${n}) {`)
      stmts.push(`  JS.push(${tmp}, ${src}[${i}]);`)
      stmts.push(`  ${i} = ${i} + 1;`)
      stmts.push("}")
    } else {
      stmts.push(`JS.push(${tmp}, ${emitExpr(em, el, stmts)});`)
    }
  }
  return tmp
}

function emitObject(em, node, stmts) {
  const tmp = em.tmp("o")
  stmts.push(`JsValue ${tmp} = emptyObject();`)
  for (const p of node.properties) {
    if (p.type === "SpreadElement") {
      stmts.push(`objectAssign(${tmp}, ${emitExpr(em, p.argument, stmts)});`)
      continue
    }
    if (p.type === "ObjectMethod") {
      const key = objectKey(em, p, stmts)
      const fn = buildFunction(em, p, usesThis(p.body) || p.kind === "method")
      stmts.push(`${tmp}[${key}] = ${fn};`)
      continue
    }
    const key = objectKey(em, p, stmts)
    const val = emitExpr(em, p.value, stmts)
    stmts.push(`${tmp}[${key}] = ${val};`)
  }
  return tmp
}

function objectKey(em, p, stmts) {
  if (p.computed) return emitExpr(em, p.key, stmts)
  if (p.key.type === "Identifier") return escapeLilString(p.key.name)
  if (p.key.type === "StringLiteral") return escapeLilString(p.key.value)
  if (p.key.type === "NumericLiteral") return escapeLilString(String(p.key.value))
  return emitExpr(em, p.key, stmts)
}

// Fix callValue for many args by packing
const origCallValue = callValue
function packCall(em, stmts, fn, self, args) {
  if (args.length <= 5) return `JS.call(${[fn, self, ...args].join(", ")})`
  const arr = em.tmp("ca")
  stmts.push(`JsValue ${arr} = newArray();`)
  for (const a of args) stmts.push(`JS.push(${arr}, ${a});`)
  return `apply(${fn}, ${self}, ${arr})`
}

function packInvoke(em, stmts, obj, method, args) {
  if (args.length <= 5) return `JS.invoke(${[obj, escapeLilString(method), ...args].join(", ")})`
  const arr = em.tmp("ia")
  stmts.push(`JsValue ${arr} = newArray();`)
  for (const a of args) stmts.push(`JS.push(${arr}, ${a});`)
  return `apply(${obj}[${escapeLilString(method)}], ${obj}, ${arr})`
}

export function convertFile(srcPath, destPath) {
  const src = fs.readFileSync(srcPath, "utf8")
  const rel = path.relative(process.cwd(), srcPath)
  const out = translate(src, rel)
  fs.mkdirSync(path.dirname(destPath), { recursive: true })
  fs.writeFileSync(destPath, out)
  return destPath
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1] && process.argv[1].endsWith("js2lil.mjs")) {
  const src = process.argv[2]
  const dest = process.argv[3]
  if (src && dest) {
    convertFile(src, dest)
    console.log(`wrote ${dest}`)
  }
}
