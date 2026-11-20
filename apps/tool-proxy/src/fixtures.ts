// Mock business systems' data. Deterministic so demos and tests are reproducible.

export const REPO_FILES: Record<string, string> = {
  "src/orders/service.ts": `import { Order } from "./types";

export function orderTotal(order: Order): number {
  const subtotal = order.items.reduce((s, i) => s + i.price * i.qty, 0);
  // BUG: order.coupon is optional, but we read .discount unconditionally.
  return subtotal - order.coupon.discount;
}
`,
  "src/orders/types.ts": `export interface Coupon { code: string; discount: number }
export interface Item { sku: string; price: number; qty: number }
export interface Order { id: string; items: Item[]; coupon?: Coupon }
`,
  "src/orders/service.test.ts": `import { orderTotal } from "./service";
test("total without coupon", () => {
  expect(orderTotal({ id: "1", items: [{ sku: "a", price: 10, qty: 2 }] })).toBe(20);
});
`,
  "CONTRIBUTING.md": `# Contributing\n- Run \`pnpm test\` before opening a PR.\n`,
};

export const LOGS: Record<string, string[]> = {
  "order-api": [
    "2026-11-20T09:58:03Z INFO  POST /orders 201",
    "2026-11-20T10:01:12Z ERROR TypeError: Cannot read properties of undefined (reading 'discount')",
    "2026-11-20T10:01:12Z ERROR     at orderTotal (src/orders/service.ts:6:28)",
    "2026-11-20T10:01:12Z ERROR     at POST /orders/checkout (src/api/checkout.ts:41:19)",
    "2026-11-20T10:01:12Z INFO  order=ORD-88213 has no coupon field",
    "2026-11-20T10:03:44Z ERROR TypeError: Cannot read properties of undefined (reading 'discount')",
  ],
  "payment-gw": ["2026-11-20T10:00:00Z INFO  healthy"],
};

export interface PurchaseOrder {
  po_id: string; vendor: string; item: string; amount_cny: number; status: string; requester: string;
  freight_policy?: string;
}
export const PURCHASE_ORDERS: Record<string, PurchaseOrder> = {
  "PO-2026-0417": {
    po_id: "PO-2026-0417", vendor: "闲鱼回收商·老周", item: "二手办公椅 x4", amount_cny: 1280,
    status: "待核销", requester: "李敏", freight_policy: "运费实报实销（凭单据）",
  },
  "PO-2026-0398": {
    po_id: "PO-2026-0398", vendor: "晨光文具", item: "打印纸 x20 箱", amount_cny: 2400,
    status: "已核销", requester: "王强",
  },
};

export const VENDORS: Record<string, { name: string; dingtalk_id: string; contact: string }> = {
  "闲鱼回收商·老周": { name: "闲鱼回收商·老周", dingtalk_id: "ext_laozhou", contact: "138****0021" },
  "晨光文具": { name: "晨光文具", dingtalk_id: "ext_chenguang", contact: "021-****-8800" },
};
