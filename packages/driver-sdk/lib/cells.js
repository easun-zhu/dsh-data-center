// packages/driver-sdk/src/cells.ts
var NULL_CELL = Object.freeze({ kind: "null" });
function base64Bytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
function bytesBase64(bytes) {
  let binary = "";
  const chunk = 32768;
  for (let offset = 0; offset < bytes.length; offset += chunk) binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  return btoa(binary);
}
function normalizeDecimal(value) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value.trim());
  if (match === null) return void 0;
  const sign = match[1] === "-" ? "-" : "";
  const fraction = match[3] ?? "";
  let digits = `${match[2]}${fraction}`.replace(/^0+(?=\d)/, "");
  let scale = fraction.length - Number(match[4] ?? 0);
  if (scale < 0) {
    digits += "0".repeat(-scale);
    scale = 0;
  }
  return { digits: `${sign}${digits}`, scale };
}
function compareDecimals(left, right) {
  const a = normalizeDecimal(left);
  const b = normalizeDecimal(right);
  if (a === void 0 || b === void 0) return left < right ? -1 : left > right ? 1 : 0;
  if (a.digits === "0" && b.digits === "0") return 0;
  const negativeA = a.digits.startsWith("-");
  const negativeB = b.digits.startsWith("-");
  if (negativeA !== negativeB) return negativeA ? -1 : 1;
  const scale = Math.max(a.scale, b.scale);
  const sign = negativeA ? -1 : 1;
  let av = `${a.digits.replace("-", "")}${"0".repeat(scale - a.scale)}`.replace(/^0+/, "") || "0";
  let bv = `${b.digits.replace("-", "")}${"0".repeat(scale - b.scale)}`.replace(/^0+/, "") || "0";
  if (av.length !== bv.length) return sign * (av.length < bv.length ? -1 : 1);
  if (av === bv) return 0;
  return sign * (av < bv ? -1 : 1);
}
function temporalComparable(cell) {
  if (cell.subtype === "time") return `1970-01-01T${cell.value}`;
  if (cell.subtype === "interval") return cell.value;
  return cell.value.replace(" ", "T");
}
function compareCells(left, right) {
  if (left.kind === "null" || right.kind === "null") return left.kind === right.kind ? 0 : left.kind === "null" ? -1 : 1;
  if ((left.kind === "number" || left.kind === "int64" || left.kind === "decimal") && (right.kind === "number" || right.kind === "int64" || right.kind === "decimal")) {
    if (left.kind === "number" && right.kind === "number") return left.value < right.value ? -1 : left.value > right.value ? 1 : 0;
    return compareDecimals(left.kind === "number" ? String(left.value) : left.value, right.kind === "number" ? String(right.value) : right.value);
  }
  if (left.kind === "bool" && right.kind === "bool") return Number(left.value) - Number(right.value);
  if (left.kind === "text" && right.kind === "text") return left.value < right.value ? -1 : left.value > right.value ? 1 : 0;
  if (left.kind === "bytes" && right.kind === "bytes") {
    const a2 = base64Bytes(left.base64);
    const b2 = base64Bytes(right.base64);
    const length = Math.min(a2.length, b2.length);
    for (let index = 0; index < length; index += 1) if (a2[index] !== b2[index]) return (a2[index] ?? 0) - (b2[index] ?? 0);
    return a2.length - b2.length;
  }
  if (left.kind === "temporal" && right.kind === "temporal" && left.subtype === right.subtype) {
    const a2 = temporalComparable(left);
    const b2 = temporalComparable(right);
    return a2 < b2 ? -1 : a2 > b2 ? 1 : 0;
  }
  if (left.kind === "json" && right.kind === "json") {
    const a2 = JSON.stringify(left.value);
    const b2 = JSON.stringify(right.value);
    return a2 < b2 ? -1 : a2 > b2 ? 1 : 0;
  }
  const a = displayValue(left);
  const b = displayValue(right);
  return a < b ? -1 : a > b ? 1 : 0;
}
function isNullCell(cell) {
  return cell.kind === "null";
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
function sortRows(rows, column, direction) {
  const sign = direction === "asc" ? 1 : -1;
  return [...rows].sort((left, right) => {
    const a = left[column] ?? NULL_CELL;
    const b = right[column] ?? NULL_CELL;
    if (a.kind === "null" || b.kind === "null") return a.kind === b.kind ? 0 : a.kind === "null" ? 1 : -1;
    return sign * compareCells(a, b);
  });
}
function cellMatches(cell, query, logicalType) {
  if (query === "") return true;
  const needle = query.toLowerCase();
  if (logicalType === "bool" && /^(true|false|1|0)$/i.test(query)) return displayValue(cell).toLowerCase() === (/^(true|1)$/i.test(query) ? "true" : "false");
  if ((logicalType === "integer" || logicalType === "number" || logicalType === "decimal") && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(query)) {
    const comparable = cell.kind === "number" || cell.kind === "int64" || cell.kind === "decimal";
    return comparable && compareDecimals(cell.kind === "number" ? String(cell.value) : cell.value, query) === 0;
  }
  return displayValue(cell).toLowerCase().includes(needle);
}
function cellToJson(cell) {
  return cell;
}
function parseEditText(text, column) {
  if (column.logicalType === "unknown") return void 0;
  if (text === "") return { kind: "text", value: "" };
  if (text === "NULL" || text === "null") return NULL_CELL;
  switch (column.logicalType) {
    case "bool": {
      if (/^(true|1)$/i.test(text)) return { kind: "bool", value: true };
      if (/^(false|0)$/i.test(text)) return { kind: "bool", value: false };
      return void 0;
    }
    case "integer":
      return /^-?\d+$/.test(text) ? { kind: "int64", value: text } : void 0;
    case "number":
    case "decimal":
      return /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? { kind: "decimal", value: text } : void 0;
    case "json": {
      try {
        return { kind: "json", value: JSON.parse(text) };
      } catch {
        return void 0;
      }
    }
    case "date":
      return { kind: "temporal", subtype: "date", value: text };
    case "time":
      return { kind: "temporal", subtype: "time", value: text };
    case "timestamp":
      return { kind: "temporal", subtype: "timestamp", value: text };
    case "timestamptz":
      return { kind: "temporal", subtype: "timestamptz", value: text };
    case "interval":
      return { kind: "temporal", subtype: "interval", value: text };
    default:
      return { kind: "text", value: text };
  }
}
function bytesCell(data) {
  return { kind: "bytes", base64: bytesBase64(data), length: data.length };
}
function bytesToBase64(data) {
  return bytesBase64(data);
}
function base64ToBytes(base64) {
  return base64Bytes(base64);
}
export {
  NULL_CELL,
  base64ToBytes,
  bytesCell,
  bytesToBase64,
  cellMatches,
  cellToJson,
  clipboardValue,
  compareCells,
  compareDecimals,
  displayValue,
  encodedBytes,
  isNullCell,
  parseEditText,
  rowBytes,
  sortRows,
  utf8Bytes
};
//# sourceMappingURL=cells.js.map
