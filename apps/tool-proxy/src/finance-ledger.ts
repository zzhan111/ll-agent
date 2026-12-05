import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
  const sep = delimiter ?? (firstLine.includes("\t") && !firstLine.includes(",") ? "\t" : ",");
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
    if (ch === '"') {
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

export function createFileFinanceLedger(dir: string): FinanceLedger {
  const poFile = join(dir, "purchase_orders.csv");
  const vendorFile = join(dir, "vendors.csv");

  return {
    getPurchaseOrder(poId: string): PurchaseOrder | undefined {
      if (!existsSync(poFile)) {
        throw new ToolError("LEDGER_NOT_FOUND", `purchase orders CSV not found: ${poFile}`, 503);
      }
      const rows = csvRecords(readFileSync(poFile, "utf8"));
      for (const r of rows) {
        const id = pick(r, ["po_id", "采购单号", "单号"]);
        if (id !== poId) continue;
        const amountRaw = pick(r, ["amount_cny", "金额", "采购金额", "amount"]);
        const amount = Number(amountRaw);
        const policy = pick(r, ["freight_policy", "shipping_policy", "运费约定"]);
        return {
          po_id: id,
          vendor: pick(r, ["vendor", "供应商"]),
          item: pick(r, ["item", "品名", "商品"]),
          amount_cny: Number.isFinite(amount) ? amount : 0,
          status: pick(r, ["status", "状态"]) || "待核销",
          requester: pick(r, ["requester", "申请人", "经办人"]) || "财务部",
          ...(policy ? { freight_policy: policy } : {}),
        };
      }
      return undefined;
    },

    lookupVendor(name: string): VendorRecord | undefined {
      if (!existsSync(vendorFile)) {
        throw new ToolError("LEDGER_NOT_FOUND", `vendors CSV not found: ${vendorFile}`, 503);
      }
      const rows = csvRecords(readFileSync(vendorFile, "utf8"));
      for (const r of rows) {
        const vName = pick(r, ["name", "供应商", "名称"]);
        if (vName !== name) continue;
        const phone = pick(r, ["phone", "电话"]);
        const contact = pick(r, ["contact", "联系人"]) || phone || "";
        return {
          name: vName,
          dingtalk_id: pick(r, ["dingtalk_id", "钉钉ID", "dingtalk"]),
          contact,
          ...(phone ? { phone } : {}),
        };
      }
      return undefined;
    },
  };
}
