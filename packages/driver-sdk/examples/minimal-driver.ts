/**
 * 最小可用 DriverPack：一个内存里的「echo」数据库。
 *
 * 只实现三个必需能力（执行、取消、托管事务），没有其他 facet；真实驱动在此基础上按指南 §8 逐个加 facet。
 * 根 tsconfig 的 typecheck 覆盖本文件，所以接入指南引用的示例始终能对已发布的 SDK 声明编译通过。
 * 指南：docs/DRIVER-PACK-GUIDE.md
 */
import { driverId, productId, type CellValue, type ColumnMetadata, type DriverManifest, type ProductManifest, type TransactionStatus } from '@dsh-data-center/driver-sdk/wire'
import {
  DriverFault, asDriverError, cancelledFault, deriveFeatureStates, numberCell, raceAbort,
  type ConnectionIssue, type DialectRuntime, type DriverContribution, type DriverError, type DriverRegistrar, type DriverSession,
  type DriverSessionFacets, type ExecuteRequest, type ProbeResult, type ProductRuntime, type StatementOutcome, type TransactionFacet, type ValueCodec,
} from '@dsh-data-center/driver-sdk/runtime'

/* -------------------------------------------------------------------------- */
/* manifest：纯数据。导入本文件不会触碰任何数据库库，也不建立任何连接。          */
/* -------------------------------------------------------------------------- */

const authoring: ProductManifest['authoring'] = {
  version: 2,
  editorLanguageId: 'echo',           // 自己的 id：Client 会按下面的 profile 派生高亮方言
  identifierQuote: '"',
  stringQuote: "'",
  extraStringQuotes: [],              // 额外的字符串引号（MySQL 用 ["\"]）
  stringEscape: 'standard',
  escapeStringPrefixes: [],           // 反斜杠转义字符串的前缀（PostgreSQL 用 ["E"]）
  lineComments: ['--'],
  lineCommentRequiresWhitespace: false, // MySQL 为 true：`--` 后必须跟空白，`5--3` 才是减法
  blockComments: [{ start: '/*', end: '*/', nested: false }],
  executableComments: [],             // 服务器会执行其内容的注释（MySQL 用 ["/*!"]）
  supportsDollarQuote: false,
  batchTerminator: '',                // 独占一行的终止符（SQL Server "GO"、Oracle "/"）
  // 可能写但不是 DML 的语句归 maintain；分不清的归 unknown，绝不归 read。
  statementCategories: {
    SELECT: 'read', VALUES: 'read', WITH: 'read', EXPLAIN: 'explain',
    INSERT: 'insert', UPDATE: 'update', DELETE: 'delete', CREATE: 'create', ALTER: 'alter', DROP: 'drop',
    SET: 'maintain', ANALYZE: 'maintain',
    BEGIN: 'transaction', COMMIT: 'transaction', ROLLBACK: 'transaction',
  },
  blockOpeners: ['BEGIN', 'CASE', 'LOOP', 'IF'], // 以 END <词> 或 END 闭合的块
  lockingReadPatterns: [],            // 作用于语句骨架的正则：读语句会加锁（FOR UPDATE）
  writingReadPatterns: [],            // 读语句会写（INTO OUTFILE）
  implicitCommitKeywords: ['CREATE', 'ALTER', 'DROP'], // 会隐式提交事务的语句
  keywords: ['SELECT', 'FROM', 'WHERE', 'INSERT', 'UPDATE', 'DELETE'],
  literals: {
    booleanLiteral: 'keywords', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text',
    timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'unit-text', jsonLiteral: 'text',
  },
}

/** 能力声明：没实现的不写。三个必需能力（执行、取消、托管事务）必须有。 */
const features: ProductManifest['features'] = {
  'query.execute': { available: true },
  'query.cancel': { available: true, limits: { mode: 'protocol' } },
  'transaction.managed': { available: true, limits: { isolations: ['read-committed'], savepoints: false, readOnlyBegin: false } },
}

const product: ProductManifest = {
  id: productId('echo'),
  label: { zh: '示例数据库', en: 'Echo database' },
  description: { zh: '接入指南里的最小示例。', en: 'The minimal example of the integration guide.' },
  // 工作台只用第一层；key 对应 fields 里作为默认库的那个字段。
  namespaces: [{ key: 'database', label: { zh: '数据库', en: 'Database' } }],
  fields: [
    { key: 'host', label: { zh: '主机', en: 'Host' }, kind: 'text', role: 'host', required: true, default: 'localhost' },
    { key: 'port', label: { zh: '端口', en: 'Port' }, kind: 'integer', role: 'port', default: 7654, min: 1, max: 65535 },
    { key: 'database', label: { zh: '数据库', en: 'Database' }, kind: 'text', role: 'database', required: true },
  ],
  secretSlots: [{ key: 'password', label: { zh: '密码', en: 'Password' }, required: false }],
  authoring,
  features,
}

