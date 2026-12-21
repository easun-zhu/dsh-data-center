import { createRequire as __dshDcCreateRequire } from 'node:module'; const require = __dshDcCreateRequire(import.meta.url);
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __knownSymbol = (name2, symbol) => (symbol = Symbol[name2]) ? symbol : Symbol.for("Symbol." + name2);
var __typeError = (msg) => {
  throw TypeError(msg);
};
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });
var __decoratorStart = (base) => [, , , __create(base?.[__knownSymbol("metadata")] ?? null)];
var __decoratorStrings = ["class", "method", "getter", "setter", "accessor", "field", "value", "get", "set"];
var __expectFn = (fn) => fn !== void 0 && typeof fn !== "function" ? __typeError("Function expected") : fn;
var __decoratorContext = (kind, name2, done, metadata, fns) => ({ kind: __decoratorStrings[kind], name: name2, metadata, addInitializer: (fn) => done._ ? __typeError("Already initialized") : fns.push(__expectFn(fn || null)) });
var __decoratorMetadata = (array, target) => __defNormalProp(target, __knownSymbol("metadata"), array[3]);
var __runInitializers = (array, flags, self, value) => {
  for (var i = 0, fns = array[flags >> 1], n2 = fns && fns.length; i < n2; i++) flags & 1 ? fns[i].call(self) : value = fns[i].call(self, value);
  return value;
};
var __decorateElement = (array, flags, name2, decorators, target, extra) => {
  var fn, it, done, ctx, access, k = flags & 7, s = !!(flags & 8), p = !!(flags & 16);
  var j = k > 3 ? array.length + 1 : k ? s ? 1 : 2 : 0, key = __decoratorStrings[k + 5];
  var initializers = k > 3 && (array[j - 1] = []), extraInitializers = array[j] || (array[j] = []);
  var desc = k && (!p && !s && (target = target.prototype), k < 5 && (k > 3 || !p) && __getOwnPropDesc(k < 4 ? target : { get [name2]() {
    return __privateGet(this, extra);
  }, set [name2](x) {
    return __privateSet(this, extra, x);
  } }, name2));
  k ? p && k < 4 && __name(extra, (k > 2 ? "set " : k > 1 ? "get " : "") + name2) : __name(target, name2);
  for (var i = decorators.length - 1; i >= 0; i--) {
    ctx = __decoratorContext(k, name2, done = {}, array[3], extraInitializers);
    if (k) {
      ctx.static = s, ctx.private = p, access = ctx.access = { has: p ? (x) => __privateIn(target, x) : (x) => name2 in x };
      if (k ^ 3) access.get = p ? (x) => (k ^ 1 ? __privateGet : __privateMethod)(x, target, k ^ 4 ? extra : desc.get) : (x) => x[name2];
      if (k > 2) access.set = p ? (x, y) => __privateSet(x, target, y, k ^ 4 ? extra : desc.set) : (x, y) => x[name2] = y;
    }
    it = (0, decorators[i])(k ? k < 4 ? p ? extra : desc[key] : k > 4 ? void 0 : { get: desc.get, set: desc.set } : target, ctx), done._ = 1;
    if (k ^ 4 || it === void 0) __expectFn(it) && (k > 4 ? initializers.unshift(it) : k ? p ? extra = it : desc[key] = it : target = it);
    else if (typeof it !== "object" || it === null) __typeError("Object expected");
    else __expectFn(fn = it.get) && (desc.get = fn), __expectFn(fn = it.set) && (desc.set = fn), __expectFn(fn = it.init) && initializers.unshift(fn);
  }
  return k || __decoratorMetadata(array, target), desc && __defProp(target, name2, desc), p ? k ^ 4 ? extra : desc : target;
};
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);
var __accessCheck = (obj, member, msg) => member.has(obj) || __typeError("Cannot " + msg);
var __privateIn = (member, obj) => Object(obj) !== obj ? __typeError('Cannot use the "in" operator on this value') : member.has(obj);
var __privateGet = (obj, member, getter) => (__accessCheck(obj, member, "read from private field"), getter ? getter.call(obj) : member.get(obj));
var __privateSet = (obj, member, value, setter) => (__accessCheck(obj, member, "write to private field"), setter ? setter.call(obj, value) : member.set(obj, value), value);
var __privateMethod = (obj, member, method) => (__accessCheck(obj, member, "access private method"), method);

// packages/driver-sdk/src/wire.ts
import { z } from "zod";
var jsonValueSchema = z.lazy(
  () => z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema)
  ])
);
var jsonObjectSchema = z.record(z.string(), jsonValueSchema);
var localizedTextSchema = z.union([z.string(), z.record(z.string(), z.string())]);
function localized(text, language = "zh") {
  if (typeof text === "string") return text;
  return text[language] ?? text.en ?? text.zh ?? Object.values(text)[0] ?? "";
}
var supportedFeatureSchema = z.object({
  state: z.literal("supported"),
  limits: jsonValueSchema.optional(),
  note: localizedTextSchema.optional()
});
var unavailableFeatureSchema = z.object({
  state: z.literal("unavailable"),
  reason: z.enum(["unsupported", "version", "privilege", "configuration", "probe-failed"]),
  message: localizedTextSchema.optional()
});
var featureStateSchema = z.union([
  supportedFeatureSchema,
  unavailableFeatureSchema,
  z.object({ state: z.literal("unknown") })
]);
var declaredFeatureSchema = z.object({
  available: z.boolean(),
  minServerVersion: z.string().optional(),
  limits: jsonValueSchema.optional()
});
var effectiveCapabilitiesSchema = z.object({
  driverId: z.string().min(1),
  productId: z.string().min(1),
  productLabel: localizedTextSchema,
  driverVersion: z.string().min(1),
  serverVersion: z.string(),
  versionSupported: z.boolean(),
  facts: z.object({
    readOnlyEnforcement: z.enum(["server", "policy-only"]),
    stringEscapes: z.enum(["backslash", "standard", "unknown"])
  }).catchall(jsonValueSchema),
  features: z.record(z.string(), featureStateSchema),
  probedAt: z.number().finite()
});
var probeResultSchema = z.object({
  serverVersion: z.string(),
  features: z.record(z.string(), featureStateSchema),
  facts: z.object({
    readOnlyEnforcement: z.enum(["server", "policy-only"]),
    stringEscapes: z.enum(["backslash", "standard", "unknown"])
  }).catchall(jsonValueSchema)
});
var nullCellSchema = z.object({ kind: z.literal("null") });
var boolCellSchema = z.object({ kind: z.literal("bool"), value: z.boolean() });
var numberCellSchema = z.object({ kind: z.literal("number"), value: z.number().finite() });
var int64CellSchema = z.object({ kind: z.literal("int64"), value: z.string().regex(/^-?\d+$/) });
var decimalCellSchema = z.object({ kind: z.literal("decimal"), value: z.string().regex(/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/), scale: z.number().int().nonnegative().optional() });
var textCellSchema = z.object({ kind: z.literal("text"), value: z.string() });
var bytesCellSchema = z.object({ kind: z.literal("bytes"), base64: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/), length: z.number().int().nonnegative() });
var temporalCellSchema = z.object({
  kind: z.literal("temporal"),
  subtype: z.enum(["date", "time", "timestamp", "timestamptz", "interval"]),
  value: z.string(),
  precision: z.number().int().min(0).max(9).optional()
});
var jsonCellSchema = z.object({ kind: z.literal("json"), value: jsonValueSchema });
var arrayCellSchema = z.lazy(() => z.object({
  kind: z.literal("array"),
  elementType: z.string().optional(),
  value: z.array(cellValueSchema)
}));
var opaqueCellSchema = z.object({ kind: z.literal("opaque"), typeName: z.string(), display: z.string() });
var cellValueSchema = z.lazy(() => z.union([
  nullCellSchema,
  boolCellSchema,
  numberCellSchema,
  int64CellSchema,
  decimalCellSchema,
  textCellSchema,
  bytesCellSchema,
  temporalCellSchema,
  jsonCellSchema,
  arrayCellSchema,
  opaqueCellSchema
]));
var columnMetadataSchema = z.object({
  name: z.string(),
  ordinal: z.number().int().nonnegative(),
  nativeType: z.string(),
  logicalType: z.enum(["bool", "integer", "number", "decimal", "text", "bytes", "date", "time", "timestamp", "timestamptz", "interval", "json", "array", "unknown"]),
  nullable: z.boolean(),
  editable: z.boolean(),
  generated: z.boolean(),
  identity: z.boolean()
});
var objectRefSchema = z.object({
  namespace: z.array(z.string()),
  name: z.string().min(1),
  kind: z.enum(["table", "view", "materialized-view", "procedure", "function", "other"]).optional()
});
var namespaceInfoSchema = z.object({ name: z.string(), isDefault: z.boolean().optional() });
var objectInfoSchema = z.object({ name: z.string(), kind: z.string(), schema: z.string().optional() });
var rowIdentitySchema = z.object({
  columns: z.array(z.string()),
  kind: z.enum(["primary-key", "unique-key", "rowid", "none"])
});
var uniqueKeyCandidateSchema = z.object({
  index: z.string().min(1),
  columns: z.array(z.string().min(1)).min(1)
});
var objectDescriptionSchema = z.object({
  ref: objectRefSchema,
  kind: z.string(),
  columns: z.array(columnMetadataSchema),
  indexes: z.array(z.object({ name: z.string(), kind: z.string(), columns: z.array(z.string()), partial: z.boolean().optional(), method: z.string().optional() })),
  foreignKeys: z.array(z.object({ name: z.string(), columns: z.array(z.string()), references: z.object({ namespace: z.array(z.string()), table: z.string(), columns: z.array(z.string()) }) })),
  rowIdentity: rowIdentitySchema,
  rowIdentityCandidates: z.array(uniqueKeyCandidateSchema).optional(),
  comment: z.string().optional()
});
var planOutcomeSchema = z.object({
  format: z.enum(["text", "json"]),
  text: z.string(),
  summary: z.object({ totalCost: z.number().optional(), estimatedRows: z.number().optional(), actualRows: z.number().optional(), actualTimeMs: z.number().optional(), text: z.string() }).optional(),
  tree: z.object({
    nodes: z.array(z.object({
      depth: z.number().int().nonnegative(),
      operation: z.string(),
      table: z.string().optional(),
      index: z.string().optional(),
      estimatedRows: z.number().optional(),
      actualRows: z.number().optional(),
      cost: z.number().optional(),
      actualTimeMs: z.number().optional()
    })),
    tables: z.array(z.object({ name: z.string(), index: z.string().optional(), estimatedRows: z.number().optional(), actualRows: z.number().optional() }))
  }).optional(),
  raw: jsonValueSchema.optional()
});
var sqlAuthoringProfileSchema = z.object({
  version: z.literal(1),
  editorLanguageId: z.string().min(1),
  identifierQuote: z.enum(['"', "`"]),
  stringQuote: z.literal("'"),
  stringEscape: z.enum(["standard", "backslash"]),
  lineComments: z.array(z.string()),
  blockComments: z.array(z.object({ start: z.string(), end: z.string() })),
  supportsDollarQuote: z.boolean(),
  batchSeparator: z.string().optional(),
  statementCategories: z.record(z.string(), z.enum(["read", "insert", "update", "delete", "create", "alter", "drop", "grant", "call", "maintain", "transaction", "explain", "unknown"])),
  keywords: z.array(z.string())
});
var fieldSpecSchema = z.object({
  key: z.string().regex(/^[a-z][a-zA-Z0-9]*$/),
  label: localizedTextSchema,
  kind: z.enum(["text", "integer", "boolean", "enum", "path", "url", "keyValue"]),
  required: z.boolean().optional(),
  default: jsonValueSchema.optional(),
  options: z.array(z.object({ value: z.string(), label: localizedTextSchema })).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  pattern: z.string().optional(),
  placeholder: z.string().optional(),
  help: localizedTextSchema.optional(),
  section: localizedTextSchema.optional(),
  visibleWhen: z.object({ field: z.string(), equals: jsonValueSchema }).optional()
});
var namespaceLevelSchema = z.object({ key: z.string(), label: localizedTextSchema });
var secretSlotSchema = z.object({
  key: z.string().regex(/^[a-z][a-zA-Z0-9]*$/),
  label: localizedTextSchema,
  required: z.boolean(),
  multiline: z.boolean().optional()
});
var productManifestSchema = z.object({
  id: z.string().min(1),
  label: localizedTextSchema,
  description: localizedTextSchema.optional(),
  namespaces: z.array(namespaceLevelSchema),
  fields: z.array(fieldSpecSchema),
  secretSlots: z.array(secretSlotSchema),
  authoring: sqlAuthoringProfileSchema,
  features: z.record(z.string(), declaredFeatureSchema),
  defaultOptions: jsonObjectSchema.optional()
});
var driverManifestSchema = z.object({
  apiVersion: z.literal(1),
  id: z.string().min(1),
  version: z.string().min(1),
  label: localizedTextSchema,
  products: z.array(productManifestSchema)
});

