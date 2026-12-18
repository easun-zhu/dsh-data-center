// Inspects a DSH session log container: zstd frame count, decompressed size, first/last lines.
// Usage: node session-log-inspect.cjs <session-dir-or-file>
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

;(async () => {
  let file = process.argv[2]
  if (fs.statSync(file).isDirectory()) file = path.join(file, 'session.v4.jsonl.zstd')
  const raw = fs.readFileSync(file)
  let frames = 0
  for (let at = raw.indexOf(MAGIC); at !== -1; at = raw.indexOf(MAGIC, at + 4)) frames += 1
  console.log(`file=${path.basename(file)} bytes=${raw.length} zstd-magic-occurrences=${frames} head=${raw.subarray(0, 24).toString('hex')}`)
  const text = await new Promise((resolve, reject) => {
    const out = []
    const dec = zlib.createZstdDecompress()
    dec.on('data', chunk => out.push(chunk))
    dec.on('end', () => resolve(Buffer.concat(out).toString('utf8')))
    dec.on('error', reject)
    dec.end(raw)
  })
  console.log(`decompressed bytes=${text.length}`)
  const lines = text.split(/\r?\n/).filter(Boolean)
  console.log(`lines=${lines.length}`)
  for (const line of lines.slice(0, 3)) console.log('HEAD', line.slice(0, 400))
  for (const line of lines.slice(-2)) console.log('TAIL', line.slice(0, 400))
})().catch(error => { console.error(error); process.exit(1) })