export const manifest: DriverManifest = {
  apiVersion: 3,
  id: driverId('echo'),
  version: '0.1.0',
  label: { zh: '示例驱动', en: 'Echo driver' },
  products: [product],
}

/* -------------------------------------------------------------------------- */
/* dialect / valueCodec / classifyError：产品级、无状态                        */
/* -------------------------------------------------------------------------- */

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`

// dialect 属于会话（字面量转义可能依赖会话状态）；这里是无状态的，所以一份常量每个会话共用。
const dialect: DialectRuntime = {
  quoteIdentifier: quote,
  qualify: (ref) => [...ref.namespace, ref.name].map(quote).join('.'),
  placeholder: (position) => `$${position}`,                 // 1 起始，与 params 顺序对应
  literal: (value) => {                                       // 只用于预览 / INSERT 导出；执行永远绑定参数
    switch (value.kind) {
      case 'null': return 'NULL'
      case 'bool': return value.value ? 'TRUE' : 'FALSE'
      case 'number': case 'int64': case 'decimal': return String(value.value)
      case 'text': return `'${value.value.replaceAll("'", "''")}'`
      // 渲染不了返回 undefined：导出器写 NULL 并按列计数提示，不再抛错。
      default: return undefined
    }
  },
}

const valueCodec: ValueCodec = {
  // 原生值 → CellValue。整数一律 int64（字符串），不猜文本前缀，不认识的给 opaque（只读）。
  decode(raw) {
    if (raw === null || raw === undefined) return { kind: 'null' }
    if (typeof raw === 'bigint') return { kind: 'int64', value: raw.toString() }
    if (typeof raw === 'number') {
      if (Number.isSafeInteger(raw)) return { kind: 'int64', value: String(raw) }
      // NaN / Infinity 作为 float-special 原样传递，不能变成 null。
      return Number.isFinite(raw) ? { kind: 'number', value: raw } : numberCell(raw)
    }
    if (typeof raw === 'boolean') return { kind: 'bool', value: raw }
    if (typeof raw === 'string') return { kind: 'text', value: raw }
    return { kind: 'opaque', typeName: typeof raw, display: String(raw) }
  },
  // CellValue → 绑定参数。opaque 只读，不能绑定。
  encode(value) {
    switch (value.kind) {
      case 'null': return null
      case 'bool': return value.value
      case 'number': return value.value
      case 'int64': return BigInt(value.value)
      case 'decimal': case 'text': case 'temporal': return value.value
      case 'json': return value.raw                 // 服务器原文，不要先 parse 再 stringify
      default: throw new DriverFault('unsupported', `Cannot bind a ${value.kind} cell.`, { driverCode: 'ECHO_BIND' })
    }
  },
}

/**
 * 任何原生错误 → DriverError。自己抛的 DriverFault 已经分好类；数据库库的错误在这里查码表：
 * 认证失败 → auth、连接被重置 → disconnect、唯一键冲突 → constraint、值/转换错误 → data、表不存在 → not-found、
 * 锁等待 / 临时不可用 → transient……尽量穷尽，带服务端码的错误绝不能归 unknown。
 * 生成 message 前清掉可能带秘密的连接串。
 */
function classifyError(error: unknown): DriverError {
  const known = asDriverError(error)
  if (known !== undefined) return known
  const message = error instanceof Error ? error.message.replace(/password=\S+/gi, 'password=***') : String(error)
  return { kind: 'unknown', message, retryable: false }
}

/* -------------------------------------------------------------------------- */
/* session：一条物理连接                                                        */
/* -------------------------------------------------------------------------- */

const column: ColumnMetadata = {
  name: 'echo', ordinal: 1, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false,
}

class EchoSession implements DriverSession {
  /** 只有托管事务一个 facet。 */
  readonly facets: DriverSessionFacets
  readonly dialect = dialect
  readonly authoring = product.authoring
  #active: AbortController | undefined
  #closed = false
  #open = false

