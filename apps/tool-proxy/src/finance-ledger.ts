import { existsSync, lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { PURCHASE_ORDERS, VENDORS, type PurchaseOrder } from "./fixtures.js";
import { ToolError } from "./vault.js";

export interface VendorRecord {
  name: string;
  dingtalk_id: string;
  contact: string;
  phone?: string;
}

export interface FinanceLedger {
  getPurchaseOrder(poId: string): PurchaseOrder | undefined;
  lookupVendor(name: string): VendorRecord | undefined;
}

/** RFC-4180 CSV/TSV parser (strips UTF-8 BOM, handles quoted fields and escaped quotes). */
export function parseCsv(raw: string, delimiter?: string): string[][] {
  const text = raw.replace(/^\uFEFF/, "");
  if (!text.trim()) return [];
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  const count = (c: string) => firstLine.split(c).length - 1;
  const sep = delimiter ?? (count("\t") > count(",") ? "\t" : ",");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      // a quote opens a quoted field only at the start of a field; `27" 显示器` stays literal
      inQuotes = true;
    } else if (ch === sep) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(field.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}

export function csvRecords(raw: string, delimiter?: string): Record<string, string>[] {
  const rows = parseCsv(raw, delimiter);
  if (rows.length < 2) return [];
  const headers = rows[0]!.map((h) => h.trim());
  return rows.slice(1).map((vals) => {
    const rec: Record<string, string> = {};
    for (let i = 0; i < headers.length; i++) {
      const k = headers[i];
      if (k) rec[k] = vals[i] ?? "";
    }
    return rec;
  });
}

const pick = (r: Record<string, string>, keys: string[]): string => {
  for (const k of keys) {
    if (r[k] !== undefined && r[k] !== "") return r[k]!;
  }
  return "";
};

export function createFixtureFinanceLedger(): FinanceLedger {
  return {
    getPurchaseOrder: (poId) => PURCHASE_ORDERS[poId],
    lookupVendor: (name) => VENDORS[name],
  };
}

const MAX_LEDGER_BYTES = 10 * 1024 * 1024;

/** `"1,280.00"`, `¥3,600`, `￥1280` -> number; anything else is a data error, never a silent 0. */
export function parseAmount(raw: string, poId: string): number {
  const cleaned = raw.replace(/[\s,¥￥]/g, "").replace(/^([+-]?)(?:CNY|RMB)/i, "$1").replace(/^([+-]?)[¥￥]/, "$1").replace(/元$/, "");
  const n = cleaned === "" ? NaN : Number(cleaned);
  if (!Number.isFinite(n)) throw new ToolError("LEDGER_INVALID_DATA", `purchase order ${poId} has an unparseable amount`, 500);
  return n;
}

/** Cells that a spreadsheet would execute as a formula are prefixed with `'` so they stay text downstream. */
export const neutralizeFormula = (v: string) => (/^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v);

export function createFileFinanceLedger(dir: string): FinanceLedger {
  /** First existing of `<name>.csv` / `<name>.tsv`; must be a regular file (no symlink/FIFO) under the size cap. */
  function read(name: string): Record<string, string>[] {
    for (const ext of [".csv", ".tsv"]) {
      const file = join(dir, name + ext);
      if (!existsSync(file)) continue;
      const st = lstatSync(file);
      if (!st.isFile()) throw new ToolError("LEDGER_UNSAFE_FILE", `${basename(file)} is not a regular file`, 503);
      if (st.size > MAX_LEDGER_BYTES) throw new ToolError("LEDGER_TOO_LARGE", `${basename(file)} exceeds ${MAX_LEDGER_BYTES} bytes`, 503);
      return csvRecords(readFileSync(file, "utf8"), ext === ".tsv" ? "\t" : undefined);
    }
    throw new ToolError("LEDGER_NOT_FOUND", `ledger file ${name}.csv/.tsv not found`, 503);
  }
  const unique = <T>(hits: T[], what: string): T | undefined => {
    if (hits.length > 1) throw new ToolError("LEDGER_DUPLICATE", `${what} appears ${hits.length} times in the ledger`, 500);
    return hits[0];
  };

  return {
    getPurchaseOrder(poId: string): PurchaseOrder | undefined {
      const r = unique(read("purchase_orders").filter((r) => pick(r, ["po_id", "采购单号", "单号"]) === poId), `purchase order ${poId}`);
      if (!r) return undefined;
      const policy = pick(r, ["freight_policy", "shipping_policy", "运费约定"]);
      return {
        po_id: poId,
        vendor: neutralizeFormula(pick(r, ["vendor", "供应商"])),
        item: neutralizeFormula(pick(r, ["item", "品名", "商品"])),
        amount_cny: parseAmount(pick(r, ["amount_cny", "金额", "采购金额", "amount"]), poId),
        status: neutralizeFormula(pick(r, ["status", "状态"]) || "待核销"),
        requester: neutralizeFormula(pick(r, ["requester", "申请人", "经办人"]) || "财务部"),
        ...(policy ? { freight_policy: neutralizeFormula(policy) } : {}),
      };
    },

    lookupVendor(name: string): VendorRecord | undefined {
      const r = unique(read("vendors").filter((r) => pick(r, ["name", "供应商", "名称"]) === name), `vendor ${name}`);
      if (!r) return undefined;
      const phone = pick(r, ["phone", "电话"]);
      const contact = pick(r, ["contact", "联系人"]) || phone || "";
      return {
        name,
        dingtalk_id: pick(r, ["dingtalk_id", "钉钉ID", "dingtalk"]),
        contact: neutralizeFormula(contact),
        ...(phone ? { phone: neutralizeFormula(phone) } : {}),
      };
    },
  };
}
