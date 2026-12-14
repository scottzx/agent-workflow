---
name: acp-deployer
description: 执行 1ACP 仓库构建、runtime/DSH 插件嵌入、包完整性校验、tarball 打包与上线后只读端点实测，同时严格保护并行未提交改动。
---

# 1ACP Deployer 操作指南

## 一、仓内构建与打包流程

执行前先记录 `git status --short` 基线；严禁执行 `git checkout --`、`git reset`、`git clean` 等破坏性命令。

1. 重建并嵌入 upstream runtime（如 `vendor/runtime` 缺失或过期）：
   ```bash
   pnpm --filter @scottzx/1acp build
   node scripts/embed-runtime.mjs
   ```
2. 构建并嵌入服务与 DSH 插件：
   ```bash
   pnpm --filter @1agents/acp-service build
   pnpm --filter @1agents/dsh-acp build
   node scripts/embed-dsh.mjs
   ```
3. 校验整包结构与一致性：
   ```bash
   node scripts/verify-package-build.mjs
   ```
4. 打包 `@1agents/acp-service` 到 `release/` 并计算 SHA-256：
   ```bash
   mkdir -p release
   pnpm --filter @1agents/acp-service pack --pack-destination release
   shasum -a 256 release/1agents-acp-service-*.tgz
   ```

## 二、上线后只读验收（实测阶段）

1. 检查常驻服务健康与新路由：
   - `curl -sS http://127.0.0.1:36812/health`
   - 对目标路由（如 `/agents/agy2/usage`、`/agents/antigravity/usage`、`/agents/codex/usage`）发起只读请求，记录 HTTP 状态码与结构化脱敏摘要。
2. 检查 DSH 宿主状态与已加载插件文件时间戳/内容摘要（只读），若受路径边界限制则如实标注边界并把可见结论写入报告。