// packages/driver-sdk/src/runtime.ts
function validateManifest(manifest, knownFeatureIds) {
  const issues = [];
  const parsed = driverManifestSchema.safeParse(manifest);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) issues.push({ path: issue.path.join(".") || "<root>", message: issue.message });
    return issues;
  }
  if (manifest.apiVersion !== 1) issues.push({ path: "apiVersion", message: `Unsupported driver API version ${String(manifest.apiVersion)}.` });
  if (!/^[a-z][a-z0-9-]*$/.test(manifest.id)) issues.push({ path: "id", message: "Driver id must be a lower-case hyphenated identifier." });
  if (manifest.products.length === 0) issues.push({ path: "products", message: "A DriverPack must declare at least one product." });
  const productIds = /* @__PURE__ */ new Set();
  for (const [productIndex, product] of manifest.products.entries()) {
    const prefix = `products.${productIndex}`;
    if (productIds.has(product.id)) issues.push({ path: `${prefix}.id`, message: `Duplicate product id "${product.id}".` });
    productIds.add(product.id);
    const fieldKeys = /* @__PURE__ */ new Set();
    for (const field of product.fields) {
      if (fieldKeys.has(field.key)) issues.push({ path: `${prefix}.fields`, message: `Duplicate field "${field.key}".` });
      fieldKeys.add(field.key);
      if (field.kind === "enum" && (field.options === void 0 || field.options.length === 0)) issues.push({ path: `${prefix}.fields.${field.key}`, message: "Enum fields need options." });
      if (field.visibleWhen !== void 0 && !product.fields.some((candidate) => candidate.key === field.visibleWhen?.field)) issues.push({ path: `${prefix}.fields.${field.key}`, message: `Unknown visibleWhen field "${field.visibleWhen.field}".` });
    }
    const secretKeys = /* @__PURE__ */ new Set();
    for (const slot of product.secretSlots) {
      if (secretKeys.has(slot.key)) issues.push({ path: `${prefix}.secretSlots`, message: `Duplicate secret slot "${slot.key}".` });
      if (fieldKeys.has(slot.key)) issues.push({ path: `${prefix}.secretSlots.${slot.key}`, message: "Secret slots cannot also be ordinary fields." });
      secretKeys.add(slot.key);
    }
    for (const key of Object.keys(product.features)) {
      if (!knownFeatureIds.has(key)) issues.push({ path: `${prefix}.features.${key}`, message: `Feature "${key}" is not registered by the installed core.` });
    }
    const categoryKeys = Object.keys(product.authoring.statementCategories);
    if (categoryKeys.length === 0) issues.push({ path: `${prefix}.authoring.statementCategories`, message: "At least one statement category is required." });
  }
  return issues;
}
var FeatureRegistry = class {
  #definitions = /* @__PURE__ */ new Map();
  register(definition) {
    if (this.#definitions.has(definition.id)) throw new Error(`Feature "${definition.id}" is already registered.`);
    this.#definitions.set(definition.id, Object.freeze({ ...definition }));
    return () => {
      this.#definitions.delete(definition.id);
    };
  }
  has(id) {
    return this.#definitions.has(id);
  }
  get(id) {
    return this.#definitions.get(id);
  }
  ids() {
    return new Set(this.#definitions.keys());
  }
  list() {
    return Object.freeze([...this.#definitions.values()]);
  }
  validateDeclaration(product) {
    const problems = [];
    for (const [key, declared] of Object.entries(product.features)) {
      const definition = this.#definitions.get(key);
      if (definition === void 0) {
        problems.push(`Feature "${key}" is not registered.`);
        continue;
      }
      if (declared.available) {
        const problem = definition.validateLimits?.(declared.limits);
        if (problem !== void 0) problems.push(`${key}: ${problem}`);
      }
    }
    return problems;
  }
};

// packages/data-center/src/host/errors.ts
var DomainError = class extends Error {
  code;
  details;
  constructor(code, message, details = {}) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
};
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
var DRIVER_KIND_TO_CODE = {
  auth: "database/driver",
  permission: "database/permission-denied",
  syntax: "database/driver",
  constraint: "database/driver",
  cancelled: "database/cancelled",
  timeout: "database/timeout",
  disconnect: "database/driver",
  transient: "database/driver",
  unsupported: "database/unsupported",
  protocol: "database/driver",
  unknown: "database/driver"
};
function driverFailure(error, context) {
  const prefix = context === void 0 ? "" : `${context}: `;
  return new DomainError(DRIVER_KIND_TO_CODE[error.kind], `${prefix}${error.message}`, {
    kind: error.kind,
    driverCode: error.driverCode,
    sqlState: error.sqlState,
    retryable: error.retryable
  });
}

// packages/data-center/src/host/catalog.ts
function isProductRuntime(value) {
  if (value === null || typeof value !== "object") return false;
  const runtime = value;
  return typeof runtime.validateConnection === "function" && typeof runtime.connect === "function" && typeof runtime.classifyError === "function" && typeof runtime.dialect?.quoteIdentifier === "function" && typeof runtime.dialect?.paginateRead === "function" && typeof runtime.valueCodec?.decode === "function" && typeof runtime.valueCodec?.encode === "function";
}
var DriverCatalog = class {
  #entries = /* @__PURE__ */ new Map();
  #evictors = /* @__PURE__ */ new Set();
  #features;
  #closed = false;
  constructor(features) {
    this.#features = features;
  }
  onEvict(handler) {
    this.#evictors.add(handler);
    return () => {
      this.#evictors.delete(handler);
    };
  }
  async register(contribution) {
    if (this.#closed) throw new DomainError("database/shutdown", "The DriverCatalog is shutting down.");
    const manifest = contribution?.manifest;
    if (manifest?.apiVersion !== 1) {
      throw new DomainError("database/driver-api-incompatible", `Driver "${manifest?.id ?? "<unknown>"}" uses unsupported API version ${String(manifest?.apiVersion)}; this core accepts apiVersion 1.`, { driverId: manifest?.id, apiVersion: manifest?.apiVersion });
    }
    if (typeof contribution.load !== "function") throw new DomainError("database/driver-manifest-invalid", "DriverContribution.load must be a function.");
    if (this.#entries.has(manifest.id)) throw new DomainError("database/already-exists", `Driver "${manifest.id}" is already registered.`, { driverId: manifest.id });
    const issues = validateManifest(manifest, this.#features.ids());
    for (const product of manifest.products) {
      for (const problem of this.#features.validateDeclaration(product)) issues.push({ path: `products.${product.id}.features`, message: problem });
    }
    for (const required of ["query.execute", "query.cancel"]) {
      for (const product of manifest.products) if (product.features[required]?.available !== true) issues.push({ path: `products.${product.id}.features.${required}`, message: `Required feature "${required}" must be declared available.` });
    }
    if (issues.length > 0) {
      throw new DomainError("database/driver-manifest-invalid", `Driver "${manifest.id}" has an invalid manifest: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`, { driverId: manifest.id, issues });
    }
    const entry = { contribution, manifest, runtimes: /* @__PURE__ */ new Map(), state: "available" };
    this.#entries.set(manifest.id, entry);
    return () => this.unregister(manifest.id);
  }
  list() {
    const packs = [];
    for (const entry of this.#entries.values()) {
      if (entry.state !== "available") continue;
      packs.push({
        id: entry.manifest.id,
        version: entry.manifest.version,
        label: entry.manifest.label,
        products: entry.manifest.products.map((manifest) => ({ manifest }))
      });
    }
    packs.sort((a, b) => a.id.localeCompare(b.id));
    return { apiVersion: 1, packs };
  }
  hasProduct(driverId, productId) {
    return this.#findEntry(driverId)?.manifest.products.some((product) => product.id === productId) === true;
  }
  productManifest(driverId, productId) {
    return this.#findEntry(driverId)?.manifest.products.find((product) => product.id === productId);
  }
  driverVersion(driverId) {
    return this.#findEntry(driverId)?.manifest.version;
  }
  #findEntry(driverId) {
    const entry = this.#entries.get(driverId);
    return entry?.state === "available" ? entry : void 0;
  }
  async load(driverId, productId) {
    const entry = this.#findEntry(driverId);
    if (entry === void 0) throw new DomainError("database/driver-unavailable", `Driver "${driverId}" is not installed or is shutting down.`, { driverId });
    const manifest = entry.manifest.products.find((product) => product.id === productId);
    if (manifest === void 0) throw new DomainError("database/product-not-found", `Driver "${driverId}" does not declare product "${productId}".`, { driverId, productId });
    let pending = entry.runtimes.get(productId);
    if (pending === void 0) {
      pending = (async () => {
        let loaded;
        try {
          loaded = await entry.contribution.load(productId);
        } catch (error) {
          throw new DomainError("database/driver", `Driver "${driverId}" failed to load product "${productId}": ${error instanceof Error ? error.message : String(error)}`, { driverId, productId });
        }
        if (entry.state !== "available") throw new DomainError("database/driver-unavailable", `Driver "${driverId}" was unregistered while loading.`, { driverId });
        if (!isProductRuntime(loaded)) throw new DomainError("database/driver-api-incompatible", `Driver "${driverId}" product "${productId}" returned an invalid runtime.`, { driverId, productId });
        return loaded;
      })();
      entry.runtimes.set(productId, pending);
      pending.catch(() => {
        entry.runtimes.delete(productId);
      });
    }
    const runtime = await pending;
    if (entry.state !== "available") throw new DomainError("database/driver-unavailable", `Driver "${driverId}" is shutting down.`, { driverId });
    return { driverId, driverVersion: entry.manifest.version, manifest, runtime, entry };
  }
  async unregister(driverId) {
    const entry = this.#entries.get(driverId);
    if (entry === void 0) return;
    if (entry.state === "draining") return;
    entry.state = "draining";
    const failures = [];
    for (const evict of [...this.#evictors]) {
      try {
        await evict(driverId);
      } catch (error) {
        failures.push(error);
      }
    }
    await Promise.allSettled([...entry.runtimes.values()]);
    entry.runtimes.clear();
    this.#entries.delete(driverId);
    if (failures.length > 0) throw failures[0];
  }
  async shutdown() {
    if (this.#closed) return;
    this.#closed = true;
    const ids = [...this.#entries.keys()];
    const failures = [];
    for (const id of ids) {
      try {
        await this.unregister(id);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failures[0];
  }
};

// packages/data-center/src/host/features.ts
function createFeatureRegistry() {
  const registry = new FeatureRegistry();
  const definitions = [
    { id: "query.execute", description: "Execute a single classified statement." },
    {
      id: "query.cancel",
      description: "Stop a running statement.",
      validateLimits: (limits) => limits === void 0 || typeof limits === "object" && limits !== null && ["protocol", "destroy-session"].includes(limits.mode ?? "") ? void 0 : "query.cancel limits.mode must be protocol or destroy-session"
    },
    {
      id: "result.continue",
      description: "Continue the final autocommit result.",
      validateLimits: (limits) => limits !== void 0 && typeof limits === "object" && limits !== null && ["cursor", "offset"].includes(limits.mode ?? "") ? void 0 : "result.continue limits.mode must be cursor or offset"
    },
    { id: "transaction.managed", description: "Managed transactions on a pinned session." },
    { id: "catalog.browse", description: "Namespaces, objects and descriptions." },
    { id: "catalog.ddl", description: "Original DDL text." },
    { id: "catalog.routines", description: "Routines and source text." },
    { id: "catalog.search", description: "Object-name search." },
    { id: "catalog.snapshot", description: "Normalised structure snapshots." },
    { id: "planner.estimated", description: "Estimated execution plan." },
    { id: "planner.analyze", description: "Actual execution plan for safe reads." },
    { id: "session.list", description: "List server sessions." },
    { id: "session.kill", description: "End another server session." },
    { id: "data.edit", description: "Parameterised insert/update/delete built by the driver." }
  ];
  for (const definition of definitions) registry.register(definition);
  return registry;
}

// packages/data-center/src/host/config.ts
import Schema from "@deepseek-ai/schemastery";
var CONFIG_RANGES = {
  "connections.connectTimeoutMs": [1e3, 12e4, 15e3],
  "query.statementTimeoutMs": [100, 36e5, 6e4],
  "query.runTimeoutMs": [1e3, 36e5, 3e5],
  "query.cancelGraceMs": [100, 3e4, 5e3],
  "query.maxActiveRuns": [1, 64, 8],
  "query.maxQueuedRuns": [0, 256, 16],
  "query.queueWaitTimeoutMs": [100, 12e4, 1e4],
  "query.maxSessionsPerConnection": [1, 32, 4],
  "query.maxOpenSessions": [1, 256, 32],
  "query.eventLogEntries": [128, 16384, 2048],
  "query.eventLogTtlMs": [6e4, 864e5, 18e5],
  "browse.idleMs": [6e4, 864e5, 9e5],
  "browse.maxPinned": [1, 16, 4],
  "transactions.idleMs": [3e4, 36e5, 3e5],
  "results.ttlMs": [6e4, 864e5, 18e5],
  "results.sourceIdleMs": [3e4, 36e5, 3e5],
  "results.maxTotalMb": [32, 65536, 16384],
  "catalog.listCacheTtlMs": [0, 36e5, 3e4],
  "tasks.maxConcurrent": [1, 16, 2],
  "tasks.queueMax": [0, 256, 16],
  "tasks.queueWaitTimeoutMs": [100, 12e4, 1e4],
  "tasks.logBytes": [16384, 4194304, 262144],
  "tasks.artifactTtlMs": [6e4, 6048e5, 864e5],
  "tasks.artifactMaxMb": [1, 16384, 1024],
  "tasks.artifactTotalMb": [64, 65536, 5120]
};
function n(key) {
  const [min, max, defaultValue] = CONFIG_RANGES[key];
  return Schema.number().min(min).max(max).default(defaultValue);
}
var DEFAULT_RUNTIME_CONFIG = Object.freeze({
  connections: Object.freeze({ connectTimeoutMs: CONFIG_RANGES["connections.connectTimeoutMs"][2] }),
  query: Object.freeze({
    statementTimeoutMs: CONFIG_RANGES["query.statementTimeoutMs"][2],
    runTimeoutMs: CONFIG_RANGES["query.runTimeoutMs"][2],
    cancelGraceMs: CONFIG_RANGES["query.cancelGraceMs"][2],
    maxActiveRuns: CONFIG_RANGES["query.maxActiveRuns"][2],
    maxQueuedRuns: CONFIG_RANGES["query.maxQueuedRuns"][2],
    queueWaitTimeoutMs: CONFIG_RANGES["query.queueWaitTimeoutMs"][2],
    maxSessionsPerConnection: CONFIG_RANGES["query.maxSessionsPerConnection"][2],
    maxOpenSessions: CONFIG_RANGES["query.maxOpenSessions"][2],
    eventLogEntries: CONFIG_RANGES["query.eventLogEntries"][2],
    eventLogTtlMs: CONFIG_RANGES["query.eventLogTtlMs"][2]
  }),
  browse: Object.freeze({ idleMs: CONFIG_RANGES["browse.idleMs"][2], maxPinned: CONFIG_RANGES["browse.maxPinned"][2] }),
  transactions: Object.freeze({ idleMs: CONFIG_RANGES["transactions.idleMs"][2] }),
  results: Object.freeze({
    ttlMs: CONFIG_RANGES["results.ttlMs"][2],
    sourceIdleMs: CONFIG_RANGES["results.sourceIdleMs"][2],
    maxTotalMb: CONFIG_RANGES["results.maxTotalMb"][2]
  }),
  catalog: Object.freeze({ listCacheTtlMs: CONFIG_RANGES["catalog.listCacheTtlMs"][2] }),
  tasks: Object.freeze({
    maxConcurrent: CONFIG_RANGES["tasks.maxConcurrent"][2],
    queueMax: CONFIG_RANGES["tasks.queueMax"][2],
    queueWaitTimeoutMs: CONFIG_RANGES["tasks.queueWaitTimeoutMs"][2],
    logBytes: CONFIG_RANGES["tasks.logBytes"][2],
    artifactTtlMs: CONFIG_RANGES["tasks.artifactTtlMs"][2],
    artifactMaxMb: CONFIG_RANGES["tasks.artifactMaxMb"][2],
    artifactTotalMb: CONFIG_RANGES["tasks.artifactTotalMb"][2]
  })
});
var RuntimeConfigSchema = Schema.object({
  connections: Schema.object({ connectTimeoutMs: n("connections.connectTimeoutMs") }),
  query: Schema.object({
    statementTimeoutMs: n("query.statementTimeoutMs"),
    runTimeoutMs: n("query.runTimeoutMs"),
    cancelGraceMs: n("query.cancelGraceMs"),
    maxActiveRuns: n("query.maxActiveRuns"),
    maxQueuedRuns: n("query.maxQueuedRuns"),
    queueWaitTimeoutMs: n("query.queueWaitTimeoutMs"),
    maxSessionsPerConnection: n("query.maxSessionsPerConnection"),
    maxOpenSessions: n("query.maxOpenSessions"),
    eventLogEntries: n("query.eventLogEntries"),
    eventLogTtlMs: n("query.eventLogTtlMs")
  }),
  browse: Schema.object({ idleMs: n("browse.idleMs"), maxPinned: n("browse.maxPinned") }),
  transactions: Schema.object({ idleMs: n("transactions.idleMs") }),
  results: Schema.object({ ttlMs: n("results.ttlMs"), sourceIdleMs: n("results.sourceIdleMs"), maxTotalMb: n("results.maxTotalMb") }),
  catalog: Schema.object({ listCacheTtlMs: n("catalog.listCacheTtlMs") }),
  tasks: Schema.object({
    maxConcurrent: n("tasks.maxConcurrent"),
    queueMax: n("tasks.queueMax"),
    queueWaitTimeoutMs: n("tasks.queueWaitTimeoutMs"),
    logBytes: n("tasks.logBytes"),
    artifactTtlMs: n("tasks.artifactTtlMs"),
    artifactMaxMb: n("tasks.artifactMaxMb"),
    artifactTotalMb: n("tasks.artifactTotalMb")
  })
});
var Config = Schema.object({
  runtime: RuntimeConfigSchema.default(DEFAULT_RUNTIME_CONFIG).volatile()
});
function runtimeOf(config) {
  const value = config?.runtime;
  if (value !== null && typeof value === "object" && typeof value.get === "function") {
    return value.get();
  }
  return value ?? DEFAULT_RUNTIME_CONFIG;
}
function runtimeLimitsView(config = DEFAULT_RUNTIME_CONFIG) {
  const limits = {};
  const ranges = {};
  for (const [key, [min, max, defaultValue]] of Object.entries(CONFIG_RANGES)) {
    const [group, field] = key.split(".");
    const value = config[group][field];
    limits[key] = value;
    ranges[key] = { min, max, defaultValue };
  }
  return Object.freeze({ limits, ranges, source: "config" });
}

// packages/data-center/src/host/remote/generated-controller.ts
import { Remote } from "@deepseek-ai/dsh-typert-protocol";

// packages/data-center/src/host/remote/base.ts
import { RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";

// packages/data-center/src/shared/api.ts
import { z as z3 } from "zod";

// packages/data-center/src/shared/schemas.ts
import { z as z2 } from "zod";
var nonEmpty = z2.string().min(1);
var recordString = z2.record(z2.string(), z2.string());
var connectionColorSchema = z2.enum(["business", "success", "warn", "error", "neutral"]);
var secretBindingSchema = z2.union([
  z2.object({ kind: z2.literal("record") }),
  z2.object({ kind: z2.literal("env"), ref: z2.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) })
]);
var connectionRecordSchema = z2.object({
  schemaVersion: z2.literal(1),
  id: z2.string().min(1),
  name: z2.string().min(1),
  driverId: z2.string().min(1),
  productId: z2.string().min(1),
  options: jsonObjectSchema,
  secretBindings: z2.record(z2.string(), secretBindingSchema),
  readOnly: z2.boolean(),
  environment: z2.string().max(60).optional(),
  color: connectionColorSchema,
  revision: z2.number().int().nonnegative(),
  createdAt: z2.number(),
  updatedAt: z2.number()
});
var secretStatusSchema = z2.object({
  slot: z2.string(),
  configured: z2.boolean(),
  source: z2.enum(["record", "env", "missing"]),
  writable: z2.boolean()
});
var connectionViewSchema = z2.object({
  id: z2.string(),
  name: z2.string(),
  driverId: z2.string(),
  productId: z2.string(),
  productLabel: localizedTextSchema.optional(),
  options: jsonObjectSchema,
  secretStatus: z2.array(secretStatusSchema),
  readOnly: z2.boolean(),
  environment: z2.string().optional(),
  color: connectionColorSchema,
  revision: z2.number(),
  createdAt: z2.number(),
  updatedAt: z2.number(),
  driverInstalled: z2.boolean()
});
var connectionSessionViewSchema = z2.object({
  connectionId: z2.string(),
  state: z2.literal("connected"),
  generationId: z2.string(),
  connectedAt: z2.number(),
  lastUsedAt: z2.number(),
  expiresAt: z2.number(),
  busy: z2.boolean()
});
var connectionSaveInputSchema = z2.object({
  id: z2.string().min(1).optional(),
  name: z2.string().trim().min(1).max(120),
  driverId: z2.string().min(1),
  productId: z2.string().min(1),
  options: jsonObjectSchema,
  readOnly: z2.boolean(),
  environment: z2.string().max(60).optional(),
  color: connectionColorSchema.optional(),
  secrets: z2.record(z2.string(), z2.string()).optional(),
  clearSecrets: z2.array(z2.string()).optional(),
  secretBindings: z2.record(z2.string(), secretBindingSchema).optional()
});
var connectionTestInputSchema = z2.object({
  id: z2.string().min(1).optional(),
  driverId: z2.string().min(1),
  productId: z2.string().min(1),
  options: jsonObjectSchema,
  secrets: z2.record(z2.string(), z2.string()).optional(),
  readOnly: z2.boolean().optional()
});
var connectionTestResultSchema = z2.object({
  serverVersion: z2.string(),
  effective: z2.object({ serverVersion: z2.string(), versionSupported: z2.boolean(), facts: z2.object({
    readOnlyEnforcement: z2.enum(["server", "policy-only"]),
    stringEscapes: z2.enum(["backslash", "standard", "unknown"])
  }).catchall(jsonValueSchema), features: z2.record(z2.string(), featureStateSchema), probedAt: z2.number() }),
  probeMs: z2.number()
});
var localizedText = localizedTextSchema;
var driverCatalogViewSchema = z2.object({
  apiVersion: z2.literal(1),
  packs: z2.array(z2.object({ id: z2.string(), version: z2.string(), label: localizedText, products: z2.array(z2.object({
    manifest: z2.object({
      id: z2.string(),
      label: localizedText,
      description: localizedText.optional(),
      namespaces: z2.array(z2.object({ key: z2.string(), label: localizedText })),
      fields: z2.array(z2.unknown()),
      secretSlots: z2.array(z2.unknown()),
      authoring: z2.unknown(),
      features: z2.record(z2.string(), z2.unknown()),
      defaultOptions: jsonObjectSchema.optional()
    }).passthrough()
  })) }))
});
var connectionsExportSchema = z2.object({
  format: z2.literal("dsh-data-center/connections"),
  version: z2.literal(2),
  exportedAt: z2.number(),
  connections: z2.array(z2.object({
    name: z2.string(),
    driverId: z2.string(),
    productId: z2.string(),
    options: jsonObjectSchema,
    secretBindings: z2.record(z2.string(), secretBindingSchema),
    readOnly: z2.boolean(),
    environment: z2.string().optional(),
    color: connectionColorSchema
  }))
});
var targetRequestSchema = z2.object({
  connectionId: z2.string().min(1),
  namespace: z2.array(z2.string()).optional(),
  expectedRevision: z2.number().int().nonnegative().optional()
});
var targetScopeSchema = z2.object({
  connectionId: z2.string(),
  connectionRevision: z2.number(),
  driverId: z2.string(),
  productId: z2.string(),
  driverVersion: z2.string(),
  namespace: z2.array(z2.string()),
  access: z2.enum(["read-write", "read-only"]),
  bindingRole: z2.enum(["primary", "comparison"]).optional()
});
var targetSnapshotSchema = z2.object({
  scope: targetScopeSchema,
  generationId: z2.string(),
  connectionName: z2.string(),
  environment: z2.string().optional(),
  capabilities: effectiveCapabilitiesSchema,
  catalogEpoch: z2.number()
});
var queryRunRequestSchema = z2.object({
  target: targetRequestSchema,
  sql: z2.string().min(1).max(4e6),
  transactionId: z2.string().min(1).optional(),
  maxRows: z2.number().int().positive().optional(),
  fetchSize: z2.number().int().positive().optional(),
  maxMb: z2.number().positive().optional(),
  cancelOnDetach: z2.boolean().optional()
});
var failureSchema = z2.object({
  code: z2.string(),
  message: z2.string(),
  kind: z2.string().optional(),
  driverCode: z2.string().optional(),
  sqlState: z2.string().optional(),
  retryable: z2.boolean().optional()
});
var truncatedReason = z2.enum(["row-limit", "byte-limit", "total-bytes", "statement-limit", "not-continuable", "projection"]);
var statementSummarySchema = z2.object({
  index: z2.number().int(),
  sql: z2.string(),
  category: z2.string(),
  risk: z2.string(),
  status: z2.enum(["pending", "running", "completed", "failed", "skipped"]),
  resultId: z2.string().optional(),
  affectedRows: z2.number().optional(),
  rowCount: z2.number().optional(),
  durationMs: z2.number().optional(),
  error: failureSchema.optional()
});
var eventBase = { seq: z2.number().int().positive(), runId: z2.string(), at: z2.number() };
var runEventSchema = z2.union([
  z2.object({ ...eventBase, type: z2.literal("run/queued") }),
  z2.object({ ...eventBase, type: z2.literal("run/started"), generationId: z2.string() }),
  z2.object({ ...eventBase, type: z2.literal("statement/started"), index: z2.number().int() }),
  z2.object({ ...eventBase, type: z2.literal("result/created"), index: z2.number().int(), resultId: z2.string() }),
  z2.object({ ...eventBase, type: z2.literal("statement/completed"), index: z2.number().int(), status: z2.literal("completed"), affectedRows: z2.number().optional(), rowCount: z2.number(), hasMore: z2.boolean(), truncated: z2.array(truncatedReason) }),
  z2.object({ ...eventBase, type: z2.literal("statement/failed"), index: z2.number().int(), error: failureSchema }),
  z2.object({ ...eventBase, type: z2.literal("run/stopping"), reason: z2.enum(["user", "timeout", "target-invalidated", "shutdown", "client-disconnected"]) }),
  z2.object({ ...eventBase, type: z2.literal("run/terminal"), state: z2.enum(["completed", "failed", "cancelled"]), leaseDisposition: z2.enum(["released", "rolled-back", "destroyed", "held-for-result-feed"]), resultIds: z2.array(z2.string()), error: failureSchema.optional(), statements: z2.array(statementSummarySchema) })
]);
var runStartSchema = z2.object({ runId: z2.string(), state: z2.enum(["queued", "running"]) });
var actorSchema = z2.discriminatedUnion("kind", [
  z2.object({ kind: z2.literal("user"), id: z2.string() }),
  z2.object({ kind: z2.literal("agent"), id: z2.string(), sessionId: z2.string() }),
  z2.object({ kind: z2.literal("task"), id: z2.string() }),
  z2.object({ kind: z2.literal("tab"), id: z2.string() })
]);
var runSnapshotSchema = z2.object({
  runId: z2.string(),
  state: z2.enum(["queued", "running", "stopping", "completed", "failed", "cancelled"]),
  target: targetScopeSchema,
  generationId: z2.string(),
  createdAt: z2.number(),
  startedAt: z2.number().optional(),
  finishedAt: z2.number().optional(),
  resultIds: z2.array(z2.string()),
  statements: z2.array(statementSummarySchema),
  terminal: runEventSchema.optional(),
  transactionId: z2.string().optional(),
  owner: actorSchema,
  approvalDigest: z2.string().optional()
});
var runStatusViewSchema = z2.object({
  run: runSnapshotSchema,
  events: z2.array(runEventSchema),
  minSeq: z2.number(),
  nextSeq: z2.number(),
  resyncRequired: z2.boolean().optional()
});
var runCancelResultSchema = z2.object({ accepted: z2.boolean(), state: z2.string() });
var runWatchRequestSchema = z2.object({ runId: z2.string(), afterSeq: z2.number().int().nonnegative() });
var resultSetInfoSchema = z2.object({
  resultId: z2.string(),
  runId: z2.string(),
  statementIndex: z2.number(),
  columns: z2.array(columnMetadataSchema),
  scope: targetScopeSchema,
  generationId: z2.string(),
  affectedRows: z2.number().optional(),
  rowCount: z2.number(),
  byteCount: z2.number(),
  hasMore: z2.boolean(),
  sourceClosed: z2.boolean(),
  sourceState: z2.enum(["open", "closed", "expired", "detached"]),
  truncated: z2.array(truncatedReason),
  createdAt: z2.number(),
  expiresAt: z2.number(),
  continuationMode: z2.enum(["cursor", "offset"]).optional(),
  activeFetch: z2.boolean()
});
var resultPageSchema = z2.object({ result: resultSetInfoSchema, rows: z2.array(z2.array(cellValueSchema)), offset: z2.number() });
var resultPageRequestSchema = z2.object({ resultId: z2.string(), offset: z2.number().int().nonnegative(), limit: z2.number().int().positive().max(5e3) });
var resultFetchRequestSchema = z2.object({ resultId: z2.string(), count: z2.number().int().positive().max(5e3).optional() });
var resultReleaseRequestSchema = z2.object({ resultId: z2.string() });
var transactionViewSchema = z2.object({
  id: z2.string(),
  owner: actorSchema,
  target: targetScopeSchema,
  generationId: z2.string(),
  state: z2.enum(["active", "settling", "disposed", "lost"]),
  inTransaction: z2.boolean(),
  statementCount: z2.number(),
  busy: z2.boolean(),
  createdAt: z2.number(),
  lastUsedAt: z2.number(),
  idleExpiresAt: z2.number(),
  error: failureSchema.optional()
});
var transactionBeginRequestSchema = z2.object({ target: targetRequestSchema, owner: actorSchema, label: z2.string().optional() });
var transactionRefSchema = z2.object({ transactionId: z2.string() });
var catalogListRequestSchema = z2.object({ target: targetRequestSchema });
var catalogObjectsRequestSchema = z2.object({ target: targetRequestSchema, namespace: z2.array(z2.string()).optional(), limit: z2.number().int().positive().max(1e4).optional() });
var catalogDescribeRequestSchema = z2.object({ target: targetRequestSchema, object: z2.object({ namespace: z2.array(z2.string()), name: z2.string(), kind: z2.string().optional() }) });
var catalogRoutineSourceRequestSchema = catalogDescribeRequestSchema;
var catalogSearchRequestSchema = z2.object({ target: targetRequestSchema, text: z2.string().trim().min(1).max(200), namespace: z2.array(z2.string()).optional(), limit: z2.number().int().positive().max(200).optional() });
var catalogListSchema = z2.object({ items: z2.array(z2.string()) });
var catalogObjectsSchema = z2.object({ items: z2.array(objectInfoSchema), truncated: z2.boolean().optional() });
var catalogDescriptionSchema = z2.object({ object: objectDescriptionSchema, ddlAvailable: z2.boolean() });
var catalogDdlSchema = z2.object({ ddl: z2.string() });
var catalogRoutinesSchema = z2.object({ items: z2.array(z2.object({ namespace: z2.array(z2.string()), name: z2.string(), kind: z2.enum(["procedure", "function"]), signature: z2.string().optional() })) });
var routineSourceSchema = z2.object({
  ref: z2.object({ namespace: z2.array(z2.string()), name: z2.string(), kind: z2.string().optional() }),
  source: z2.string()
});
var catalogSearchHitsSchema = z2.object({ items: z2.array(objectInfoSchema), maybeMore: z2.boolean() });
var serverSessionSchema = z2.object({
  id: z2.union([z2.string(), z2.number()]),
  user: z2.string().optional(),
  host: z2.string().optional(),
  namespace: z2.string().nullable().optional(),
  command: z2.string().optional(),
  state: z2.string().nullable().optional(),
  elapsedSeconds: z2.number().optional(),
  statement: z2.string().nullable().optional(),
  self: z2.boolean().optional()
});
var catalogSessionsSchema = z2.object({ items: z2.array(serverSessionSchema) });
var serverSessionKillRequestSchema = z2.object({ target: targetRequestSchema, sessionId: z2.union([z2.string(), z2.number()]) });
var explainRequestSchema = z2.object({ target: targetRequestSchema, sql: z2.string().min(1), analyze: z2.boolean().optional() });
var explainResultSchema = z2.object({
  format: z2.enum(["text", "json"]),
  text: z2.string(),
  summary: z2.object({ totalCost: z2.number().optional(), estimatedRows: z2.number().optional(), actualRows: z2.number().optional(), actualTimeMs: z2.number().optional(), text: z2.string() }).optional(),
  tree: z2.object({
    nodes: z2.array(z2.object({
      depth: z2.number().int().nonnegative(),
      operation: z2.string(),
      table: z2.string().optional(),
      index: z2.string().optional(),
      estimatedRows: z2.number().optional(),
      actualRows: z2.number().optional(),
      cost: z2.number().optional(),
      actualTimeMs: z2.number().optional()
    })),
    tables: z2.array(z2.object({ name: z2.string(), index: z2.string().optional(), estimatedRows: z2.number().optional(), actualRows: z2.number().optional() }))
  }).optional(),
  raw: jsonValueSchema.optional(),
  analyze: z2.boolean(),
  scope: targetScopeSchema,
  generationId: z2.string()
});
var editOperationSchema = z2.union([
  z2.object({ kind: z2.literal("insert"), values: z2.record(z2.string(), cellValueSchema) }),
  z2.object({ kind: z2.literal("update"), key: z2.record(z2.string(), cellValueSchema), values: z2.record(z2.string(), cellValueSchema) }),
  z2.object({ kind: z2.literal("delete"), key: z2.record(z2.string(), cellValueSchema) })
]);
var confirmedKeySchema = z2.array(z2.string().min(1)).min(1).max(64).optional();
var tableEditRequestSchema = z2.object({ target: targetRequestSchema, object: z2.object({ namespace: z2.array(z2.string()), name: z2.string(), kind: z2.string().optional() }), operation: editOperationSchema, confirmedKey: confirmedKeySchema });
var tableEditBatchRequestSchema = z2.object({ target: targetRequestSchema, object: z2.object({ namespace: z2.array(z2.string()), name: z2.string(), kind: z2.string().optional() }), operations: z2.array(editOperationSchema).min(1).max(1e3), confirmedKey: confirmedKeySchema });
var tableEditPreviewSchema = z2.object({
  previewId: z2.string(),
  expiresAt: z2.number(),
  statements: z2.array(z2.object({ sql: z2.string(), preview: z2.string(), summary: z2.string() })),
  scope: targetScopeSchema,
  generationId: z2.string(),
  digest: z2.string()
});
var tableEditApplyRequestSchema = z2.object({ previewId: z2.string(), digest: z2.string() });
var tableEditApplyResultSchema = z2.object({ applied: z2.boolean(), affectedRows: z2.number(), replayed: z2.boolean() });
var historyRecordSchema = z2.object({
  schemaVersion: z2.literal(1),
  id: z2.string(),
  at: z2.number(),
  connectionId: z2.string(),
  connectionName: z2.string(),
  sql: z2.string().max(2e5),
  durationMs: z2.number().nonnegative(),
  outcome: z2.enum(["completed", "failed", "cancelled"]),
  errorKind: z2.string().optional(),
  truncated: z2.boolean().optional()
});
var historyListRequestSchema = z2.object({ connectionId: z2.string().optional(), before: z2.string().optional(), limit: z2.number().int().positive().max(500).optional() });
var historyListSchema = z2.object({ items: z2.array(historyRecordSchema), nextBefore: z2.string().optional() });
var formatPreferencesObjectSchema = z2.object({ keywordCase: z2.enum(["upper", "lower", "preserve"]), indent: z2.union([z2.literal(2), z2.literal(4), z2.literal("tab")]) });
var resultsPreferencesObjectSchema = z2.object({ fetchSize: z2.number().int().min(50).max(5e3), maxRows: z2.number().int().min(1e3).max(1e6), maxMb: z2.number().int().min(8).max(4096) });
var formatPreferencesSchema = formatPreferencesObjectSchema;
var resultsPreferencesSchema = resultsPreferencesObjectSchema;
var editorTabRecordSchema = z2.object({
  id: z2.string().min(1).max(64),
  title: z2.string().max(200),
  text: z2.string().max(1e6),
  targetRef: targetRequestSchema.optional(),
  createdAt: z2.number()
});
var workspaceDocumentSchema = z2.object({
  schemaVersion: z2.literal(1),
  tabs: z2.array(editorTabRecordSchema).max(100),
  activeTabId: z2.string().nullable(),
  detailTabs: z2.array(z2.object({ id: z2.string().min(1).max(64), connectionId: z2.string().min(1), title: z2.string().max(200) })).max(100).optional(),
  activeDetailId: z2.string().nullable().optional()
});
var workspacePreferencesSchema = z2.object({
  schemaVersion: z2.literal(1),
  format: formatPreferencesSchema,
  results: resultsPreferencesSchema,
  historyEnabled: z2.boolean(),
  language: z2.enum(["zh", "en"]),
  layout: z2.record(z2.string(), z2.string())
});
var preferencesPatchSchema = z2.object({
  workspace: workspaceDocumentSchema.optional(),
  format: formatPreferencesObjectSchema.partial().optional(),
  results: resultsPreferencesObjectSchema.partial().optional(),
  historyEnabled: z2.boolean().optional(),
  language: z2.enum(["zh", "en"]).optional(),
  layout: z2.record(z2.string(), z2.string()).optional()
});
var runtimeLimitsViewSchema = z2.object({ limits: z2.record(z2.string(), z2.number()), ranges: z2.record(z2.string(), z2.object({ min: z2.number(), max: z2.number(), defaultValue: z2.number() })), source: z2.literal("config") });
var preferencesViewSchema = z2.object({ workspace: workspaceDocumentSchema, preferences: workspacePreferencesSchema, runtime: runtimeLimitsViewSchema });
var aiPolicySchema = z2.object({
  schemaVersion: z2.literal(1),
  revision: z2.number().int().nonnegative(),
  updatedAt: z2.number(),
  allowInsert: z2.boolean(),
  allowUpdate: z2.boolean(),
  allowDelete: z2.boolean(),
  allowCreate: z2.boolean(),
  allowAlter: z2.boolean(),
  allowDrop: z2.boolean(),
  allowGrant: z2.boolean(),
  allowCall: z2.boolean(),
  allowMaintain: z2.boolean(),
  allowOther: z2.boolean(),
  confirmBeforeRun: z2.boolean(),
  confirmNoWhere: z2.boolean()
});
var aiPolicyPatchSchema = z2.object({
  allowInsert: z2.boolean().optional(),
  allowUpdate: z2.boolean().optional(),
  allowDelete: z2.boolean().optional(),
  allowCreate: z2.boolean().optional(),
  allowAlter: z2.boolean().optional(),
  allowDrop: z2.boolean().optional(),
  allowGrant: z2.boolean().optional(),
  allowCall: z2.boolean().optional(),
  allowMaintain: z2.boolean().optional(),
  allowOther: z2.boolean().optional(),
  confirmBeforeRun: z2.boolean().optional(),
  confirmNoWhere: z2.boolean().optional()
});
var sessionBindingRecordSchema = z2.object({
  schemaVersion: z2.literal(1),
  sessionId: z2.string().min(1),
  connectionId: z2.string().min(1),
  namespace: z2.array(z2.string()),
  role: z2.enum(["primary", "comparison"]),
  boundAt: z2.number()
});
var sessionBindingInputSchema = z2.object({
  sessionId: z2.string().min(1),
  connectionId: z2.string().min(1),
  namespace: z2.array(z2.string()).optional(),
  role: z2.enum(["primary", "comparison"]).optional()
});
var sessionBindingListSchema = z2.object({
  sessionId: z2.string().min(1)
});
var taskArtifactRawSchema = z2.object({
  id: z2.string(),
  taskId: z2.string(),
  kind: z2.literal("export"),
  filename: z2.string(),
  mime: z2.string(),
  bytes: z2.number(),
  createdAt: z2.number(),
  expiresAt: z2.number(),
  state: z2.literal("ready")
});
var taskViewRawSchema = z2.object({
  id: z2.string(),
  kind: z2.literal("export"),
  title: z2.string(),
  owner: actorSchema,
  scope: targetScopeSchema,
  generationId: z2.string(),
  createdAt: z2.number(),
  startedAt: z2.number().optional(),
  finishedAt: z2.number().optional(),
  state: z2.enum(["queued", "running", "stopping", "succeeded", "failed", "cancelled", "interrupted"]),
  progress: z2.number(),
  message: z2.string(),
  error: failureSchema.optional(),
  counters: z2.object({ rows: z2.number().optional(), bytes: z2.number().optional() }),
  artifacts: z2.array(taskArtifactRawSchema)
});
var taskViewSchema = taskViewRawSchema;
var persistedTaskRecordSchema = taskViewSchema.and(z2.object({ schemaVersion: z2.literal(1) }));
var taskEventBase = { seq: z2.number().int().positive(), taskId: z2.string(), at: z2.number() };
var taskEventSchema = z2.union([
  z2.object({ ...taskEventBase, type: z2.literal("task/state"), state: z2.string(), message: z2.string(), progress: z2.number() }),
  z2.object({ ...taskEventBase, type: z2.literal("task/log"), level: z2.enum(["info", "warn", "error"]), text: z2.string(), lossy: z2.boolean().optional() }),
  z2.object({ ...taskEventBase, type: z2.literal("task/artifact"), artifact: z2.object({}).passthrough() }),
  z2.object({ ...taskEventBase, type: z2.literal("task/terminal"), state: z2.enum(["succeeded", "failed", "cancelled", "interrupted"]), error: failureSchema.optional(), artifacts: z2.array(z2.object({}).passthrough()) })
]);
var taskStatusViewSchema = z2.object({ task: taskViewSchema, events: z2.array(taskEventSchema), nextSeq: z2.number(), minSeq: z2.number(), resyncRequired: z2.boolean().optional() });
var exportTaskRequestSchema = z2.object({ target: targetRequestSchema, sql: z2.string().min(1), format: z2.enum(["csv", "jsonl"]), filename: z2.string().max(120).optional(), maxRows: z2.number().int().positive().optional() });
var taskRequestSchema = z2.object({ taskId: z2.string() });
var taskListSchema = z2.object({ tasks: z2.array(taskViewSchema) });
var taskArtifactListSchema = z2.object({ items: taskViewRawSchema.shape.artifacts });
var taskArtifactDeleteRequestSchema = z2.object({ artifactId: z2.string() });
var taskWatchRequestSchema = z2.object({ taskId: z2.string(), afterSeq: z2.number().int().nonnegative() });
var artifactChunkSchema = z2.object({
  artifact: taskArtifactRawSchema,
  offset: z2.number(),
  nextOffset: z2.number(),
  done: z2.boolean(),
  base64: z2.string()
});
var downloadArtifactRequestSchema = z2.object({ artifactId: z2.string(), offset: z2.number().int().nonnegative().optional() });
var metricsSnapshotSchema = z2.object({
  at: z2.number(),
  openSessions: z2.number(),
  busySessions: z2.number(),
  idleSessions: z2.number(),
  activeRuns: z2.number(),
  queuedRuns: z2.number(),
  resultSources: z2.number(),
  activeTransactions: z2.number(),
  taskQueue: z2.number(),
  generations: z2.array(z2.object({ id: z2.string(), connectionId: z2.string(), state: z2.string(), leases: z2.number() })),
  counters: z2.record(z2.string(), z2.number())
});
var diagnosticsViewSchema = z2.object({ metrics: metricsSnapshotSchema, config: runtimeLimitsViewSchema, drivers: driverCatalogViewSchema, version: z2.string() });
var bootstrapViewSchema = z2.object({
  version: z2.string(),
  connections: z2.array(connectionViewSchema),
  drivers: driverCatalogViewSchema,
  preferences: preferencesViewSchema,
  policy: aiPolicySchema,
  diagnostics: diagnosticsViewSchema
});
var emptyRequestSchema = z2.object({});

// packages/data-center/src/shared/api.ts
var idSchema = () => z3.string().min(1);
var afterSeqSchema = () => z3.number().int().nonnegative();
var ROUTES = [
  { key: "bootstrap", method: "bootstrap", params: [], result: bootstrapViewSchema },
  { key: "listDrivers", method: "listDrivers", params: [], result: driverCatalogViewSchema },
  { key: "listConnections", method: "listConnections", params: [], result: z3.array(connectionViewSchema) },
  { key: "listConnectionSessions", method: "listConnectionSessions", params: [], result: z3.array(connectionSessionViewSchema) },
  { key: "connectConnection", method: "connectConnection", params: [{ name: "connectionId", schema: idSchema() }, { name: "expectedRevision", schema: z3.number().int().nonnegative().optional() }], result: connectionSessionViewSchema },
  { key: "disconnectConnection", method: "disconnectConnection", params: [{ name: "connectionId", schema: idSchema() }], result: z3.undefined() },
  { key: "saveConnection", method: "saveConnection", params: [{ name: "input", schema: connectionSaveInputSchema }], result: connectionViewSchema },
  { key: "deleteConnection", method: "deleteConnection", params: [{ name: "connectionId", schema: idSchema() }], result: z3.undefined() },
  { key: "testConnection", method: "testConnection", params: [{ name: "input", schema: connectionTestInputSchema }], result: connectionTestResultSchema },
  { key: "exportConnections", method: "exportConnections", params: [], result: connectionsExportSchema },
  { key: "importConnections", method: "importConnections", params: [{ name: "file", schema: connectionsExportSchema }], result: z3.array(connectionViewSchema) },
  { key: "getCapabilities", method: "getCapabilities", params: [{ name: "target", schema: targetRequestSchema }], result: effectiveCapabilitiesSchema },
  { key: "getTargetSnapshot", method: "getTargetSnapshot", params: [{ name: "target", schema: targetRequestSchema }], result: targetSnapshotSchema },
  { key: "listNamespaces", method: "listNamespaces", params: [{ name: "req", schema: catalogListRequestSchema }], result: catalogListSchema },
  { key: "listObjects", method: "listObjects", params: [{ name: "req", schema: catalogObjectsRequestSchema }], result: catalogObjectsSchema },
  { key: "describeObject", method: "describeObject", params: [{ name: "req", schema: catalogDescribeRequestSchema }], result: catalogDescriptionSchema },
  { key: "getDdl", method: "getDdl", params: [{ name: "req", schema: catalogDescribeRequestSchema }], result: catalogDdlSchema },
  { key: "listRoutines", method: "listRoutines", params: [{ name: "req", schema: catalogListRequestSchema }], result: catalogRoutinesSchema },
  { key: "getRoutineSource", method: "getRoutineSource", params: [{ name: "req", schema: catalogRoutineSourceRequestSchema }], result: routineSourceSchema },
  { key: "searchObjects", method: "searchObjects", params: [{ name: "req", schema: catalogSearchRequestSchema }], result: catalogSearchHitsSchema },
  { key: "listServerSessions", method: "listServerSessions", params: [{ name: "req", schema: catalogListRequestSchema }], result: catalogSessionsSchema },
  { key: "killServerSession", method: "killServerSession", params: [{ name: "req", schema: serverSessionKillRequestSchema }], result: z3.undefined() },
  { key: "startRun", method: "startRun", params: [{ name: "req", schema: queryRunRequestSchema }], result: runStartSchema },
  { key: "watchRun", method: "watchRun", stream: true, params: [{ name: "runId", schema: idSchema() }, { name: "afterSeq", schema: afterSeqSchema() }], result: runEventSchema },
  { key: "runStatus", method: "runStatus", params: [{ name: "runId", schema: idSchema() }, { name: "afterSeq", schema: afterSeqSchema() }], result: runStatusViewSchema },
  { key: "cancelRun", method: "cancelRun", params: [{ name: "runId", schema: idSchema() }], result: runCancelResultSchema },
  { key: "resultPage", method: "resultPage", params: [{ name: "req", schema: resultPageRequestSchema }], result: resultPageSchema },
  { key: "fetchMore", method: "fetchMore", params: [{ name: "req", schema: resultFetchRequestSchema }], result: resultPageSchema },
  { key: "releaseResult", method: "releaseResult", params: [{ name: "req", schema: resultReleaseRequestSchema }], result: z3.undefined() },
  { key: "releaseRunResults", method: "releaseRunResults", params: [{ name: "runId", schema: idSchema() }], result: z3.undefined() },
  { key: "beginTransaction", method: "beginTransaction", params: [{ name: "req", schema: transactionBeginRequestSchema }], result: transactionViewSchema },
  { key: "commitTransaction", method: "commitTransaction", params: [{ name: "ref", schema: transactionRefSchema }], result: transactionViewSchema },
  { key: "rollbackTransaction", method: "rollbackTransaction", params: [{ name: "ref", schema: transactionRefSchema }], result: transactionViewSchema },
  { key: "listTransactions", method: "listTransactions", params: [], result: z3.array(transactionViewSchema) },
  { key: "explain", method: "explain", params: [{ name: "req", schema: explainRequestSchema }], result: explainResultSchema },
  { key: "previewEdit", method: "previewEdit", params: [{ name: "req", schema: tableEditRequestSchema }], result: tableEditPreviewSchema },
  { key: "previewEditBatch", method: "previewEditBatch", params: [{ name: "req", schema: tableEditBatchRequestSchema }], result: tableEditPreviewSchema },
  { key: "applyEdit", method: "applyEdit", params: [{ name: "req", schema: tableEditApplyRequestSchema }], result: tableEditApplyResultSchema },
  { key: "getPreferences", method: "getPreferences", params: [], result: preferencesViewSchema },
  { key: "savePreferences", method: "savePreferences", params: [{ name: "patch", schema: preferencesPatchSchema }], result: preferencesViewSchema },
  { key: "listHistory", method: "listHistory", params: [{ name: "req", schema: historyListRequestSchema }], result: historyListSchema },
  { key: "clearHistory", method: "clearHistory", params: [], result: z3.undefined() },
  { key: "aiPolicy", method: "aiPolicy", params: [], result: aiPolicySchema },
  { key: "updateAiPolicy", method: "updateAiPolicy", params: [{ name: "patch", schema: aiPolicyPatchSchema }], result: aiPolicySchema },
  { key: "listSessionBindings", method: "listSessionBindings", params: [{ name: "sessionId", schema: idSchema() }], result: z3.array(sessionBindingRecordSchema) },
  { key: "bindSession", method: "bindSession", params: [{ name: "input", schema: sessionBindingInputSchema }], result: sessionBindingRecordSchema },
  { key: "removeSessionBinding", method: "removeSessionBinding", params: [{ name: "sessionId", schema: idSchema() }, { name: "connectionId", schema: idSchema() }], result: z3.undefined() },
  { key: "startExport", method: "startExport", params: [{ name: "req", schema: exportTaskRequestSchema }], result: taskViewSchema },
  { key: "listTasks", method: "listTasks", params: [], result: taskListSchema },
  { key: "getTask", method: "getTask", params: [{ name: "req", schema: taskRequestSchema }], result: taskStatusViewSchema },
  { key: "watchTask", method: "watchTask", stream: true, params: [{ name: "req", schema: taskWatchRequestSchema }], result: taskEventSchema },
  { key: "cancelTask", method: "cancelTask", params: [{ name: "req", schema: taskRequestSchema }], result: taskViewSchema },
  { key: "listTaskArtifacts", method: "listTaskArtifacts", params: [{ name: "req", schema: taskRequestSchema }], result: taskArtifactListSchema },
  { key: "deleteArtifact", method: "deleteArtifact", params: [{ name: "req", schema: taskArtifactDeleteRequestSchema }], result: z3.undefined() },
  { key: "downloadArtifact", method: "downloadArtifact", stream: true, params: [{ name: "req", schema: downloadArtifactRequestSchema }], result: artifactChunkSchema },
  { key: "diagnostics", method: "diagnostics", params: [], result: diagnosticsViewSchema }
];
var STREAM_ROUTES = new Set(ROUTES.filter((route) => "stream" in route && route.stream === true).map((route) => route.key));

// packages/data-center/src/host/kernel.ts
import { tmpdir } from "node:os";
import { join as join2 } from "node:path";

// packages/data-center/src/host/storage/spec.ts
import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";
import { z as z4 } from "zod";
function table(schema) {
  return domainTable(schema);
}
var controlSpec = defineDomain({
  name: "dsh_data_center_control",
  version: 1,
  layout: "per-record",
  tables: {
    connections: table(connectionRecordSchema),
    policy: table(aiPolicySchema),
    bindings: table(sessionBindingRecordSchema)
  }
});
var workspaceSpec = defineDomain({
  name: "dsh_data_center_workspace",
  version: 1,
  layout: "per-record",
  tables: {
    editor: table(workspaceDocumentSchema),
    preferences: table(workspacePreferencesSchema)
  }
});
var historySpec = defineDomain({
  name: "dsh_data_center_history",
  version: 1,
  layout: "per-record",
  tables: { entries: table(historyRecordSchema) }
});
var taskRecordSchema = persistedTaskRecordSchema;
var tasksSpec = defineDomain({
  name: "dsh_data_center_tasks",
  version: 1,
  layout: "per-record",
  tables: { tasks: table(taskRecordSchema) }
});
var defaultWorkspaceDocument = Object.freeze({
  schemaVersion: 1,
  tabs: Object.freeze([]),
  activeTabId: null
});
var defaultWorkspacePreferences = Object.freeze({
  schemaVersion: 1,
  format: Object.freeze({ keywordCase: "upper", indent: 2 }),
  results: Object.freeze({ fetchSize: 200, maxRows: 1e5, maxMb: 64 }),
  historyEnabled: true,
  language: "zh",
  layout: Object.freeze({})
});
async function openDataCenterDomains(storageDomain) {
  const opened = [];
  const open = async (spec) => {
    const domain = await storageDomain.open(spec);
    opened.push(domain);
    return domain;
  };
  try {
    const control = await open(controlSpec);
    const workspace = await open(workspaceSpec);
    const history = await open(historySpec);
    const tasks = await open(tasksSpec);
    let closed = false;
    return {
      control,
      workspace,
      history,
      tasks,
      async close() {
        if (closed) return;
        closed = true;
        const failures = [];
        for (const domain of [...opened].reverse()) {
          try {
            await domain.close();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length > 0) throw failures[0];
      }
    };
  } catch (error) {
    for (const domain of [...opened].reverse()) await domain.close().catch(() => void 0);
    throw error;
  }
}
function typedTable(domain, name2) {
  return domain.table(name2);
}
var EMPTY_WORKSPACE_RECORD_VERSION = z4.literal(1);

// packages/data-center/src/host/storage/repositories.ts
import { createHash, randomBytes } from "node:crypto";
var HISTORY_LIMIT = 500;
var HISTORY_SQL_MAX_BYTES = 2e5;
var DEFAULT_AI_POLICY = Object.freeze({
  allowInsert: true,
  allowUpdate: true,
  allowDelete: true,
  allowCreate: true,
  allowAlter: true,
  allowDrop: false,
  allowGrant: false,
  allowCall: true,
  allowMaintain: false,
  allowOther: false,
  confirmBeforeRun: true,
  confirmNoWhere: true
});
var ConnectionRepository = class {
  #table;
  constructor(stores) {
    this.#table = typedTable(stores.control, "connections");
  }
  list() {
    return [...this.#table.entries()].map(([, record]) => record).sort((a, b) => a.createdAt - b.createdAt);
  }
  get(id) {
    return this.#table.get(id);
  }
  async put(record) {
    connectionRecordSchema.parse(record);
    await this.#table.put(record.id, record);
  }
  async delete(id) {
    return this.#table.delete(id);
  }
};
var PolicyRepository = class {
  #table;
  constructor(stores) {
    this.#table = typedTable(stores.control, "policy");
  }
  async get() {
    const current = this.#table.get("default");
    if (current !== void 0) return current;
    const initial = { schemaVersion: 1, revision: 0, updatedAt: Date.now(), ...DEFAULT_AI_POLICY };
    await this.#table.put("default", initial);
    return initial;
  }
  async update(patch, now = Date.now()) {
    const current = await this.get();
    const next = aiPolicySchema.parse({
      ...current,
      ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== void 0)),
      revision: current.revision + 1,
      updatedAt: now
    });
    await this.#table.put("default", next);
    return next;
  }
};
function bindingKey(sessionId, connectionId) {
  return createHash("sha256").update(sessionId).update("\0").update(connectionId).digest("base64url");
}
var BindingRepository = class {
  #table;
  constructor(stores) {
    this.#table = typedTable(stores.control, "bindings");
  }
  list() {
    return [...this.#table.entries()].map(([, value]) => value);
  }
  listSession(sessionId) {
    return this.list().filter((row) => row.sessionId === sessionId).sort((a, b) => a.boundAt - b.boundAt);
  }
  get(sessionId, connectionId) {
    return this.#table.get(bindingKey(sessionId, connectionId));
  }
  async put(record) {
    sessionBindingRecordSchema.parse(record);
    await this.#table.put(bindingKey(record.sessionId, record.connectionId), record);
  }
  async delete(sessionId, connectionId) {
    await this.#table.delete(bindingKey(sessionId, connectionId));
  }
};
var WorkspaceRepository = class {
  #editor;
  #preferences;
  constructor(stores) {
    this.#editor = typedTable(stores.workspace, "editor");
    this.#preferences = typedTable(stores.workspace, "preferences");
  }
  document() {
    return this.#editor.get("document") ?? defaultWorkspaceDocument;
  }
  preferences() {
    return this.#preferences.get("preferences") ?? defaultWorkspacePreferences;
  }
  async saveDocument(document) {
    workspaceDocumentSchema.parse(document);
    await this.#editor.put("document", document);
  }
  async savePreferences(preferences) {
    workspacePreferencesSchema.parse(preferences);
    await this.#preferences.put("preferences", preferences);
  }
};
var HistoryRepository = class {
  #table;
  constructor(stores) {
    this.#table = typedTable(stores.history, "entries");
  }
  list(request = {}) {
    const limit = Math.max(1, Math.min(request.limit ?? 100, 500));
    const all = [...this.#table.entries()].map(([key, value]) => ({ key, value })).filter(({ value }) => request.connectionId === void 0 || value.connectionId === request.connectionId).sort((a, b) => a.key < b.key ? 1 : a.key > b.key ? -1 : 0);
    const start = request.before === void 0 ? 0 : all.findIndex((row) => row.key === request.before) + 1;
    const page = all.slice(Math.max(0, start), Math.max(0, start) + limit);
    return { items: page.map((row) => row.value), ...page.length === limit && start + limit < all.length ? { nextBefore: page.at(-1).key } : {} };
  }
  async append(record) {
    historyRecordSchema.parse(record);
    await this.#table.put(record.id, record);
    const keys = [...this.#table.keys()].sort();
    for (const key of keys.slice(0, Math.max(0, keys.length - HISTORY_LIMIT))) await this.#table.delete(key);
  }
  async delete(id) {
    return this.#table.delete(id);
  }
  async clear() {
    for (const key of [...this.#table.keys()]) await this.#table.delete(key);
  }
};
var TaskRepository = class {
  #table;
  constructor(stores) {
    this.#table = typedTable(stores.tasks, "tasks");
  }
  list() {
    return [...this.#table.entries()].map(([, value]) => value).sort((a, b) => b.createdAt - a.createdAt);
  }
  get(id) {
    return this.#table.get(id);
  }
  async put(record) {
    await this.#table.put(record.id, record);
  }
  async delete(id) {
    await this.#table.delete(id);
  }
};
function historyId(now = Date.now()) {
  return `${String(now).padStart(13, "0")}-${randomBytes(4).toString("hex")}`;
}

// packages/data-center/src/host/storage/credentials.ts
import { createHash as createHash2 } from "node:crypto";
function credentialRecordKey(connectionId, slot) {
  const connection = createHash2("sha256").update(connectionId).digest("hex").slice(0, 32);
  const slotPart = slot.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  return `dsh-data-center/c${connection}-${slotPart || "secret"}`;
}
function isRecordApi(service) {
  if (service === null || typeof service !== "object") return false;
  const candidate = service;
  return typeof candidate.readRecord === "function" && typeof candidate.modifyRecord === "function" && typeof candidate.deleteRecord === "function";
}
var DshCredentialStoreAdapter = class {
  #service;
  #ctx;
  constructor(ctx) {
    this.#ctx = ctx;
    this.#service = ctx.get("credentials");
  }
  #api() {
    if (!isRecordApi(this.#service)) throw new DomainError("database/credentials-api-incompatible", "The mounted credential service lacks durable record APIs (readRecord/modifyRecord/deleteRecord).");
    return this.#service;
  }
  async readRecord(key) {
    return await this.#api().readRecord(key);
  }
  async modifyRecord(key, mutate) {
    await this.#api().modifyRecord(key, mutate);
  }
  async deleteRecord(key) {
    await this.#api().deleteRecord(key);
  }
  async readReference(ref) {
    const service = this.#service;
    if (service !== void 0 && typeof service.resolve === "function") return (await service.resolve(ref))?.value;
    return process.env[ref] || void 0;
  }
  onRecordUpdated(listener) {
    return this.#ctx.on("credentials/record-updated", listener);
  }
  onReferenceUpdated(listener) {
    return this.#ctx.on("credentials/reference-updated", listener);
  }
};
async function resolveSecrets(port, connection, slots, options = {}) {
  const values = {};
  const hash = createHash2("sha256");
  for (const slot of slots) {
    const binding = connection.secretBindings[slot.key];
    let value;
    let source = "missing";
    if (binding?.kind === "record") {
      const record = await port.readRecord(credentialRecordKey(connection.id, slot.key));
      if (record?.kind === "api-key" && typeof record.key === "string" && record.key.length > 0) {
        value = record.key;
        source = "record";
      }
    } else if (binding?.kind === "env") {
      value = await port.readReference(binding.ref);
      if (value !== void 0 && value.length > 0) source = `env:${binding.ref}`;
      else value = void 0;
    }
    if (value === void 0) {
      if (slot.required && options.allowMissing !== true) {
        throw new DomainError("database/secret-missing", `Secret slot "${slot.key}" is not configured.`, { slot: slot.key });
      }
      hash.update(`${slot.key}\0<missing>\0${source}\0`);
      continue;
    }
    values[slot.key] = value;
    hash.update(`${slot.key}\0${value}\0${source}\0`);
  }
  return { values, fingerprint: hash.digest("hex") };
}
async function secretStatuses(port, connection, slots) {
  const statuses = [];
  for (const slot of slots) {
    const binding = connection.secretBindings[slot.key];
    try {
      if (binding?.kind === "record") {
        const record = await port.readRecord(credentialRecordKey(connection.id, slot.key));
        const configured = record?.kind === "api-key" && typeof record.key === "string" && record.key.length > 0;
        statuses.push({ slot: slot.key, configured, source: configured ? "record" : "missing", writable: true });
      } else if (binding?.kind === "env") {
        const value = await port.readReference(binding.ref);
        const configured = value !== void 0 && value.length > 0;
        statuses.push({ slot: slot.key, configured, source: configured ? "env" : "missing", writable: false });
      } else {
        statuses.push({ slot: slot.key, configured: false, source: "missing", writable: true });
      }
    } catch {
      statuses.push({ slot: slot.key, configured: false, source: "missing", writable: false });
    }
  }
  return statuses;
}
async function setSecretRecord(port, connectionId, slot, value) {
  if (value.length === 0) throw new DomainError("database/bad-request", "A secret value cannot be empty.");
  await port.modifyRecord(credentialRecordKey(connectionId, slot), async () => ({ kind: "api-key", key: value }));
}
async function deleteSecretRecord(port, connectionId, slot) {
  await port.deleteRecord(credentialRecordKey(connectionId, slot));
}

// packages/data-center/src/host/runtime/connection-manager.ts
import { createHash as createHash3, randomUUID } from "node:crypto";

// packages/data-center/src/host/runtime/deadline.ts
async function withDeadline(promise, ms) {
  let timer;
  const timeout = new Promise((resolve2) => {
    timer = setTimeout(() => resolve2("timeout"), Math.max(1, ms));
    timer.unref?.();
  });
  const result = await Promise.race([promise.then(() => "done", () => "done"), timeout]);
  if (timer !== void 0) clearTimeout(timer);
  return { timedOut: result === "timeout" };
}

// packages/data-center/src/host/runtime/connection-manager.ts
function scopeSnapshot(scope) {
  return Object.freeze({
    connectionId: scope.connectionId,
    connectionRevision: scope.connectionRevision,
    driverId: scope.driverId,
    productId: scope.productId,
    driverVersion: scope.driverVersion,
    namespace: Object.freeze([...scope.namespace]),
    access: scope.access,
    ...scope.bindingRole === void 0 ? {} : { bindingRole: scope.bindingRole }
  });
}
function generationIdFor(definition) {
  const scope = definition.scope;
  const material = JSON.stringify({
    scope,
    options: definition.options,
    secretFingerprint: definition.secretFingerprint,
    driverVersion: definition.driverVersion,
    driverId: scope.driverId,
    productId: scope.productId,
    manifestVersion: definition.manifest.id
  });
  return `g_${createHash3("sha256").update(material).digest("hex").slice(0, 40)}`;
}
function abortError() {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}
var ConnectionManager = class {
  #config;
  #logger;
  #meta = /* @__PURE__ */ new WeakMap();
  #states = /* @__PURE__ */ new Map();
  #generations = /* @__PURE__ */ new Map();
  #activeByConnection = /* @__PURE__ */ new Map();
  #waiters = [];
  #drainWaiters = /* @__PURE__ */ new Set();
  #closed = false;
  #leaseSeq = 0;
  #metrics = { opened: 0, released: 0, destroyed: 0, closeFailures: 0, queued: 0 };
  constructor(config, logger = {}) {
    this.#config = config;
    this.#logger = logger;
  }
  get closed() {
    return this.#closed;
  }
  /** Resolves once the cached ProductRuntime is held strongly by a generation until drained. */
  async acquire(definition, kind, owner, signal) {
    if (this.#closed) throw new DomainError("database/shutdown", "The database runtime is shutting down.");
    if (signal?.aborted) throw new DomainError("database/cancelled", "The operation was cancelled before a session could be acquired.");
    const scope = scopeSnapshot(definition.scope);
    const normalized = { ...definition, scope };
    const generation = this.#ensureGeneration(normalized);
    if (generation.state !== "active") throw new DomainError("database/target-stale", "The target generation is draining; resolve the target again.", { connectionId: definition.connectionId });
    const cfg = this.#config();
    const waitUntil = Date.now() + cfg.query.queueWaitTimeoutMs;
    while (!this.#hasCapacity(generation.connectionId, cfg)) {
      const remaining = waitUntil - Date.now();
      if (remaining <= 0) throw new DomainError("database/busy", "No database session slot is available.", { connectionId: generation.connectionId });
      this.#metrics.queued += 1;
      await this.#raceAbort(this.#waitForSlot(generation.connectionId, remaining), signal);
      if (this.#closed) throw new DomainError("database/shutdown", "The database runtime is shutting down.");
      if (signal?.aborted) throw new DomainError("database/cancelled", "The operation was cancelled while waiting for a session.");
      if (generation.state !== "active") throw new DomainError("database/target-stale", "The target generation is draining; resolve the target again.", { connectionId: definition.connectionId });
    }
    const leaseId = `lease_${++this.#leaseSeq}_${randomUUID().slice(0, 8)}`;
    const abort = new AbortController();
    generation.leases.add(leaseId);
    const placeholder = {
      id: leaseId,
      generationId: generation.id,
      scope,
      kind,
      owner,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      phase: "opening",
      fenced: false
    };
    const timeoutMs = cfg.connections.connectTimeoutMs;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, timeoutMs);
    const onExternalAbort = () => {
      abort.abort();
    };
    signal?.addEventListener("abort", onExternalAbort, { once: true });
    const request = {
      connectionId: definition.connectionId,
      revision: scope.connectionRevision,
      driverId: scope.driverId,
      productId: scope.productId,
      options: definition.options,
      secrets: definition.secrets,
      namespace: scope.namespace,
      access: scope.access,
      timeouts: { connectMs: timeoutMs, statementMs: cfg.query.statementTimeoutMs },
      signal: abort.signal
    };
    try {
      const connectPromise = generation.runtime.connect(request);
      connectPromise.then((late) => {
        if (abort.signal.aborted || generation.state !== "active" || this.#closed) void late.close().catch(() => void 0);
      }, () => void 0);
      const session = await Promise.race([
        connectPromise,
        new Promise((_, reject) => {
          if (abort.signal.aborted) reject(abortError());
          else abort.signal.addEventListener("abort", () => reject(abortError()), { once: true });
        })
      ]);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
      if (abort.signal.aborted || generation.state !== "active" || this.#closed) {
        await session.close().catch(() => void 0);
        throw new DomainError(generation.state !== "active" || this.#closed ? "database/target-stale" : timedOut ? "database/timeout" : "database/cancelled", "The connection was fenced while opening.");
      }
      const state = {
        lease: placeholder,
        generation,
        session,
        abort,
        phase: "idle",
        fenced: false,
        lastUsedAt: Date.now(),
        broken: false,
        closed: false
      };
      const lease = {
        id: leaseId,
        generationId: generation.id,
        scope,
        kind,
        owner,
        createdAt: placeholder.createdAt,
        get lastUsedAt() {
          return state.lastUsedAt;
        },
        get phase() {
          return state.phase;
        },
        get fenced() {
          return state.fenced;
        }
      };
      state.lease = lease;
      this.#meta.set(lease, state);
      this.#meta.set(placeholder, state);
      this.#states.set(leaseId, state);
      this.#metrics.opened += 1;
      return lease;
    } catch (error) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
      generation.leases.delete(leaseId);
      this.#wakeCapacity();
      if (error instanceof DomainError) throw error;
      if (signal?.aborted) throw new DomainError("database/cancelled", "Connecting was cancelled.");
      if (timedOut) throw new DomainError("database/timeout", `Connecting timed out after ${timeoutMs} ms.`, { timeoutMs });
      const classified = generation.runtime.classifyError(error);
      throw driverFailure(classified, "connect failed");
    }
  }
  #raceAbort(promise, signal) {
    if (signal === void 0) return promise;
    if (signal.aborted) return Promise.reject(new DomainError("database/cancelled", "The operation was cancelled."));
    return new Promise((resolve2, reject) => {
      const onAbort = () => {
        signal.removeEventListener("abort", onAbort);
        reject(new DomainError("database/cancelled", "The operation was cancelled."));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then((value) => {
        signal.removeEventListener("abort", onAbort);
        resolve2(value);
      }, (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      });
    });
  }
  #ensureGeneration(definition) {
    const id = generationIdFor(definition);
    const existing = this.#generations.get(id);
    if (existing !== void 0) return existing;
    const generation = {
      id,
      connectionId: definition.connectionId,
      driverId: definition.scope.driverId,
      scope: definition.scope,
      runtime: definition.runtime,
      manifest: definition.manifest,
      definition,
      createdAt: Date.now(),
      state: "active",
      leases: /* @__PURE__ */ new Set()
    };
    this.#generations.set(id, generation);
    let set = this.#activeByConnection.get(definition.connectionId);
    if (set === void 0) {
      set = /* @__PURE__ */ new Set();
      this.#activeByConnection.set(definition.connectionId, set);
    }
    set.add(id);
    for (const other of [...set ?? []]) {
      if (other === id) continue;
      const candidate = this.#generations.get(other);
      if (candidate === void 0) continue;
      const sameDefinition = candidate.scope.connectionRevision === definition.scope.connectionRevision && candidate.scope.driverId === definition.scope.driverId && candidate.scope.productId === definition.scope.productId && candidate.definition.secretFingerprint === definition.secretFingerprint && candidate.scope.driverVersion === definition.scope.driverVersion;
      if (!sameDefinition) {
        void this.#drainGeneration(candidate, "target-invalidated");
      }
    }
    return generation;
  }
  #hasCapacity(connectionId, cfg) {
    let open = 0;
    for (const gen of this.#generations.values()) if (gen.state !== "closed") open += gen.leases.size;
    if (open >= cfg.query.maxOpenSessions) return false;
    let perConnection = 0;
    for (const gen of this.#generations.values()) if (gen.connectionId === connectionId) perConnection += gen.leases.size;
    return perConnection < cfg.query.maxSessionsPerConnection;
  }
  #waitForSlot(connectionId, timeoutMs) {
    return new Promise((resolve2, reject) => {
      const waiter = {
        connectionId,
        settled: false,
        resolve: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          clearTimeout(timer);
          this.#waiters.splice(this.#waiters.indexOf(waiter) >>> 0, 1);
          resolve2();
        }
      };
      const timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new DomainError("database/busy", "Timed out waiting for a database session slot.", { connectionId }));
      }, timeoutMs);
      waiter.timer = timer;
      this.#waiters.push(waiter);
    });
  }
  #wakeCapacity() {
    for (const waiter of this.#waiters) {
      if (waiter.settled || waiter.connectionId === void 0) continue;
      if (this.#hasCapacity(waiter.connectionId, this.#config())) {
        waiter.resolve();
        break;
      }
    }
  }
  #state(lease) {
    const state = this.#meta.get(lease);
    if (state === void 0) throw new DomainError("database/internal", "Unknown or released lease.");
    return state;
  }
  phaseOf(lease) {
    return this.#state(lease).phase;
  }
  setBusy(lease, busy) {
    const state = this.#state(lease);
    if (state.phase === "releasing" || state.phase === "closed") return;
    state.phase = busy ? "busy" : "idle";
    state.lastUsedAt = Date.now();
  }
  rejectOnFence(lease, reason) {
    const state = this.#state(lease);
    state.fenced = true;
    state.session.cancel(reason).catch(() => void 0);
  }
  /** Issues the driver's true cancel; idempotent. */
  async cancel(lease, reason) {
    const state = this.#state(lease);
    state.fenced = true;
    if (state.cancelPromise === void 0) {
      state.cancelPromise = Promise.resolve().then(() => state.session.cancel(reason)).then(() => void 0);
    }
    await state.cancelPromise;
  }
  /** Fences immediately (non-blocking). The returned promise settles when all leases are released. */
  fenceLease(lease, reason) {
    const state = this.#meta.get(lease);
    if (state === void 0 || state.closed) return;
    state.fenced = true;
    state.abort.abort();
    void state.session.cancel(reason).catch((error) => {
      this.#logger.warn?.(`db.lease.cancel-failed: ${errorMessage(error)}`);
    });
  }
  async drainGeneration(generation, reason) {
    generation.state = "draining";
    const set = this.#activeByConnection.get(generation.connectionId);
    set?.delete(generation.id);
    this.#wakeCapacity();
    for (const lease of this.#states.values()) {
      if (lease.generation === generation) this.fenceLease(lease.lease, reason);
    }
    await this.whenConnectionDrained(generation.connectionId, /* @__PURE__ */ new Set([generation.id]));
  }
  async #drainGeneration(generation, reason) {
    return this.drainGeneration(generation, reason);
  }
  async whenConnectionDrained(connectionId, only) {
    while (true) {
      const remaining = [...this.#states.values()].filter((state) => state.generation.connectionId === connectionId && (only === void 0 || only.has(state.generation.id)) && !state.closed);
      if (remaining.length === 0) return;
      await new Promise((resolve2) => {
        const wake = () => {
          this.#drainWaiters.delete(wake);
          resolve2();
        };
        this.#drainWaiters.add(wake);
      });
    }
  }
  async beginInvalidateConnection(connectionId, reason = "target-invalidated") {
    const ids = [...this.#activeByConnection.get(connectionId) ?? []];
    const generations = [];
    for (const id of ids) {
      const generation = this.#generations.get(id);
      if (generation === void 0) continue;
      generation.state = "draining";
      generations.push(generation);
    }
    this.#activeByConnection.delete(connectionId);
    for (const generation of generations) {
      for (const state of this.#states.values()) {
        if (state.generation === generation) {
          state.fenced = true;
          state.abort.abort();
          void state.session.cancel(reason).catch(() => void 0);
        }
      }
    }
    await this.whenConnectionDrained(connectionId, new Set(generations.map((generation) => generation.id)));
    for (const generation of generations) generation.state = "closed";
  }
  /** Evicts all generations of a driver; called by DriverCatalog.unregister before it returns. */
  async evictDriver(driverId) {
    const connectionIds = new Set([...this.#generations.values()].filter((generation) => generation.driverId === driverId && generation.state !== "closed").map((generation) => generation.connectionId));
    await Promise.all([...connectionIds].map((connectionId) => this.beginInvalidateConnection(connectionId, "target-invalidated")));
  }
  async execute(lease, request) {
    const state = this.#state(lease);
    if (state.fenced || state.generation.state !== "active") throw new DomainError("database/cancelled", "The target generation was invalidated.", { reason: "target-invalidated" });
    state.phase = "busy";
    state.lastUsedAt = Date.now();
    const signal = AbortSignal.any([state.abort.signal, request.signal]);
    try {
      const outcome = await state.session.execute({ ...request, signal });
      if (signal.aborted) throw abortError();
      return outcome;
    } catch (error) {
      if (signal.aborted || state.fenced) {
        const timedOut = request.signal.aborted && !state.fenced;
        throw new DomainError(timedOut ? "database/timeout" : "database/cancelled", timedOut ? "The statement timed out." : "The statement was cancelled.", {});
      }
      const classified = state.generation.runtime.classifyError(error);
      if (classified.kind === "disconnect" || classified.kind === "protocol" || classified.kind === "unknown") state.broken = true;
      throw driverFailure(classified);
    } finally {
      if (state.phase !== "closed" && state.phase !== "releasing") state.phase = "idle";
      state.lastUsedAt = Date.now();
    }
  }
  async probe(lease, signal) {
    const state = this.#state(lease);
    state.phase = "busy";
    try {
      return await state.session.probe(AbortSignal.any([state.abort.signal, signal]));
    } catch (error) {
      if (state.fenced || signal.aborted) throw new DomainError("database/cancelled", "Probe was cancelled.");
      throw driverFailure(state.generation.runtime.classifyError(error));
    } finally {
      if (state.phase !== "closed" && state.phase !== "releasing") state.phase = "idle";
    }
  }
  continuationFacet(lease) {
    return this.#state(lease).session.continuation;
  }
  transactionFacet(lease) {
    return this.#state(lease).session.transaction;
  }
  catalogFacet(lease) {
    return this.#state(lease).session.catalog;
  }
  plannerFacet(lease) {
    return this.#state(lease).session.planner;
  }
  sessionsFacet(lease) {
    return this.#state(lease).session.sessions;
  }
  editFacet(lease) {
    return this.#state(lease).session.edit;
  }
  dialectOf(lease) {
    return this.#state(lease).generation.runtime.dialect;
  }
  valueCodecOf(lease) {
    return this.#state(lease).generation.runtime.valueCodec;
  }
  classifyError(lease, error) {
    return this.#state(lease).generation.runtime.classifyError(error);
  }
  /** Normal release; the session closes even if its driver reports a close failure. */
  async release(lease, disposition = "released") {
    const state = this.#meta.get(lease);
    if (state === void 0) return;
    if (state.closePromise !== void 0) {
      await state.closePromise;
      return;
    }
    state.phase = "releasing";
    state.closePromise = (async () => {
      try {
        await state.session.close();
        if (disposition === "destroyed" || state.broken || state.fenced) this.#metrics.destroyed += 1;
        else this.#metrics.released += 1;
      } catch (error) {
        this.#metrics.closeFailures += 1;
        state.broken = true;
        this.#logger.warn?.(`db.lease.release-failed: ${errorMessage(error)}`);
      } finally {
        state.closed = true;
        state.phase = "closed";
        state.generation.leases.delete(lease.id);
        this.#states.delete(lease.id);
        for (const listener of [...this.#drainWaiters]) listener();
        this.#wakeCapacity();
      }
    })();
    await state.closePromise;
  }
  /** Forcibly drop a session (after cancel grace or a broken driver). Idempotent. */
  async destroy(lease, reason = "shutdown") {
    const state = this.#meta.get(lease);
    if (state === void 0) return;
    state.fenced = true;
    state.abort.abort();
    const closing = this.release(lease, "destroyed").catch((error) => {
      this.#logger.warn?.(`db.lease.destroy-failed: ${errorMessage(error)}`);
    });
    await withDeadline(closing, 2e3);
  }
  metrics() {
    let busy = 0;
    let idle = 0;
    for (const state of this.#states.values()) {
      if (state.phase === "busy") busy += 1;
      else idle += 1;
    }
    return {
      openSessions: busy + idle,
      busySessions: busy,
      idleSessions: idle,
      generations: [...this.#generations.values()].filter((generation) => generation.state !== "closed").map((generation) => ({
        id: generation.id,
        connectionId: generation.connectionId,
        state: generation.state,
        leases: generation.leases.size
      })),
      counters: { ...this.#metrics }
    };
  }
  /** Used by the idle sweeper: a warm browse pin must not expire while another operation holds a lease on the connection. */
  leaseCountForConnection(connectionId) {
    let count = 0;
    for (const generation of this.#generations.values()) if (generation.connectionId === connectionId && generation.state !== "closed") count += generation.leases.size;
    return count;
  }
  async shutdown() {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of [...this.#waiters]) {
      if (!waiter.settled) {
        waiter.settled = true;
        if (waiter.timer !== void 0) clearTimeout(waiter.timer);
        waiter.resolve();
      }
    }
    this.#waiters.length = 0;
    const connectionIds = new Set([...this.#generations.values()].filter((generation) => generation.state !== "closed").map((generation) => generation.connectionId));
    const drains = [...connectionIds].map((id) => this.beginInvalidateConnection(id, "shutdown").catch((error) => {
      this.#logger.warn?.(`db.shutdown.drain-failed: ${errorMessage(error)}`);
    }));
    await withDeadline(Promise.all(drains), 3e3);
    const remaining = [...this.#states.values()];
    await Promise.allSettled(remaining.map((state) => this.destroy(state.lease, "shutdown")));
    for (const generation of this.#generations.values()) generation.state = "closed";
    this.#generations.clear();
    this.#activeByConnection.clear();
  }
};

// packages/data-center/src/host/runtime/connection-sessions.ts
var ConnectionSessions = class {
  #resolver;
  #connections;
  #config;
  #logger;
  #pins = /* @__PURE__ */ new Map();
  #connecting = /* @__PURE__ */ new Map();
  #epochs = /* @__PURE__ */ new Map();
  #closed = false;
  constructor(resolver, connections, config, logger = {}) {
    this.#resolver = resolver;
    this.#connections = connections;
    this.#config = config;
    this.#logger = logger;
  }
  list() {
    return [...this.#pins.values()].map((pin) => this.#view(pin));
  }
  #view(pin) {
    return {
      connectionId: pin.connectionId,
      state: "connected",
      generationId: pin.generationId,
      connectedAt: pin.connectedAt,
      lastUsedAt: pin.lastUsedAt,
      expiresAt: pin.lastUsedAt + this.#config().browse.idleMs,
      busy: pin.busy > 0
    };
  }
  async connect(connectionId, expectedRevision) {
    if (this.#closed) throw new DomainError("database/shutdown", "The database runtime is shutting down.");
    const epoch = this.#epoch(connectionId);
    const existingAttempt = this.#connecting.get(connectionId);
    if (existingAttempt !== void 0 && existingAttempt.epoch === epoch) return existingAttempt.promise;
    const attempt = (async () => {
      const definition = await this.#resolver.resolve(expectedRevision === void 0 ? { connectionId } : { connectionId, expectedRevision });
      if (this.#closed || epoch !== this.#epoch(connectionId)) throw new DomainError("database/cancelled", "The connection was disconnected while it was opening.");
      const generationId = generationIdFor(definition);
      const existing = this.#pins.get(connectionId);
      if (existing !== void 0 && existing.retiring === void 0 && existing.generationId === generationId) {
        existing.lastUsedAt = Date.now();
        return this.#view(existing);
      }
      if (existing !== void 0) await this.#retire(existing, true, "target-invalidated");
      return this.#startConnect(definition, connectionId, epoch, generationId);
    })();
    this.#connecting.set(connectionId, { epoch, promise: attempt });
    void attempt.finally(() => {
      if (this.#connecting.get(connectionId)?.promise === attempt) this.#connecting.delete(connectionId);
    }).catch(() => void 0);
    return attempt;
  }
  async #startConnect(definition, connectionId, epoch, generationId) {
    let lease;
    try {
      lease = await this.#connections.acquire(definition, "pinned-browse", { kind: "user", id: "connection-session" });
      if (this.#closed || epoch !== this.#epoch(connectionId)) {
        await this.#connections.release(lease, "released").catch(() => void 0);
        throw new DomainError("database/cancelled", "The connection was disconnected while it was opening.");
      }
      const raced = this.#pins.get(connectionId);
      if (raced !== void 0 && raced.retiring === void 0) {
        if (raced.generationId === generationId) {
          await this.#connections.release(lease, "released").catch(() => void 0);
          raced.lastUsedAt = Date.now();
          return this.#view(raced);
        }
        await this.#retire(raced, true, "target-invalidated");
      }
      await this.#makeRoom();
      const now = Date.now();
      const pin = { connectionId, definition, lease, generationId, connectedAt: now, lastUsedAt: now, busy: 0 };
      this.#pins.set(connectionId, pin);
      return this.#view(pin);
    } catch (error) {
      if (lease !== void 0 && this.#pins.get(connectionId)?.lease !== lease) await this.#connections.release(lease, "released").catch(() => void 0);
      throw error;
    }
  }
  async #makeRoom() {
    const max = this.#config().browse.maxPinned;
    if (this.#pins.size < max) return;
    const idle = [...this.#pins.values()].filter((pin) => pin.busy === 0 && pin.retiring === void 0).sort((left, right) => left.lastUsedAt - right.lastUsedAt);
    while (this.#pins.size >= max && idle.length > 0) {
      const victim = idle.shift();
      if (victim !== void 0) await this.#retire(victim, false);
    }
    if (this.#pins.size >= max) throw new DomainError("database/busy", "The maximum number of idle retained connections is already in use.");
  }
  /** Use the warm session for a short browse operation when it is idle; otherwise use a dedicated ephemeral lease. */
  async checkout(definition) {
    const pin = this.#pins.get(definition.connectionId);
    if (pin !== void 0 && pin.retiring === void 0 && pin.busy === 0 && pin.generationId === generationIdFor(definition)) {
      pin.busy += 1;
      pin.lastUsedAt = Date.now();
      this.#connections.setBusy(pin.lease, true);
      let done2 = false;
      return {
        lease: pin.lease,
        pinned: true,
        release: async (error) => {
          if (done2) return;
          done2 = true;
          this.#connections.setBusy(pin.lease, false);
          pin.busy = Math.max(0, pin.busy - 1);
          pin.lastUsedAt = Date.now();
          if (error !== void 0 && this.#shouldRetire(pin, error)) await this.#retire(pin, true, "target-invalidated");
          else if (pin.retiring !== void 0) await pin.retiring;
        }
      };
    }
    const lease = await this.#connections.acquire(definition, "browse", { kind: "user", id: "catalog" });
    let done = false;
    return {
      lease,
      pinned: false,
      release: async (error) => {
        if (done) return;
        done = true;
        if (error !== void 0 && this.#shouldRetireLease(lease, error)) await this.#connections.release(lease, "destroyed").catch(() => void 0);
        else await this.#connections.release(lease, "released").catch(() => void 0);
      }
    };
  }
  #shouldRetire(pin, error) {
    return this.#shouldRetireLease(pin.lease, error);
  }
  #shouldRetireLease(lease, error) {
    if (error instanceof DomainError) return false;
    try {
      const kind = this.#connections.classifyError(lease, error).kind;
      return kind === "disconnect" || kind === "protocol" || kind === "unknown";
    } catch {
      return true;
    }
  }
  #epoch(connectionId) {
    return this.#epochs.get(connectionId) ?? 0;
  }
  async #retire(pin, force, reason = "user") {
    if (pin.retiring !== void 0) return pin.retiring;
    if (this.#pins.get(pin.connectionId) === pin) this.#pins.delete(pin.connectionId);
    const closing = (async () => {
      if (force) await this.#connections.destroy(pin.lease, reason).catch((error) => {
        this.#logger.warn?.(`db.session.retire-failed: ${String(error)}`);
      });
      else await this.#connections.release(pin.lease, "released").catch((error) => {
        this.#logger.warn?.(`db.session.release-failed: ${String(error)}`);
      });
    })();
    pin.retiring = closing;
    await closing;
  }
  /** A real metadata use or another active lease renews the idle deadline; polling status does not. */
  touch(connectionId) {
    const pin = this.#pins.get(connectionId);
    if (pin !== void 0 && pin.retiring === void 0) pin.lastUsedAt = Date.now();
  }
  async sweep(now = Date.now()) {
    for (const pin of [...this.#pins.values()]) {
      if (pin.retiring !== void 0) continue;
      if (pin.busy > 0 || this.#connections.leaseCountForConnection(pin.connectionId) > 1) {
        pin.lastUsedAt = now;
        continue;
      }
      if (now - pin.lastUsedAt >= this.#config().browse.idleMs) await this.#retire(pin, false);
    }
  }
  /** Invalidation (connection edited/deleted, credentials changed, driver unload) always fences the warm session. */
  async invalidateConnection(connectionId, reason = "target-invalidated") {
    this.#epochs.set(connectionId, this.#epoch(connectionId) + 1);
    this.#connecting.delete(connectionId);
    const pin = this.#pins.get(connectionId);
    if (pin !== void 0) await this.#retire(pin, true, reason);
  }
  /** Explicit disconnect: only the warm session belongs here; Kernel cancels operation-owned resources separately. */
  async disconnect(connectionId) {
    await this.invalidateConnection(connectionId, "user");
  }
  async shutdown() {
    if (this.#closed) return;
    this.#closed = true;
    const pins = [...this.#pins.values()];
    this.#connecting.clear();
    for (const pin of pins) await this.#retire(pin, true, "shutdown");
  }
};

// packages/data-center/src/host/application/capabilities.ts
var CapabilityService = class {
  #connections;
  #config;
  #cache = /* @__PURE__ */ new Map();
  #inflight = /* @__PURE__ */ new Map();
  #epoch = 0;
  constructor(connections, config) {
    this.#connections = connections;
    this.#config = config;
  }
  async get(definition) {
    const id = generationIdFor(definition);
    const hit = this.#cache.get(id);
    if (hit !== void 0) return hit.value;
    const running = this.#inflight.get(id);
    if (running !== void 0) return running.promise;
    return this.#startProbe(definition, id);
  }
  #startProbe(definition, id) {
    const epoch = this.#epoch;
    const promise = this.#probeAndCache(definition, id, epoch);
    this.#inflight.set(id, { promise, connectionId: definition.connectionId, driverId: definition.scope.driverId });
    void promise.finally(() => {
      if (this.#inflight.get(id)?.promise === promise) this.#inflight.delete(id);
    }).catch(() => void 0);
    return promise;
  }
  /** Public fresh probe (used by connections.test and get). */
  async probe(definition) {
    const id = generationIdFor(definition);
    return this.#startProbe(definition, id);
  }
  async #probeAndCache(definition, id, epoch) {
    const lease = await this.#connections.acquire(definition, "probe", { kind: "user", id: "capability-probe" });
    let probe;
    try {
      const timeout = Math.max(1, Math.min(this.#config().query.statementTimeoutMs, 3e4));
      probe = await this.#connections.probe(lease, AbortSignal.timeout(timeout));
    } finally {
      await this.#connections.release(lease, "released").catch(() => void 0);
    }
    const value = this.#merge(definition, probe);
    if (epoch === this.#epoch) this.#cache.set(id, { value, connectionId: definition.connectionId, driverId: definition.scope.driverId });
    return value;
  }
  #merge(definition, probe) {
    const manifest = definition.manifest;
    const features = {};
    for (const [key, declared] of Object.entries(manifest.features)) {
      const live = probe.features[key];
      if (!declared.available) {
        features[key] = live?.state === "unavailable" ? live : { state: "unavailable", reason: "unsupported" };
      } else if (live !== void 0) {
        features[key] = live.state === "supported" && declared.limits !== void 0 && live.limits === void 0 ? { ...live, limits: declared.limits } : live;
      } else {
        features[key] = declared.limits === void 0 ? { state: "supported" } : { state: "supported", limits: declared.limits };
      }
    }
    const query = features["query.execute"];
    const versionSupported = !(query?.state === "unavailable" && query.reason === "version");
    return {
      driverId: definition.scope.driverId,
      productId: definition.scope.productId,
      productLabel: manifest.label,
      driverVersion: definition.driverVersion,
      serverVersion: probe.serverVersion,
      versionSupported,
      facts: probe.facts,
      features,
      probedAt: Date.now()
    };
  }
  invalidateConnection(connectionId) {
    this.#epoch += 1;
    for (const [id, entry] of this.#cache) if (entry.connectionId === connectionId) this.#cache.delete(id);
    for (const [id, entry] of this.#inflight) if (entry.connectionId === connectionId) this.#inflight.delete(id);
  }
  invalidateDriver(driverId) {
    this.#epoch += 1;
    for (const [id, entry] of this.#cache) if (entry.driverId === driverId) this.#cache.delete(id);
    for (const [id, entry] of this.#inflight) if (entry.driverId === driverId) this.#inflight.delete(id);
  }
  invalidateAll() {
    this.#epoch += 1;
    this.#cache.clear();
    this.#inflight.clear();
  }
  assertSupported(effective, featureId, message) {
    const state = effective.features[featureId];
    if (state?.state === "supported") return;
    const reason = state?.state === "unavailable" ? state.reason : "unknown";
    throw new DomainError("database/feature-unavailable", message ?? `The feature "${featureId}" is not available for this target.`, { featureId, reason });
  }
};

// packages/data-center/src/host/application/connections.ts
import { createHash as createHash4, randomBytes as randomBytes2 } from "node:crypto";
function applyManifestDefaults(manifest, options) {
  const out = { ...manifest.defaultOptions ?? {} };
  for (const field of manifest.fields) {
    if (out[field.key] === void 0 && field.default !== void 0) out[field.key] = field.default;
  }
  for (const [key, value] of Object.entries(options)) if (value !== void 0) out[key] = value;
  return out;
}
function validateFields(fields, options) {
  const issues = [];
  for (const field of fields) {
    if (field.visibleWhen !== void 0 && options[field.visibleWhen.field] !== field.visibleWhen.equals) continue;
    const value = options[field.key];
    if (value === void 0 || value === null) {
      if (field.required === true) issues.push(`${field.key}: required`);
      continue;
    }
    switch (field.kind) {
      case "integer":
        if (typeof value !== "number" || !Number.isInteger(value)) issues.push(`${field.key}: must be an integer`);
        break;
      case "boolean":
        if (typeof value !== "boolean") issues.push(`${field.key}: must be a boolean`);
        break;
      case "enum":
        if (typeof value !== "string" || field.options?.some((option) => option.value === value) !== true) issues.push(`${field.key}: must be one of the declared options`);
        break;
      case "keyValue":
        if (typeof value !== "object" || value === null || Array.isArray(value)) issues.push(`${field.key}: must be an object`);
        break;
      default:
        if (typeof value !== "string") issues.push(`${field.key}: must be a string`);
    }
    if (typeof value === "number") {
      if (field.min !== void 0 && value < field.min) issues.push(`${field.key}: must be at least ${field.min}`);
      if (field.max !== void 0 && value > field.max) issues.push(`${field.key}: must be at most ${field.max}`);
    }
    if (typeof value === "string" && field.pattern !== void 0 && !new RegExp(field.pattern).test(value)) issues.push(`${field.key}: invalid format`);
  }
  return issues;
}
var ConnectionResolver = class {
  #records;
  #credentials;
  #catalog;
  constructor(records, credentials, catalog) {
    this.#records = records;
    this.#credentials = credentials;
    this.#catalog = catalog;
  }
  async resolve(target, options = {}) {
    const record = this.#records.get(target.connectionId);
    if (record === void 0) throw new DomainError("database/connection-not-found", `Connection "${target.connectionId}" was not found.`, { connectionId: target.connectionId });
    if (target.expectedRevision !== void 0 && target.expectedRevision !== record.revision) {
      throw new DomainError("database/target-stale", "The connection definition changed; re-bind this target.", {
        connectionId: record.id,
        expectedRevision: target.expectedRevision,
        currentRevision: record.revision
      });
    }
    const loaded = await this.#catalog.load(record.driverId, record.productId);
    const values = await resolveSecrets(this.#credentials, record, loaded.manifest.secretSlots);
    const input = { driverId: record.driverId, productId: record.productId, options: record.options, secrets: values.values, readOnly: record.readOnly };
    const issues = await loaded.runtime.validateConnection(input);
    if (issues.length > 0) throw new DomainError("database/invalid-connection", `Connection "${record.name}" is invalid: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`, { connectionId: record.id, issues });
    const namespace = target.namespace !== void 0 ? [...target.namespace] : this.defaultNamespace(record, loaded.manifest);
    const access = record.readOnly || options.bindingRole === "comparison" ? "read-only" : "read-write";
    const scope = {
      connectionId: record.id,
      connectionRevision: record.revision,
      driverId: record.driverId,
      productId: record.productId,
      driverVersion: loaded.driverVersion,
      namespace,
      access,
      ...options.bindingRole === void 0 ? {} : { bindingRole: options.bindingRole }
    };
    return this.#definition(record, loaded.runtime, loaded.manifest, loaded.driverVersion, scope, values.values, values.fingerprint);
  }
  /** Builds a target from an unsaved connection test or an edit form draft. */
  async draft(input, readOnly = input.readOnly ?? false) {
    const loaded = await this.#catalog.load(input.driverId, input.productId);
    const options = applyManifestDefaults(loaded.manifest, input.options);
    const issues = [...validateFields(loaded.manifest.fields, options)];
    issues.push(...(await loaded.runtime.validateConnection({ driverId: input.driverId, productId: input.productId, options, secrets: input.secrets ?? {}, readOnly })).map((issue) => `${issue.path}: ${issue.message}`));
    if (issues.length > 0) throw new DomainError("database/invalid-connection", `The connection fields are invalid: ${issues.join("; ")}`, { issues });
    const secrets = { ...input.secrets ?? {} };
    if (input.id !== void 0) {
      const existing = this.#records.get(input.id);
      if (existing !== void 0 && existing.driverId === input.driverId && existing.productId === input.productId) {
        for (const slot of loaded.manifest.secretSlots) {
          if (secrets[slot.key] !== void 0) continue;
          const binding = existing.secretBindings[slot.key];
          if (binding?.kind === "record") {
            const record2 = await this.#credentials.readRecord(credentialRecordKey(input.id, slot.key));
            if (record2?.kind === "api-key" && typeof record2.key === "string") secrets[slot.key] = record2.key;
          } else if (binding?.kind === "env") {
            const value = await this.#credentials.readReference(binding.ref);
            if (value !== void 0) secrets[slot.key] = value;
          }
        }
      }
    }
    for (const slot of loaded.manifest.secretSlots) if (slot.required && (secrets[slot.key] === void 0 || secrets[slot.key] === "")) {
      throw new DomainError("database/secret-missing", `Secret slot "${slot.key}" is required.`, { slot: slot.key });
    }
    const values = {};
    for (const slot of loaded.manifest.secretSlots) if (secrets[slot.key] !== void 0) values[slot.key] = secrets[slot.key];
    const fingerprint = hashSecrets(values);
    const namespace = this.defaultNamespace({ options }, loaded.manifest);
    const id = input.id ?? `test${randomBytes2(8).toString("hex")}`;
    const now = Date.now();
    const record = {
      schemaVersion: 1,
      id,
      name: "connection-test",
      driverId: input.driverId,
      productId: input.productId,
      options,
      secretBindings: {},
      readOnly,
      color: "neutral",
      revision: 0,
      createdAt: now,
      updatedAt: now
    };
    const scope = { connectionId: id, connectionRevision: 0, driverId: input.driverId, productId: input.productId, driverVersion: loaded.driverVersion, namespace, access: readOnly ? "read-only" : "read-write" };
    return { definition: this.#definition(record, loaded.runtime, loaded.manifest, loaded.driverVersion, scope, values, fingerprint), runtime: loaded.runtime, manifest: loaded.manifest };
  }
  #definition(record, runtime, manifest, driverVersion, scope, secrets, fingerprint) {
    return {
      connectionId: record.id,
      connectionName: record.name,
      ...record.environment === void 0 ? {} : { environment: record.environment },
      scope,
      options: record.options,
      secrets,
      secretFingerprint: fingerprint,
      manifest,
      driverVersion,
      runtime
    };
  }
  defaultNamespace(record, manifest) {
    const level = manifest.namespaces[0];
    if (level === void 0) return [];
    const value = record.options[level.key];
    return typeof value === "string" && value.length > 0 ? [value] : [];
  }
};
function hashSecrets(values) {
  const hash = createHash4("sha256");
  for (const key of Object.keys(values).sort()) hash.update(key).update("\0").update(values[key]).update("\0");
  return hash.digest("hex");
}
var ConnectionService = class {
  #records;
  #credentials;
  #catalog;
  #resolver;
  #connections;
  #capabilities;
  #config;
  #logger;
  onChanged;
  constructor(records, credentials, catalog, resolver, connections, capabilities, config, logger = {}) {
    this.#records = records;
    this.#credentials = credentials;
    this.#catalog = catalog;
    this.#resolver = resolver;
    this.#connections = connections;
    this.#capabilities = capabilities;
    this.#config = config;
    this.#logger = logger;
  }
  catalogView() {
    return this.#catalog.list();
  }
  async list() {
    const views = [];
    for (const record of this.#records.list()) views.push(await this.#view(record));
    return views;
  }
  async #view(record) {
    const manifest = this.#catalog.productManifest(record.driverId, record.productId);
    const slots = manifest?.secretSlots ?? Object.keys(record.secretBindings).map((key) => ({ key, required: false }));
    const status = await secretStatuses(this.#credentials, record, slots);
    return {
      id: record.id,
      name: record.name,
      driverId: record.driverId,
      productId: record.productId,
      ...manifest === void 0 ? {} : { productLabel: localized(manifest.label, "zh") },
      options: record.options,
      secretStatus: status,
      readOnly: record.readOnly,
      ...record.environment === void 0 ? {} : { environment: record.environment },
      color: record.color,
      revision: record.revision,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      driverInstalled: manifest !== void 0
    };
  }
  async save(input) {
    const name2 = input.name.trim();
    if (name2.length === 0) throw new DomainError("database/bad-request", "Connection name must not be empty.");
    const existing = input.id === void 0 ? void 0 : this.#records.get(input.id);
    const duplicate = this.#records.list().find((record2) => record2.id !== existing?.id && record2.name.toLowerCase() === name2.toLowerCase());
    if (duplicate !== void 0) throw new DomainError("database/already-exists", `A connection named "${name2}" already exists.`, { conflictId: duplicate.id });
    const manifest = this.#catalog.productManifest(input.driverId, input.productId);
    const sameUnavailable = existing !== void 0 && existing.driverId === input.driverId && existing.productId === input.productId && manifest === void 0;
    if (manifest === void 0 && !sameUnavailable) {
      const existsElsewhere = this.#catalog.list().packs.some((pack) => pack.products.some((product) => product.manifest.id === input.productId));
      if (!existsElsewhere) throw new DomainError("database/driver-unavailable", `No installed driver provides product "${input.productId}".`, { driverId: input.driverId, productId: input.productId });
      throw new DomainError("database/product-not-found", `Driver "${input.driverId}" does not provide product "${input.productId}".`, { driverId: input.driverId, productId: input.productId });
    }
    const id = existing?.id ?? `c${randomBytes2(16).toString("hex")}`;
    const options = manifest === void 0 ? input.options : applyManifestDefaults(manifest, input.options);
    let secretBindings = { ...existing?.secretBindings ?? {} };
    if (input.secretBindings !== void 0) secretBindings = { ...input.secretBindings };
    if (manifest !== void 0) {
      if (input.secrets !== void 0) {
        for (const [slot, value] of Object.entries(input.secrets)) {
          if (!manifest.secretSlots.some((candidate) => candidate.key === slot)) throw new DomainError("database/bad-request", `Unknown secret slot "${slot}".`);
          if (value.length === 0) continue;
          await setSecretRecord(this.#credentials, id, slot, value);
          secretBindings[slot] = { kind: "record" };
        }
      }
      if (input.clearSecrets !== void 0) {
        for (const slot of input.clearSecrets) {
          if (!manifest.secretSlots.some((candidate) => candidate.key === slot)) throw new DomainError("database/bad-request", `Unknown secret slot "${slot}".`);
          await deleteSecretRecord(this.#credentials, id, slot);
          delete secretBindings[slot];
        }
      }
      if (!sameUnavailable) {
        const issues = validateFields(manifest.fields, options);
        const loaded = await this.#catalog.load(input.driverId, input.productId);
        const runtimeIssues = await loaded.runtime.validateConnection({ driverId: input.driverId, productId: input.productId, options, secrets: input.secrets ?? {}, readOnly: input.readOnly });
        const all = [...issues, ...runtimeIssues.map((issue) => `${issue.path}: ${issue.message}`)];
        if (all.length > 0) throw new DomainError("database/invalid-connection", `The connection fields are invalid: ${all.join("; ")}`, { issues: all });
      }
    } else {
      if (input.options !== void 0 && JSON.stringify(input.options) !== JSON.stringify(existing?.options)) {
        throw new DomainError("database/driver-unavailable", "The driver is not installed, so connection options cannot be changed.", { driverId: input.driverId });
      }
      if (input.secrets !== void 0 || input.clearSecrets !== void 0) throw new DomainError("database/driver-unavailable", "Secrets cannot be changed while the driver is missing.");
    }
    const now = Date.now();
    const record = {
      schemaVersion: 1,
      id,
      name: name2,
      driverId: input.driverId,
      productId: input.productId,
      options,
      secretBindings,
      readOnly: input.readOnly,
      ...input.environment === void 0 || input.environment === "" ? {} : { environment: input.environment },
      color: input.color ?? existing?.color ?? "neutral",
      revision: existing === void 0 ? 1 : existing.revision + 1,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };
    await this.#records.put(record);
    await this.onChanged?.(id);
    return this.#view(record);
  }
  async delete(id) {
    const record = this.#records.get(id);
    if (record === void 0) throw new DomainError("database/connection-not-found", `Connection "${id}" was not found.`, { connectionId: id });
    await this.onChanged?.(id);
    await this.#records.delete(id);
    for (const [slot, binding] of Object.entries(record.secretBindings)) {
      if (binding.kind === "record") await deleteSecretRecord(this.#credentials, id, slot).catch((error) => this.#logger.warn?.(`db.secret.delete-failed: ${errorMessage(error)}`));
    }
  }
  async test(input) {
    const { definition } = await this.#resolver.draft(input);
    const started = Date.now();
    const effective = await this.#capabilities.probe(definition);
    return { serverVersion: effective.serverVersion, effective: {
      serverVersion: effective.serverVersion,
      versionSupported: effective.versionSupported,
      facts: effective.facts,
      features: effective.features,
      probedAt: effective.probedAt
    }, probeMs: Date.now() - started };
  }
  async resolveTarget(target, options = {}) {
    return this.#resolver.resolve(target, options);
  }
  async exportConnections() {
    const connections = this.#records.list().map((record) => ({
      name: record.name,
      driverId: record.driverId,
      productId: record.productId,
      options: record.options,
      secretBindings: record.secretBindings,
      readOnly: record.readOnly,
      ...record.environment === void 0 ? {} : { environment: record.environment },
      color: record.color
    }));
    return { format: "dsh-data-center/connections", version: 2, exportedAt: Date.now(), connections };
  }
  async importConnections(file) {
    if (file.format !== "dsh-data-center/connections" || file.version !== 2) throw new DomainError("database/bad-request", "Only connection export format version 2 is accepted.");
    const imported = [];
    for (const item of file.connections) {
      const names = new Set(this.#records.list().map((record2) => record2.name.toLowerCase()));
      let name2 = item.name;
      let suffix = 1;
      while (names.has(name2.toLowerCase())) {
        name2 = `${item.name} (${++suffix})`;
      }
      const record = await this.save({
        name: name2,
        driverId: item.driverId,
        productId: item.productId,
        options: item.options,
        readOnly: item.readOnly,
        ...item.environment === void 0 ? {} : { environment: item.environment },
        color: item.color,
        secretBindings: item.secretBindings
      });
      imported.push(record);
    }
    return imported;
  }
  /** Called by the credential event listener; connection revisions do not change on rotation. */
  async invalidateForCredential() {
  }
  async acquireProbe(definition, owner, signal) {
    const lease = await this.#connections.acquire(definition, "probe", owner, signal);
    return lease;
  }
};

// packages/data-center/src/host/application/query-rules.ts
function skipLeading(profile, text, from) {
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch) || ch === "(") {
      i += 1;
      continue;
    }
    const line = profile.lineComments.find((marker) => text.startsWith(marker, i));
    if (line !== void 0) {
      const end = text.indexOf("\n", i + line.length);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    const block = profile.blockComments.find((candidate) => text.startsWith(candidate.start, i));
    if (block !== void 0) {
      const end = text.indexOf(block.end, i + block.start.length);
      i = end < 0 ? text.length : end + block.end.length;
      continue;
    }
    break;
  }
  return i;
}
function firstKeyword(profile, sql) {
  const start = skipLeading(profile, sql, 0);
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(start));
  return match?.[0].toUpperCase();
}
function classifySql(profile, sql) {
  const keyword = firstKeyword(profile, sql);
  const category = keyword === void 0 ? "unknown" : profile.statementCategories[keyword] ?? "unknown";
  let risk;
  switch (category) {
    case "read":
      risk = "read";
      break;
    case "insert":
    case "update":
    case "delete":
    case "create":
    case "alter":
      risk = "write";
      break;
    case "drop":
    case "grant":
      risk = "danger";
      break;
    case "call":
    case "maintain":
    case "transaction":
      risk = "maintain";
      break;
    case "explain":
      risk = /\bANALYZE\b/i.test(sql) ? "write" : "read";
      break;
    case "unknown":
    default:
      risk = "unknown";
  }
  if (category === "read" && /\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b|\bFOR\s+SHARE\b|\bLOCK\s+IN\s+SHARE\s+MODE\b|\bINTO\s+(?:TEMP(?:ORARY)?\s+)?[A-Za-z_"`[]/i.test(sql)) risk = "write";
  return { category, risk };
}
function splitSql(sql, profile) {
  const slices = [];
  let segmentStart = 0;
  let i = 0;
  const push = (from, to) => {
    const raw = sql.slice(from, to);
    const leading = raw.search(/\S/);
    if (leading < 0) return;
    const trailing = raw.replace(/\s+$/, "").length;
    const text = raw.slice(leading, trailing);
    const start = from + leading;
    const end = start + text.length;
    const classified = classifySql(profile, text);
    slices.push({ sql: text, start, end, ...classified });
  };
  while (i < sql.length) {
    const atLineStart = i === 0 || sql[i - 1] === "\n" || sql[i - 1] === "\r";
    if (profile.batchSeparator !== void 0 && atLineStart) {
      const newline = sql.indexOf("\n", i);
      const lineEnd = newline < 0 ? sql.length : newline;
      if (sql.slice(i, lineEnd).trim().toUpperCase() === profile.batchSeparator.toUpperCase()) {
        push(segmentStart, i);
        i = newline < 0 ? sql.length : newline + 1;
        segmentStart = i;
        continue;
      }
    }
    const ch = sql[i];
    const line = profile.lineComments.find((marker) => sql.startsWith(marker, i));
    if (line !== void 0) {
      const end = sql.indexOf("\n", i + line.length);
      i = end < 0 ? sql.length : end + 1;
      continue;
    }
    const block = profile.blockComments.find((candidate) => sql.startsWith(candidate.start, i));
    if (block !== void 0) {
      const end = sql.indexOf(block.end, i + block.start.length);
      i = end < 0 ? sql.length : end + block.end.length;
      continue;
    }
    if (ch === profile.stringQuote) {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === profile.stringQuote) {
          if (sql[i + 1] === profile.stringQuote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (profile.stringEscape === "backslash" && sql[i] === "\\") {
          i += 2;
          continue;
        }
        i += 1;
      }
      continue;
    }
    if (ch === profile.identifierQuote) {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === profile.identifierQuote) {
          if (sql[i + 1] === profile.identifierQuote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (profile.supportsDollarQuote && ch === "$") {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0];
      if (tag !== void 0) {
        const end = sql.indexOf(tag, i + tag.length);
        i = end < 0 ? sql.length : end + tag.length;
        continue;
      }
    }
    if (ch === ";") {
      push(segmentStart, i);
      i += 1;
      segmentStart = i;
      continue;
    }
    i += 1;
  }
  push(segmentStart, sql.length);
  return slices;
}
function assertReadOnlyAllowed(slices) {
  const offending = slices.find((slice) => slice.risk !== "read");
  if (offending !== void 0) {
    throw new DomainError("database/permission-denied", "This connection is read-only; only read statements are allowed.", {
      category: offending.category,
      risk: offending.risk
    });
  }
}
var CATEGORY_POLICY = {
  insert: "allowInsert",
  update: "allowUpdate",
  delete: "allowDelete",
  create: "allowCreate",
  alter: "allowAlter",
  drop: "allowDrop",
  grant: "allowGrant",
  call: "allowCall",
  maintain: "allowMaintain",
  transaction: "allowOther",
  unknown: "allowOther"
};
function policyDecision(slices, policy) {
  let needsConfirmation = false;
  let noWhere = false;
  for (const slice of slices) {
    if (slice.risk === "read") continue;
    const key = CATEGORY_POLICY[slice.category];
    if (key === void 0 || policy[key] !== true) return { allowed: false, deniedCategory: slice.category, needsConfirmation: false, noWhere: false };
    if (slice.category === "update" || slice.category === "delete") {
      if (!/\bWHERE\b/i.test(slice.sql)) noWhere = true;
      if (policy.confirmNoWhere && noWhere) needsConfirmation = true;
    }
    if (policy.confirmBeforeRun) needsConfirmation = true;
  }
  return { allowed: true, needsConfirmation, noWhere };
}

// packages/data-center/src/host/application/query.ts
var MAX_ROWS_HARD = 1e6;
var MAX_FETCH_HARD = 5e3;
var MAX_MB_HARD = 4096;
function clamp(value, fallback, min, max) {
  const numeric = value ?? fallback;
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(numeric)));
}
var QueryService = class {
  #resolver;
  #capabilities;
  #supervisor;
  #store;
  #sources;
  #transactions;
  #records;
  #policy;
  #workspace;
  #history;
  #config;
  #logger;
  catalog;
  constructor(deps) {
    this.#resolver = deps.resolver;
    this.#capabilities = deps.capabilities;
    this.#supervisor = deps.supervisor;
    this.#store = deps.store;
    this.#sources = deps.sources;
    this.#transactions = deps.transactions;
    this.#records = deps.records;
    this.#policy = deps.policy;
    this.#workspace = deps.workspace;
    this.#history = deps.history;
    this.#config = deps.config;
    this.#logger = deps.logger ?? {};
  }
  async getCapabilities(target, bindingRole) {
    const definition = await this.#resolver.resolve(target, bindingRole === void 0 ? {} : { bindingRole });
    return this.#capabilities.get(definition);
  }
  async getTargetSnapshot(target, bindingRole) {
    const definition = await this.#resolver.resolve(target, bindingRole === void 0 ? {} : { bindingRole });
    const capabilities = await this.#capabilities.get(definition);
    return {
      scope: definition.scope,
      generationId: generationIdFor(definition),
      connectionName: definition.connectionName,
      ...definition.environment === void 0 ? {} : { environment: definition.environment },
      capabilities,
      catalogEpoch: this.catalog?.epochFor(definition.connectionId) ?? 0
    };
  }
  async startRun(request, actor2, options = {}) {
    const definition = await this.#resolver.resolve(request.target, options.bindingRole === void 0 ? {} : { bindingRole: options.bindingRole });
    const capabilities = await this.#capabilities.get(definition);
    this.#capabilities.assertSupported(capabilities, "query.execute");
    const slices = splitSql(request.sql, definition.manifest.authoring);
    if (slices.length === 0) throw new DomainError("database/bad-request", "There is no executable SQL statement.");
    if (definition.scope.access === "read-only") assertReadOnlyAllowed(slices);
    if (actor2.kind === "agent") {
      const decision = policyDecision(slices, await this.#policy.get());
      if (!decision.allowed) throw new DomainError("database/policy-denied", `The AI policy does not allow ${decision.deniedCategory ?? "this"} statements.`, { category: decision.deniedCategory });
    }
    const generationId = generationIdFor(definition);
    if (request.transactionId !== void 0) {
      const tx = this.#transactions.get(request.transactionId);
      if (tx === void 0 || tx.state !== "active") throw new DomainError("database/tx-lost", "The transaction is no longer active.", { transactionId: request.transactionId });
      if (tx.generationId !== generationId || tx.target.connectionId !== definition.connectionId) {
        throw new DomainError("database/target-stale", "The transaction was opened on a different target generation.", { transactionId: request.transactionId });
      }
    }
    const preferences = this.#workspace.preferences().results;
    const maxRows = clamp(request.maxRows, preferences.maxRows, 1, MAX_ROWS_HARD);
    const fetchSize = clamp(request.fetchSize, preferences.fetchSize, 1, MAX_FETCH_HARD);
    const maxMb = clamp(request.maxMb, preferences.maxMb, 1, MAX_MB_HARD);
    const cfg = this.#config();
    const statements = slices.map((slice) => ({ sql: slice.sql, category: slice.category, risk: slice.risk }));
    return this.#supervisor.startRun({
      definition,
      owner: actor2,
      statements,
      options: {
        maxRows,
        fetchSize,
        maxBytes: maxMb * 1024 * 1024,
        statementTimeoutMs: cfg.query.statementTimeoutMs,
        runTimeoutMs: cfg.query.runTimeoutMs,
        cancelGraceMs: cfg.query.cancelGraceMs,
        cancelOnDetach: request.cancelOnDetach ?? actor2.kind === "user"
      },
      ...request.transactionId === void 0 ? {} : { transactionId: request.transactionId },
      ...options.approvalDigest === void 0 ? {} : { approvalDigest: options.approvalDigest }
    });
  }
  status(runId, afterSeq) {
    return this.#supervisor.status(runId, afterSeq);
  }
  watch(runId, afterSeq, signal) {
    return this.#supervisor.watch(runId, afterSeq, signal);
  }
  cancel(runId) {
    return this.#supervisor.cancel(runId, "user");
  }
  page(request) {
    return this.#store.page(request.resultId, request.offset, request.limit);
  }
  fetchMore(request) {
    return this.#sources.fetchMore(request.resultId, request.count);
  }
  async releaseResult(request) {
    await this.#sources.release(request.resultId);
    this.#store.delete(request.resultId);
  }
  async releaseRunResults(runId) {
    for (const resultId of this.#store.listRun(runId)) {
      await this.#sources.release(resultId);
      this.#store.delete(resultId);
    }
  }
  /** Called by the kernel's single supervisor terminal hook. History is distinct from audit. */
  async recordTerminal(snapshot) {
    if (snapshot.owner.kind !== "user") return;
    try {
      if (!this.#workspace.preferences().historyEnabled) return;
      const now = snapshot.finishedAt ?? Date.now();
      let sql = snapshot.statements.map((statement) => statement.sql).join(";\n");
      while (Buffer.byteLength(sql, "utf8") > HISTORY_SQL_MAX_BYTES) sql = sql.slice(0, Math.floor(sql.length * 0.9));
      const connectionName = this.#records.get(snapshot.target.connectionId)?.name ?? snapshot.target.connectionId;
      const errorKind = snapshot.terminal?.error?.kind ?? snapshot.terminal?.error?.code;
      await this.#history.append({
        schemaVersion: 1,
        id: historyId(now),
        at: now,
        connectionId: snapshot.target.connectionId,
        connectionName,
        sql,
        durationMs: Math.max(0, now - snapshot.createdAt),
        outcome: snapshot.state === "completed" ? "completed" : snapshot.state === "cancelled" ? "cancelled" : "failed",
        ...errorKind === void 0 ? {} : { errorKind },
        truncated: snapshot.resultIds.some((id) => this.#store.get(id)?.truncated.length !== 0)
      });
    } catch (error) {
      this.#logger.warn?.(`db.history.append-failed: ${errorMessage(error)}`);
    }
  }
};

// packages/data-center/src/host/application/transactions.ts
var TransactionService = class {
  #resolver;
  #capabilities;
  #transactions;
  constructor(resolver, capabilities, transactions) {
    this.#resolver = resolver;
    this.#capabilities = capabilities;
    this.#transactions = transactions;
  }
  async begin(target, owner, options = {}) {
    const definition = await this.#resolver.resolve(target, options.bindingRole === void 0 ? {} : { bindingRole: options.bindingRole });
    const capabilities = await this.#capabilities.get(definition);
    this.#capabilities.assertSupported(capabilities, "transaction.managed");
    return this.#transactions.begin(definition, owner);
  }
  get(id) {
    return this.#transactions.get(id);
  }
  list() {
    return this.#transactions.list();
  }
  commit(id) {
    return this.#transactions.commit(id);
  }
  rollback(id) {
    return this.#transactions.rollback(id);
  }
};

// packages/data-center/src/host/application/catalog.ts
var CatalogService = class {
  #resolver;
  #capabilities;
  #connections;
  #sessions;
  #config;
  #cache = /* @__PURE__ */ new Map();
  #epochs = /* @__PURE__ */ new Map();
  constructor(resolver, capabilities, connections, sessions, config) {
    this.#resolver = resolver;
    this.#capabilities = capabilities;
    this.#connections = connections;
    this.#sessions = sessions;
    this.#config = config;
  }
  epochFor(connectionId) {
    return this.#epochs.get(connectionId) ?? 0;
  }
  invalidateConnection(connectionId) {
    this.#epochs.set(connectionId, this.epochFor(connectionId) + 1);
    for (const [key, entry] of this.#cache) if (entry.connectionId === connectionId) this.#cache.delete(key);
  }
  invalidateDriver(driverId) {
    for (const [key, entry] of this.#cache) {
      const match = entry.value !== null && typeof entry.value === "object" && "driverId" in entry.value && entry.value.driverId === driverId;
      if (match || key.includes(driverId)) this.#cache.delete(key);
    }
  }
  async #withCatalog(target, bindingRole, feature, work) {
    const definition = await this.#resolver.resolve(target, bindingRole === void 0 ? {} : { bindingRole });
    const capabilities = await this.#capabilities.get(definition);
    this.#capabilities.assertSupported(capabilities, feature);
    const checkout = await this.#sessions.checkout(definition);
    const lease = checkout.lease;
    let failure;
    try {
      const facet = this.#connections.catalogFacet(lease);
      if (facet === void 0) throw new DomainError("database/feature-unavailable", "The driver does not provide a catalog facet.", { featureId: feature, reason: "unsupported" });
      try {
        return await work(facet, definition);
      } catch (error) {
        failure = error;
        if (error instanceof DomainError) throw error;
        throw driverFailure(this.#connections.classifyError(lease, error));
      }
    } finally {
      await checkout.release(failure).catch(() => void 0);
    }
  }
  #signal() {
    return AbortSignal.timeout(Math.max(1e3, Math.min(this.#config().query.statementTimeoutMs, 6e4)));
  }
  async #cached(key, connectionId, load) {
    const hit = this.#cache.get(key);
    if (hit !== void 0 && hit.expiresAt > Date.now()) return hit.value;
    const value = await load();
    const ttl = this.#config().catalog.listCacheTtlMs;
    if (ttl > 0) this.#cache.set(key, { expiresAt: Date.now() + ttl, connectionId, value });
    return value;
  }
  async listNamespaces(request) {
    const definition = await this.#resolver.resolve(request.target);
    const key = `${generationIdFor(definition)}|namespaces`;
    return this.#cached(key, definition.connectionId, async () => {
      const items = await this.#withCatalog(request.target, void 0, "catalog.browse", (facet) => facet.namespaces(this.#signal()));
      return { items: items.map((item) => item.name) };
    });
  }
  async listObjects(request) {
    const definition = await this.#resolver.resolve(request.target);
    const namespace = request.namespace ?? definition.scope.namespace;
    const key = `${generationIdFor(definition)}|objects|${JSON.stringify(namespace)}`;
    return this.#cached(key, definition.connectionId, async () => {
      const items = await this.#withCatalog(request.target, void 0, "catalog.browse", (facet) => facet.objects(namespace, this.#signal()));
      const limit = Math.max(1, Math.min(request.limit ?? 5e3, 1e4));
      return { items: items.slice(0, limit), ...items.length > limit ? { truncated: true } : {} };
    });
  }
  async describeObject(request) {
    const definition = await this.#resolver.resolve(request.target);
    const ref = normalizeRef(request.object, definition.scope.namespace);
    return this.#withCatalog(request.target, void 0, "catalog.browse", async (facet, def) => {
      const object = await facet.describe(ref, this.#signal());
      return { object, ddlAvailable: def.manifest.features["catalog.ddl"]?.available === true && typeof facet.ddl === "function" };
    });
  }
  async getDdl(request) {
    const definition = await this.#resolver.resolve(request.target);
    const ref = normalizeRef(request.object, definition.scope.namespace);
    return this.#withCatalog(request.target, void 0, "catalog.ddl", async (facet) => {
      if (typeof facet.ddl !== "function") throw new DomainError("database/feature-unavailable", "The driver does not return DDL.", { featureId: "catalog.ddl", reason: "unsupported" });
      return { ddl: await facet.ddl(ref, this.#signal()) };
    });
  }
  async listRoutines(request) {
    const definition = await this.#resolver.resolve(request.target);
    const namespace = definition.scope.namespace;
    return this.#withCatalog(request.target, void 0, "catalog.routines", async (facet) => {
      if (typeof facet.routines !== "function") throw new DomainError("database/feature-unavailable", "The driver does not list routines.", { featureId: "catalog.routines", reason: "unsupported" });
      return { items: await facet.routines(namespace, this.#signal()) };
    });
  }
  async getRoutineSource(request) {
    const definition = await this.#resolver.resolve(request.target);
    const ref = normalizeRef(request.object, definition.scope.namespace);
    return this.#withCatalog(request.target, void 0, "catalog.routines", async (facet) => {
      if (typeof facet.routineSource !== "function") throw new DomainError("database/feature-unavailable", "The driver does not provide routine source.", { featureId: "catalog.routines", reason: "unsupported" });
      return facet.routineSource(ref, this.#signal());
    });
  }
  async searchObjects(request) {
    const definition = await this.#resolver.resolve(request.target);
    const limit = Math.max(1, Math.min(request.limit ?? 50, 200));
    return this.#withCatalog(request.target, void 0, "catalog.search", async (facet) => {
      if (typeof facet.search !== "function") throw new DomainError("database/feature-unavailable", "The driver does not support object search.", { featureId: "catalog.search", reason: "unsupported" });
      const items = await facet.search(request.text.trim(), request.namespace ?? definition.scope.namespace, limit + 1, this.#signal());
      return { items: items.slice(0, limit), maybeMore: items.length > limit };
    });
  }
  /** Live server-side sessions for the v2 target. Read-only catalog metadata never outlives this short lease. */
  async listServerSessions(request) {
    const definition = await this.#resolver.resolve(request.target);
    const capabilities = await this.#capabilities.get(definition);
    this.#capabilities.assertSupported(capabilities, "session.list");
    const lease = await this.#connections.acquire(definition, "browse", { kind: "user", id: "server-sessions" });
    try {
      const facet = this.#connections.sessionsFacet(lease);
      if (facet === void 0) throw new DomainError("database/feature-unavailable", "The driver does not provide session administration.", { featureId: "session.list", reason: "unsupported" });
      try {
        return { items: await facet.list(this.#signal()) };
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw driverFailure(this.#connections.classifyError(lease, error));
      }
    } finally {
      await this.#connections.release(lease, "released").catch(() => void 0);
    }
  }
  /** Kill one other server session. The current workbench connection is always refused, even if a driver would allow it. */
  async killServerSession(request) {
    const definition = await this.#resolver.resolve(request.target);
    const capabilities = await this.#capabilities.get(definition);
    this.#capabilities.assertSupported(capabilities, "session.kill");
    const lease = await this.#connections.acquire(definition, "browse", { kind: "user", id: "server-sessions" });
    try {
      const facet = this.#connections.sessionsFacet(lease);
      if (facet === void 0) throw new DomainError("database/feature-unavailable", "The driver does not provide session administration.", { featureId: "session.kill", reason: "unsupported" });
      try {
        const sessions = await facet.list(this.#signal());
        if (sessions.some((candidate) => String(candidate.id) === String(request.sessionId) && candidate.self === true)) {
          throw new DomainError("database/permission-denied", "The current workbench session cannot end itself.");
        }
        await facet.kill(request.sessionId, this.#signal());
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw driverFailure(this.#connections.classifyError(lease, error));
      }
    } finally {
      await this.#connections.release(lease, "released").catch(() => void 0);
    }
  }
};
function normalizeRef(ref, fallbackNamespace) {
  return { namespace: ref.namespace.length > 0 ? [...ref.namespace] : [...fallbackNamespace], name: ref.name, ...ref.kind === void 0 ? {} : { kind: ref.kind } };
}

// packages/data-center/src/host/application/explain.ts
var ExplainService = class {
  #resolver;
  #capabilities;
  #connections;
  #config;
  constructor(resolver, capabilities, connections, config) {
    this.#resolver = resolver;
    this.#capabilities = capabilities;
    this.#connections = connections;
    this.#config = config;
  }
  async explain(request) {
    const definition = await this.#resolver.resolve(request.target);
    const slices = splitSql(request.sql, definition.manifest.authoring);
    if (slices.length !== 1) throw new DomainError("database/bad-request", "EXPLAIN accepts exactly one SQL statement.");
    const slice = slices[0];
    const analyze = request.analyze === true;
    const risk = classifySql(definition.manifest.authoring, slice.sql).risk;
    if (analyze && risk !== "read") throw new DomainError("database/policy-denied", "EXPLAIN ANALYZE is only allowed for statements classified as read-only.", { risk });
    const capability = analyze ? "planner.analyze" : "planner.estimated";
    const capabilities = await this.#capabilities.get(definition);
    this.#capabilities.assertSupported(capabilities, capability);
    const lease = await this.#connections.acquire(definition, "browse", { kind: "user", id: "explain" });
    try {
      const facet = this.#connections.plannerFacet(lease);
      if (facet === void 0) throw new DomainError("database/feature-unavailable", "The driver does not provide a planner facet.", { featureId: capability, reason: "unsupported" });
      this.#connections.setBusy(lease, true);
      try {
        const outcome = await facet.explain(slice.sql, { analyze, signal: AbortSignal.timeout(Math.max(1e3, this.#config().query.statementTimeoutMs)) });
        return { ...outcome, analyze, scope: definition.scope, generationId: generationIdFor(definition) };
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw driverFailure(this.#connections.classifyError(lease, error));
      } finally {
        this.#connections.setBusy(lease, false);
      }
    } finally {
      await this.#connections.release(lease, "released").catch(() => void 0);
    }
  }
};

// packages/data-center/src/host/application/edit.ts
import { createHash as createHash5, randomUUID as randomUUID2 } from "node:crypto";
var EditService = class {
  #resolver;
  #capabilities;
  #connections;
  #transactions;
  #supervisor;
  #workspace;
  #config;
  #previews = /* @__PURE__ */ new Map();
  constructor(deps) {
    this.#resolver = deps.resolver;
    this.#capabilities = deps.capabilities;
    this.#connections = deps.connections;
    this.#transactions = deps.transactions;
    this.#supervisor = deps.supervisor;
    this.#workspace = deps.workspace;
    this.#config = deps.config;
  }
  async preview(request) {
    return this.#preview(request.target, request.object, [request.operation], request.confirmedKey);
  }
  async previewBatch(request) {
    if (request.operations.length === 0) throw new DomainError("database/bad-request", "A batch edit needs at least one operation.");
    if (request.operations.length > 1e3) throw new DomainError("database/bad-request", "A batch edit is limited to 1000 operations; split the change into smaller previews.");
    return this.#preview(request.target, request.object, request.operations, request.confirmedKey);
  }
  async #preview(target, object, operations, confirmedKey) {
    this.#sweep();
    const definition = await this.#resolver.resolve(target);
    const capabilities = await this.#capabilities.get(definition);
    this.#capabilities.assertSupported(capabilities, "data.edit");
    this.#capabilities.assertSupported(capabilities, "catalog.browse");
    if (definition.scope.access !== "read-write") throw new DomainError("database/permission-denied", "This connection is read-only; data editing is unavailable.");
    const lease = await this.#connections.acquire(definition, "browse", { kind: "user", id: "data-edit" });
    let columns;
    let rowIdentity;
    const statements = [];
    const statementKinds = [];
    try {
      const catalog = this.#connections.catalogFacet(lease);
      const edit = this.#connections.editFacet(lease);
      if (catalog === void 0) throw new DomainError("database/feature-unavailable", "The driver does not provide catalog metadata.", { featureId: "catalog.browse", reason: "unsupported" });
      if (edit === void 0) throw new DomainError("database/feature-unavailable", "The driver does not provide data editing.", { featureId: "data.edit", reason: "unsupported" });
      const described = await catalog.describe(object, AbortSignal.timeout(this.#config().query.statementTimeoutMs));
      columns = described.columns;
      rowIdentity = confirmedRowIdentity(described, confirmedKey);
      for (const operation of operations) {
        validateOperation(operation, columns, rowIdentity);
        const built2 = await edit.build({ table: object, operation, columns, rowIdentity });
        if (!Array.isArray(built2.statements) || built2.statements.length === 0) throw new DomainError("database/driver", "The driver returned an empty edit plan.");
        statements.push(...built2.statements);
        for (let index = 0; index < built2.statements.length; index += 1) statementKinds.push(operation.kind);
      }
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw driverFailure(this.#connections.classifyError(lease, error));
    } finally {
      await this.#connections.release(lease, "released").catch(() => void 0);
    }
    const scope = definition.scope;
    const generationId = generationIdFor(definition);
    const built = { statements };
    const digest = createHash5("sha256").update(JSON.stringify({ scope, generationId, table: object, operations, rowIdentity, statements: statements.map((statement) => statement.preview) })).digest("hex");
    const previewId = `edit_${randomUUID2()}`;
    const expiresAt = Date.now() + Math.max(6e4, Math.min(this.#config().transactions.idleMs, 3e5));
    this.#previews.set(previewId, { previewId, expiresAt, digest, definition, generationId, table: object, operations, ...confirmedKey === void 0 ? {} : { confirmedKey: [...confirmedKey] }, rowIdentity, built, statementKinds, used: false });
    return {
      previewId,
      expiresAt,
      scope,
      generationId,
      digest,
      statements: statements.map((statement) => ({ sql: statement.sql, preview: statement.preview, summary: statement.summary }))
    };
  }
  async apply(request) {
    this.#sweep();
    const preview = this.#previews.get(request.previewId);
    if (preview === void 0) throw new DomainError("database/approval-required", "The edit preview is missing, expired or already used; preview again.");
    if (preview.used) throw new DomainError("database/approval-stale", "This edit preview was already consumed.");
    if (preview.digest !== request.digest) throw new DomainError("database/approval-stale", "The edit preview digest does not match.");
    const current = await this.#resolver.resolve({
      connectionId: preview.definition.scope.connectionId,
      namespace: preview.definition.scope.namespace,
      expectedRevision: preview.definition.scope.connectionRevision
    });
    if (generationIdFor(current) !== preview.generationId) throw new DomainError("database/approval-stale", "The target generation changed; preview the edit again.");
    const capabilities = await this.#capabilities.get(current);
    this.#capabilities.assertSupported(capabilities, "data.edit");
    const verifyLease = await this.#connections.acquire(current, "browse", { kind: "user", id: "data-edit-verify" });
    try {
      const catalog = this.#connections.catalogFacet(verifyLease);
      if (catalog === void 0) throw new DomainError("database/feature-unavailable", "The driver does not provide catalog metadata.", { featureId: "catalog.browse", reason: "unsupported" });
      const described = await catalog.describe(preview.table, AbortSignal.timeout(this.#config().query.statementTimeoutMs));
      const fresh = confirmedRowIdentity(described, preview.confirmedKey);
      if (fresh.kind !== preview.rowIdentity.kind || fresh.columns.length !== preview.rowIdentity.columns.length || !fresh.columns.every((name2, index) => name2 === preview.rowIdentity.columns[index])) {
        throw new DomainError("database/approval-stale", "The row identity changed after preview; preview the edit again.");
      }
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw driverFailure(this.#connections.classifyError(verifyLease, error));
    } finally {
      await this.#connections.release(verifyLease, "released").catch(() => void 0);
    }
    preview.used = true;
    const owner = { kind: "tab", id: preview.previewId };
    const tx = await this.#transactions.begin(current, owner);
    try {
      const preferences = this.#workspace.preferences().results;
      const cfg = this.#config();
      const statements = preview.built.statements.map((statement, index) => ({
        sql: statement.sql,
        params: statement.params,
        category: preview.statementKinds[index] ?? preview.operations[0]?.kind ?? "update",
        risk: "write"
      }));
      const started = await this.#supervisor.startRun({
        definition: current,
        owner,
        statements,
        transactionId: tx.id,
        approvalDigest: preview.digest,
        options: {
          maxRows: preferences.maxRows,
          fetchSize: preferences.fetchSize,
          maxBytes: Math.min(4096, preferences.maxMb) * 1024 * 1024,
          statementTimeoutMs: cfg.query.statementTimeoutMs,
          runTimeoutMs: cfg.query.runTimeoutMs,
          cancelGraceMs: cfg.query.cancelGraceMs,
          cancelOnDetach: false
        }
      });
      const terminal = await this.#supervisor.waitForTerminal(started.runId);
      if (terminal.state !== "completed") {
        await this.#transactions.rollback(tx.id).catch(() => void 0);
        const failure = terminal.terminal?.error;
        throw new DomainError(failure?.code ?? "database/tx-lost", failure?.message ?? "The edit failed and was rolled back.");
      }
      const settled = await this.#transactions.commit(tx.id);
      if (settled.state !== "disposed") throw new DomainError("database/tx-lost", settled.error?.message ?? "The edit transaction could not be committed.");
      const affectedRows = terminal.statements.reduce((sum, statement) => sum + (statement.affectedRows ?? 0), 0);
      return { applied: true, affectedRows, replayed: false };
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw error;
    }
  }
  /** Remove previews for a connection / generation before they can be replayed. */
  invalidateConnection(connectionId) {
    for (const [id, preview] of this.#previews) if (preview.definition.scope.connectionId === connectionId) this.#previews.delete(id);
  }
  invalidateAll() {
    this.#previews.clear();
  }
  #sweep() {
    const now = Date.now();
    for (const [id, preview] of this.#previews) if (preview.expiresAt <= now || preview.used) this.#previews.delete(id);
  }
};
function confirmedRowIdentity(described, confirmedKey) {
  const current = described.rowIdentity;
  if (current.kind === "primary-key" || current.kind === "rowid") return { kind: current.kind, columns: [...current.columns] };
  const candidates = described.rowIdentityCandidates ?? (current.kind === "unique-key" && current.columns.length > 0 ? [{ index: "unique-key", columns: current.columns }] : []);
  if (confirmedKey === void 0) {
    if (candidates.length > 0 || current.kind === "unique-key") {
      throw new DomainError("database/row-key-required", "This table has no primary key. Confirm one of its unique keys before editing.", {
        candidates: candidates.map((candidate) => ({ index: candidate.index, columns: [...candidate.columns] }))
      });
    }
    throw new DomainError("database/row-key-invalid", "This table has no stable row identity and is read-only.");
  }
  const chosen = candidates.find((candidate) => candidate.columns.length === confirmedKey.length && candidate.columns.every((name2, index) => name2 === confirmedKey[index]));
  if (chosen === void 0) {
    throw new DomainError("database/row-key-invalid", "The confirmed unique key is not an eligible row identity for this table. Choose one of the current candidates.", {
      candidates: candidates.map((candidate) => ({ index: candidate.index, columns: [...candidate.columns] }))
    });
  }
  return { kind: "unique-key", columns: [...chosen.columns] };
}
function validateOperation(operation, columns, rowIdentity) {
  const byName = new Map(columns.map((column) => [column.name, column]));
  const checkCell = (name2, cell, requireEditable) => {
    const column = byName.get(name2);
    if (column === void 0) throw new DomainError("database/bad-request", `Column "${name2}" does not exist.`, { column: name2 });
    if (requireEditable && !column.editable) throw new DomainError("database/bad-request", `Column "${name2}" is generated, identity-only or otherwise not editable.`, { column: name2 });
    if (cell.kind === "opaque" || column.logicalType === "unknown") throw new DomainError("database/bad-request", `Column "${name2}" has an opaque type and is read-only.`, { column: name2 });
  };
  if (operation.kind === "insert") {
    if (Object.keys(operation.values).length === 0) throw new DomainError("database/bad-request", "An insert needs at least one value.");
    for (const [name2, cell] of Object.entries(operation.values)) checkCell(name2, cell, true);
    return;
  }
  if (rowIdentity.columns.length === 0) throw new DomainError("database/unsupported", "This table has no stable row identity; it is read-only.");
  const keyNames = Object.keys(operation.key);
  if (keyNames.length !== rowIdentity.columns.length || !rowIdentity.columns.every((name2) => operation.key[name2] !== void 0)) {
    throw new DomainError("database/bad-request", "The edit key must exactly match the row identity columns.");
  }
  for (const [name2, cell] of Object.entries(operation.key)) {
    if (cell.kind === "null") throw new DomainError("database/bad-request", `Row identity column "${name2}" cannot be null.`);
    checkCell(name2, cell, false);
  }
  if (operation.kind === "update") {
    if (Object.keys(operation.values).length === 0) throw new DomainError("database/bad-request", "An update needs at least one changed value.");
    for (const [name2, cell] of Object.entries(operation.values)) checkCell(name2, cell, true);
  }
}

// packages/data-center/src/host/application/preferences.ts
var PreferencesService = class {
  #workspace;
  #history;
  #config;
  #writes = Promise.resolve();
  constructor(workspace, history, config) {
    this.#workspace = workspace;
    this.#history = history;
    this.#config = config;
  }
  get() {
    return { workspace: this.#workspace.document(), preferences: this.#workspace.preferences(), runtime: runtimeLimitsView(this.#config()) };
  }
  async save(patch) {
    const work = async () => {
      if (patch.workspace !== void 0) await this.#workspace.saveDocument(patch.workspace);
      const current = this.#workspace.preferences();
      if (patch.format !== void 0 || patch.results !== void 0 || patch.historyEnabled !== void 0 || patch.language !== void 0 || patch.layout !== void 0) {
        await this.#workspace.savePreferences({
          ...current,
          format: { ...current.format, ...patch.format ?? {} },
          results: { ...current.results, ...patch.results ?? {} },
          historyEnabled: patch.historyEnabled ?? current.historyEnabled,
          language: patch.language ?? current.language,
          layout: patch.layout ?? current.layout
        });
      }
    };
    const next = this.#writes.catch(() => void 0).then(work);
    this.#writes = next.catch(() => void 0);
    await next;
    return this.get();
  }
  listHistory(request) {
    return this.#history.list(request);
  }
  async clearHistory() {
    await this.#history.clear();
  }
  async flush() {
    await this.#writes;
  }
};

// packages/data-center/src/host/application/policy.ts
var PolicyService = class {
  #repo;
  constructor(repo) {
    this.#repo = repo;
  }
  get() {
    return this.#repo.get();
  }
  update(patch) {
    const clean = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== void 0));
    return this.#repo.update(clean);
  }
};

// packages/data-center/src/host/application/bindings.ts
var BindingService = class {
  #bindings;
  #connections;
  constructor(bindings, connections) {
    this.#bindings = bindings;
    this.#connections = connections;
  }
  list(sessionId) {
    return this.#bindings.listSession(sessionId);
  }
  async bind(input) {
    if (this.#connections.get(input.connectionId) === void 0) throw new DomainError("database/connection-not-found", `Connection "${input.connectionId}" was not found.`, { connectionId: input.connectionId });
    const current = this.#bindings.listSession(input.sessionId);
    const existing = current.find((binding) => binding.connectionId === input.connectionId);
    const hasPrimary = current.some((binding) => binding.role === "primary" && binding.connectionId !== input.connectionId);
    let role = input.role ?? existing?.role ?? (hasPrimary ? "comparison" : "primary");
    if (role === "primary" && existing?.role === "comparison") {
      throw new DomainError("database/bad-request", "Remove the comparison binding before binding this connection as primary.");
    }
    if (role === "primary" && hasPrimary) {
      for (const binding of current) if (binding.role === "primary" && binding.connectionId !== input.connectionId) {
        await this.#bindings.put({ ...binding, role: "comparison" });
      }
    }
    const record = {
      schemaVersion: 1,
      sessionId: input.sessionId,
      connectionId: input.connectionId,
      namespace: input.namespace ?? existing?.namespace ?? [],
      role,
      boundAt: existing?.boundAt ?? Date.now()
    };
    await this.#bindings.put(record);
    return record;
  }
  async remove(sessionId, connectionId) {
    await this.#bindings.delete(sessionId, connectionId);
  }
};

// packages/data-center/src/host/application/tasks.ts
var TaskService = class {
  #resolver;
  #capabilities;
  #tasks;
  constructor(resolver, capabilities, tasks) {
    this.#resolver = resolver;
    this.#capabilities = capabilities;
    this.#tasks = tasks;
  }
  async startExport(request, actor2 = { kind: "user", id: "local" }) {
    const definition = await this.#resolver.resolve(request.target);
    const capabilities = await this.#capabilities.get(definition);
    this.#capabilities.assertSupported(capabilities, "query.execute");
    const slices = splitSql(request.sql, definition.manifest.authoring);
    if (slices.length !== 1) throw new DomainError("database/bad-request", "An export accepts exactly one read statement.");
    if (slices[0].risk !== "read") throw new DomainError("database/permission-denied", "Only read statements can be exported.");
    return this.#tasks.startExport({
      definition,
      owner: actor2,
      sql: slices[0].sql,
      format: request.format,
      ...request.filename === void 0 ? {} : { filename: request.filename },
      ...request.maxRows === void 0 ? {} : { maxRows: request.maxRows },
      title: `Export ${request.format.toUpperCase()}`
    });
  }
  list() {
    return this.#tasks.list();
  }
  get(taskId) {
    return this.#tasks.get(taskId);
  }
  watch(taskId, afterSeq, signal) {
    return this.#tasks.watch(taskId, afterSeq, signal);
  }
  cancel(taskId) {
    return this.#tasks.cancel(taskId);
  }
  artifacts(taskId) {
    return this.#tasks.artifacts(taskId);
  }
  deleteArtifact(artifactId) {
    return this.#tasks.deleteArtifact(artifactId);
  }
  download(request, signal) {
    return this.#tasks.downloadArtifact(request, signal);
  }
  restore() {
    return this.#tasks.restore();
  }
  async shutdown() {
    await this.#tasks.shutdown();
  }
};

// packages/data-center/src/host/runtime/result-store.ts
import { randomUUID as randomUUID3 } from "node:crypto";

// packages/driver-sdk/src/cells.ts
var NULL_CELL = Object.freeze({ kind: "null" });
function base64Bytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
function displayValue(cell) {
  switch (cell.kind) {
    case "null":
      return "NULL";
    case "bool":
      return cell.value ? "true" : "false";
    case "number":
      return String(cell.value);
    case "int64":
    case "decimal":
    case "text":
      return cell.value;
    case "bytes":
      return `bytes[${cell.length}]`;
    case "temporal":
      return cell.value;
    case "json":
      return JSON.stringify(cell.value);
    case "array":
      return `[${cell.value.map(displayValue).join(", ")}]`;
    case "opaque":
      return cell.display;
  }
}
function clipboardValue(cell) {
  if (cell.kind === "bytes") return [...base64Bytes(cell.base64)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (cell.kind === "null") return "";
  return displayValue(cell);
}
function utf8Bytes(text) {
  return new TextEncoder().encode(text).length;
}
function encodedBytes(cell) {
  if (cell.kind === "bytes") return cell.length;
  return utf8Bytes(JSON.stringify(cell));
}
function rowBytes(row) {
  let total = 2;
  for (const cell of row) total += encodedBytes(cell) + 1;
  return total;
}

// packages/data-center/src/host/runtime/result-store.ts
var MB = 1024 * 1024;
var ResultStore = class {
  #results = /* @__PURE__ */ new Map();
  #config;
  #now;
  #onExpire;
  #totalBytes = 0;
  constructor(config, onExpire = () => void 0, now = Date.now) {
    this.#config = config;
    this.#onExpire = onExpire;
    this.#now = now;
  }
  create(input) {
    const createdAt = input.now ?? this.#now();
    const id = `res_${randomUUID3()}`;
    const result = {
      id,
      runId: input.runId,
      statementIndex: input.statementIndex,
      columns: input.columns,
      scope: input.scope,
      generationId: input.generationId,
      ...input.affectedRows === void 0 ? {} : { affectedRows: input.affectedRows },
      createdAt,
      expiresAt: createdAt + input.ttlMs,
      maxRows: input.maxRows,
      maxBytes: input.maxBytes,
      totalLimitBytes: input.totalLimitBytes,
      rows: [],
      byteCount: 0,
      hasMore: false,
      sourceClosed: true,
      sourceState: "detached",
      truncated: [],
      activeFetch: false
    };
    this.#results.set(id, result);
    return this.#info(result);
  }
  get(id) {
    const result = this.#results.get(id);
    return result === void 0 ? void 0 : this.#info(result);
  }
  require(id) {
    const result = this.#results.get(id);
    if (result === void 0) throw new DomainError("database/result-not-found", `Result "${id}" was not found or has expired.`, { resultId: id });
    return result;
  }
  /** A run keeps a handle to its result ids; internals are used only by runtime managers. */
  internal(id) {
    return this.require(id);
  }
  #info(result) {
    return {
      resultId: result.id,
      runId: result.runId,
      statementIndex: result.statementIndex,
      columns: result.columns,
      scope: result.scope,
      generationId: result.generationId,
      ...result.affectedRows === void 0 ? {} : { affectedRows: result.affectedRows },
      rowCount: result.rows.length,
      byteCount: result.byteCount,
      hasMore: result.hasMore,
      sourceClosed: result.sourceClosed,
      sourceState: result.sourceState,
      truncated: [...result.truncated],
      createdAt: result.createdAt,
      expiresAt: result.expiresAt,
      ...result.continuationMode === void 0 ? {} : { continuationMode: result.continuationMode },
      activeFetch: result.activeFetch
    };
  }
  info(id) {
    return this.#info(this.require(id));
  }
  /**
   * Appends as many leading rows as the per-result row/byte and global total budgets allow.
   * A row that does not fit is not stored; the caller sees a truncation reason and closes its source.
   */
  append(id, rows) {
    const result = this.require(id);
    const reasons = /* @__PURE__ */ new Set();
    let added = 0;
    for (const row of rows) {
      if (result.rows.length >= result.maxRows) {
        reasons.add("row-limit");
        break;
      }
      const size = rowBytes(row);
      if (result.byteCount + size > result.maxBytes) {
        reasons.add("byte-limit");
        break;
      }
      const totalCap = Math.min(this.#config().results.maxTotalMb * MB, Math.max(32 * MB, result.totalLimitBytes));
      if (this.#totalBytes + size > totalCap) {
        reasons.add("total-bytes");
        break;
      }
      result.rows.push([...row]);
      result.byteCount += size;
      this.#totalBytes += size;
      added += 1;
    }
    for (const reason of reasons) if (!result.truncated.includes(reason)) result.truncated.push(reason);
    return { added, truncated: [...reasons] };
  }
  setSource(id, patch) {
    const result = this.require(id);
    Object.assign(result, patch);
  }
  addTruncated(id, ...reasons) {
    const result = this.require(id);
    for (const reason of reasons) if (!result.truncated.includes(reason)) result.truncated.push(reason);
  }
  hasRowRoom(id) {
    const result = this.require(id);
    const totalCap = Math.min(this.#config().results.maxTotalMb * MB, Math.max(32 * MB, result.totalLimitBytes));
    return result.rows.length < result.maxRows && result.byteCount < result.maxBytes && this.#totalBytes < totalCap;
  }
  limitReason(id) {
    const result = this.require(id);
    if (result.rows.length >= result.maxRows) return "row-limit";
    if (result.byteCount >= result.maxBytes) return "byte-limit";
    const totalCap = Math.min(this.#config().results.maxTotalMb * MB, Math.max(32 * MB, result.totalLimitBytes));
    if (this.#totalBytes >= totalCap) return "total-bytes";
    return void 0;
  }
  page(id, offset, limit) {
    const result = this.require(id);
    const start = Math.max(0, Math.trunc(offset));
    const count = Math.max(1, Math.min(Math.trunc(limit), 5e3));
    return { result: this.#info(result), rows: result.rows.slice(start, start + count).map((row) => [...row]), offset: start };
  }
  rowsFrom(id, offset) {
    return this.rowsSlice(id, offset, Number.MAX_SAFE_INTEGER);
  }
  rowsSlice(id, offset, limit) {
    return this.require(id).rows.slice(offset, offset + limit).map((row) => [...row]);
  }
  listRun(runId) {
    return [...this.#results.values()].filter((result) => result.runId === runId).map((result) => result.id);
  }
  /** Result ids whose source has been open at least once (used by the source manager). */
  list() {
    return [...this.#results.values()].map((result) => this.#info(result));
  }
  delete(id) {
    const result = this.#results.get(id);
    if (result === void 0) return false;
    this.#totalBytes -= result.byteCount;
    this.#results.delete(id);
    return true;
  }
  /** Expire results whose fixed TTL has elapsed. Returns the ids removed. */
  sweep(now = this.#now()) {
    const expired = [];
    for (const result of this.#results.values()) {
      if (result.expiresAt <= now) {
        result.sourceClosed = true;
        result.hasMore = false;
        result.sourceState = "expired";
        expired.push(result.id);
      }
    }
    if (expired.length > 0) {
      this.#onExpire(expired);
      for (const id of expired) this.delete(id);
    }
    return expired;
  }
  get totalBytes() {
    return this.#totalBytes;
  }
  get size() {
    return this.#results.size;
  }
  get activeSources() {
    return [...this.#results.values()].filter((result) => !result.sourceClosed && result.hasMore).length;
  }
};

// packages/data-center/src/host/runtime/result-sources.ts
var ResultSourceManager = class {
  #sources = /* @__PURE__ */ new Map();
  #connections;
  #store;
  #config;
  #now;
  #logger;
  #closed = false;
  constructor(connections, store, config, logger = {}, now = Date.now) {
    this.#connections = connections;
    this.#store = store;
    this.#config = config;
    this.#logger = logger;
    this.#now = now;
  }
  /** Called exactly once by the supervisor when it transfers its lease to this manager. */
  attach(resultId, lease, facet, mode) {
    if (this.#closed) throw new DomainError("database/shutdown", "The result source manager is shutting down.");
    this.#sources.set(resultId, {
      resultId,
      lease,
      facet,
      lastActivityAt: this.#now(),
      inFlight: false,
      closed: false
    });
    this.#store.setSource(resultId, { hasMore: true, sourceClosed: false, sourceState: "open", continuationMode: mode, activeFetch: false });
  }
  has(resultId) {
    return this.#sources.has(resultId);
  }
  activeCount() {
    return [...this.#sources.values()].filter((source) => !source.closed).length;
  }
  async fetchMore(resultId, count) {
    const source = this.#sources.get(resultId);
    if (source === void 0 || source.closed) {
      throw new DomainError("database/result-source-closed", "The result source is closed; run the query again to fetch more rows.", { resultId });
    }
    if (source.inFlight) throw new DomainError("database/result-busy", "Another fetch is already running for this result.", { resultId });
    const info = this.#store.info(resultId);
    if (!info.hasMore) {
      await this.#finish(source, "closed", "released");
      return { result: this.#store.info(resultId), rows: [], offset: info.rowCount };
    }
    const cfg = this.#config();
    const remainingRows = Math.max(0, this.#remainingRows(resultId, info));
    const requested = count === void 0 ? 200 : Math.trunc(count);
    const limit = Math.max(1, Math.min(Number.isFinite(requested) ? requested : 200, 5e3, remainingRows, cfg.query.maxSessionsPerConnection * 5e3));
    source.inFlight = true;
    this.#store.setSource(resultId, { activeFetch: true });
    this.#connections.setBusy(source.lease, true);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), Math.min(cfg.query.statementTimeoutMs, cfg.query.runTimeoutMs));
    try {
      if (!this.#store.hasRowRoom(resultId)) {
        this.#store.addTruncated(resultId, this.#store.limitReason(resultId) ?? "byte-limit");
        await this.#finish(source, "closed", "released");
        return { result: this.#store.info(resultId), rows: [], offset: info.rowCount };
      }
      const startOffset = info.rowCount;
      const chunk = await source.facet.fetch({ maxRows: limit, fetchSize: limit, signal: abort.signal });
      this.#store.append(resultId, chunk.rows);
      let hasMore = chunk.hasMore;
      if (hasMore && !this.#store.hasRowRoom(resultId)) {
        const reason = this.#store.limitReason(resultId) ?? "row-limit";
        this.#store.addTruncated(resultId, reason);
        hasMore = false;
      }
      if (!hasMore) {
        await this.#finish(source, "closed", "released");
      } else {
        source.lastActivityAt = this.#now();
        this.#store.setSource(resultId, { hasMore: true, sourceClosed: false, sourceState: "open", activeFetch: false });
      }
      return { result: this.#store.info(resultId), rows: this.#store.rowsSlice(resultId, startOffset, chunk.rows.length), offset: startOffset };
    } catch (error) {
      const domain = error instanceof DomainError ? error : driverFailure(this.#connections.classifyError(source.lease, error));
      this.#store.addTruncated(resultId, "statement-limit");
      await this.#finish(source, "closed", "destroyed").catch(() => void 0);
      throw domain;
    } finally {
      clearTimeout(timer);
      source.inFlight = false;
      if (this.#sources.has(resultId)) this.#store.setSource(resultId, { activeFetch: false });
      this.#connections.setBusy(source.lease, false);
    }
  }
  #remainingRows(resultId, info) {
    const internal = this.#store.internal(resultId);
    return internal.maxRows - info.rowCount;
  }
  async #finish(source, state, disposition) {
    if (source.closePromise !== void 0) {
      await source.closePromise;
      return;
    }
    source.closePromise = (async () => {
      source.closed = true;
      this.#sources.delete(source.resultId);
      if (this.#store.get(source.resultId) !== void 0) {
        this.#store.setSource(source.resultId, { hasMore: false, sourceClosed: true, sourceState: state, activeFetch: false });
      }
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), Math.min(this.#config().query.cancelGraceMs, 5e3));
      try {
        if (disposition === "destroyed") await this.#connections.destroy(source.lease, "shutdown");
        else {
          await source.facet.close();
          await this.#connections.release(source.lease, disposition);
        }
      } catch (error) {
        this.#logger.warn?.(`db.result.release-failed: ${errorMessage(error)}`);
        await this.#connections.destroy(source.lease, "shutdown").catch(() => void 0);
      } finally {
        clearTimeout(timer);
      }
    })();
    await source.closePromise;
  }
  async release(resultId) {
    const source = this.#sources.get(resultId);
    if (source !== void 0) await this.#finish(source, "closed", "released");
  }
  /** Invalidation keeps buffered bytes readable but closes the source and destroys its lease. */
  async invalidate(match, state = "detached") {
    const affected = [...this.#sources.values()].filter((source) => match(source.lease));
    await Promise.allSettled(affected.map((source) => this.#finish(source, state, "destroyed")));
  }
  async invalidateConnection(connectionId) {
    await this.invalidate((lease) => lease.scope.connectionId === connectionId, "detached");
  }
  /** Result TTL expiry: close and release only the sources belonging to those result ids. */
  async invalidateResults(ids, state = "expired") {
    const wanted = new Set(ids);
    const affected = [...this.#sources.values()].filter((source) => wanted.has(source.resultId));
    await Promise.allSettled(affected.map((source) => this.#finish(source, state, "released")));
  }
  async sweep(now = this.#now()) {
    const idleMs = this.#config().results.sourceIdleMs;
    for (const source of [...this.#sources.values()]) {
      if (!source.inFlight && now - source.lastActivityAt >= idleMs) await this.#finish(source, "closed", "released");
    }
  }
  async shutdown() {
    if (this.#closed) return;
    this.#closed = true;
    const all = [...this.#sources.values()];
    await Promise.allSettled(all.map((source) => this.#finish(source, "closed", "destroyed")));
  }
};

// packages/data-center/src/host/runtime/transactions.ts
import { randomUUID as randomUUID4 } from "node:crypto";
var TransactionPermitImpl = class {
  lease;
  #owner;
  #entry;
  #released = false;
  constructor(lease, owner, entry) {
    this.lease = lease;
    this.#owner = owner;
    this.#entry = entry;
  }
  finish() {
    if (this.#released) return;
    this.#released = true;
    this.#owner.releasePermit(this.#entry);
  }
};
function ownerKey(owner) {
  return `${owner.kind}:${owner.id}`;
}
var TransactionManager = class {
  #entries = /* @__PURE__ */ new Map();
  #byOwner = /* @__PURE__ */ new Map();
  #connections;
  #config;
  #now;
  #logger;
  #closed = false;
  #failureCount = 0;
  constructor(connections, config, logger = {}, now = Date.now) {
    this.#connections = connections;
    this.#config = config;
    this.#logger = logger;
    this.#now = now;
  }
  list() {
    return [...this.#entries.values()].filter((entry) => entry.state === "active" || entry.state === "settling").map((entry) => this.#view(entry));
  }
  get(id) {
    const entry = this.#entries.get(id);
    return entry === void 0 ? void 0 : this.#view(entry);
  }
  noteStatement(id, count = 1) {
    const entry = this.#entries.get(id);
    if (entry !== void 0 && entry.state === "active") {
      entry.statementCount += count;
      entry.lastUsedAt = this.#now();
    }
  }
  activeCount() {
    return [...this.#entries.values()].filter((entry) => entry.state === "active" && !entry.busy).length;
  }
  busyCount() {
    return [...this.#entries.values()].filter((entry) => entry.state === "active" && entry.busy).length;
  }
  #view(entry) {
    return {
      id: entry.id,
      owner: entry.owner,
      target: entry.scope,
      generationId: entry.lease.generationId,
      state: entry.state,
      inTransaction: entry.state === "active" || entry.state === "settling",
      statementCount: entry.statementCount,
      busy: entry.busy,
      createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt,
      idleExpiresAt: entry.idleExpiresAt,
      ...entry.error === void 0 ? {} : { error: entry.error }
    };
  }
  async begin(definition, owner, label) {
    if (this.#closed) throw new DomainError("database/shutdown", "The transaction manager is shutting down.");
    const existingId = this.#byOwner.get(ownerKey(owner));
    if (existingId !== void 0) {
      const existing = this.#entries.get(existingId);
      if (existing !== void 0 && existing.state === "active" && existing.definition.connectionId === definition.connectionId) return this.#view(existing);
      if (existing !== void 0 && existing.state === "active") throw new DomainError("database/tx-busy", "This owner already holds a transaction on another target.", { transactionId: existing.id });
    }
    const lease = await this.#connections.acquire(definition, "transaction", owner);
    const facet = this.#connections.transactionFacet(lease);
    if (facet === void 0) {
      await this.#connections.release(lease, "released");
      throw new DomainError("database/feature-unavailable", "This product does not support managed transactions.", { featureId: "transaction.managed" });
    }
    this.#connections.setBusy(lease, true);
    try {
      const timeout = this.#config().query.statementTimeoutMs;
      await facet.begin(AbortSignal.timeout(timeout));
      const inTx = await facet.inTransaction();
      if (!inTx) throw new DomainError("database/driver", "The driver did not confirm BEGIN.", {});
    } catch (error) {
      await this.#connections.destroy(lease, "shutdown").catch(() => void 0);
      if (error instanceof DomainError) throw error;
      throw driverFailure(this.#connections.classifyError(lease, error), "begin failed");
    } finally {
      this.#connections.setBusy(lease, false);
    }
    const now = this.#now();
    const entry = {
      id: `tx_${randomUUID4()}`,
      owner,
      definition,
      scope: definition.scope,
      lease,
      facet,
      createdAt: now,
      lastUsedAt: now,
      statementCount: 0,
      state: "active",
      busy: false,
      idleExpiresAt: now + this.#config().transactions.idleMs,
      waiters: [],
      drainWaiters: /* @__PURE__ */ new Set()
    };
    this.#entries.set(entry.id, entry);
    this.#byOwner.set(ownerKey(owner), entry.id);
    void label;
    return this.#view(entry);
  }
  /**
   * Take the fixed-slot FIFO mutex for a run. The returned permit must be finish()ed in a finally.
   * Queued operations can be cancelled via signal and never execute after cancellation.
   */
  checkout(id, signal) {
    const entry = this.#require(id);
    if (entry.state !== "active") return Promise.reject(this.#notActive(entry));
    if (signal?.aborted) return Promise.reject(new DomainError("database/cancelled", "Waiting for the transaction was cancelled."));
    if (!entry.busy) {
      entry.busy = true;
      entry.lastUsedAt = this.#now();
      return Promise.resolve(new TransactionPermitImpl(entry.lease, this, entry));
    }
    return new Promise((resolve2, reject) => {
      const waiter = { resolve: resolve2, reject, ...signal === void 0 ? {} : { signal }, done: false };
      if (signal !== void 0) {
        waiter.onAbort = () => {
          if (waiter.done) return;
          waiter.done = true;
          const index = entry.waiters.indexOf(waiter);
          if (index >= 0) entry.waiters.splice(index, 1);
          reject(new DomainError("database/cancelled", "Waiting for the transaction was cancelled."));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      entry.waiters.push(waiter);
    });
  }
  /** Called only by TransactionPermitImpl when the current holder finishes a run. */
  releasePermit(entry) {
    if (!this.#entries.has(entry.id)) return;
    const now = this.#now();
    entry.lastUsedAt = now;
    entry.idleExpiresAt = now + this.#config().transactions.idleMs;
    while (entry.waiters.length > 0) {
      const waiter = entry.waiters.shift();
      if (waiter.onAbort !== void 0 && waiter.signal !== void 0) waiter.signal.removeEventListener("abort", waiter.onAbort);
      if (waiter.done) continue;
      waiter.done = true;
      if (entry.state !== "active") {
        waiter.reject(this.#notActive(entry));
        continue;
      }
      entry.busy = true;
      waiter.resolve(new TransactionPermitImpl(entry.lease, this, entry));
      return;
    }
    entry.busy = false;
    for (const wake of [...entry.drainWaiters]) wake();
  }
  /** A run in this transaction ended in a lost state (cancel/timeout/disconnect). */
  async lose(id, reason = { code: "database/tx-lost", message: "The transaction state became unknown." }) {
    const entry = this.#entries.get(id);
    if (entry === void 0 || entry.state === "disposed" || entry.state === "lost") return;
    entry.state = "lost";
    entry.error = reason;
    rejectWaiters(entry, new DomainError("database/tx-lost", reason.message, { transactionId: id }));
    this.#connections.fenceLease(entry.lease, "target-invalidated");
    await this.#connections.destroy(entry.lease, "shutdown").catch(() => void 0);
    this.#cleanup(entry);
    this.#failureCount += 1;
  }
  #notActive(entry) {
    if (entry.state === "lost") return new DomainError("database/tx-lost", "The transaction was lost; start a new one.", { transactionId: entry.id });
    return new DomainError("database/tx-busy", "The transaction is settling or has been disposed.", { transactionId: entry.id, state: entry.state });
  }
  #require(id) {
    const entry = this.#entries.get(id);
    if (entry === void 0) throw new DomainError("database/not-found", `Transaction "${id}" was not found or has ended.`, { transactionId: id });
    return entry;
  }
  async commit(id) {
    return this.#settle(id, "commit");
  }
  async rollback(id) {
    return this.#settle(id, "rollback");
  }
  async #settle(id, action) {
    const entry = this.#require(id);
    if (entry.state !== "active") throw this.#notActive(entry);
    if (entry.busy) throw new DomainError("database/tx-busy", "The transaction is busy; wait for the current operation to finish.", { transactionId: id });
    entry.busy = true;
    entry.state = "settling";
    const timeout = this.#config().query.statementTimeoutMs;
    try {
      const signal = AbortSignal.timeout(timeout);
      if (action === "commit") {
        await entry.facet.commit(signal);
        if (await entry.facet.inTransaction()) throw new Error("The driver still reports a transaction after COMMIT.");
        entry.state = "disposed";
        await this.#connections.release(entry.lease, "released");
      } else {
        await entry.facet.rollback(signal);
        if (await entry.facet.inTransaction()) throw new Error("The driver still reports a transaction after ROLLBACK.");
        entry.state = "disposed";
        await this.#connections.release(entry.lease, "rolled-back");
      }
      const view = this.#view(entry);
      this.#cleanup(entry);
      return view;
    } catch (error) {
      const failure = error instanceof DomainError ? { code: error.code, message: error.message } : (() => {
        const classified = this.#connections.classifyError(entry.lease, error);
        return { code: "database/tx-lost", message: classified.message, kind: classified.kind, retryable: classified.retryable };
      })();
      entry.state = "lost";
      entry.error = failure;
      rejectWaiters(entry, new DomainError("database/tx-lost", failure.message, { transactionId: id }));
      try {
        await entry.facet.rollback(AbortSignal.timeout(Math.min(timeout, 2e3)));
      } catch (rollbackError) {
        this.#logger.warn?.(`db.tx.rollback-failed: ${errorMessage(rollbackError)}`);
      }
      await this.#connections.destroy(entry.lease, "shutdown").catch(() => void 0);
      this.#failureCount += 1;
      const view = this.#view(entry);
      this.#cleanup(entry);
      return view;
    } finally {
      entry.busy = false;
    }
  }
  #cleanup(entry) {
    entry.cleanup = Promise.resolve();
    this.#entries.delete(entry.id);
    const key = ownerKey(entry.owner);
    if (this.#byOwner.get(key) === entry.id) this.#byOwner.delete(key);
    for (const wake of [...entry.drainWaiters]) wake();
  }
  /** Wait until no busy operation is using this transaction (used by shutdown/invalidation). */
  async whenIdle(id) {
    const entry = this.#entries.get(id);
    if (entry === void 0 || !entry.busy) return;
    await new Promise((resolve2) => entry.drainWaiters.add(resolve2));
  }
  async invalidateConnection(connectionId) {
    const entries = [...this.#entries.values()].filter((entry) => entry.scope.connectionId === connectionId);
    await Promise.all(entries.map(async (entry) => {
      if (entry.state === "active" || entry.state === "settling") {
        entry.state = "lost";
        entry.error = { code: "database/tx-lost", message: "The connection changed while the transaction was open." };
        rejectWaiters(entry, new DomainError("database/tx-lost", entry.error.message));
        this.#connections.fenceLease(entry.lease, "target-invalidated");
        await this.#connections.destroy(entry.lease, "shutdown").catch(() => void 0);
        this.#failureCount += 1;
      }
      this.#cleanup(entry);
    }));
  }
  async sweep(now = this.#now()) {
    const idleMs = this.#config().transactions.idleMs;
    for (const entry of [...this.#entries.values()]) {
      if (entry.state === "active" && !entry.busy && now - entry.lastUsedAt >= idleMs) {
        await this.#settle(entry.id, "rollback").catch((error) => this.#logger.warn?.(`db.tx.idle-rollback-failed: ${errorMessage(error)}`));
      }
    }
  }
  async shutdown() {
    if (this.#closed) return;
    this.#closed = true;
    const entries = [...this.#entries.values()];
    await Promise.allSettled(entries.map(async (entry) => {
      rejectWaiters(entry, new DomainError("database/shutdown", "The database runtime is shutting down."));
      await this.#connections.destroy(entry.lease, "shutdown").catch(() => void 0);
      this.#cleanup(entry);
    }));
  }
  counters() {
    return { transactionFailures: this.#failureCount };
  }
};
function rejectWaiters(entry, error) {
  for (const waiter of entry.waiters.splice(0)) {
    if (waiter.done) continue;
    waiter.done = true;
    if (waiter.onAbort !== void 0 && waiter.signal !== void 0) waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.reject(error);
  }
}

// packages/data-center/src/host/runtime/execution-supervisor.ts
import { randomUUID as randomUUID5 } from "node:crypto";
var MB2 = 1024 * 1024;
var CancellationSignal = class extends Error {
};
function runFailureFromDomain(error) {
  const details = error.details;
  return {
    code: error.code,
    message: error.message,
    ...typeof details.kind === "string" ? { kind: details.kind } : {},
    ...typeof details.driverCode === "string" ? { driverCode: details.driverCode } : {},
    ...typeof details.sqlState === "string" ? { sqlState: details.sqlState } : {},
    ...typeof details.retryable === "boolean" ? { retryable: details.retryable } : {}
  };
}
function failureOf(error) {
  if (error instanceof DomainError) return runFailureFromDomain(error);
  return { code: "database/internal", message: errorMessage(error) };
}
function cancellationFailure(reason) {
  switch (reason) {
    case "timeout":
      return { state: "failed", failure: { code: "database/timeout", message: "The operation timed out." } };
    case "target-invalidated":
      return { state: "failed", failure: { code: "database/target-stale", message: "The target changed while this run was active." } };
    case "shutdown":
      return { state: "failed", failure: { code: "database/shutdown", message: "The database runtime was shut down." } };
    case "user":
    case "client-disconnected":
      return { state: "cancelled", failure: { code: "database/cancelled", message: "The run was cancelled." } };
  }
}
function isFatalDriverFailure(failure) {
  if (failure === void 0) return false;
  return failure.code === "database/timeout" || failure.code === "database/cancelled" || failure.code === "database/shutdown" || failure.kind === "disconnect" || failure.kind === "protocol" || failure.kind === "unknown" || failure.kind === "cancelled" || failure.kind === "timeout";
}
var ExecutionSupervisor = class {
  #connections;
  #store;
  #sources;
  #transactions;
  #config;
  #now;
  #logger;
  #runs = /* @__PURE__ */ new Map();
  #queue = [];
  #workers = /* @__PURE__ */ new Set();
  #activeWorkers = 0;
  #closed = false;
  #counters = { started: 0, completed: 0, failed: 0, cancelled: 0, queued: 0, forcedDestroyed: 0 };
  /** Application hooks (history/audit) attach here; failures never affect the terminal transition. */
  onTerminal;
  constructor(connections, store, sources, transactions, config, logger = {}, now = Date.now) {
    this.#connections = connections;
    this.#store = store;
    this.#sources = sources;
    this.#transactions = transactions;
    this.#config = config;
    this.#logger = logger;
    this.#now = now;
  }
  startRun(plan) {
    if (this.#closed) return Promise.reject(new DomainError("database/shutdown", "The database runtime is shutting down."));
    if (plan.statements.length === 0) return Promise.reject(new DomainError("database/bad-request", "A run needs at least one SQL statement."));
    const cfg = this.#config();
    if (this.#activeWorkers >= cfg.query.maxActiveRuns && this.#queue.length >= cfg.query.maxQueuedRuns) {
      return Promise.reject(new DomainError("database/busy", "Too many active and queued runs.", { active: this.#activeWorkers, queued: this.#queue.length }));
    }
    const now = this.#now();
    const id = `run_${randomUUID5()}`;
    let resolveTerminal;
    const terminalPromise = new Promise((resolve2) => {
      resolveTerminal = resolve2;
    });
    let resolveForceCancel;
    const forceCancel = new Promise((resolve2) => {
      resolveForceCancel = resolve2;
    });
    const run = {
      id,
      plan,
      definition: plan.definition,
      target: plan.definition.scope,
      generationId: generationIdFor(plan.definition),
      createdAt: now,
      state: "queued",
      events: [],
      nextSeq: 1,
      resultIds: [],
      statements: plan.statements.map((statement, index) => ({ index, sql: statement.sql, category: statement.category, risk: statement.risk, status: "pending" })),
      abort: new AbortController(),
      handedOff: false,
      forcedCancel: false,
      resolveForceCancel,
      forceCancel,
      notify: /* @__PURE__ */ new Set(),
      terminalPromise,
      resolveTerminal,
      currentIndex: -1,
      inQueue: false,
      launched: false,
      finishing: false
    };
    this.#runs.set(id, run);
    this.#emit(run, { type: "run/queued" });
    if (this.#activeWorkers < cfg.query.maxActiveRuns) {
      this.#launch(run);
    } else {
      run.inQueue = true;
      this.#queue.push(run);
      this.#counters.queued += 1;
      run.queueTimer = setTimeout(() => {
        void this.#queueTimedOut(run);
      }, cfg.query.queueWaitTimeoutMs);
    }
    return Promise.resolve({ runId: id, state: run.inQueue ? "queued" : "running" });
  }
  #launch(run) {
    run.inQueue = false;
    run.launched = true;
    if (run.queueTimer !== void 0) {
      clearTimeout(run.queueTimer);
      run.queueTimer = void 0;
    }
    this.#activeWorkers += 1;
    this.#counters.started += 1;
    const worker = this.#execute(run).catch((error) => {
      this.#logger.error?.(`db.run.worker-failed: ${errorMessage(error)}`);
      if (run.terminal === void 0) {
        this.#terminalize(run, "failed", run.handedOff ? "held-for-result-feed" : "destroyed", { code: "database/internal", message: errorMessage(error) });
      }
    }).finally(() => {
      this.#workers.delete(worker);
    });
    this.#workers.add(worker);
  }
  #pumpQueue() {
    if (this.#closed) return;
    const cfg = this.#config();
    while (this.#activeWorkers < cfg.query.maxActiveRuns && this.#queue.length > 0) {
      const next = this.#queue.shift();
      if (next.terminal !== void 0) continue;
      if (next.state !== "queued") continue;
      this.#launch(next);
    }
  }
  #queueTimedOut(run) {
    if (run.state !== "queued" || run.terminal !== void 0) return;
    const index = this.#queue.indexOf(run);
    if (index >= 0) this.#queue.splice(index, 1);
    run.state = "queued";
    this.#terminalize(run, "failed", "released", { code: "database/busy", message: "Timed out waiting for a run slot." });
  }
  async #execute(run) {
    let terminalState = "completed";
    let failure;
    let disposition = "released";
    try {
      run.state = "running";
      run.startedAt = this.#now();
      this.#emit(run, { type: "run/started", generationId: run.generationId });
      run.runTimer = setTimeout(() => {
        void this.#requestCancel(run, "timeout");
      }, run.plan.options.runTimeoutMs);
      if (run.plan.transactionId !== void 0) {
        const permit = await this.#transactions.checkout(run.plan.transactionId, run.abort.signal);
        run.txPermit = permit;
        run.lease = permit.lease;
      } else {
        const lease = await this.#connections.acquire(
          run.definition,
          run.plan.owner.kind === "task" ? "task-run" : "ephemeral-run",
          run.plan.owner,
          run.abort.signal
        );
        run.lease = lease;
      }
      if (run.cancelReason !== void 0) throw new CancellationSignal();
      for (let index = 0; index < run.plan.statements.length; index += 1) {
        if (run.cancelReason !== void 0) throw new CancellationSignal();
        const planned = run.plan.statements[index];
        const summary = run.statements[index];
        const lease = run.lease;
        if (lease === void 0) throw new DomainError("database/internal", "The run lost its session lease.");
        run.currentIndex = index;
        summary.status = "running";
        const started = this.#now();
        this.#emit(run, { type: "statement/started", index });
        run.statementTimer = setTimeout(() => {
          void this.#requestCancel(run, "timeout");
        }, run.plan.options.statementTimeoutMs);
        const isLast = index === run.plan.statements.length - 1;
        const continuable = isLast && run.plan.transactionId === void 0 && run.plan.definition.manifest.features["result.continue"]?.available === true;
        let outcome;
        try {
          outcome = await Promise.race([
            this.#connections.execute(lease, {
              sql: planned.sql,
              ...planned.params === void 0 ? {} : { params: planned.params },
              maxRows: Math.min(run.plan.options.maxRows, run.plan.options.fetchSize),
              fetchSize: run.plan.options.fetchSize,
              offset: 0,
              continuable,
              signal: run.abort.signal
            }),
            run.forceCancel.then(() => {
              throw new CancellationSignal();
            })
          ]);
        } finally {
          if (run.statementTimer !== void 0) {
            clearTimeout(run.statementTimer);
            run.statementTimer = void 0;
          }
        }
        if (run.cancelReason !== void 0) {
          if (outcome.continuation) await this.#connections.continuationFacet(lease)?.close().catch(() => void 0);
          throw new CancellationSignal();
        }
        summary.status = "completed";
        summary.durationMs = this.#now() - started;
        if (outcome.affectedRows !== void 0) summary.affectedRows = outcome.affectedRows;
        summary.rowCount = outcome.rows.length;
        if (outcome.columns.length > 0) {
          const result = this.#store.create({
            runId: run.id,
            statementIndex: index,
            columns: outcome.columns,
            scope: run.target,
            generationId: run.generationId,
            ...outcome.affectedRows === void 0 ? {} : { affectedRows: outcome.affectedRows },
            maxRows: run.plan.options.maxRows,
            maxBytes: run.plan.options.maxBytes,
            ttlMs: this.#config().results.ttlMs,
            totalLimitBytes: Math.max(32 * MB2, run.plan.options.maxBytes * 4),
            now: this.#now()
          });
          const resultId = result.resultId;
          summary.resultId = resultId;
          run.resultIds.push(resultId);
          this.#emit(run, { type: "result/created", index, resultId });
          this.#store.append(resultId, outcome.rows);
          let hasMore = outcome.hasMore;
          let handedOff = false;
          const continuation = outcome.continuation ? this.#connections.continuationFacet(lease) : void 0;
          if (hasMore) {
            const feature = run.plan.definition.manifest.features["result.continue"];
            const limitMode = feature?.limits !== null && typeof feature?.limits === "object" ? feature.limits.mode : void 0;
            const mode = limitMode === "offset" ? "offset" : "cursor";
            if (continuable && continuation !== void 0 && feature?.available === true && this.#store.hasRowRoom(resultId)) {
              try {
                this.#sources.attach(resultId, lease, continuation, mode);
                run.lease = void 0;
                run.handedOff = true;
                handedOff = true;
              } catch (error) {
                run.lease = lease;
                throw error;
              }
            } else {
              const reason = !this.#store.hasRowRoom(resultId) ? this.#store.limitReason(resultId) ?? "row-limit" : "statement-limit";
              this.#store.addTruncated(resultId, reason);
              hasMore = false;
            }
          }
          if (!handedOff) {
            if (continuation !== void 0) {
              try {
                await continuation.close();
              } catch (error) {
                this.#logger.warn?.(`db.result.cursor-close-failed: ${errorMessage(error)}`);
              }
            }
            this.#store.setSource(resultId, { hasMore: false, sourceClosed: true, sourceState: "closed", activeFetch: false });
          }
          const completedInfo = this.#store.info(resultId);
          const truncated = [...completedInfo.truncated];
          this.#emit(run, {
            type: "statement/completed",
            index,
            status: "completed",
            rowCount: outcome.rows.length,
            hasMore: this.#store.info(resultId).hasMore,
            ...outcome.affectedRows === void 0 ? {} : { affectedRows: outcome.affectedRows },
            truncated
          });
        } else {
          this.#emit(run, {
            type: "statement/completed",
            index,
            status: "completed",
            rowCount: 0,
            hasMore: false,
            truncated: [],
            ...outcome.affectedRows === void 0 ? {} : { affectedRows: outcome.affectedRows }
          });
        }
        if (run.plan.transactionId !== void 0) this.#transactions.noteStatement(run.plan.transactionId, 1);
      }
    } catch (error) {
      if (run.cancelReason !== void 0) {
        const cancel = cancellationFailure(run.cancelReason);
        terminalState = cancel.state;
        failure = cancel.failure;
      } else {
        terminalState = "failed";
        failure = failureOf(error);
      }
      this.#markCurrentFailed(run, failure);
      if (run.plan.transactionId !== void 0 && isFatalDriverFailure(failure)) {
        await this.#transactions.lose(run.plan.transactionId, failure).catch((loseError) => {
          this.#logger.warn?.(`db.tx.lose-failed: ${errorMessage(loseError)}`);
        });
      }
    }
    try {
      run.finishing = true;
      if (run.runTimer !== void 0) clearTimeout(run.runTimer);
      if (run.statementTimer !== void 0) clearTimeout(run.statementTimer);
      if (run.cancelGraceTimer !== void 0) clearTimeout(run.cancelGraceTimer);
      for (const summary of run.statements) {
        if (summary.status === "pending") summary.status = "skipped";
        if (summary.status === "running") {
          summary.status = "failed";
          summary.error = failure;
        }
      }
      if (run.txPermit !== void 0) {
        run.txPermit.finish();
        run.txPermit = void 0;
        run.lease = void 0;
      } else if (run.lease !== void 0) {
        const lease = run.lease;
        run.lease = void 0;
        disposition = run.forcedCancel || run.plan.transactionId !== void 0 && isFatalDriverFailure(failure) || terminalState === "failed" && isFatalDriverFailure(failure) ? "destroyed" : "released";
        await this.#connections.release(lease, disposition);
      }
      if (run.handedOff) disposition = "held-for-result-feed";
      this.#terminalize(run, terminalState, disposition, failure);
    } catch (error) {
      this.#logger.error?.(`db.run.finish-failed: ${errorMessage(error)}`);
      if (run.terminal === void 0) this.#terminalize(run, "failed", "destroyed", { code: "database/internal", message: errorMessage(error) });
    }
  }
  #markCurrentFailed(run, failure) {
    const current = run.statements[run.currentIndex];
    if (current === void 0 || current.status !== "running") return;
    current.status = "failed";
    current.error = failure;
    this.#emit(run, { type: "statement/failed", index: current.index, error: failure });
  }
  #emit(run, event) {
    const full = { ...event, seq: run.nextSeq++, runId: run.id, at: this.#now() };
    run.events.push(full);
    this.#trimEvents(run);
    for (const wake of [...run.notify]) wake();
  }
  #trimEvents(run) {
    const cfg = this.#config();
    while (run.events.length > cfg.query.eventLogEntries && run.events.length > 1) run.events.shift();
    const ttl = run.terminal === void 0 ? cfg.query.eventLogTtlMs : Math.max(cfg.query.eventLogTtlMs, cfg.results.ttlMs);
    const cutoff = this.#now() - ttl;
    while (run.events.length > 1 && run.events[0].at < cutoff && run.events[0] !== run.terminal) run.events.shift();
  }
  #terminalize(run, state, leaseDisposition, failure) {
    if (run.terminal !== void 0) return;
    run.state = state;
    run.finishedAt = this.#now();
    const terminal = {
      seq: run.nextSeq++,
      runId: run.id,
      at: this.#now(),
      type: "run/terminal",
      state,
      leaseDisposition,
      resultIds: [...run.resultIds],
      statements: run.statements.map((summary) => ({ ...summary, sql: summary.sql })),
      ...failure === void 0 ? {} : { error: failure }
    };
    run.terminal = terminal;
    run.events.push(terminal);
    this.#trimEvents(run);
    if (run.queueTimer !== void 0) {
      clearTimeout(run.queueTimer);
      run.queueTimer = void 0;
    }
    for (const wake of [...run.notify]) wake();
    if (state === "completed") this.#counters.completed += 1;
    else if (state === "cancelled") this.#counters.cancelled += 1;
    else this.#counters.failed += 1;
    if (run.launched) this.#activeWorkers = Math.max(0, this.#activeWorkers - 1);
    const snapshot = this.#snapshot(run);
    run.resolveTerminal(snapshot);
    try {
      void Promise.resolve(this.onTerminal?.(snapshot)).catch((error) => this.#logger.warn?.(`db.run.terminal-hook-failed: ${errorMessage(error)}`));
    } catch (error) {
      this.#logger.warn?.(`db.run.terminal-hook-failed: ${errorMessage(error)}`);
    }
    this.#pumpQueue();
  }
  #snapshot(run) {
    return {
      runId: run.id,
      state: run.state,
      target: run.target,
      generationId: run.generationId,
      createdAt: run.createdAt,
      ...run.startedAt === void 0 ? {} : { startedAt: run.startedAt },
      ...run.finishedAt === void 0 ? {} : { finishedAt: run.finishedAt },
      resultIds: [...run.resultIds],
      statements: run.statements.map((summary) => ({ ...summary, sql: summary.sql })),
      ...run.terminal === void 0 ? {} : { terminal: run.terminal },
      ...run.plan.transactionId === void 0 ? {} : { transactionId: run.plan.transactionId },
      owner: run.plan.owner,
      ...run.plan.approvalDigest === void 0 ? {} : { approvalDigest: run.plan.approvalDigest }
    };
  }
  #minSeq(run) {
    return run.events[0]?.seq ?? run.nextSeq;
  }
  status(runId, afterSeq = 0) {
    const run = this.#runs.get(runId);
    if (run === void 0) throw new DomainError("database/run-not-found", `Run "${runId}" was not found.`, { runId });
    const minSeq = this.#minSeq(run);
    const resync = afterSeq < minSeq - 1;
    return {
      run: this.#snapshot(run),
      events: run.events.filter((event) => event.seq > afterSeq),
      minSeq,
      nextSeq: run.nextSeq,
      resyncRequired: resync
    };
  }
  async *watch(runId, afterSeq, signal) {
    let cursor = afterSeq;
    let terminalSeen = false;
    const run = this.#runs.get(runId);
    if (run === void 0) throw new DomainError("database/run-not-found", `Run "${runId}" was not found.`, { runId });
    try {
      while (!terminalSeen) {
        if (signal.aborted) return;
        const status = this.status(runId, cursor);
        if (status.resyncRequired) {
          throw new DomainError("database/events-resync-required", "Some run events were evicted; reconcile with runStatus.", { runId, minSeq: status.minSeq });
        }
        for (const event of status.events) {
          cursor = event.seq;
          yield event;
          if (event.type === "run/terminal") {
            terminalSeen = true;
            break;
          }
          if (signal.aborted) return;
        }
        if (terminalSeen) return;
        if (status.run.terminal !== void 0) return;
        await new Promise((resolve2) => {
          const wake = () => {
            run.notify.delete(wake);
            signal.removeEventListener("abort", wake);
            resolve2();
          };
          run.notify.add(wake);
          signal.addEventListener("abort", wake, { once: true });
        });
      }
    } finally {
      if (!terminalSeen && run.plan.options.cancelOnDetach) {
        void this.cancel(runId, "client-disconnected");
      }
    }
  }
  cancel(runId, reason = "user") {
    const run = this.#runs.get(runId);
    if (run === void 0) throw new DomainError("database/run-not-found", `Run "${runId}" was not found.`, { runId });
    if (run.terminal !== void 0) return { accepted: false, state: run.state };
    if (run.inQueue && run.state === "queued") {
      const index = this.#queue.indexOf(run);
      if (index >= 0) this.#queue.splice(index, 1);
      const cancel = cancellationFailure(reason);
      this.#terminalize(run, cancel.state, "released", cancel.failure);
      return { accepted: true, state: run.state };
    }
    void this.#requestCancel(run, reason);
    return { accepted: true, state: run.state };
  }
  /** Fence every run of a target before ConnectionManager drains its generations. */
  async cancelRunsForConnection(connectionId, reason = "target-invalidated") {
    for (const run of [...this.#runs.values()]) {
      if (run.terminal !== void 0 || run.target.connectionId !== connectionId) continue;
      if (run.inQueue && run.state === "queued") this.cancel(run.id, reason);
      else await this.#requestCancel(run, reason);
    }
  }
  async #requestCancel(run, reason) {
    if (run.terminal !== void 0) return;
    if (run.finishing) return;
    if (run.cancelReason === void 0) {
      run.cancelReason = reason;
      run.state = "stopping";
      this.#emit(run, { type: "run/stopping", reason });
      run.abort.abort();
      if (run.plan.transactionId !== void 0) {
        void this.#transactions.lose(run.plan.transactionId, cancellationFailure(reason).failure).catch(() => void 0);
      } else if (run.lease !== void 0) {
        this.#connections.fenceLease(run.lease, reason);
      }
      const grace = Math.max(1, run.plan.options.cancelGraceMs);
      run.cancelGraceTimer = setTimeout(() => {
        void this.#forceCancel(run);
      }, grace);
    }
  }
  async #forceCancel(run) {
    if (run.terminal !== void 0) return;
    run.forcedCancel = true;
    this.#counters.forcedDestroyed += 1;
    const lease = run.lease;
    if (lease !== void 0) {
      try {
        await this.#connections.destroy(lease, "shutdown");
      } catch (error) {
        this.#logger.warn?.(`db.run.force-cancel-failed: ${errorMessage(error)}`);
      }
    }
    run.resolveForceCancel();
  }
  /** Wait for a run's terminal snapshot (bounded by its own cancels/timeouts). */
  waitForTerminal(runId) {
    const run = this.#runs.get(runId);
    if (run === void 0) return Promise.reject(new DomainError("database/run-not-found", `Run "${runId}" was not found.`, { runId }));
    return run.terminalPromise;
  }
  activeCount() {
    return this.#activeWorkers;
  }
  queuedCount() {
    return this.#queue.length;
  }
  counters() {
    return { ...this.#counters };
  }
  async sweep(now = this.#now()) {
    const cfg = this.#config();
    for (const run of [...this.#runs.values()]) {
      this.#trimEvents(run);
      if (run.terminal !== void 0) {
        const retention = Math.max(cfg.query.eventLogTtlMs, cfg.results.ttlMs);
        if (now - (run.finishedAt ?? now) > retention && this.#store.listRun(run.id).length === 0) this.#runs.delete(run.id);
      }
    }
  }
  async shutdown() {
    if (this.#closed) return;
    this.#closed = true;
    for (const queued of [...this.#queue]) {
      if (queued.terminal === void 0) {
        const failure = { code: "database/shutdown", message: "The database runtime was shut down." };
        this.#markCurrentFailed(queued, failure);
        this.#terminalize(queued, "failed", "released", failure);
      }
    }
    this.#queue.length = 0;
    const active = [...this.#runs.values()].filter((run) => run.terminal === void 0);
    await Promise.all(active.map((run) => this.#requestCancel(run, "shutdown")));
    await withDeadline(Promise.allSettled(active.map((run) => run.terminalPromise)), this.#config().query.cancelGraceMs + 1500);
    await Promise.allSettled([...this.#workers]);
    for (const run of this.#runs.values()) {
      if (run.queueTimer !== void 0) clearTimeout(run.queueTimer);
      if (run.runTimer !== void 0) clearTimeout(run.runTimer);
      if (run.statementTimer !== void 0) clearTimeout(run.statementTimer);
      if (run.cancelGraceTimer !== void 0) clearTimeout(run.cancelGraceTimer);
    }
  }
};

// packages/data-center/src/host/runtime/task-center.ts
import { randomUUID as randomUUID6 } from "node:crypto";
import { existsSync, mkdirSync, promises as fs } from "node:fs";
import { join, resolve } from "node:path";
var MB3 = 1024 * 1024;
var FETCH = 5e3;
var CHUNK = 64 * 1024;
function taskFailure(error) {
  if (error instanceof DomainError) return { code: error.code, message: error.message };
  return { code: "database/internal", message: errorMessage(error) };
}
var TaskCenter = class {
  #repo;
  #connections;
  #config;
  #artifactDir;
  #now;
  #logger;
  #tasks = /* @__PURE__ */ new Map();
  #queue = [];
  #artifacts = /* @__PURE__ */ new Map();
  #workers = /* @__PURE__ */ new Set();
  #active = 0;
  #closed = false;
  #counters = { created: 0, succeeded: 0, failed: 0, cancelled: 0, interrupted: 0, queueTimeouts: 0, artifactsDeleted: 0 };
  /** Application hook (audit) invoked after a terminal state is persisted. */
  onTerminal;
  constructor(repo, connections, config, artifactDir, logger = {}, now = Date.now) {
    this.#repo = repo;
    this.#connections = connections;
    this.#config = config;
    this.#artifactDir = resolve(artifactDir);
    this.#logger = logger;
    this.#now = now;
    mkdirSync(this.#artifactDir, { recursive: true });
  }
  async restore() {
    const cfg = this.#config();
    const now = this.#now();
    for (const record of this.#repo.list()) {
      const { schemaVersion: _version, ...view } = record;
      let active = view.state === "queued" || view.state === "running" || view.state === "stopping";
      let next = { ...view, artifacts: [] };
      for (const artifact of view.artifacts) {
        const path = this.#pathFor(artifact.id);
        if (artifact.expiresAt <= now || !existsSync(path)) {
          await fs.rm(path, { force: true }).catch(() => void 0);
          continue;
        }
        next = { ...next, artifacts: [...next.artifacts, artifact] };
        this.#artifacts.set(artifact.id, { taskId: view.id, artifact, path });
      }
      if (active) {
        next = { ...next, state: "interrupted", message: "Interrupted by a host restart; no SQL was resumed.", finishedAt: now };
        this.#counters.interrupted += 1;
      }
      const entry = this.#newEntry(next);
      this.#tasks.set(next.id, entry);
      if (active) await this.#persist(entry);
    }
    await this.#cleanupExpiredArtifacts(now, cfg);
  }
  #newEntry(view) {
    let resolveForceCancel;
    const forceCancel = new Promise((resolve2) => {
      resolveForceCancel = resolve2;
    });
    return {
      view,
      events: [],
      nextSeq: 1,
      notify: /* @__PURE__ */ new Set(),
      abort: new AbortController(),
      forceCancel,
      resolveForceCancel,
      inQueue: false,
      launched: false,
      forced: false,
      persist: Promise.resolve(),
      logBytes: 0
    };
  }
  #pathFor(artifactId) {
    return join(this.#artifactDir, `${artifactId}.artifact`);
  }
  #require(taskId) {
    const entry = this.#tasks.get(taskId);
    if (entry === void 0) throw new DomainError("database/task-not-found", `Task "${taskId}" was not found.`, { taskId });
    return entry;
  }
  get(taskId) {
    const entry = this.#require(taskId);
    return { task: entry.view, events: [...entry.events], minSeq: entry.events[0]?.seq ?? entry.nextSeq, nextSeq: entry.nextSeq, resyncRequired: false };
  }
  list() {
    return { tasks: [...this.#tasks.values()].map((entry) => entry.view).sort((a, b) => b.createdAt - a.createdAt) };
  }
  artifacts(taskId) {
    return this.#require(taskId).view.artifacts;
  }
  activeCount() {
    return this.#active;
  }
  queuedCount() {
    return this.#queue.length;
  }
  counters() {
    return { ...this.#counters };
  }
  async startExport(plan) {
    if (this.#closed) throw new DomainError("database/shutdown", "The task center is shutting down.");
    const cfg = this.#config();
    if (this.#active >= cfg.tasks.maxConcurrent && this.#queue.length >= cfg.tasks.queueMax) {
      throw new DomainError("database/busy", "Too many active and queued export tasks.");
    }
    const now = this.#now();
    const id = `task_${randomUUID6()}`;
    const view = {
      id,
      kind: "export",
      title: plan.title ?? `Export ${plan.format.toUpperCase()}`,
      owner: plan.owner,
      scope: plan.definition.scope,
      generationId: generationIdFor(plan.definition),
      createdAt: now,
      state: "queued",
      progress: 0,
      message: "Queued",
      counters: {},
      artifacts: []
    };
    const entry = this.#newEntry(view);
    this.#tasks.set(id, entry);
    this.#plans.set(id, plan);
    this.#counters.created += 1;
    this.#emit(entry, { type: "task/state", state: "queued", message: "Queued", progress: 0 });
    await this.#persist(entry);
    if (this.#active < cfg.tasks.maxConcurrent) this.#launch(entry, plan);
    else {
      entry.inQueue = true;
      this.#queue.push(entry);
      const timer = setTimeout(() => {
        if (entry.view.state !== "queued" || entry.view.id === void 0) return;
        const index = this.#queue.indexOf(entry);
        if (index >= 0) this.#queue.splice(index, 1);
        this.#counters.queueTimeouts += 1;
        void this.#complete(entry, "failed", { code: "database/busy", message: "Timed out waiting for an export task slot." });
      }, cfg.tasks.queueWaitTimeoutMs);
      entry.queueTimer = timer;
    }
    return entry.view;
  }
  #launch(entry, plan) {
    entry.inQueue = false;
    entry.launched = true;
    if (entry.queueTimer !== void 0) {
      clearTimeout(entry.queueTimer);
      entry.queueTimer = void 0;
    }
    this.#active += 1;
    const worker = this.#run(entry, plan).catch((error) => {
      this.#logger.error?.(`db.task.worker-failed: ${errorMessage(error)}`);
      if (!isTerminal(entry.view.state)) void this.#complete(entry, "failed", { code: "database/internal", message: errorMessage(error) });
    }).finally(() => {
      this.#workers.delete(worker);
    });
    this.#workers.add(worker);
    entry.finishPromise = worker;
  }
  #pump() {
    const cfg = this.#config();
    while (!this.#closed && this.#active < cfg.tasks.maxConcurrent && this.#queue.length > 0) {
      const next = this.#queue.shift();
      if (isTerminal(next.view.state)) continue;
      const plan = this.#plans.get(next.view.id);
      if (plan !== void 0) this.#launch(next, plan);
    }
  }
  #plans = /* @__PURE__ */ new Map();
  async #run(entry, plan) {
    let finalState = "succeeded";
    let failure;
    let lease;
    let file;
    let tempPath;
    let finalPath;
    const artifactId = `art_${randomUUID6()}`;
    const safeName = sanitizeFilename(plan.filename ?? `export-${entry.view.id}.${plan.format === "csv" ? "csv" : "jsonl"}`);
    try {
      this.#update(entry, { state: "running", startedAt: this.#now(), message: "Running", progress: 0 });
      this.#emit(entry, { type: "task/state", state: "running", message: "Running", progress: 0 });
      await this.#persist(entry);
      lease = await this.#connections.acquire(plan.definition, "task-run", plan.owner, entry.abort.signal);
      entry.lease = lease;
      if (entry.abort.signal.aborted) throw new TaskCancelled();
      const initial = await this.#race(entry, this.#connections.execute(lease, {
        sql: plan.sql,
        maxRows: FETCH,
        fetchSize: FETCH,
        offset: 0,
        continuable: true,
        signal: entry.abort.signal
      }));
      if (initial.columns.length === 0) throw new DomainError("database/bad-request", "An export needs a statement that returns rows.");
      const columns = initial.columns;
      const names = columns.map((column) => column.name);
      const maxRows = plan.maxRows ?? Number.MAX_SAFE_INTEGER;
      let rowsWritten = 0;
      let bytes = 0;
      tempPath = `${this.#pathFor(artifactId)}.tmp`;
      finalPath = this.#pathFor(artifactId);
      file = await fs.open(tempPath, "w");
      const write = async (text) => {
        const buffer = typeof text === "string" ? Buffer.from(text, "utf8") : text;
        bytes += buffer.length;
        if (bytes > this.#config().tasks.artifactMaxMb * MB3) throw new DomainError("database/artifact-quota", "The export exceeded the per-artifact size limit.");
        await file.write(buffer);
      };
      const writeRows = async (rows) => {
        for (const row of rows) {
          if (rowsWritten >= maxRows) return;
          if (plan.format === "csv") {
            await write(`${row.map((cell, index) => csvCell(clipboardValue(cell), names[index] ?? "", columns[index]?.logicalType)).join(",")}
`);
          } else {
            const object = {};
            row.forEach((cell, index) => {
              object[names[index] ?? `column_${index + 1}`] = cell;
            });
            await write(`${JSON.stringify(object)}
`);
          }
          rowsWritten += 1;
        }
      };
      if (plan.format === "csv") await write(`${names.map((name2) => csvCell(name2)).join(",")}
`);
      const appendRows = async (rows) => {
        const remaining = maxRows - rowsWritten;
        await writeRows(rows.slice(0, Math.max(0, remaining)));
        this.#update(entry, { progress: 0.5, counters: { rows: rowsWritten, bytes }, message: `Exporting ${rowsWritten} rows` });
        await this.#persist(entry);
      };
      await appendRows(initial.rows);
      let hasMore = initial.hasMore && rowsWritten < maxRows;
      const facet = this.#connections.continuationFacet(lease);
      while (hasMore) {
        if (entry.abort.signal.aborted) throw new TaskCancelled();
        if (facet === void 0) throw new DomainError("database/unsupported", "The driver did not provide a continuation source for export.");
        const chunk = await this.#race(entry, facet.fetch({ maxRows: FETCH, fetchSize: FETCH, signal: entry.abort.signal }));
        await appendRows(chunk.rows);
        hasMore = chunk.hasMore && rowsWritten < maxRows;
      }
      if (facet !== void 0) await facet.close().catch(() => void 0);
      if (entry.abort.signal.aborted) throw new TaskCancelled();
      await file.close();
      file = void 0;
      if (bytes > this.#config().tasks.artifactMaxMb * MB3) throw new DomainError("database/artifact-quota", "The export exceeded the per-artifact size limit.");
      const maxTotal = this.#config().tasks.artifactTotalMb * MB3;
      if (this.#artifactBytes() + bytes > maxTotal) throw new DomainError("database/artifact-quota", "The artifact storage quota is full.");
      await fs.rename(tempPath, finalPath);
      tempPath = void 0;
      const now = this.#now();
      const artifact = {
        id: artifactId,
        taskId: entry.view.id,
        kind: "export",
        filename: safeName,
        mime: plan.format === "csv" ? "text/csv;charset=utf-8" : "application/x-ndjson;charset=utf-8",
        bytes,
        createdAt: now,
        expiresAt: now + this.#config().tasks.artifactTtlMs,
        state: "ready"
      };
      this.#artifacts.set(artifact.id, { taskId: entry.view.id, artifact, path: finalPath });
      finalPath = void 0;
      this.#update(entry, { artifacts: [artifact], counters: { rows: rowsWritten, bytes }, progress: 1 });
      this.#emit(entry, { type: "task/artifact", artifact });
      finalState = "succeeded";
      this.#update(entry, { message: `Exported ${rowsWritten} rows` });
    } catch (error) {
      if (file !== void 0) {
        await file.close().catch(() => void 0);
        file = void 0;
      }
      const cancelled = error instanceof TaskCancelled || entry.view.state === "stopping" || entry.abort.signal.aborted;
      finalState = cancelled ? "cancelled" : "failed";
      failure = cancelled ? void 0 : taskFailure(error instanceof DomainError || lease === void 0 ? error : driverFailure(this.#connections.classifyError(lease, error)));
      if (tempPath !== void 0) await fs.rm(tempPath, { force: true }).catch(() => void 0);
      if (finalPath !== void 0) await fs.rm(finalPath, { force: true }).catch(() => void 0);
    }
    try {
      if (entry.cancelGraceTimer !== void 0) clearTimeout(entry.cancelGraceTimer);
      if (lease !== void 0) {
        entry.lease = void 0;
        if (finalState === "succeeded") await this.#connections.release(lease, "released");
        else await this.#connections.destroy(lease, "shutdown").catch(() => void 0);
      }
      if (finalState === "succeeded") this.#counters.succeeded += 1;
      else if (finalState === "cancelled") this.#counters.cancelled += 1;
      else this.#counters.failed += 1;
      if (entry.launched) this.#active = Math.max(0, this.#active - 1);
      await this.#complete(entry, finalState, failure);
    } catch (error) {
      this.#logger.error?.(`db.task.finish-failed: ${errorMessage(error)}`);
    }
  }
  #artifactBytes() {
    let total = 0;
    for (const { artifact } of this.#artifacts.values()) total += artifact.bytes;
    return total;
  }
  async #race(entry, operation) {
    return Promise.race([operation, entry.forceCancel.then(() => {
      throw new TaskCancelled();
    })]);
  }
  async #complete(entry, state, failure) {
    if (isTerminal(entry.view.state)) return;
    const artifacts = state === "succeeded" ? entry.view.artifacts : [];
    this.#update(entry, { state, finishedAt: this.#now(), ...failure === void 0 ? {} : { error: failure }, artifacts, message: state === "succeeded" ? entry.view.message : failure?.message ?? entry.view.message });
    this.#emit(entry, { type: "task/terminal", state: state === "succeeded" ? "succeeded" : state, ...failure === void 0 ? {} : { error: failure }, artifacts });
    await this.#persist(entry);
    this.#plans.delete(entry.view.id);
    try {
      await Promise.resolve(this.onTerminal?.(entry.view)).catch(() => void 0);
    } catch {
    }
    if (entry.launched) this.#pump();
  }
  #update(entry, patch) {
    entry.view = { ...entry.view, ...patch };
  }
  #emit(entry, event) {
    const full = { ...event, seq: entry.nextSeq++, taskId: entry.view.id, at: this.#now() };
    entry.events.push(full);
    while (entry.events.length > 2048) entry.events.shift();
    const cfg = this.#config();
    while (entry.events.length > 1 && entry.events[0].at < this.#now() - Math.max(cfg.query.eventLogTtlMs, cfg.tasks.artifactTtlMs)) entry.events.shift();
    for (const wake of [...entry.notify]) wake();
  }
  #persist(entry) {
    const snapshot = { schemaVersion: 1, ...entry.view };
    entry.persist = entry.persist.catch(() => void 0).then(() => this.#repo.put(snapshot));
    return entry.persist;
  }
  async *watch(taskId, afterSeq, signal) {
    const entry = this.#require(taskId);
    let cursor = afterSeq;
    let terminalSeen = false;
    while (!terminalSeen) {
      if (signal.aborted) return;
      if (cursor < (entry.events[0]?.seq ?? entry.nextSeq) - 1) {
        throw new DomainError("database/events-resync-required", "Some task events were evicted; read the task snapshot again.", { taskId, minSeq: entry.events[0]?.seq ?? entry.nextSeq });
      }
      for (const event of entry.events.filter((candidate) => candidate.seq > cursor)) {
        cursor = event.seq;
        yield event;
        if (event.type === "task/terminal") {
          terminalSeen = true;
          break;
        }
      }
      if (terminalSeen) return;
      if (isTerminal(entry.view.state)) return;
      await new Promise((resolve2) => {
        const wake = () => {
          entry.notify.delete(wake);
          signal.removeEventListener("abort", wake);
          resolve2();
        };
        entry.notify.add(wake);
        signal.addEventListener("abort", wake, { once: true });
      });
    }
  }
  async cancel(taskId) {
    const entry = this.#require(taskId);
    if (isTerminal(entry.view.state)) return entry.view;
    if (entry.inQueue && entry.view.state === "queued") {
      const index = this.#queue.indexOf(entry);
      if (index >= 0) this.#queue.splice(index, 1);
      await this.#complete(entry, "cancelled");
      return entry.view;
    }
    if (entry.view.state === "running" && !entry.abort.signal.aborted) {
      this.#update(entry, { state: "stopping", message: "Stopping" });
      this.#emit(entry, { type: "task/state", state: "stopping", message: "Stopping", progress: entry.view.progress });
      entry.abort.abort();
      if (entry.lease !== void 0) this.#connections.fenceLease(entry.lease, "user");
      entry.cancelGraceTimer = setTimeout(() => {
        if (isTerminal(entry.view.state)) return;
        entry.forced = true;
        if (entry.lease !== void 0) void this.#connections.destroy(entry.lease, "shutdown").catch(() => void 0);
        entry.resolveForceCancel();
      }, Math.max(1, this.#config().query.cancelGraceMs));
      await this.#persist(entry);
    }
    return entry.view;
  }
  /** Tasks whose target generation is being invalidated are cancelled before their leases drain. */
  async cancelForConnection(connectionId) {
    const affected = [...this.#tasks.values()].filter((entry) => !isTerminal(entry.view.state) && entry.view.scope.connectionId === connectionId);
    await Promise.all(affected.map((entry) => this.cancel(entry.view.id).catch(() => void 0)));
  }
  async deleteArtifact(artifactId) {
    const hit = this.#artifacts.get(artifactId);
    if (hit === void 0) throw new DomainError("database/artifact-not-found", `Artifact "${artifactId}" was not found or has expired.`, { artifactId });
    const entry = this.#tasks.get(hit.taskId);
    if (entry !== void 0) {
      this.#update(entry, { artifacts: entry.view.artifacts.filter((artifact) => artifact.id !== artifactId) });
      await this.#persist(entry);
    }
    this.#artifacts.delete(artifactId);
    await fs.rm(hit.path, { force: true }).catch(() => void 0);
    this.#counters.artifactsDeleted += 1;
  }
  async *downloadArtifact(request, signal) {
    const hit = this.#artifacts.get(request.artifactId);
    if (hit === void 0) throw new DomainError("database/artifact-not-found", `Artifact "${request.artifactId}" was not found.`, { artifactId: request.artifactId });
    if (hit.artifact.expiresAt <= this.#now()) {
      await this.#removeExpiredArtifact(hit.artifact.id, hit.path);
      throw new DomainError("database/artifact-expired", "The artifact has expired.", { artifactId: request.artifactId });
    }
    const size = hit.artifact.bytes;
    let offset = Math.max(0, Math.min(request.offset ?? 0, size));
    const handle = await fs.open(hit.path, "r");
    try {
      while (offset < size) {
        if (signal.aborted) return;
        const length = Math.min(CHUNK, size - offset);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
        yield { artifact: hit.artifact, offset: offset - bytesRead, nextOffset: offset, done: offset >= size, base64: buffer.subarray(0, bytesRead).toString("base64") };
      }
      if (size === 0) yield { artifact: hit.artifact, offset: 0, nextOffset: 0, done: true, base64: "" };
    } finally {
      await handle.close();
    }
  }
  async #removeExpiredArtifact(artifactId, path) {
    if (!this.#artifacts.delete(artifactId)) return;
    await fs.rm(path, { force: true }).catch(() => void 0);
    for (const entry of this.#tasks.values()) {
      if (entry.view.artifacts.some((artifact) => artifact.id === artifactId)) {
        this.#update(entry, { artifacts: entry.view.artifacts.filter((artifact) => artifact.id !== artifactId) });
        await this.#persist(entry);
      }
    }
    this.#counters.artifactsDeleted += 1;
  }
  async #cleanupExpiredArtifacts(now, _cfg) {
    for (const [id, hit] of [...this.#artifacts]) {
      if (hit.artifact.expiresAt <= now) await this.#removeExpiredArtifact(id, hit.path);
    }
  }
  async sweep(now = this.#now()) {
    await this.#cleanupExpiredArtifacts(now, this.#config());
  }
  async shutdown() {
    if (this.#closed) return;
    this.#closed = true;
    for (const entry of [...this.#queue]) await this.#complete(entry, "cancelled");
    this.#queue.length = 0;
    const active = [...this.#tasks.values()].filter((entry) => !isTerminal(entry.view.state));
    await Promise.all(active.map((entry) => this.cancel(entry.view.id)));
    await withDeadline(Promise.allSettled([...this.#workers]), this.#config().query.cancelGraceMs + 1500);
    for (const entry of this.#tasks.values()) {
      if (entry.queueTimer !== void 0) clearTimeout(entry.queueTimer);
      if (entry.cancelGraceTimer !== void 0) clearTimeout(entry.cancelGraceTimer);
    }
    await Promise.allSettled([...this.#tasks.values()].map((entry) => entry.persist));
  }
};
var TaskCancelled = class extends Error {
};
function isTerminal(state) {
  return state === "succeeded" || state === "failed" || state === "cancelled" || state === "interrupted";
}
function csvCell(value, _name = "", _type) {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}
function sanitizeFilename(value) {
  const cleaned = value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim().slice(0, 160);
  return cleaned === "" ? "export.dat" : cleaned;
}

// packages/data-center/src/host/application/audit.ts
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
var FileAuditSink = class {
  #path;
  #maxBytes;
  #chain = Promise.resolve();
  constructor(path, maxBytes = 64 * 1024 * 1024) {
    this.#path = path;
    this.#maxBytes = maxBytes;
  }
  /** Records ordered writes; failures reject the returned promise so callers can log them. */
  append(record) {
    const next = this.#chain.catch(() => void 0).then(async () => {
      await mkdir(dirname(this.#path), { recursive: true });
      try {
        const info = await stat(this.#path);
        if (info.size >= this.#maxBytes) await rename(this.#path, `${this.#path}.1`).catch(() => void 0);
      } catch {
      }
      await appendFile(this.#path, `${JSON.stringify(record)}
`, "utf8");
    });
    this.#chain = next.catch(() => void 0);
    return next;
  }
  flush() {
    return this.#chain;
  }
};

// packages/data-center/src/host/kernel.ts
function loggerOf(ctx) {
  const logger = ctx.logger;
  return {
    info: (message) => logger?.info?.(message),
    warn: (message) => logger?.warn?.(message),
    error: (message) => logger?.error?.(message),
    debug: (message) => logger?.debug?.(message)
  };
}
function artifactRoot(ctx) {
  try {
    const home = ctx.get("dshHomePath");
    if (typeof home === "function") return join2(home("storages", "dsh_data_center_tasks", "artifacts"));
  } catch {
  }
  return join2(tmpdir(), "dsh-data-center-artifacts");
}
var RuntimeKernel = class _RuntimeKernel {
  records;
  policyRepo;
  bindingsRepo;
  workspaceRepo;
  historyRepo;
  tasksRepo;
  credentials;
  catalog;
  connections;
  connectionSessions;
  capabilities;
  resolver;
  connectionService;
  query;
  resultStore;
  sources;
  transactionsManager;
  transactions;
  supervisor;
  catalogService;
  explain;
  edit;
  preferences;
  policy;
  bindings;
  taskCenter;
  tasks;
  audit;
  config;
  #stores;
  #unsubscribe;
  #sweeper;
  #shutdown;
  #invalidations = /* @__PURE__ */ new Map();
  #closed = false;
  constructor(ctx, config, catalog, stores, credentials) {
    const runtimeConfig = () => runtimeOf(config);
    const logger = loggerOf(ctx);
    this.config = runtimeConfig;
    this.catalog = catalog;
    this.#stores = stores;
    this.credentials = credentials;
    this.records = new ConnectionRepository(stores);
    this.policyRepo = new PolicyRepository(stores);
    this.bindingsRepo = new BindingRepository(stores);
    this.workspaceRepo = new WorkspaceRepository(stores);
    this.historyRepo = new HistoryRepository(stores);
    this.tasksRepo = new TaskRepository(stores);
    this.connections = new ConnectionManager(runtimeConfig, logger);
    this.capabilities = new CapabilityService(this.connections, runtimeConfig);
    this.resolver = new ConnectionResolver(this.records, credentials, catalog);
    this.connectionSessions = new ConnectionSessions(this.resolver, this.connections, runtimeConfig, logger);
    this.connectionService = new ConnectionService(this.records, credentials, catalog, this.resolver, this.connections, this.capabilities, runtimeConfig, logger);
    let sources;
    this.resultStore = new ResultStore(runtimeConfig, (ids) => {
      void sources?.invalidateResults(ids, "expired");
    }, Date.now);
    this.sources = new ResultSourceManager(this.connections, this.resultStore, runtimeConfig, logger, Date.now);
    sources = this.sources;
    this.transactionsManager = new TransactionManager(this.connections, runtimeConfig, logger, Date.now);
    this.supervisor = new ExecutionSupervisor(this.connections, this.resultStore, this.sources, this.transactionsManager, runtimeConfig, logger, Date.now);
    this.catalogService = new CatalogService(this.resolver, this.capabilities, this.connections, this.connectionSessions, runtimeConfig);
    this.query = new QueryService({
      resolver: this.resolver,
      capabilities: this.capabilities,
      supervisor: this.supervisor,
      store: this.resultStore,
      sources: this.sources,
      transactions: this.transactionsManager,
      records: this.records,
      policy: this.policyRepo,
      workspace: this.workspaceRepo,
      history: this.historyRepo,
      config: runtimeConfig,
      logger
    });
    this.query.catalog = this.catalogService;
    this.transactions = new TransactionService(this.resolver, this.capabilities, this.transactionsManager);
    this.explain = new ExplainService(this.resolver, this.capabilities, this.connections, runtimeConfig);
    this.edit = new EditService({ resolver: this.resolver, capabilities: this.capabilities, connections: this.connections, transactions: this.transactionsManager, supervisor: this.supervisor, workspace: this.workspaceRepo, config: runtimeConfig });
    this.preferences = new PreferencesService(this.workspaceRepo, this.historyRepo, runtimeConfig);
    this.policy = new PolicyService(this.policyRepo);
    this.bindings = new BindingService(this.bindingsRepo, this.records);
    this.taskCenter = new TaskCenter(this.tasksRepo, this.connections, runtimeConfig, artifactRoot(ctx), logger, Date.now);
    this.tasks = new TaskService(this.resolver, this.capabilities, this.taskCenter);
    this.audit = new FileAuditSink(join2(artifactRoot(ctx), "..", "audit.jsonl"));
    this.#unsubscribe = [];
    this.connectionService.onChanged = (connectionId) => this.invalidateConnection(connectionId, "target-invalidated");
    this.supervisor.onTerminal = async (snapshot) => {
      await this.query.recordTerminal(snapshot);
      await this.#auditRun(snapshot);
      await this.afterRunTerminal(snapshot);
    };
    this.taskCenter.onTerminal = async (task) => {
      await this.audit.append({
        at: Date.now(),
        actor: task.owner,
        action: `task.${task.kind}`,
        scope: task.scope,
        outcome: task.state === "succeeded" ? "ok" : task.state === "cancelled" ? "cancelled" : "failed",
        durationMs: task.finishedAt === void 0 ? void 0 : task.finishedAt - task.createdAt,
        rows: task.counters.rows,
        bytes: task.counters.bytes,
        ...task.error?.code === void 0 ? {} : { errorKind: task.error.code }
      }).catch((error) => logger.warn?.(`db.audit.task-write-failed: ${String(error)}`));
    };
    this.#unsubscribe.push(catalog.onEvict((driverId) => this.invalidateDriver(driverId)));
    this.#unsubscribe.push(credentials.onRecordUpdated((key) => {
      this.#credentialChanged(key, false);
    }));
    this.#unsubscribe.push(credentials.onReferenceUpdated((ref) => {
      this.#credentialChanged(ref, true);
    }));
    this.#sweeper = setInterval(() => {
      void this.sweep().catch((error) => logger.warn?.(`db.sweep-failed: ${String(error)}`));
    }, 1e3);
    this.#sweeper.unref?.();
  }
  static async open(ctx, config, catalog) {
    const storageDomain = ctx.storageDomain;
    if (storageDomain === void 0) throw new Error("dsh-storage-domain is required.");
    const stores = await openDataCenterDomains(storageDomain);
    try {
      const credentials = new DshCredentialStoreAdapter(ctx);
      const kernel = new _RuntimeKernel(ctx, config, catalog, stores, credentials);
      await kernel.taskCenter.restore();
      return kernel;
    } catch (error) {
      await stores.close().catch(() => void 0);
      throw error;
    }
  }
  #credentialChanged(subject, reference) {
    void this.audit.append({ at: Date.now(), actor: { kind: "system", id: "credentials" }, action: reference ? "credential.reference-changed" : "credential.record-changed", outcome: "observed" }).catch(() => void 0);
    for (const record of this.records.list()) {
      let hit = false;
      for (const [slot, binding] of Object.entries(record.secretBindings)) {
        if (!reference && binding.kind === "record" && credentialRecordKey(record.id, slot) === subject) hit = true;
        if (reference && binding.kind === "env" && binding.ref === subject) hit = true;
      }
      if (hit) void this.invalidateConnection(record.id, "target-invalidated");
    }
  }
  async invalidateConnection(connectionId, reason = "target-invalidated") {
    const previous = this.#invalidations.get(connectionId) ?? Promise.resolve();
    const next = previous.catch(() => void 0).then(() => this.#doInvalidateConnection(connectionId, reason));
    this.#invalidations.set(connectionId, next);
    try {
      await next;
    } finally {
      if (this.#invalidations.get(connectionId) === next) this.#invalidations.delete(connectionId);
    }
  }
  async #doInvalidateConnection(connectionId, reason) {
    this.capabilities.invalidateConnection(connectionId);
    this.catalogService.invalidateConnection(connectionId);
    this.edit.invalidateConnection(connectionId);
    const pin = this.connectionSessions.invalidateConnection(connectionId, reason === "shutdown" ? "shutdown" : "target-invalidated");
    const runCancel = this.supervisor.cancelRunsForConnection(connectionId, reason === "shutdown" ? "shutdown" : "target-invalidated");
    const taskCancel = this.taskCenter.cancelForConnection(connectionId);
    const tx = this.transactionsManager.invalidateConnection(connectionId);
    const src = this.sources.invalidateConnection(connectionId);
    const conn = this.connections.beginInvalidateConnection(connectionId, "target-invalidated");
    await Promise.allSettled([pin, runCancel, taskCancel, tx, src, conn]);
  }
  /** Explicit disconnect: close the warm session and settle every operation-owned lease, but keep the saved record and runtime available for a fresh on-demand connect. */
  async disconnectConnection(connectionId) {
    if (this.records.get(connectionId) === void 0) throw new DomainError("database/connection-not-found", `Connection "${connectionId}" was not found.`, { connectionId });
    this.capabilities.invalidateConnection(connectionId);
    this.catalogService.invalidateConnection(connectionId);
    this.edit.invalidateConnection(connectionId);
    const pin = this.connectionSessions.disconnect(connectionId);
    const runCancel = this.supervisor.cancelRunsForConnection(connectionId, "user");
    const taskCancel = this.taskCenter.cancelForConnection(connectionId);
    const tx = this.transactionsManager.invalidateConnection(connectionId);
    const src = this.sources.invalidateConnection(connectionId);
    await Promise.allSettled([pin, runCancel, taskCancel, tx, src]);
  }
  async invalidateDriver(driverId) {
    this.capabilities.invalidateDriver(driverId);
    this.catalogService.invalidateDriver(driverId);
    this.edit.invalidateAll();
    const connectionIds = new Set(this.records.list().filter((record) => record.driverId === driverId).map((record) => record.id));
    await Promise.all([...connectionIds].map((id) => this.invalidateConnection(id, "target-invalidated")));
    await this.connections.evictDriver(driverId);
  }
  async afterRunTerminal(snapshot) {
    if (snapshot.state !== "completed" || snapshot.transactionId !== void 0) return;
    if (snapshot.statements.some((statement) => statement.category === "create" || statement.category === "alter" || statement.category === "drop")) {
      this.catalogService.invalidateConnection(snapshot.target.connectionId);
    }
  }
  async #auditRun(snapshot) {
    const rows = snapshot.resultIds.reduce((sum, id) => sum + (this.resultStore.get(id)?.rowCount ?? 0), 0);
    const bytes = snapshot.resultIds.reduce((sum, id) => sum + (this.resultStore.get(id)?.byteCount ?? 0), 0);
    try {
      await this.audit.append({
        at: snapshot.finishedAt ?? Date.now(),
        actor: snapshot.owner,
        action: snapshot.owner.kind === "agent" ? "run.agent-execute" : "run.execute",
        scope: snapshot.target,
        ...snapshot.approvalDigest === void 0 ? {} : { approvalDigest: snapshot.approvalDigest },
        outcome: snapshot.state === "completed" ? "ok" : snapshot.state === "cancelled" ? "cancelled" : "failed",
        durationMs: Math.max(0, (snapshot.finishedAt ?? Date.now()) - snapshot.createdAt),
        rows,
        bytes,
        ...snapshot.terminal?.error?.code === void 0 ? {} : { errorKind: snapshot.terminal.error.code }
      });
    } catch {
    }
  }
  async sweep(now = Date.now()) {
    await this.connectionSessions.sweep(now);
    this.resultStore.sweep(now);
    await this.sources.sweep(now);
    await this.transactionsManager.sweep(now);
    await this.supervisor.sweep(now);
    await this.taskCenter.sweep(now);
  }
  shutdown() {
    if (this.#shutdown !== void 0) return this.#shutdown;
    this.#shutdown = this.#doShutdown();
    return this.#shutdown;
  }
  async #doShutdown() {
    if (this.#sweeper !== void 0) clearInterval(this.#sweeper);
    this.#closed = true;
    await Promise.allSettled([this.supervisor.shutdown(), this.taskCenter.shutdown()]);
    await this.sources.shutdown().catch(() => void 0);
    await this.transactionsManager.shutdown().catch(() => void 0);
    await this.connectionSessions.shutdown().catch(() => void 0);
    await this.connections.shutdown().catch(() => void 0);
    await this.preferences.flush().catch(() => void 0);
    for (const unsubscribe of this.#unsubscribe.splice(0)) {
      try {
        await Promise.resolve(unsubscribe());
      } catch {
      }
    }
    await this.audit.flush().catch(() => void 0);
    await this.#stores.close();
  }
};

// packages/data-center/src/host/remote/routes.ts
var WORKBENCH_VERSION = "0.3.0-v2";
function actor(caller) {
  return caller ?? { kind: "user", id: "local" };
}
async function openRemoteRoutes(ctx, config) {
  const catalog = ctx.get("dataCenterCatalog", false);
  if (catalog === void 0) throw new Error("DriverCatalog is not mounted by the dsh-data-center Host entry.");
  const kernel = await RuntimeKernel.open(ctx, config, catalog);
  const {
    connectionService,
    query,
    transactions,
    catalogService,
    explain,
    edit,
    preferences,
    policy,
    bindings,
    tasks,
    supervisor,
    resultStore,
    sources,
    transactionsManager,
    taskCenter,
    connections,
    connectionSessions,
    capabilities: _capabilities
  } = kernel;
  const diagnostics = async () => {
    const connectionMetrics = connections.metrics();
    return {
      at: Date.now(),
      openSessions: connectionMetrics.openSessions,
      busySessions: connectionMetrics.busySessions,
      idleSessions: connectionMetrics.idleSessions,
      activeRuns: supervisor.activeCount(),
      queuedRuns: supervisor.queuedCount(),
      resultSources: sources.activeCount(),
      activeTransactions: transactionsManager.activeCount(),
      taskQueue: taskCenter.queuedCount(),
      generations: connectionMetrics.generations,
      counters: {
        ...connectionMetrics.counters,
        ...supervisor.counters(),
        ...transactionsManager.counters(),
        ...taskCenter.counters(),
        results: resultStore.size
      }
    };
  };
  const diagnosticsView = async () => ({
    metrics: await diagnostics(),
    config: runtimeLimitsView(kernel.config()),
    drivers: connectionService.catalogView(),
    version: WORKBENCH_VERSION
  });
  const handlers = {
    async bootstrap() {
      return {
        version: WORKBENCH_VERSION,
        connections: await connectionService.list(),
        drivers: connectionService.catalogView(),
        preferences: preferences.get(),
        policy: await policy.get(),
        diagnostics: await diagnosticsView()
      };
    },
    listDrivers() {
      return connectionService.catalogView();
    },
    listConnections() {
      return connectionService.list();
    },
    listConnectionSessions() {
      return connectionSessions.list();
    },
    connectConnection(_caller, connectionId, expectedRevision) {
      return connectionSessions.connect(connectionId, expectedRevision);
    },
    disconnectConnection(_caller, connectionId) {
      return kernel.disconnectConnection(connectionId);
    },
    async saveConnection(caller, input) {
      const view = await connectionService.save(input);
      await kernel.audit.append({ at: Date.now(), actor: actor(caller), action: "connection.save", outcome: "ok", detail: { connectionId: view.id } }).catch(() => void 0);
      return view;
    },
    async deleteConnection(caller, connectionId) {
      await connectionService.delete(connectionId);
      await kernel.audit.append({ at: Date.now(), actor: actor(caller), action: "connection.delete", outcome: "ok", detail: { connectionId: String(connectionId) } }).catch(() => void 0);
    },
    testConnection(_caller, input) {
      return connectionService.test(input);
    },
    exportConnections() {
      return connectionService.exportConnections();
    },
    importConnections(_caller, file) {
      return connectionService.importConnections(file);
    },
    getCapabilities(_caller, target) {
      return query.getCapabilities(target);
    },
    getTargetSnapshot(_caller, target) {
      return query.getTargetSnapshot(target);
    },
    listNamespaces(_caller, request) {
      return catalogService.listNamespaces(request);
    },
    listObjects(_caller, request) {
      return catalogService.listObjects(request);
    },
    describeObject(_caller, request) {
      return catalogService.describeObject(request);
    },
    getDdl(_caller, request) {
      return catalogService.getDdl(request);
    },
    listRoutines(_caller, request) {
      return catalogService.listRoutines(request);
    },
    getRoutineSource(_caller, request) {
      return catalogService.getRoutineSource(request);
    },
    searchObjects(_caller, request) {
      return catalogService.searchObjects(request);
    },
    listServerSessions(_caller, request) {
      return catalogService.listServerSessions(request);
    },
    killServerSession(_caller, request) {
      return catalogService.killServerSession(request);
    },
    startRun(caller, request) {
      return query.startRun(request, actor(caller));
    },
    watchRun(_caller, runId, afterSeq, signal) {
      return query.watch(runId, afterSeq, signal);
    },
    runStatus(_caller, runId, afterSeq) {
      return query.status(runId, afterSeq);
    },
    cancelRun(_caller, runId) {
      return query.cancel(runId);
    },
    resultPage(_caller, request) {
      return query.page(request);
    },
    fetchMore(_caller, request) {
      return query.fetchMore(request);
    },
    releaseResult(_caller, request) {
      return query.releaseResult(request);
    },
    releaseRunResults(_caller, runId) {
      return query.releaseRunResults(runId);
    },
    beginTransaction(caller, request) {
      const req = request;
      const owner = { kind: "tab", id: req.owner?.id ?? `${actor(caller).kind}-${actor(caller).id}` };
      return transactions.begin(req.target, owner);
    },
    async commitTransaction(_caller, ref) {
      const view = await transactions.commit(ref.transactionId);
      if (view.state === "disposed") catalogService.invalidateConnection(view.target.connectionId);
      return view;
    },
    rollbackTransaction(_caller, ref) {
      return transactions.rollback(ref.transactionId);
    },
    listTransactions() {
      return transactions.list();
    },
    explain(_caller, request) {
      return explain.explain(request);
    },
    previewEdit(_caller, request) {
      return edit.preview(request);
    },
    previewEditBatch(_caller, request) {
      return edit.previewBatch(request);
    },
    applyEdit(_caller, request) {
      return edit.apply(request);
    },
    getPreferences() {
      return preferences.get();
    },
    savePreferences(_caller, patch) {
      return preferences.save(patch);
    },
    listHistory(_caller, request) {
      return preferences.listHistory(request);
    },
    clearHistory() {
      return preferences.clearHistory();
    },
    aiPolicy() {
      return policy.get();
    },
    updateAiPolicy(_caller, patch) {
      return policy.update(patch);
    },
    listSessionBindings(_caller, sessionId) {
      return bindings.list(sessionId);
    },
    bindSession(_caller, input) {
      return bindings.bind(input);
    },
    removeSessionBinding(_caller, sessionId, connectionId) {
      return bindings.remove(sessionId, connectionId);
    },
    startExport(caller, request) {
      return tasks.startExport(request, actor(caller));
    },
    listTasks() {
      return tasks.list();
    },
    getTask(_caller, request) {
      return tasks.get(request.taskId);
    },
    watchTask(_caller, request, signal) {
      const req = request;
      return tasks.watch(req.taskId, req.afterSeq, signal);
    },
    cancelTask(_caller, request) {
      return tasks.cancel(request.taskId);
    },
    listTaskArtifacts(_caller, request) {
      return { items: tasks.artifacts(request.taskId) };
    },
    deleteArtifact(_caller, request) {
      return tasks.deleteArtifact(request.artifactId);
    },
    downloadArtifact(_caller, request, signal) {
      return tasks.download(request, signal);
    },
    diagnostics() {
      return diagnosticsView();
    }
  };
  return Object.assign(handlers, {
    kernel,
    shutdown: () => kernel.shutdown()
  });
}

// packages/data-center/src/host/remote/base.ts
var SPECS = new Map(ROUTES.map((route) => [route.key, route]));
function toRemoteError(error) {
  if (error instanceof RemoteError) return error;
  if (error instanceof DomainError) return remoteError(error.code, error.message, error.details);
  return remoteError("database/internal", error instanceof Error ? error.message : String(error), {});
}
function remoteError(code, message, details) {
  return new RemoteError(code, message, details);
}
var DatabaseRemoteBase = class extends TypertRemoteService {
  routes;
  constructor(ctx, config) {
    super(ctx, "database");
    this.routes = openRemoteRoutes(ctx, config);
    void this.routes.catch((error) => {
      try {
        ctx.logger?.error?.(`database: runtime open failed: ${error instanceof Error ? error.message : String(error)}`);
      } catch {
      }
    });
    ctx.effect(() => () => this.routes.then((routes) => routes.shutdown()).catch(() => void 0), "database: remote runtime shutdown");
  }
  get kernel() {
    return this.routes.then((routes) => routes.kernel);
  }
  caller() {
    const invocation = this.ctx.invocation;
    const principal = invocation?.peer?.principal;
    if (principal === void 0) throw new DomainError("database/permission-denied", "This Remote requires an authenticated peer.");
    return { kind: "user", id: principal.id ?? principal.kind ?? "owner" };
  }
  async unaryRoute(key, args) {
    try {
      const spec = SPECS.get(key);
      if (spec === void 0 || "stream" in spec && spec.stream === true) throw new DomainError("database/internal", `Unknown unary route: ${key}`);
      if (args.length !== spec.params.length) {
        throw new DomainError("database/bad-request", `${key} expects ${spec.params.length} argument(s), got ${args.length}.`);
      }
      const parsed = [];
      for (let index = 0; index < args.length; index += 1) {
        const param = spec.params[index];
        const result = param.schema.safeParse(args[index]);
        if (!result.success) {
          throw new DomainError("database/bad-request", `${key}: parameter "${param.name}" is invalid: ${result.error.issues.map((issue) => issue.message).join("; ")}`, { parameter: param.name });
        }
        parsed.push(result.data);
      }
      const caller = this.caller();
      const routes = await this.routes;
      const handler = routes[key];
      if (typeof handler !== "function") throw new DomainError("database/internal", `Route "${key}" is not implemented.`);
      const value = await handler(caller, ...parsed);
      const checked = spec.result.safeParse(value);
      if (!checked.success) {
        throw new DomainError("database/internal", `Route "${key}" returned an invalid value: ${checked.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
      }
      return checked.data;
    } catch (error) {
      throw toRemoteError(error);
    }
  }
  async *streamRoute(key, args, signal) {
    let routes;
    let checkedArgs;
    try {
      const spec2 = SPECS.get(key);
      if (spec2 === void 0 || !("stream" in spec2) || spec2.stream !== true) throw new DomainError("database/internal", `Unknown stream route: ${key}`);
      if (args.length !== spec2.params.length) {
        throw new DomainError("database/bad-request", `${key} expects ${spec2.params.length} argument(s), got ${args.length}.`);
      }
      checkedArgs = [];
      for (let index = 0; index < args.length; index += 1) {
        const param = spec2.params[index];
        const result = param.schema.safeParse(args[index]);
        if (!result.success) throw new DomainError("database/bad-request", `${key}: parameter "${param.name}" is invalid: ${result.error.issues.map((issue) => issue.message).join("; ")}`);
        checkedArgs.push(result.data);
      }
      routes = await this.routes;
    } catch (error) {
      throw toRemoteError(error);
    }
    const spec = SPECS.get(key);
    let caller;
    try {
      caller = this.caller();
    } catch (error) {
      throw toRemoteError(error);
    }
    try {
      const stream = routes[key];
      for await (const item of stream(caller, ...checkedArgs, signal)) {
        const checked = spec.result.safeParse(item);
        if (!checked.success) throw new DomainError("database/internal", `Stream route "${key}" yielded an invalid item.`);
        if (signal.aborted) return;
        yield checked.data;
      }
    } catch (error) {
      throw toRemoteError(error);
    }
  }
};

// packages/data-center/src/host/remote/generated-controller.ts
var _diagnostics_dec, _downloadArtifact_dec, _deleteArtifact_dec, _listTaskArtifacts_dec, _cancelTask_dec, _watchTask_dec, _getTask_dec, _listTasks_dec, _startExport_dec, _removeSessionBinding_dec, _bindSession_dec, _listSessionBindings_dec, _updateAiPolicy_dec, _aiPolicy_dec, _clearHistory_dec, _listHistory_dec, _savePreferences_dec, _getPreferences_dec, _applyEdit_dec, _previewEditBatch_dec, _previewEdit_dec, _explain_dec, _listTransactions_dec, _rollbackTransaction_dec, _commitTransaction_dec, _beginTransaction_dec, _releaseRunResults_dec, _releaseResult_dec, _fetchMore_dec, _resultPage_dec, _cancelRun_dec, _runStatus_dec, _watchRun_dec, _startRun_dec, _killServerSession_dec, _listServerSessions_dec, _searchObjects_dec, _getRoutineSource_dec, _listRoutines_dec, _getDdl_dec, _describeObject_dec, _listObjects_dec, _listNamespaces_dec, _getTargetSnapshot_dec, _getCapabilities_dec, _importConnections_dec, _exportConnections_dec, _testConnection_dec, _deleteConnection_dec, _saveConnection_dec, _disconnectConnection_dec, _connectConnection_dec, _listConnectionSessions_dec, _listConnections_dec, _listDrivers_dec, _bootstrap_dec, _a, _init;
var DatabaseController = class extends (_a = DatabaseRemoteBase, _bootstrap_dec = [Remote], _listDrivers_dec = [Remote], _listConnections_dec = [Remote], _listConnectionSessions_dec = [Remote], _connectConnection_dec = [Remote], _disconnectConnection_dec = [Remote], _saveConnection_dec = [Remote], _deleteConnection_dec = [Remote], _testConnection_dec = [Remote], _exportConnections_dec = [Remote], _importConnections_dec = [Remote], _getCapabilities_dec = [Remote], _getTargetSnapshot_dec = [Remote], _listNamespaces_dec = [Remote], _listObjects_dec = [Remote], _describeObject_dec = [Remote], _getDdl_dec = [Remote], _listRoutines_dec = [Remote], _getRoutineSource_dec = [Remote], _searchObjects_dec = [Remote], _listServerSessions_dec = [Remote], _killServerSession_dec = [Remote], _startRun_dec = [Remote], _watchRun_dec = [Remote({ mode: "stream" })], _runStatus_dec = [Remote], _cancelRun_dec = [Remote], _resultPage_dec = [Remote], _fetchMore_dec = [Remote], _releaseResult_dec = [Remote], _releaseRunResults_dec = [Remote], _beginTransaction_dec = [Remote], _commitTransaction_dec = [Remote], _rollbackTransaction_dec = [Remote], _listTransactions_dec = [Remote], _explain_dec = [Remote], _previewEdit_dec = [Remote], _previewEditBatch_dec = [Remote], _applyEdit_dec = [Remote], _getPreferences_dec = [Remote], _savePreferences_dec = [Remote], _listHistory_dec = [Remote], _clearHistory_dec = [Remote], _aiPolicy_dec = [Remote], _updateAiPolicy_dec = [Remote], _listSessionBindings_dec = [Remote], _bindSession_dec = [Remote], _removeSessionBinding_dec = [Remote], _startExport_dec = [Remote], _listTasks_dec = [Remote], _getTask_dec = [Remote], _watchTask_dec = [Remote({ mode: "stream" })], _cancelTask_dec = [Remote], _listTaskArtifacts_dec = [Remote], _deleteArtifact_dec = [Remote], _downloadArtifact_dec = [Remote({ mode: "stream" })], _diagnostics_dec = [Remote], _a) {
  constructor(ctx, config) {
    super(ctx, config);
    __runInitializers(_init, 5, this);
  }
  bootstrap() {
    return this.unaryRoute("bootstrap", []);
  }
  listDrivers() {
    return this.unaryRoute("listDrivers", []);
  }
  listConnections() {
    return this.unaryRoute("listConnections", []);
  }
  listConnectionSessions() {
    return this.unaryRoute("listConnectionSessions", []);
  }
  connectConnection(connectionId, expectedRevision) {
    return this.unaryRoute("connectConnection", [connectionId, expectedRevision]);
  }
  disconnectConnection(connectionId) {
    return this.unaryRoute("disconnectConnection", [connectionId]);
  }
  saveConnection(input) {
    return this.unaryRoute("saveConnection", [input]);
  }
  deleteConnection(connectionId) {
    return this.unaryRoute("deleteConnection", [connectionId]);
  }
  testConnection(input) {
    return this.unaryRoute("testConnection", [input]);
  }
  exportConnections() {
    return this.unaryRoute("exportConnections", []);
  }
  importConnections(file) {
    return this.unaryRoute("importConnections", [file]);
  }
  getCapabilities(target) {
    return this.unaryRoute("getCapabilities", [target]);
  }
  getTargetSnapshot(target) {
    return this.unaryRoute("getTargetSnapshot", [target]);
  }
  listNamespaces(req) {
    return this.unaryRoute("listNamespaces", [req]);
  }
  listObjects(req) {
    return this.unaryRoute("listObjects", [req]);
  }
  describeObject(req) {
    return this.unaryRoute("describeObject", [req]);
  }
  getDdl(req) {
    return this.unaryRoute("getDdl", [req]);
  }
  listRoutines(req) {
    return this.unaryRoute("listRoutines", [req]);
  }
  getRoutineSource(req) {
    return this.unaryRoute("getRoutineSource", [req]);
  }
  searchObjects(req) {
    return this.unaryRoute("searchObjects", [req]);
  }
  listServerSessions(req) {
    return this.unaryRoute("listServerSessions", [req]);
  }
  killServerSession(req) {
    return this.unaryRoute("killServerSession", [req]);
  }
  startRun(req) {
    return this.unaryRoute("startRun", [req]);
  }
  watchRun(runId, afterSeq, signal) {
    return this.streamRoute("watchRun", [runId, afterSeq], signal);
  }
  runStatus(runId, afterSeq) {
    return this.unaryRoute("runStatus", [runId, afterSeq]);
  }
  cancelRun(runId) {
    return this.unaryRoute("cancelRun", [runId]);
  }
  resultPage(req) {
    return this.unaryRoute("resultPage", [req]);
  }
  fetchMore(req) {
    return this.unaryRoute("fetchMore", [req]);
  }
  releaseResult(req) {
    return this.unaryRoute("releaseResult", [req]);
  }
  releaseRunResults(runId) {
    return this.unaryRoute("releaseRunResults", [runId]);
  }
  beginTransaction(req) {
    return this.unaryRoute("beginTransaction", [req]);
  }
  commitTransaction(ref) {
    return this.unaryRoute("commitTransaction", [ref]);
  }
  rollbackTransaction(ref) {
    return this.unaryRoute("rollbackTransaction", [ref]);
  }
  listTransactions() {
    return this.unaryRoute("listTransactions", []);
  }
  explain(req) {
    return this.unaryRoute("explain", [req]);
  }
  previewEdit(req) {
    return this.unaryRoute("previewEdit", [req]);
  }
  previewEditBatch(req) {
    return this.unaryRoute("previewEditBatch", [req]);
  }
  applyEdit(req) {
    return this.unaryRoute("applyEdit", [req]);
  }
  getPreferences() {
    return this.unaryRoute("getPreferences", []);
  }
  savePreferences(patch) {
    return this.unaryRoute("savePreferences", [patch]);
  }
  listHistory(req) {
    return this.unaryRoute("listHistory", [req]);
  }
  clearHistory() {
    return this.unaryRoute("clearHistory", []);
  }
  aiPolicy() {
    return this.unaryRoute("aiPolicy", []);
  }
  updateAiPolicy(patch) {
    return this.unaryRoute("updateAiPolicy", [patch]);
  }
  listSessionBindings(sessionId) {
    return this.unaryRoute("listSessionBindings", [sessionId]);
  }
  bindSession(input) {
    return this.unaryRoute("bindSession", [input]);
  }
  removeSessionBinding(sessionId, connectionId) {
    return this.unaryRoute("removeSessionBinding", [sessionId, connectionId]);
  }
  startExport(req) {
    return this.unaryRoute("startExport", [req]);
  }
  listTasks() {
    return this.unaryRoute("listTasks", []);
  }
  getTask(req) {
    return this.unaryRoute("getTask", [req]);
  }
  watchTask(req, signal) {
    return this.streamRoute("watchTask", [req], signal);
  }
  cancelTask(req) {
    return this.unaryRoute("cancelTask", [req]);
  }
  listTaskArtifacts(req) {
    return this.unaryRoute("listTaskArtifacts", [req]);
  }
  deleteArtifact(req) {
    return this.unaryRoute("deleteArtifact", [req]);
  }
  downloadArtifact(req, signal) {
    return this.streamRoute("downloadArtifact", [req], signal);
  }
  diagnostics() {
    return this.unaryRoute("diagnostics", []);
  }
};
_init = __decoratorStart(_a);
__decorateElement(_init, 1, "bootstrap", _bootstrap_dec, DatabaseController);
__decorateElement(_init, 1, "listDrivers", _listDrivers_dec, DatabaseController);
__decorateElement(_init, 1, "listConnections", _listConnections_dec, DatabaseController);
__decorateElement(_init, 1, "listConnectionSessions", _listConnectionSessions_dec, DatabaseController);
__decorateElement(_init, 1, "connectConnection", _connectConnection_dec, DatabaseController);
__decorateElement(_init, 1, "disconnectConnection", _disconnectConnection_dec, DatabaseController);
__decorateElement(_init, 1, "saveConnection", _saveConnection_dec, DatabaseController);
__decorateElement(_init, 1, "deleteConnection", _deleteConnection_dec, DatabaseController);
__decorateElement(_init, 1, "testConnection", _testConnection_dec, DatabaseController);
__decorateElement(_init, 1, "exportConnections", _exportConnections_dec, DatabaseController);
__decorateElement(_init, 1, "importConnections", _importConnections_dec, DatabaseController);
__decorateElement(_init, 1, "getCapabilities", _getCapabilities_dec, DatabaseController);
__decorateElement(_init, 1, "getTargetSnapshot", _getTargetSnapshot_dec, DatabaseController);
__decorateElement(_init, 1, "listNamespaces", _listNamespaces_dec, DatabaseController);
__decorateElement(_init, 1, "listObjects", _listObjects_dec, DatabaseController);
__decorateElement(_init, 1, "describeObject", _describeObject_dec, DatabaseController);
__decorateElement(_init, 1, "getDdl", _getDdl_dec, DatabaseController);
__decorateElement(_init, 1, "listRoutines", _listRoutines_dec, DatabaseController);
__decorateElement(_init, 1, "getRoutineSource", _getRoutineSource_dec, DatabaseController);
__decorateElement(_init, 1, "searchObjects", _searchObjects_dec, DatabaseController);
__decorateElement(_init, 1, "listServerSessions", _listServerSessions_dec, DatabaseController);
__decorateElement(_init, 1, "killServerSession", _killServerSession_dec, DatabaseController);
__decorateElement(_init, 1, "startRun", _startRun_dec, DatabaseController);
__decorateElement(_init, 1, "watchRun", _watchRun_dec, DatabaseController);
__decorateElement(_init, 1, "runStatus", _runStatus_dec, DatabaseController);
__decorateElement(_init, 1, "cancelRun", _cancelRun_dec, DatabaseController);
__decorateElement(_init, 1, "resultPage", _resultPage_dec, DatabaseController);
__decorateElement(_init, 1, "fetchMore", _fetchMore_dec, DatabaseController);
__decorateElement(_init, 1, "releaseResult", _releaseResult_dec, DatabaseController);
__decorateElement(_init, 1, "releaseRunResults", _releaseRunResults_dec, DatabaseController);
__decorateElement(_init, 1, "beginTransaction", _beginTransaction_dec, DatabaseController);
__decorateElement(_init, 1, "commitTransaction", _commitTransaction_dec, DatabaseController);
__decorateElement(_init, 1, "rollbackTransaction", _rollbackTransaction_dec, DatabaseController);
__decorateElement(_init, 1, "listTransactions", _listTransactions_dec, DatabaseController);
__decorateElement(_init, 1, "explain", _explain_dec, DatabaseController);
__decorateElement(_init, 1, "previewEdit", _previewEdit_dec, DatabaseController);
__decorateElement(_init, 1, "previewEditBatch", _previewEditBatch_dec, DatabaseController);
__decorateElement(_init, 1, "applyEdit", _applyEdit_dec, DatabaseController);
__decorateElement(_init, 1, "getPreferences", _getPreferences_dec, DatabaseController);
__decorateElement(_init, 1, "savePreferences", _savePreferences_dec, DatabaseController);
__decorateElement(_init, 1, "listHistory", _listHistory_dec, DatabaseController);
__decorateElement(_init, 1, "clearHistory", _clearHistory_dec, DatabaseController);
__decorateElement(_init, 1, "aiPolicy", _aiPolicy_dec, DatabaseController);
__decorateElement(_init, 1, "updateAiPolicy", _updateAiPolicy_dec, DatabaseController);
__decorateElement(_init, 1, "listSessionBindings", _listSessionBindings_dec, DatabaseController);
__decorateElement(_init, 1, "bindSession", _bindSession_dec, DatabaseController);
__decorateElement(_init, 1, "removeSessionBinding", _removeSessionBinding_dec, DatabaseController);
__decorateElement(_init, 1, "startExport", _startExport_dec, DatabaseController);
__decorateElement(_init, 1, "listTasks", _listTasks_dec, DatabaseController);
__decorateElement(_init, 1, "getTask", _getTask_dec, DatabaseController);
__decorateElement(_init, 1, "watchTask", _watchTask_dec, DatabaseController);
__decorateElement(_init, 1, "cancelTask", _cancelTask_dec, DatabaseController);
__decorateElement(_init, 1, "listTaskArtifacts", _listTaskArtifacts_dec, DatabaseController);
__decorateElement(_init, 1, "deleteArtifact", _deleteArtifact_dec, DatabaseController);
__decorateElement(_init, 1, "downloadArtifact", _downloadArtifact_dec, DatabaseController);
__decorateElement(_init, 1, "diagnostics", _diagnostics_dec, DatabaseController);
__decoratorMetadata(_init, DatabaseController);
__publicField(DatabaseController, "inject", ["storageDomain"]);

// packages/data-center/src/host/index.ts
var name = "dsh-data-center";
function apply(ctx, config) {
  const features = createFeatureRegistry();
  const catalog = new DriverCatalog(features);
  ctx.effect(() => () => catalog.shutdown(), "database: DriverCatalog shutdown");
  ctx.provide("dataCenterDrivers", catalog);
  ctx.provide("dataCenterCatalog", catalog);
  ctx.plugin(DatabaseController, config);
}
export {
  Config,
  apply,
  name
};
//# sourceMappingURL=index.js.map
