// Lists selected event types from a DSH session log (session.v4.jsonl.zstd).
// The container is one zstd frame per append; Node's streaming decoder stops after the first
// frame, so each frame is decompressed on its own from its magic offset.
// Usage: node session-log-events.cjs <session-dir-or-file> [type-regex='^command/'] [max=80] [data-regex]
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

const [, , target, typeArg, maxArg, dataArg] = process.argv
const typeRe = new RegExp(typeArg ?? '^command/')
const dataRe = dataArg === undefined ? null : new RegExp(dataArg)
const max = Number(maxArg ?? 80)

function decodeFrames(raw) {
  const starts = []
  for (let at = raw.indexOf(MAGIC); at !== -1; at = raw.indexOf(MAGIC, at + 4)) starts.push(at)
  const out = []
  for (const [i, start] of starts.entries()) {
    let end = starts[i + 1] ?? raw.length
    // A magic sequence inside a frame's payload would split it wrongly; widen to EOF when the slice fails.
    let text
    try { text = zlib.zstdDecompressSync(raw.subarray(start, end)).toString('utf8') } catch {
      try { text = zlib.zstdDecompressSync(raw.subarray(start)).toString('utf8') } catch { continue }
    }
    out.push(text)
  }
  return out.join('')
}

let file = target
if (fs.statSync(file).isDirectory()) file = path.join(file, 'session.v4.jsonl.zstd')
const text = decodeFrames(fs.readFileSync(file))
const lines = text.split(/\r?\n/).filter(Boolean)
console.log(`(${lines.length} events in ${path.basename(file)})`)
let shown = 0
for (const [index, line] of lines.entries()) {
  let event
  try { event = JSON.parse(line) } catch { console.log(`#${index} (unparsable) ${line.slice(0, 120)}`); continue }
  const type = event.type ?? '?'
  if (!typeRe.test(type)) continue
  const data = JSON.stringify(event.data ?? {})
  if (dataRe !== null && !dataRe.test(data)) continue
  shown += 1
  if (shown > max) continue
  console.log(`#${index} seq=${event.seq ?? '-'} ${type} ${data.slice(0, 300)}`)
}
console.log(`(${shown} matching; ${shown > max ? 'truncated' : 'complete'})`)
