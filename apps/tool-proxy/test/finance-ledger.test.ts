import { approvalProof } from "@ll/durable-kernel";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFileFinanceLedger,
  createLiveDingTalkSender,
  createProxyApp,
  parseCsv,
  ProxyDb,
  Vault,
} from "../src/index.js";

const SECRET = "appr-secret";
const TOKEN = "host-finance-token";
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe("finance zero-modification CSV/TSV ledger", () => {
  it("parses UTF-8 BOM, quoted commas, and Chinese headers; serves PO & vendor lookups", async () => {
    const rows = parseCsv('\uFEFF"po_id","vendor","amount_cny"\n"PO-1","A, Inc.",1200\n');
    expect(rows).toEqual([
      ["po_id", "vendor", "amount_cny"],
      ["PO-1", "A, Inc.", "1200"],
    ]);

    const dir = mkdtempSync(join(tmpdir(), "ledger-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "purchase_orders.csv"),
      "\uFEFF采购单号,供应商,品名,采购金额,运费约定,状态,申请人\nPO-2026-9001,宏远办公,升降桌 x2,3600,含运费,待核销,陈财务\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "vendors.csv"),
      "\uFEFF供应商,联系人,钉钉ID,电话\n宏远办公,陈经理,ext_hongyuan,139****9999\n",
      "utf8",
    );

    const db = new ProxyDb(":memory:");
    const app = createProxyApp({
      domain: "finance",
      db,
      approvalSecret: SECRET,
      callers: { [TOKEN]: { name: "host-finance" } },
      financeLedger: createFileFinanceLedger(dir),
    });

    const poRes = await app.request("/v1/tools/get_purchase_order", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "x-task-id": "ap-9" },
      body: JSON.stringify({ args: { po_id: "PO-2026-9001" } }),
    });
    expect(poRes.status).toBe(200);
    expect((await poRes.json()).result).toEqual({
      po_id: "PO-2026-9001",
      vendor: "宏远办公",
      item: "升降桌 x2",
      amount_cny: 3600,
      status: "待核销",
      requester: "陈财务",
      freight_policy: "含运费",
    });

    const vRes = await app.request("/v1/tools/lookup_vendor", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "x-task-id": "ap-9" },
      body: JSON.stringify({ args: { name: "宏远办公" } }),
    });
    expect(vRes.status).toBe(200);
    expect((await vRes.json()).result).toEqual({
      name: "宏远办公",
      dingtalk_id: "ext_hongyuan",
      contact: "陈经理",
      phone: "139****9999",
    });

    const missing = await app.request("/v1/tools/get_purchase_order", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}`, "x-task-id": "ap-9" },
      body: JSON.stringify({ args: { po_id: "PO-NONE" } }),
    });
    expect(missing.status).toBe(404);
  });
});

describe("finance live DingTalk outbound sender", () => {
  it("gates outbound DingTalk send behind ApprovalProof v2, sends idempotently, and never leaks secrets", async () => {
    const calls: string[] = [];
    const sender = createLiveDingTalkSender({
      apiBase: "https://dingtalk.internal",
      robotCode: "robot-ap",
      fetch: (async (url: any, init: any) => {
        calls.push(`${init.method} ${url}`);
        if (String(url).endsWith("/oauth2/accessToken")) {
          return new Response(JSON.stringify({ accessToken: "tk-fin", expireIn: 7200 }), { status: 200 });
        }
        return new Response(JSON.stringify({ processQueryKey: "dt-msg-001" }), { status: 200 });
      }) as typeof fetch,
    });

    const db = new ProxyDb(":memory:");
    const vault = new Vault({
      ERP_API_KEY: "erp-live-secret-12345",
      DINGTALK_APP_KEY: "dt-app-key-12345",
      DINGTALK_APP_SECRET: "dt-app-secret-12345",
    });
    const app = createProxyApp({
      domain: "finance",
      db,
      vault,
      approvalSecret: SECRET,
      callers: { [TOKEN]: { name: "host-finance" } },
      dingtalkSender: sender,
    });

    const args = { to: "ext_hongyuan", text: "请核对 PO-2026-9001 差额" };
    // Without approval proof -> 403
    const unapproved = await app.request("/v1/tools/dingtalk_send_message", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
        "x-task-id": "ap-9",
        "idempotency-key": "ap-9:d1",
      },
      body: JSON.stringify({ args }),
    });
    expect(unapproved.status).toBe(403);
    expect(calls).toHaveLength(0);

    // With approval proof -> sends once and replays idempotently
    const proof = approvalProof(SECRET, { domain: "finance", taskId: "ap-9", outboxId: "ob-9", tool: "dingtalk_send_message", args });
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
      "x-task-id": "ap-9",
      "idempotency-key": "ap-9:d1",
      "x-outbox-id": "ob-9",
      "x-approval-proof": proof,
    };
    const r1 = await app.request("/v1/tools/dingtalk_send_message", { method: "POST", headers, body: JSON.stringify({ args }) });
    expect(r1.status).toBe(200);
    const body1 = await r1.json();
    expect(body1.result).toEqual({ message_id: "dt-msg-001", to: "ext_hongyuan" });
    expect(JSON.stringify(body1)).not.toContain("dt-app-secret-12345");

    const r2 = await app.request("/v1/tools/dingtalk_send_message", { method: "POST", headers, body: JSON.stringify({ args }) });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("idempotent-replay")).toBe("true");
    expect(calls).toHaveLength(2); // token + 1 send
  });
});
