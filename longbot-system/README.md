<p align="center">
  <h1 align="center">龙虾馆</h1>
  <p align="center">企业级 OpenClaw AI Agent 管理平台</p>
</p>
 

---

# 企业场景

OpenClaw 就是一个 个人猎头公司，天天在一些招聘app里去检索，最后把符合要求的主动搜索出来，推给主人。这个效率提高很多


# 项目介绍

## 1. 项目背景与目标

龙虾馆是基于 [OpenClaw](https://github.com/anthropics/openclaw)（🦞）构建的全功能管理平台。OpenClaw 作为开源 AI Agent 网关，缺少企业级多实例管理、组织权限、审计等能力。本项目旨在解决以下核心问题：

- **多实例管控**：企业通常需部署多个 OpenClaw 实例，缺乏统一管控入口
- **组织与权限**：需要部门隔离、角色分级、操作审计
- **技能与 Agent 复用**：跨实例共享技能包和 Agent 配置
- **生产就绪**：Docker 一键部署、健康监控、自动恢复

建设目标：提供生产可用的企业级 OpenClaw 管理平台，支持多实例、多用户、多模型，并具备完整审计与权限体系。

## 2. 项目应用场景

- **企业 AI 服务统一入口**：多个业务线或部门共享同一套 OpenClaw 基础设施，通过统一面板管理实例和 Agent
- **多租户 SaaS 形态**：按部门/租户隔离实例与资源，支持 RBAC 权限和审计日志
- **技能与 Agent 市场**：基于 ClawHub 的公共技能市场，支持安装、开发、发布与版本管理
- **混合部署与外部接入**：既有 Docker 容器一键创建，也可通过 URL + Token 接入已有 OpenClaw 实例
- **开发与运维**：IDE 风格配置编辑、实时日志、健康监控、实例启停与恢复

## 3. 核心功能概述

- **AI 对话**：多会话管理、流式输出、思考过程展示、图片附件、上下文管理
- **Agent 管理**：跨实例浏览与创建、克隆、三级分类、文件管理与可视化配置编辑
- **Skills 市场**：ClawHub 集成、搜索安装更新、IDE 编辑、版本管理与作用域控制
- **多实例管理**：Docker 一键创建、外部网关接入、健康监控与自动恢复、启停与日志
- **组织与权限**：RBAC 角色、部门隔离、审计日志与 CSV 导出
- **平台能力**：中英文国际化、移动端适配、PWA 支持、多模型支持、Docker 一键部署

## 4. 主要技术栈

| 层级 | 技术 |
|------|------|
| 编程语言 | TypeScript |
| 框架 | Next.js 16 (App Router, Turbopack) |
| 前端 | React 19, Tailwind CSS 4, shadcn/ui |
| 状态管理 | Zustand 5, TanStack Query v5 |
| 数据库 | PostgreSQL 17 + Prisma 7 (Driver Adapter) |
| 缓存 / 中间件 | Redis 7 (ioredis) |
| 认证 | RS256 JWT (jose) + bcryptjs |
| 网关通信 | WebSocket (ws) + Docker API (dockerode) |
| 数据验证 | Zod 4 |

## 5. 系统界面预览

- 登录页面![image-20260309154314845](images/image-20260309154314845.png)
- 首页仪表盘：!![image-20260309154359464](images/image-20260309154359464.png)
- AI 对话![image-20260309154407889](images/image-20260309154407889.png)
- Agent 管理：![image-20260309154418466](images/image-20260309154418466.png)
- Skills 市场：![image-20260309154430192](images/image-20260309154430192.png)
- 实例管理：![image-20260309154440286](images/image-20260309154440286.png)
- 配置编辑：![image-20260309154450380](images/image-20260309154450380.png)

## 6. 项目使用指南

### 6.1 环境要求

- 操作系统：Linux / macOS / Windows（建议 Linux）
- 运行环境：Node.js ≥ 20（本地开发）；Docker + Docker Compose（生产部署）
- 依赖组件：PostgreSQL 17、Redis 7、Docker Engine（用于创建 OpenClaw 实例）

### 6.2 启动步骤

**Docker Compose 部署（推荐）**

```bash
git clone https://www.gitcc.com/xujinrang/longbot-system
cd 龙虾馆
bash setup.sh
```

脚本将自动生成 JWT 密钥与加密密钥、可选配置 Nginx HTTPS、启动 PostgreSQL / Redis / 龙虾馆并初始化数据库。

**本地开发**

```bash
git clone https://www.gitcc.com/xujinrang/longbot-system
cd 龙虾馆
npm install

docker compose up -d

cp .env.example .env
node scripts/generate-keys.mjs

npx prisma generate
npx prisma db push
npx tsx prisma/seed.ts

npm run dev
```

### 6.3 访问地址

| 类型 | 地址 |
|------|------|
| Web 管理页面 | `http://localhost:3100` 或 `http://<your-host>:3100` |
| HTTPS（启用 Nginx 时） | `https://<NGINX_SERVER_NAME>` |

端口可通过环境变量 `APP_PORT` 修改，默认 `3100`。

### 6.4 默认账号说明

| 字段 | 默认值 |
|------|--------|
| 邮箱 | maintainer@example.com|
| 密码 | `Admin@123456` |

管理员在 prisma/seed.ts 文件设置


> 生产环境部署后请务必修改默认密码。

## 7. 典型使用流程

1. 登录管理面板：访问 `http://localhost:3100`，使用默认账号登录
2. 配置模型 API 密钥：进入 **资源管理**，创建模型资源（Anthropic、OpenAI、DeepSeek 等），可选设为默认
3. 部署 OpenClaw 实例：进入 **实例管理**，选择 Docker 模式或外部网关模式，等待状态为 ONLINE
4. 开始对话：进入 **AI 对话**，选择实例下的 Agent，发起对话

```
✅ 登录 → 配置 API Key → 创建实例 → 开始对话（约 3 分钟）
```

