/**
 * The client's Remote descriptors mirror `host/remote/controller.ts` method for method (M3 finding 13).
 * The Gateway runs in SRC mode and binds arguments by parameter name, so a descriptor that names a
 * parameter the controller does not have, or that is missing a method, fails only at run time — in the
 * browser, against the Host. The controller is parsed with the TypeScript API, so the comparison is
 * against the real signatures, not a regular expression over the text.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
