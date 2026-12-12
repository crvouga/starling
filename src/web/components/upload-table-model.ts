import { MAX_CELL, MAX_COLUMNS, MAX_ROWS, type Sheet } from "./upload-table.ts";

export type Edits = Map<number, string>;
export type Changes = Map<number, Edits>;
export const id = (r: number, c: number) => r * MAX_COLUMNS + c;
export const row = (key: number) => Math.floor(key / MAX_COLUMNS);
export const col = (key: number) => key % MAX_COLUMNS;
export function letters(c: number): string {
  return (c >= 26 ? letters(Math.floor(c / 26) - 1) : "") + String.fromCharCode(65 + c % 26);
}
export const address = (key: number) => letters(col(key)) + (row(key) + 1);
export const cached = (sheet: Sheet, key: number) => sheet.rows[row(key)]?.[col(key)] ?? "";
export const original = (sheet: Sheet, key: number) => sheet.formulas?.get(key) ?? cached(sheet, key);
export const numeric = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i;
export const isNumber = (s: string) => numeric.test(s) && Number.isFinite(Number(s)) && s.replace(/\D/g, "").length <= 15;

export function validate(sheet: Sheet, edits: Edits) {
  if (sheet.truncated || sheet.readOnly) throw new Error("This sheet is read-only.");
  for (const [key, value] of edits) {
    if (!Number.isInteger(key) || key < 0 || row(key) >= MAX_ROWS || value.length > MAX_CELL ||
        /[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(value)) {
      throw new Error("Edit exceeds sheet limits or contains invalid characters.");
    }
  }
}

export function materialize(sheet: Sheet, edits: Edits) {
  const rows = sheet.rows.map(r => [...r]);
  for (const [key, value] of edits) {
    while (rows.length <= row(key)) rows.push([]);
    rows[row(key)]![col(key)] = value;
  }
  return rows;
}

// A small numeric grammar only. No eval, dynamic functions, external references or network access.
function calculate(source: string, read: (key: number, aggregate?: boolean) => number | undefined, tick: () => void) {
  const token = /\s*(\$?[A-Z]+\$?\d+|[A-Z]+|(?:\d+\.?\d*|\.\d+)(?:E[+-]?\d+)?|[()+*/%,:-])/iy;
  let position = 1;
  function next() {
    token.lastIndex = position;
    const match = token.exec(source);
    if (!match) {
      if (position !== source.length) throw Error();
      return "";
    }
    position = token.lastIndex;
    return match?.[1]?.toUpperCase().replaceAll("$", "") ?? "";
  }
  let current = next();
  function take() {
    const value = current;
    current = next();
    return value;
  }
  function reference(ref: string) {
    const parts = /^([A-Z]+)(\d+)$/.exec(ref);
    if (!parts) throw Error();
    const c = [...parts[1]!].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1;
    const r = Number(parts[2]) - 1;
    if (c >= MAX_COLUMNS || r < 0 || r >= MAX_ROWS) throw Error();
    return id(r, c);
  }
  function atom(): number {
    tick();
    const t = take();
    if (t === "-" || t === "+") return t === "-" ? -atom() : atom();
    if (t === "(") {
      const result = expression();
      if (take() !== ")") throw Error();
      return result;
    }
    if (t && Number.isFinite(Number(t))) return Number(t);
    if (/^[A-Z]+\d+$/.test(t)) return read(reference(t)) ?? 0;
    if (["ABS", "ROUND", "INT", "SQRT"].includes(t)) {
      if (take() !== "(") throw Error();
      const value = expression();
      let result: number;
      if (t === "ROUND") {
        if (take() !== ",") throw Error();
        const digits = Math.trunc(expression());
        if (Math.abs(digits) > 15) throw Error();
        // Shift in decimal notation so values like 1.005 round away from zero.
        const [mantissa, exponent] = Math.abs(value).toString().split("e");
        const shifted = Number(mantissa + "e" + (Number(exponent ?? 0) + digits));
        result = Math.sign(value) * Math.round(shifted) / 10 ** digits;
      } else result = t === "ABS" ? Math.abs(value) : t === "INT" ? Math.floor(value) : Math.sqrt(value);
      if (take() !== ")" || !Number.isFinite(result)) throw Error();
      return result;
    }
    if (!["SUM", "AVERAGE", "COUNT", "MIN", "MAX", "PRODUCT", "MEDIAN"].includes(t) || take() !== "(") throw Error();
    const values: number[] = [];
    do {
      if (/^[A-Z]+\d+$/.test(current) && /^\s*[:,)]/.test(source.slice(position))) {
        const a = reference(take());
        let b = a;
        if (current === ":") { take(); b = reference(take()); }
        for (let r = Math.min(row(a), row(b)); r <= Math.max(row(a), row(b)); r++) {
          for (let c = Math.min(col(a), col(b)); c <= Math.max(col(a), col(b)); c++) {
            tick();
            const value = read(id(r, c), true);
            if (value !== undefined) values.push(value);
          }
        }
      } else values.push(expression());
      if (current !== ",") break;
      take();
    } while (true);
    if (take() !== ")") throw Error();
    if (t === "COUNT") return values.length;
    if (t === "PRODUCT") return values.length ? values.reduce((a, b) => a * b, 1) : 0;
    if (t === "MEDIAN") {
      if (!values.length) throw Error();
      values.sort((a, b) => a - b);
      const mid = Math.floor(values.length / 2);
      return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
    }
    if (t === "MIN" || t === "MAX") return values.length ? (t === "MIN" ? Math.min(...values) : Math.max(...values)) : 0;
    const sum = values.reduce((a, b) => a + b, 0);
    return t === "SUM" ? sum : sum / values.length;
  }
  function expression(priority = 0): number {
    let result = atom();
    while (current === "%") { take(); result /= 100; }
    while (current && "+-*/".includes(current)) {
      const level = "*/".includes(current) ? 2 : 1;
      if (level <= priority) break;
      const op = take();
      const rhs = expression(level);
      if (op === "/" && rhs === 0) throw Error();
      result = op === "+" ? result + rhs : op === "-" ? result - rhs : op === "*" ? result * rhs : result / rhs;
    }
    return result;
  }
  const result = expression();
  if (current || !Number.isFinite(result)) throw Error();
  return result;
}

export function evaluate(sheet: Sheet, edits: Edits) {
  const formulas = new Map(sheet.formulas);
  for (const [key, value] of edits) {
    if (value.startsWith("=")) formulas.set(key, value);
    else formulas.delete(key);
  }
  const results = new Map<number, string>();
  const pending = new Set<number>();
  const unsupported = new Set<number>();
  let budget = 150_000;
  function tick() { if (--budget < 0) throw Error(); }
  function read(key: number, aggregate = false): number | undefined {
    if (pending.has(key) || unsupported.has(key) || pending.size > 64) throw Error();
    if (results.has(key)) return Number(results.get(key));
    const formula = formulas.get(key);
    if (!formula) {
      const value = edits.get(key) ?? cached(sheet, key);
      if (!value) return undefined;
      if (edits.has(key) ? !isNumber(value) : sheet.textCells?.has(key) || !numeric.test(value)) {
        if (aggregate && !sheet.errors?.has(key)) return undefined;
        throw Error();
      }
      return Number(value);
    }
    pending.add(key);
    try {
      const value = calculate(formula.trimEnd(), read, tick);
      results.set(key, String(value));
      return value;
    } catch {
      unsupported.add(key);
      throw Error();
    } finally { pending.delete(key); }
  }
  for (const key of formulas.keys()) {
    try { read(key); } catch { unsupported.add(key); }
  }
  return { results, unsupported };
}
