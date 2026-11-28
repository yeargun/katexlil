import { convertFile } from "./js2lil.mjs"
import fs from "node:fs"
import path from "node:path"

const official = "/tmp/official-repos/katex-0.16.22/src"
const destRoot = path.resolve("src")

const skip = new Set([
  "fontMetricsData.js",
  "unicodeSymbols.js",
  "unicodeAccents.js",
  "types.js",
])

function walk(dir, rel = "") {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const files = []
  for (const e of entries) {
    const r = path.join(rel, e.name)
    if (e.isDirectory()) files.push(...walk(path.join(dir, e.name), r))
    else if (e.name.endsWith(".js") && !skip.has(e.name)) files.push(r)
  }
  return files
}

const files = walk(official)
for (const rel of files) {
  const src = path.join(official, rel)
  const dest = path.join(destRoot, rel.replace(/\.js$/, ".lil"))
  convertFile(src, dest)
  console.log(rel)
}
console.log(`converted ${files.length} files`)