  constructor() {
    const transaction: TransactionFacet = {
      begin: async () => { this.#open = true },
      // 服务器回了什么标签就报什么：PostgreSQL 对已失败的事务回 ROLLBACK；确认不了就抛 disconnect。
      commit: async () => { this.#open = false; return { commandTag: 'COMMIT' } },
      rollback: async () => { this.#open = false },
      // 每条语句之后都要反映服务器实况：结束态必须明确区分提交、回滚与未知。
      status: async (): Promise<TransactionStatus> => this.#open
        ? { state: 'open', aborted: false, isolation: 'read-committed' }
        : { state: 'none' },
    }
    this.facets = { transaction }
  }

  async probe(_signal: AbortSignal): Promise<ProbeResult> {
    return {
      serverVersion: '0.1.0',
      // 每个已声明的能力都要回报：从 manifest 派生，实测结果作为第二个参数覆盖。
      features: deriveFeatureStates(product),
      facts: { readOnlyEnforcement: 'policy-only', stringEscapes: 'standard' },
    }
  }

  async execute(request: ExecuteRequest): Promise<StatementOutcome> {
    if (this.#closed) throw new DriverFault('disconnect', 'The session is closed.')
    // 一次一条语句。真实驱动把 request.signal 和 cancel() 接到数据库库的取消接口上；
    // 这里用一个内部控制器模拟「正在执行的语句」，好让 cancel() 有东西可停。
    const active = new AbortController()
    this.#active = active
    try {
      await raceAbort(new Promise<void>((resolve, reject) => {
        const onAbort = (): void => { reject(cancelledFault()) }
        if (active.signal.aborted) return onAbort()
        active.signal.addEventListener('abort', onAbort, { once: true })
        setTimeout(() => { active.signal.removeEventListener('abort', onAbort); resolve() }, 20)
      }), request.signal, { onAbort: () => { active.abort() } })
    } finally {
      if (this.#active === active) this.#active = undefined
    }
    const total = 3
    const count = Math.min(total, Math.max(0, request.maxRows))
    const rows: CellValue[][] = Array.from({ length: count }, (_, index) => [{ kind: 'int64', value: String(index) }])
    // 没有续取 facet：hasMore 只能是 false（它表示续取 facet 上有打开的游标）。
    return { results: [{ kind: 'rows', columns: [column], rows, hasMore: false, commandTag: 'SELECT', warnings: [] }] }
  }

  /** 真正停掉正在执行的语句；幂等。 */
  async cancel(): Promise<void> { this.#active?.abort() }

  async close(): Promise<void> {
    this.#closed = true
    this.#active?.abort()
  }
}

/* -------------------------------------------------------------------------- */
/* runtime + contribution：按产品懒加载                                        */
/* -------------------------------------------------------------------------- */

export const runtime: ProductRuntime = {
  async validateConnection(input) {
    const issues: ConnectionIssue[] = []
    if (typeof input.options['host'] !== 'string' || input.options['host'] === '') issues.push({ path: 'host', message: '主机不能为空。', code: 'required' })
    return issues
  },
  async connect(request) {
    // request.secrets 是 DSH credentials 解析后的明文：可以用来建连，不要写日志、不要放进返回值或错误信息。
    if (request.signal.aborted) throw cancelledFault('The connection was cancelled before it started.')
    return new EchoSession()
  },
  valueCodec,
  classifyError,
}

export const contribution: DriverContribution = {
  manifest,
  // 核心第一次需要该产品时调用一次；真实驱动在这里动态 import 运行时，避免包一加载就 import 数据库库。
  async load(productId) {
    if (productId !== product.id) throw new Error(`The echo DriverPack does not declare product "${productId}".`)
    return runtime
  },
}

/* -------------------------------------------------------------------------- */
/* Cordis 入口                                                                */
/* -------------------------------------------------------------------------- */

export const name = '@dsh-data-center/driver-echo'
export const inject = ['dataCenterDrivers']

/** 最小化的 Cordis 上下文：驱动不 import 任何 DSH 运行时包。 */
export interface DriverPackContext {
  effect<T>(callback: () => T): T
  get(name: 'dataCenterDrivers'): DriverRegistrar
}

export function apply(ctx: DriverPackContext): void {
  // register 返回的 dispose 由 dsh 在插件卸载时调用；核心随即驱逐该驱动已打开的会话。
  ctx.effect(() => ctx.get('dataCenterDrivers').register(contribution))
}

export default { name, inject, apply }
