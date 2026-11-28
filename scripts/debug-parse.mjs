import * as katex from "../dist/katex.esm.js"

const log = []
function push(msg) {
  log.push(msg)
  if (log.length > 80) log.shift()
  if (log.length % 200 === 0) {
    console.error("still running", log.length, "last", msg)
  }
  if (log.length > 5000) {
    console.error("TOO MANY STEPS")
    console.error(log.slice(-40).join("\n"))
    process.exit(2)
  }
}

const tree = katex.__renderToDomTree
const parse = katex.__parse
const Settings = katex.Settings

setTimeout(() => {
  console.error("TIMEOUT")
  console.error(log.slice(-50).join("\n"))
  process.exit(1)
}, 2000)

try {
  const result = parse("x")
  console.log("parse x", JSON.stringify(result, null, 2).slice(0, 500))
} catch (e) {
  console.error("parse x failed", e)
}

try {
  const result = parse("x^2")
  console.log("parse x^2", JSON.stringify(result, null, 2).slice(0, 800))
} catch (e) {
  console.error("parse x^2 failed", e)
}

try {
  const html = katex.renderToString("x")
  console.log("render x", html.slice(0, 200))
} catch (e) {
  console.error("render x failed", e)
}
