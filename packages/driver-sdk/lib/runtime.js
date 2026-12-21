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
export {
  FeatureRegistry,
  validateManifest
};
//# sourceMappingURL=runtime.js.map
