// 驾驶舱 HTML 渲染：纯字符串拼接，所有 CSS/SVG/JS 内联，不依赖任何 CDN。
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
const ZONE = { "trusted-secret": "可信 · 持密钥", untrusted: "不可信", neutral: "中立" };
const STATUS = { pass: { icon: "✔", text: "通过", cls: "pass" }, fail: { icon: "✘", text: "违规", cls: "fail" }, uncovered: { icon: "◌", text: "未覆盖", cls: "unc" } };
const TYPE = { static: "静态规则", symbol: "符号扫描", test: "测试映射", uncovered: "无守护" };
const NW = 196, NH = 70;

// ---------- 几何 ----------
function clip(cx, cy, hw, hh, tx, ty, gap = 0) {
  const dx = tx - cx, dy = ty - cy;
  if (!dx && !dy) return [cx, cy];
  const t = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
  const len = Math.hypot(dx, dy);
  return [cx + dx * t + (dx / len) * gap, cy + dy * t + (dy / len) * gap];
}
const f = (n) => Math.round(n * 10) / 10;
function curve(a, b, bend, via) {
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const cxy = via ?? [mx + (-(b.y - a.y) / len) * bend, my + ((b.x - a.x) / len) * bend];
  const s = clip(a.x, a.y, a.hw, a.hh, cxy[0], cxy[1], 2);
  const e = clip(b.x, b.y, b.hw, b.hh, cxy[0], cxy[1], 6);
  const straight = !via && !bend;
  return { d: straight ? `M${f(s[0])},${f(s[1])} L${f(e[0])},${f(e[1])}` : `M${f(s[0])},${f(s[1])} Q${f(cxy[0])},${f(cxy[1])} ${f(e[0])},${f(e[1])}`, s, e, c: cxy };
}

