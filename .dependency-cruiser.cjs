/**
 * 架构静态规则（dependency-cruiser）。
 * 规则名被 docs/invariants.json 中 type=static 的不变量引用；改名时两边一起改。
 * 运行：pnpm check:arch（会同时跑 symbol 扫描）。
 */
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "host-src-no-service-import",
      severity: "error",
      comment:
        "domain-host/src 是不可信区，只能经 HTTP 调 tool-proxy / gateway / timer-service，不得 import 它们（devDependencies 里的这些包只给 test/ 用）。",
      from: { path: "^apps/domain-host/src/" },
      to: { path: "^(apps/(tool-proxy|gateway|timer-service)/|@ll/(tool-proxy|gateway|timer-service)($|/))" },
    },
    {
      name: "vault-only-in-tool-proxy",
      severity: "error",
      comment: "apps/tool-proxy/src/vault 持有业务系统密钥，只能被 tool-proxy 自己引用（深路径 import）。",
      from: { pathNot: "^apps/tool-proxy/" },
      to: { path: "^apps/tool-proxy/src/vault(\\.[cm]?[jt]s|/)" },
    },
    {
      name: "tool-proxy-pkg-only-in-tests",
      severity: "error",
      comment:
        "@ll/tool-proxy 的入口 re-export 了 Vault；除 tool-proxy 自身外，只有测试/开发代码（*/test/、*/dev/）可以 import 它，任何生产 src 都不行。",
      from: { path: "^(apps|packages)/[^/]+/src/", pathNot: "^apps/tool-proxy/" },
      to: { path: "^(apps/tool-proxy/|@ll/tool-proxy($|/))" },
    },
    {
      name: "kernel-no-apps",
      severity: "error",
      comment: "packages/durable-kernel 是底层库，不得 import 任何 apps/*。",
      from: { path: "^packages/durable-kernel/" },
      to: { path: "^(apps/|@ll/(tool-proxy|gateway|timer-service|domain-host|console)($|/))" },
    },
    {
      name: "console-no-server-import",
      severity: "error",
      comment:
        "console/src 是浏览器 UI，只应经 HTTP 调 gateway，不得 import 任何服务端包（含 type-only import；当前 console 用 src/types.ts 手抄类型）。",
      from: { path: "^apps/console/src/" },
      to: { path: "^(packages/|apps/(gateway|tool-proxy|domain-host|timer-service)/|@ll/)" },
    },
    {
      name: "no-circular",
      severity: "error",
      comment: "模块之间不得有循环依赖。",
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(^|/)(node_modules|dist|data)/" },
    // type-only import 也算依赖（console 规则需要）
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.base.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      extensions: [".ts", ".tsx", ".js", ".mjs", ".cjs", ".json"],
    },
  },
};
