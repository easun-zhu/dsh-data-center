// packages/driver-sdk/src/contract.ts
function assertNever(value, message = "Unexpected value") {
  throw new Error(`${message}: ${String(value)}`);
}
function describeError(error) {
  return `${error.kind}${error.driverCode === void 0 ? "" : ` (${error.driverCode})`}: ${error.message}`;
}
function isCanonicalCell(value) {
  return typeof value === "object" && value !== null && "kind" in value && typeof value.kind === "string";
}
function checkOutcome(outcome) {
  const problems = [];
  const width = outcome.columns.length;
  if (!Number.isInteger(width) || width < 0) problems.push("columns must be an array");
  for (let index = 0; index < outcome.rows.length; index += 1) {
    if (outcome.rows[index]?.length !== width) problems.push(`row ${index} has ${outcome.rows[index]?.length ?? 0} cells; expected ${width}`);
    for (const cell of outcome.rows[index] ?? []) if (!isCanonicalCell(cell)) problems.push(`row ${index} contains a non-canonical cell`);
  }
  if (outcome.hasMore && outcome.columns.length === 0) problems.push("hasMore requires columns");
  if (outcome.continuation && !outcome.hasMore) problems.push("continuation is true without hasMore");
  return problems;
}
export {
  assertNever,
  checkOutcome,
  describeError,
  isCanonicalCell
};
//# sourceMappingURL=contract.js.map