// ---------- 雷达 ----------
function radar(m) {
  const { services, imports, results, invariants, http } = m;
  const nodes = Object.fromEntries(services.nodes.map((n) => [n.id, { ...n, hw: (n.w ?? NW) / 2, hh: (n.h ?? NH) / 2 }]));
  const byPkg = (pkg) => services.nodes.filter((n) => n.package === pkg).map((n) => nodes[n.id]);
  const pkgOfFile = (p) => (/^(apps|packages)\/[^/]+\//.test(p ?? "") ? p.split("/").slice(0, 2).join("/") : null);
  const pairNodes = (fromPkg, toPkg) => {
    const out = [];
    for (const a of byPkg(fromPkg)) for (const b of byPkg(toPkg)) if (!(a.domain && b.domain && a.domain !== b.domain)) out.push([a, b]);
    return out;
  };

  // import 边
  const imp = new Map(); // key fromId>toId
  const addImp = (a, b, info) => {
    const k = `${a.id}>${b.id}`;
    if (!imp.has(k)) imp.set(k, { a, b, files: [], violations: [], typeOnly: true });
    const e = imp.get(k);
    if (info.files) e.files.push(...info.files);
    if (info.typeOnly === false) e.typeOnly = false;
    if (info.violation) e.violations.push(info.violation);
  };
  for (const e of imports.prod) for (const [a, b] of pairNodes(e.from, e.to)) addImp(a, b, { files: e.files, typeOnly: e.typeOnly });
  const badNodes = new Map();
  const markNode = (id, why) => { if (!badNodes.has(id)) badNodes.set(id, []); badNodes.get(id).push(why); };
  for (const inv of invariants) {
    const r = results.get(inv.id);
    if (r.status !== "fail") continue;
    for (const d of r.details) {
      if (inv.type === "static" && d.kind === "violation") {
        const fp = pkgOfFile(d.from), tp = pkgOfFile(d.to) ?? (d.to?.startsWith("@ll/") ? null : null);
        if (fp && tp && fp !== tp) for (const [a, b] of pairNodes(fp, tp)) addImp(a, b, { violation: `${inv.id} ${d.rule}: ${d.from} → ${d.to}`, files: [d.from], typeOnly: false });
        else if (fp) for (const n of byPkg(fp)) markNode(n.id, `${inv.id} ${d.rule}: ${m.describeDetail(d)}`);
      }
      if (inv.type === "symbol") {
        const fp = pkgOfFile(d.file);
        const kern = services.nodes.find((n) => n.package === "packages/durable-kernel");
        if (fp && kern) for (const a of byPkg(fp)) addImp(a, nodes[kern.id], { violation: `${inv.id} ${inv.symbol} 越界：${d.file}:${d.line}`, files: [d.file] });
        if (fp) for (const n of byPkg(fp)) markNode(n.id, `${inv.id}: ${d.file}:${d.line} 使用了 ${inv.symbol}`);
      }
    }
  }

  // 同一对节点之间的非库边分配弯曲度
  const pairCount = new Map();
  const pairKey = (a, b) => [a, b].sort().join("|");
  const nonLib = [...[...imp.values()].filter((e) => !e.b.library), ...http.map((e) => ({ a: nodes[e.from], b: nodes[e.to], http: e }))].filter((e) => e.a && e.b);
  for (const e of nonLib) pairCount.set(pairKey(e.a.id, e.b.id), (pairCount.get(pairKey(e.a.id, e.b.id)) ?? 0) + 1);
  const pairSeen = new Map();
  const bendFor = (a, b) => {
    const k = pairKey(a.id, b.id), n = pairCount.get(k) ?? 1, i = pairSeen.get(k) ?? 0;
    pairSeen.set(k, i + 1);
    if (n === 1) return 0;
    const sign = a.id < b.id ? 1 : -1; // 方向相反的两条边弯向两侧
    return sign * 22 * (Math.floor(i / 2) + 1);
  };

  const parts = [];
  // 禁行
  for (const fb of services.forbidden ?? []) {
    const a = nodes[fb.a], b = nodes[fb.b];
    if (!a || !b) continue;
    const s = clip(a.x, a.y, a.hw, a.hh, b.x, b.y, 4), e = clip(b.x, b.y, b.hw, b.hh, a.x, a.y, 4);
    const t = fb.t ?? 0.5;
    const px = s[0] + (e[0] - s[0]) * t, py = s[1] + (e[1] - s[1]) * t;
    parts.push(`<g class="forbid"><title>${esc(fb.label)}：两域之间不得有任何 import 或 HTTP 通路</title>
      <line x1="${f(s[0])}" y1="${f(s[1])}" x2="${f(e[0])}" y2="${f(e[1])}" />
      <circle cx="${f(px)}" cy="${f(py)}" r="11" /><line class="bar" x1="${f(px - 7)}" y1="${f(py + 7)}" x2="${f(px + 7)}" y2="${f(py - 7)}" />
      <text x="${f(px + 16)}" y="${f(py + 4)}">${esc(fb.label)}</text></g>`);
  }
  // import 边
  for (const e of imp.values()) {
    const bad = e.violations.length > 0;
    const title = `import：${e.a.name} → ${e.b.name}${e.typeOnly ? "（仅类型）" : ""}\n${[...new Set(e.files)].slice(0, 8).join("\n")}${bad ? "\n违规：\n" + e.violations.join("\n") : ""}`;
    let d;
    if (e.b.library) {
      const route = e.a.importRoute ?? [[e.a.x, e.a.y + e.a.hh], [e.a.x, e.b.y - e.b.hh]];
      const last = route[route.length - 1];
      d = `M${route.map((p) => p.join(",")).join(" L")}`;
      if (last[1] < e.b.y - e.b.hh) d = d; // 已到库条上沿
    } else d = curve(e.a, e.b, bendFor(e.a, e.b)).d;
    parts.push(`<path class="edge imp${bad ? " bad" : ""}${e.typeOnly ? " typeonly" : ""}" d="${d}" marker-end="url(#${bad ? "arrBad" : "arrImp"})"><title>${esc(title)}</title></path>`);
  }
  // HTTP 边
  for (const e of http) {
    const a = nodes[e.from], b = nodes[e.to];
    if (!a || !b) continue;
    const g = curve(a, b, e.bend ?? bendFor(a, b), e.via);
    const title = `HTTP：${a.name} ⇢ ${b.name}\n${e.label}\n依据：${e.basis}${e.ok ? "" : "\n⚠ 代码里找不到依据：\n" + e.problems.join("\n")}`;
    parts.push(`<path class="edge http${e.ok ? "" : " bad"}" d="${g.d}" marker-end="url(#${e.ok ? "arrHttp" : "arrBad"})"><title>${esc(title)}</title></path>`);
  }
  // 节点
  for (const n of Object.values(nodes)) {
    const bad = badNodes.get(n.id);
    const x = n.x - n.hw, y = n.y - n.hh;
    const sub = n.library ? "库 · 编译期链接（实线 = import）" : ZONE[n.zone] ?? n.zone;
    const nameY = n.library ? n.y - 2 : n.secrets ? n.y - 10 : n.y - 3;
    const title = `${n.name}\n信任区：${ZONE[n.zone] ?? n.zone}${n.package ? "\n包：" + n.package : ""}${n.secrets ? "\n持有：" + n.secrets : ""}${bad ? "\n违规：\n" + bad.join("\n") : ""}`;
    parts.push(`<g class="node z-${esc(n.zone)}${n.external ? " ext" : ""}${n.library ? " lib" : ""}${bad ? " bad" : ""}"><title>${esc(title)}</title>
      <rect x="${f(x)}" y="${f(y)}" width="${n.hw * 2}" height="${n.hh * 2}" rx="10" />
      <text class="nname" x="${n.x}" y="${nameY}" text-anchor="middle">${esc(n.name)}${bad ? " ✘" : ""}</text>
      <text class="nsub" x="${n.x}" y="${nameY + 17}" text-anchor="middle">${esc(sub)}</text>
      ${n.secrets ? `<text class="nsec" x="${n.x}" y="${nameY + 32}" text-anchor="middle">持有：${esc(n.secrets)}</text>` : ""}</g>`);
  }
  const W = services.canvas?.w ?? 1160, H = services.canvas?.h ?? 620;
  return `<svg class="radar" viewBox="0 0 ${W} ${H}" role="img" aria-label="服务架构雷达图">
    <defs>
      <marker id="arrImp" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="ah imp" /></marker>
      <marker id="arrHttp" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="ah http" /></marker>
      <marker id="arrBad" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="ah bad" /></marker>
    </defs>
    ${parts.join("\n")}
  </svg>`;
}

// ---------- 告警灯 ----------
function lampBody(inv, r, m) {
  const out = [`<p class="desc">${esc(inv.description)}</p>`];
  if (inv.type === "static") {
    out.push(`<h4>依据：dependency-cruiser 规则（.dependency-cruiser.cjs）</h4><ul>`);
    for (const rule of inv.rules) out.push(`<li><code>${esc(rule)}</code> — ${esc(m.arch.ruleComments[rule] ?? "（规则不存在！）")}</li>`);
    out.push(`</ul>`);
  }
  if (inv.type === "symbol") {
    out.push(`<h4>依据：符号扫描（scripts/cockpit/symbol-scan.mjs，TS AST）</h4>
      <p>符号 <code>${esc(inv.symbol)}</code>（来自 <code>${esc(inv.module)}</code>），扫描 <code>${esc(inv.roots.join(" "))}</code> 共 ${r.scannedFiles} 个文件；允许范围 ${inv.allowed.map((a) => `<code>${esc(a)}</code>`).join(" ")}。</p>
      <table class="mini"><tr><th>位置</th><th>方式</th><th>代码</th><th></th></tr>
      ${(r.usages ?? []).map((u) => { const ok = inv.allowed.some((a) => u.file.startsWith(a)); return `<tr class="${ok ? "" : "rowbad"}"><td><code>${esc(u.file)}:${u.line}</code></td><td>${esc(u.kind)}</td><td><code>${esc(u.text)}</code></td><td>${ok ? "✔ 允许" : "✘ 越界"}</td></tr>`; }).join("")}
      </table>`);
  }
  if (inv.type === "test") {
    out.push(`<h4>依据：vitest 用例（用例全名包含子串）</h4><table class="mini"><tr><th>包</th><th>子串</th><th>结果</th></tr>`);
    for (const d of r.details) {
      const hits = (d.hits ?? []).map((h) => `<div class="hit ${h.status === "passed" ? "" : "rowbad"}">${h.status === "passed" ? "✔" : "✘"} <code>${esc(h.file)}</code> › ${esc(h.fullName)}</div>`).join("");
      out.push(`<tr class="${d.outcome === "passed" ? "" : "rowbad"}"><td><code>${esc(d.package)}</code></td><td>「${esc(d.match)}」</td><td>${esc(d.text)}${hits}</td></tr>`);
    }
    out.push(`</table>`);
  }
  if (inv.type === "uncovered") out.push(`<h4>现状（没有任何检查或用例守着）</h4><ul>${(inv.evidence ?? []).map((e) => `<li>${esc(e)}</li>`).join("")}</ul>`);
  if (r.status === "fail" && inv.type !== "test" && r.details.length) {
    out.push(`<h4 class="badh">违规</h4><ul class="viol">${r.details.map((d) => `<li>${d.rule ? `<code>${esc(d.rule)}</code> ` : ""}${esc(m.describeDetail(d))}</li>`).join("")}</ul>`);
  }
  return out.join("\n");
}
function lamps(m) {
  return m.invariants.map((inv) => {
    const r = m.results.get(inv.id), s = STATUS[r.status];
    return `<details class="lamp ${s.cls}"><summary>
      <span class="dot" aria-hidden="true"></span><span class="lid">${esc(inv.id)}</span>
      <span class="ltitle">${esc(inv.title)}</span>
      <span class="lmeta"><span class="tbadge">${TYPE[inv.type] ?? esc(inv.type)}</span><span class="stext">${s.icon} ${s.text}</span></span>
    </summary><div class="lbody">${lampBody(inv, r, m)}</div></details>`;
  }).join("\n");
}

// ---------- 仪表 ----------
function gauges(m) {
  const maxLines = Math.max(...m.packages.map((p) => p.src.lines), 1);
  const maxTests = Math.max(...m.packages.map((p) => p.tests.total), 1);
  const rows = m.packages.map((p) => {
    const t = p.tests, zero = t.total === 0;
    // Same rule as build.mjs --strict: suite/hook errors and a non-zero vitest exit count as failures.
    const failed = Boolean(t.ran && (t.error || t.failed > 0 || (t.suiteErrors?.length ?? 0) > 0 || t.success === false || t.exitCode !== 0));
    const suiteSuffix = t.suiteErrors?.length ? `，${t.suiteErrors.length} 套件错误` : "";
    const exitSuffix = t.exitCode ? `（exit ${t.exitCode}）` : "";
    const testCell = zero
      ? failed
        ? `<span class="failtxt">✘ 0 个测试${suiteSuffix}${exitSuffix}</span><div class="note">${esc(t.error ?? t.suiteErrors?.[0] ?? t.reason ?? "")}</div>`
        : `<span class="zero">⚠ 0 个测试</span><div class="note">${esc(t.reason ?? t.error ?? "")}</div>`
      : `<div class="barwrap"><div class="bar tests${failed ? " badbar" : ""}" style="width:${(t.total / maxTests) * 100}%"></div></div><span class="num">${t.passed}/${t.total}</span>${failed ? `<span class="failtxt">✘ ${t.failed} 失败${suiteSuffix}${exitSuffix}</span>` : `<span class="oktxt">✔</span>`}`;
    return `<tr class="${zero ? "rowzero" : ""}"><td><b>${esc(p.name)}</b><div class="note"><code>${esc(p.dir)}</code></div></td>
      <td class="tcell">${testCell}</td><td class="r">${t.files}</td>
      <td class="lcell"><div class="barwrap"><div class="bar lines" style="width:${(p.src.lines / maxLines) * 100}%"></div></div><span class="num">${p.src.lines}</span></td>
      <td class="r">${p.src.files}</td><td class="r">${p.src.lines ? (t.total / (p.src.lines / 100)).toFixed(1) : "—"}</td></tr>`;
  }).join("");
  const tot = m.packages.reduce((a, p) => ({ t: a.t + p.tests.total, p: a.p + p.tests.passed, l: a.l + p.src.lines, f: a.f + p.src.files }), { t: 0, p: 0, l: 0, f: 0 });
  return `<table class="gauge"><thead><tr><th>包</th><th>测试（通过/总数）</th><th class="r">测试文件</th><th>src 行数</th><th class="r">src 文件</th><th class="r">测试 / 百行</th></tr></thead>
    <tbody>${rows}</tbody><tfoot><tr><td>合计</td><td><span class="num">${tot.p}/${tot.t}</span></td><td></td><td><span class="num">${tot.l}</span></td><td class="r">${tot.f}</td><td></td></tr></tfoot></table>
    <p class="note">src 行数 = 各包 <code>src/</code> 下 .ts/.tsx/.js 文件的物理行数（含空行和注释），不含 test/、dev/。测试数来自各包 <code>vitest run --reporter=json</code>。</p>`;
}

function httpTable(m) {
  const name = Object.fromEntries(m.services.nodes.map((n) => [n.id, n.name]));
  return `<table class="mini httpt"><thead><tr><th>边</th><th>用途</th><th>依据</th><th>代码证据</th></tr></thead><tbody>
    ${m.http.map((e) => `<tr class="${e.ok ? "" : "rowbad"}"><td>${e.ok ? "✔" : "✘"} ${esc(name[e.from] ?? e.from)} ⇢ ${esc(name[e.to] ?? e.to)}</td><td>${esc(e.label)}</td><td>${esc(e.basis)}</td>
      <td>${e.evidence.map((ev) => ev.ok ? `<div><code>${esc(ev.file)}:${ev.line}</code> <span class="snip">${esc(ev.snippet)}</span></div>` : `<div class="failtxt">✘ <code>${esc(ev.file)}</code> ${esc(ev.why)}：/${esc(ev.pattern)}/</div>`).join("")}</td></tr>`).join("")}
  </tbody></table>`;
}

const CSS = `
:root{--page:#f9f9f7;--surface:#fcfcfb;--raise:#ffffff;--ink:#0b0b0b;--ink2:#52514e;--ink3:#8a8984;--line:#e4e3de;
--good:#0ca30c;--warn:#fab219;--crit:#d03b3b;--goodtxt:#006300;--warntxt:#8a5a00;--crittxt:#b02a2a;
--z-trusted:#2a78d6;--z-untrusted:#d55181;--z-neutral:#8a8984;--imp:#52514e;--http:#2a78d6;color-scheme:light}
:root[data-theme=dark]{--page:#0d0d0d;--surface:#1a1a19;--raise:#222221;--ink:#f0efec;--ink2:#c3c2b7;--ink3:#8f8e86;--line:#383835;
--goodtxt:#5fd35f;--warntxt:#fab219;--crittxt:#f08a8a;--z-trusted:#3987e5;--z-untrusted:#d55181;--z-neutral:#8f8e86;--imp:#c3c2b7;--http:#6da7ec;color-scheme:dark}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--page:#0d0d0d;--surface:#1a1a19;--raise:#222221;--ink:#f0efec;--ink2:#c3c2b7;--ink3:#8f8e86;--line:#383835;
--goodtxt:#5fd35f;--warntxt:#fab219;--crittxt:#f08a8a;--z-trusted:#3987e5;--z-untrusted:#d55181;--z-neutral:#8f8e86;--imp:#c3c2b7;--http:#6da7ec;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--page);color:var(--ink);font:14px/1.55 system-ui,-apple-system,"PingFang SC","Noto Sans CJK SC","Microsoft YaHei",sans-serif}
code{font:12px/1.4 ui-monospace,"JetBrains Mono",Menlo,monospace;color:var(--ink2)}
.wrap{max-width:1500px;margin:0 auto;padding:24px 28px 48px}
header{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:16px;border-bottom:1px solid var(--line);padding-bottom:16px;margin-bottom:22px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:0 0 12px}h4{font-size:12px;color:var(--ink2);margin:14px 0 6px;font-weight:600}
.meta{color:var(--ink2);font-size:13px}.meta code{font-size:12px}.dirty{color:var(--warntxt);font-weight:600}
.chips{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.chip{background:var(--surface);border:1px solid var(--line);border-radius:999px;padding:5px 12px;font-size:13px;display:flex;gap:6px;align-items:center}
.chip .d{width:10px;height:10px;border-radius:50%}.chip b{font-variant-numeric:tabular-nums}
button.theme{background:var(--surface);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:5px 10px;cursor:pointer;font:inherit;font-size:13px}
section{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:18px 20px;margin-bottom:20px}
.sechead{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap}.sechead .note{margin:0}
.note{color:var(--ink3);font-size:12px}
.radar{width:100%;height:auto;display:block}
.radar .node rect{fill:var(--raise);stroke-width:2}
.radar .node.z-trusted-secret rect{stroke:var(--z-trusted);fill:color-mix(in srgb,var(--z-trusted) 10%,var(--raise))}
.radar .node.z-untrusted rect{stroke:var(--z-untrusted);fill:color-mix(in srgb,var(--z-untrusted) 10%,var(--raise))}
.radar .node.z-neutral rect{stroke:var(--z-neutral)}
.radar .node.ext rect,.radar .node.lib rect{stroke-dasharray:6 4}
.radar .node.bad rect{stroke:var(--crit);stroke-width:3}
.radar .nname{font-size:14px;font-weight:600;fill:var(--ink)}.radar .nsub{font-size:11px;fill:var(--ink2)}.radar .nsec{font-size:10px;fill:var(--ink2)}
.radar .edge{fill:none;stroke-width:1.6}.radar .edge.imp{stroke:var(--imp)}.radar .edge.imp.typeonly{stroke-dasharray:1 0;opacity:.75}
.radar .edge.http{stroke:var(--http);stroke-dasharray:7 5}
.radar .edge.bad{stroke:var(--crit);stroke-width:2.6}
.radar .edge:hover{stroke-width:3.2}
.radar .ah.imp{fill:var(--imp)}.radar .ah.http{fill:var(--http)}.radar .ah.bad{fill:var(--crit)}
.radar .forbid line{stroke:var(--crit);stroke-width:1.4;stroke-dasharray:2 5;opacity:.7}
.radar .forbid circle{fill:var(--raise);stroke:var(--crit);stroke-width:2.4}.radar .forbid .bar{stroke-dasharray:none;stroke-width:2.4;opacity:1}
.radar .forbid text{font-size:12px;fill:var(--crittxt);font-weight:600}
.legend{display:flex;flex-wrap:wrap;gap:8px 22px;font-size:12px;color:var(--ink2);margin-top:10px}
.legend span{display:inline-flex;align-items:center;gap:6px}.sw{width:16px;height:12px;border-radius:3px;border:2px solid}
.ln{width:28px;height:0;border-top:2px solid}
.lamps{display:grid;grid-template-columns:repeat(auto-fill,minmax(440px,1fr));gap:10px;align-items:start}
.lamp{border:1px solid var(--line);border-radius:10px;background:var(--raise);border-left:5px solid var(--c)}
.lamp.pass{--c:var(--good);--t:var(--goodtxt)}.lamp.fail{--c:var(--crit);--t:var(--crittxt)}.lamp.unc{--c:var(--warn);--t:var(--warntxt)}
.lamp summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:10px;padding:10px 12px}
.lamp summary::-webkit-details-marker{display:none}
.lamp .dot{flex:none;width:14px;height:14px;border-radius:50%;background:var(--c);box-shadow:0 0 0 3px color-mix(in srgb,var(--c) 22%,transparent)}
.lamp .lid{font:600 12px ui-monospace,monospace;color:var(--ink2);flex:none;width:28px}
.lamp .ltitle{flex:1;font-weight:600}
.lamp .lmeta{display:flex;gap:8px;align-items:center;flex:none}
.tbadge{font-size:11px;color:var(--ink2);border:1px solid var(--line);border-radius:6px;padding:1px 6px}
.stext{font-size:12px;font-weight:700;color:var(--t);min-width:58px;text-align:right}
.lbody{padding:0 14px 12px 50px;font-size:13px}.lbody .desc{margin:0;color:var(--ink2)}.lbody ul{margin:4px 0;padding-left:18px}
.badh{color:var(--crittxt)!important}.viol li{color:var(--crittxt)}
table{border-collapse:collapse;width:100%}th{text-align:left;font-size:12px;color:var(--ink2);font-weight:600;border-bottom:1px solid var(--line);padding:6px 8px}
td{border-bottom:1px solid var(--line);padding:6px 8px;vertical-align:top}.r{text-align:right;font-variant-numeric:tabular-nums}
.mini{table-layout:fixed}.mini td,.mini th{font-size:12px;padding:4px 6px;overflow-wrap:anywhere}.mini code{word-break:break-all}.hit{margin-top:2px}.rowbad td{color:var(--crittxt)}.rowbad td code{color:var(--crittxt)}
.gauge td{vertical-align:middle}.gauge .tcell,.gauge .lcell{display:flex;align-items:center;gap:8px;min-width:260px}
.barwrap{flex:1;height:10px;background:color-mix(in srgb,var(--ink3) 15%,transparent);border-radius:4px;overflow:hidden;max-width:240px}
.bar{height:100%;border-radius:0 4px 4px 0}.bar.tests{background:var(--z-trusted)}.bar.lines{background:var(--ink3)}.bar.badbar{background:var(--crit)}
.num{font-variant-numeric:tabular-nums;font-weight:600;min-width:56px}.oktxt{color:var(--goodtxt)}.failtxt{color:var(--crittxt);font-weight:600}
.rowzero td{background:color-mix(in srgb,var(--crit) 9%,transparent)}
.zero{color:var(--crittxt);font-weight:800;font-size:15px}
tfoot td{font-weight:600;border-bottom:none}
.snip{color:var(--ink3);font:11px ui-monospace,monospace}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:20px}@media (max-width:1100px){.cols{grid-template-columns:1fr}}
`;

export function renderHtml(m) {
  const counts = { pass: 0, fail: 0, uncovered: 0 };
  for (const r of m.results.values()) counts[r.status]++;
  const tests = m.packages.reduce((a, p) => ({ t: a.t + p.tests.total, p: a.p + p.tests.passed }), { t: 0, p: 0 });
  const httpBad = m.http.filter((e) => !e.ok).length;
  const ts = m.generatedAt;
  const pad = (n) => String(n).padStart(2, "0");
  const tz = -ts.getTimezoneOffset(), tzs = `UTC${tz >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(tz) / 60))}:${pad(Math.abs(tz) % 60)}`;
  const when = `${ts.getFullYear()}-${pad(ts.getMonth() + 1)}-${pad(ts.getDate())} ${pad(ts.getHours())}:${pad(ts.getMinutes())}:${pad(ts.getSeconds())} ${tzs}`;
  const testOnly = m.imports.test.map((e) => `<li><code>${esc(e.from)}</code> → <code>${esc(e.to)}</code>：${e.files.map((x) => `<code>${esc(x)}</code>`).join("、")}</li>`).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ll-agent 代码库驾驶舱</title>
<script>(function(){var h=location.hash.replace('#','');var t=h==='dark'||h==='light'?h:localStorage.getItem('cockpit-theme');if(t)document.documentElement.dataset.theme=t;})();</script>
<style>${CSS}</style></head><body><div class="wrap">
<header><div><h1>ll-agent 代码库驾驶舱</h1>
<div class="meta">生成时间 <b>${esc(when)}</b> · git HEAD <code>${esc(m.git.short)}</code>（${esc(m.git.branch)}）${m.git.dirty ? ' · <span class="dirty">⚠ 工作区有未提交改动</span>' : ""} · ${esc(m.git.subject)}</div></div>
<div class="chips">
<span class="chip"><span class="d" style="background:var(--good)"></span>✔ 通过 <b>${counts.pass}</b></span>
<span class="chip"><span class="d" style="background:var(--crit)"></span>✘ 违规 <b>${counts.fail}</b></span>
<span class="chip"><span class="d" style="background:var(--warn)"></span>◌ 未覆盖 <b>${counts.uncovered}</b></span>
<span class="chip">测试 <b>${tests.p}/${tests.t}</b></span>
<span class="chip">HTTP 边 <b>${m.http.length - httpBad}/${m.http.length}</b> 有代码依据</span>
<button class="theme" onclick="var r=document.documentElement,d=r.dataset.theme||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'),n=d==='dark'?'light':'dark';r.dataset.theme=n;localStorage.setItem('cockpit-theme',n)">◐ 切换亮/暗</button>
</div></header>

<section><div class="sechead"><h2>架构雷达</h2><span class="note">悬停边或节点看依据 · import 边由 dependency-cruiser 得出（只画 src/ 生产代码）· HTTP 边来自 docs/services.json 并已逐条对代码校验</span></div>
${radar(m)}
<div class="legend">
<span><i class="sw" style="border-color:var(--z-trusted);background:color-mix(in srgb,var(--z-trusted) 10%,transparent)"></i>可信区 · 持有密钥</span>
<span><i class="sw" style="border-color:var(--z-untrusted);background:color-mix(in srgb,var(--z-untrusted) 10%,transparent)"></i>不可信区（无密钥）</span>
<span><i class="sw" style="border-color:var(--z-neutral)"></i>中立</span>
<span><i class="sw" style="border-color:var(--z-neutral);border-style:dashed"></i>外部 / 库</span>
<span><i class="ln" style="border-color:var(--imp)"></i>import（实线）</span>
<span><i class="ln" style="border-color:var(--http);border-top-style:dashed"></i>HTTP（虚线）</span>
<span><i class="ln" style="border-color:var(--crit);border-top-width:3px"></i>违规 / 无代码依据（红）</span>
<span style="color:var(--crittxt)">⊘ 禁行：两域之间不得有通路</span>
</div></section>

<section><div class="sechead"><h2>告警灯 · ${m.invariants.length} 条不变量</h2><span class="note">来源 docs/invariants.json · 点开看说明和依据 · 绿 = 通过，红 = 违规或用例失败，琥珀 = 没有任何东西守着</span></div>
<div class="lamps">${lamps(m)}</div></section>

<section><div class="sechead"><h2>仪表</h2></div>${gauges(m)}</section>

<section><div class="sechead"><h2>HTTP 边校验</h2><span class="note">每条边的每个证据都是一条正则，必须在对应文件里匹配到；匹配不到就报警并在雷达上标红</span></div>${httpTable(m)}
<h4>仅测试代码中的跨包 import（不画在雷达上，不违反规则）</h4><ul class="note">${testOnly || "<li>无</li>"}</ul>
<p class="note">dependency-cruiser 扫描 ${m.arch.modules} 个模块、${m.arch.deps} 条依赖。</p></section>
</div></body></html>`;
}
