# acp-deployer 验收标准（QA）

## 构建与打包阶段
1. 工作区原有并行未提交源码文件零丢失、零回滚（`git status --porcelain` 前后对照，仅允许预期的构建/打包产物与任务目录报告）。
2. `@scottzx/1acp`、`@1agents/acp-service`、`@1agents/dsh-acp` 构建与嵌入（`embed-runtime.mjs`、`embed-dsh.mjs`）退出码均为 0。
3. `node scripts/verify-package-build.mjs` 退出码为 0。
4. 打包产物 `.tgz` 路径、字节大小与 SHA-256 明确记录且可复核。

## 上线实测阶段
1. `:36812` `acp-service` `/health` 返回 `status: "ok"`，且实测目标新路由与异常分支状态码均符合契约。
2. DSH Desktop 后端 `:3470` 在线且加载目标客户端/服务端 bundle，A2A gateway `:36814` `/health` 为 `status: "ok"`；DSH 0.3 token 鉴权下可经 token gateway `:3471`/`:3472` 代理核验。
3. 实测日志与报告不含任何真实 token、Authorization 或敏感凭据。
