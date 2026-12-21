/**
 * The client's Remote descriptors mirror `host/remote/controller.ts` method for method (M3 finding 13).
 * The Gateway runs in SRC mode and binds arguments by parameter name, so a descriptor that names a
 * parameter the controller does not have, or that is missing a method, fails only at run time — in the
 * browser, against the Host. The controller is parsed with the TypeScript API, so the comparison is
 * against the real signatures, not a regular expression over the text.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { databaseContribution } from '../../src/client/remote/index.ts'

interface Descriptor {
  readonly method: string
  readonly mode?: string
  readonly parameters: readonly { readonly name: string }[]
  readonly cancellation?: { readonly parameter: string }
}

interface RemoteMethod {
  readonly parameters: readonly string[]
  readonly stream: boolean
}

/** Every `@Remote` method of the controller: its parameter names in order, and whether it streams. */
function remoteMethods(source: string): ReadonlyMap<string, RemoteMethod> {
  const file = ts.createSourceFile('controller.ts', source, ts.ScriptTarget.ES2022, true)
  const out = new Map<string, RemoteMethod>()
  const visit = (node: ts.Node): void => {
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
      const decorators = ts.getDecorators(node) ?? []
      // `@Remote` is a bare identifier; `@Remote({ mode: 'stream' })` a call with the stream marker.
      const remote = decorators.find((decorator) => {
        const expression = decorator.expression
        const target = ts.isCallExpression(expression) ? expression.expression : expression
        return ts.isIdentifier(target) && target.text === 'Remote'
      })
      if (remote !== undefined) {
        const argument = ts.isCallExpression(remote.expression) ? remote.expression.arguments[0] : undefined
        const stream = argument !== undefined && ts.isObjectLiteralExpression(argument)
          && argument.properties.some((property) => ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === 'mode'
            && ts.isStringLiteral(property.initializer) && property.initializer.text === 'stream')
        out.set(node.name.text, { parameters: node.parameters.map((parameter) => parameter.name.getText(file)), stream })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return out
}

test('every @Remote method of the controller has a descriptor with exactly its parameter names (the stream\'s signal aside), and every descriptor a method', () => {
  const methods = remoteMethods(readFileSync(new URL('../../src/host/remote/controller.ts', import.meta.url), 'utf8'))
  assert.ok(methods.size > 20, `the controller was parsed (${methods.size} methods)`)
  const descriptors = databaseContribution.descriptors as readonly Descriptor[]
  assert.equal(new Set(descriptors.map((descriptor) => descriptor.method)).size, descriptors.length, 'no descriptor names a method twice')
  for (const [name, method] of methods) {
    const descriptor = descriptors.find((candidate) => candidate.method === name)
    assert.ok(descriptor !== undefined, `no descriptor for @Remote ${name}(${method.parameters.join(', ')})`)
    if (descriptor === undefined) continue
    const bound = method.stream ? method.parameters.filter((parameter) => parameter !== 'signal') : method.parameters
    assert.deepEqual(descriptor.parameters.map((parameter) => parameter.name), bound, `descriptor ${name} names other parameters than the controller`)
    assert.equal(descriptor.mode === 'stream', method.stream, `descriptor ${name} ${method.stream ? 'must be a stream' : 'is not a stream'}`)
    assert.equal(descriptor.cancellation?.parameter, method.stream ? 'signal' : undefined, `descriptor ${name}: the cancellation parameter`)
  }
  for (const descriptor of descriptors) {
    assert.ok(methods.has(descriptor.method), `descriptor ${descriptor.method} has no @Remote method`)
  }
})

/** Every `.ts` / `.tsx` under `dir`, as text. */
function sourcesUnder(dir: URL, out: { file: string; source: string }[] = []): { file: string; source: string }[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const url = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir)
    if (entry.isDirectory()) sourcesUnder(url, out)
    else if (/\.tsx?$/.test(entry.name)) out.push({ file: url.pathname.slice(url.pathname.indexOf('src/client/')), source: readFileSync(url, 'utf8') })
  }
  return out
}

test('every call into the Remote api passes every declared parameter — the Gateway binds by position and refuses a short argument list', () => {
  // M4 round 14, user report 2026-12-21: 「下一页」 died with "client api: database/resultFetchMore expected
  // 3 argument(s), got 2" — the call site omitted the optional `count`, which the fake api of the store tests
  // never notices. Optional parameters are still positions on the wire: pass `undefined` / `null` explicitly.
  const descriptors = new Map((databaseContribution.descriptors as readonly Descriptor[]).map((descriptor) => [descriptor.method, descriptor]))
  let calls = 0
  const wrong: string[] = []
  for (const { file, source } of sourcesUnder(new URL('../../src/client/', import.meta.url))) {
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const target = node.expression.expression.getText(ast)
        const descriptor = descriptors.get(node.expression.name.text)
        if ((target === 'api' || target === 'this.#api') && descriptor !== undefined && !node.arguments.some((argument) => ts.isSpreadElement(argument))) {
          calls += 1
          const declared = descriptor.parameters.map((parameter) => parameter.name).join(', ')
          const maximum = descriptor.parameters.length + (descriptor.mode === 'stream' ? 1 : 0)
          if (node.arguments.length < descriptor.parameters.length || node.arguments.length > maximum) {
            wrong.push(`${file}: api.${descriptor.method}(…) passes ${node.arguments.length} argument(s) for (${declared})${descriptor.mode === 'stream' ? ' + signal' : ''}`)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(ast)
  }
  assert.ok(calls >= 30, `the scan found the call sites (${calls})`)
  assert.deepEqual(wrong, [])
})
