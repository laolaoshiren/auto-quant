# 部署目录

这个目录是**给服务器用的**，不是给开发用的。它只包含运行所需的五个文件：

| 文件 | 作用 |
|---|---|
| `up.sh` | **一条命令**：拉取最新镜像并启动/更新服务 |
| `install.sh` | 首次在新服务器上把 Docker（及 compose 插件）装好 |
| `docker-compose.yml` | 服务定义（端口、数据卷、日志轮转、健康检查） |
| `.env.example` | 配置模板；`up.sh` 首次运行会自动生成 `.env` 并填入随机密钥 |
| `README.md` | 本文件：部署步骤与排错 |

服务以 **Docker 镜像**运行，不在服务器上装 Node、不拉源码、不构建。

---

## 开始

### 一键安装（推荐）

在一台全新服务器上，一条命令：

```bash
curl -fsSL https://raw.githubusercontent.com/laolaoshiren/auto-quant/main/deploy/install.sh | bash
```

它会把所有准备工作做完：识别系统、补齐基础工具、**安装 Docker**、
生成配置与密钥、拉取镜像、启动并等待健康检查通过。

**不需要任何预先安装，也不需要令牌。**

### 手动方式

如果你想自己控制每一步：

```bash
git clone --depth 1 https://github.com/laolaoshiren/auto-quant.git /opt/autoquant
cd /opt/autoquant/deploy
./install.sh          # 装 Docker + 部署
```

或者已经装好 Docker，只想跑部署：

```bash
./up.sh
```

> `install.sh` 负责**把环境准备好**（含安装 Docker），`up.sh` 负责**部署与更新**。
> 日常更新版本只需要跑 `./up.sh`。

### 首次运行会发生什么

无论用哪种方式，`up.sh` 首次运行都会自动：

1. 检查 Docker 是否可用
2. 生成 `.env`，包含随机的主密钥、JWT 密钥、管理员用户名与密码 —— **并把凭据打印出来**
3. 拉取最新镜像
4. 启动容器，等待健康检查通过
5. 打印访问地址与登录信息

**重复运行是安全的**：只会把服务更新到最新镜像，不会动数据。

---

## 常用命令

```bash
./up.sh              # 拉取最新镜像并（重新）启动 —— 日常就用这条
./up.sh logs         # 跟随日志
./up.sh status       # 查看状态、健康检查、接口响应
./up.sh backup       # 备份数据卷，.env 中的主密钥须单独保管
./up.sh reset-password   # 忘记密码时重置为 .env 中的凭据
./up.sh import <dir> # 把旧的 data/ 目录导入数据卷（从源码部署迁移过来时用）
./up.sh down         # 停止（数据保留）
./up.sh help         # 帮助
```

`reset-password` 在主容器运行或停止时均使用一次性容器，读取当前部署目录的 `.env`，挂载原数据卷。请先确认镜像版本与数据卷匹配，且配置了 `ADMIN_USERNAME` 和 `ADMIN_PASSWORD`。重置会撤销旧登录令牌，保留交易所凭据。更新旧安装时，须同步更新 `up.sh` 与镜像，安装器会保留已存在的脚本。

---

## 一次性：让镜像可公开拉取（仅自建部署需要）

镜像的可见性与仓库是**独立**的。即使仓库已开源，GHCR 上的包仍然可能是私有的
（它是在仓库还私有时首次推送的），此时 `install.sh` 会要求一次 `docker login`。

**这一步无法由 CI 自动完成**（试过：Actions 的 `GITHUB_TOKEN` 是 GitHub App 的
安装令牌，不能管理用户命名空间下的包；而维护者的个人令牌通常没有
`read:packages` scope）。所以它需要在网页上点一次：

> 头像 → **Your packages** → `auto-quant` → 右侧 **Package settings**
> → 最下方 **Danger Zone** → **Change visibility** → 选 `Public` → 输入包名确认

改完之后，匿名拉取即可成功，一键安装不再需要任何令牌。
验证方法（不需要凭据）：

```bash
docker manifest inspect ghcr.io/<owner>/auto-quant:latest > /dev/null && echo "可匿名拉取"
```

`install.sh` 用的就是这个判断 —— 匿名拉取成功就跳过登录步骤。

---
## 从「源码 + systemd」迁移过来

如果之前是用源码运行、systemd 托管的，数据在原来的 `data/` 目录里。
**不要直接切换** —— 新的数据卷是空的，切换后会看到一个全新的空系统。

```bash
# 1. 停掉旧服务，避免数据库处于写入状态
sudo systemctl stop autoquant && sudo systemctl disable autoquant

# 2. 把旧数据导入数据卷
./up.sh import /opt/autoquant/data

# 3. 启动
./up.sh

# 4. 确认无误后再删除旧目录（先留一段时间作为回退路径）
```

`import` 会**自动对齐主密钥**。这一点很关键：`.env` 里的 `MASTER_KEY` 优先于
`data/.master.key`，而 `up.sh` 首次运行会生成一个新的 —— 不对齐的话，
账户和历史都在，但**所有交易所凭据都解不开**，症状是控制台显示
「无法读取该账户的 API 凭据」，完全指不到真正的原因。

---

## 访问控制台

默认只绑宿主机 `127.0.0.1`，公网不可直接访问。用 SSH 隧道：

```bash
ssh -L 27137:127.0.0.1:27137 <你的服务器>
# 然后浏览器打开 http://127.0.0.1:27137
```

要对外提供访问，**正确做法是在前面加反向代理 + HTTPS**，而不是把
`BIND_ADDRESS` 改成 `0.0.0.0`。详见 [`../docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md)。

---

## 配置

所有配置都在 `.env` 里（首次运行自动生成，已 gitignore）。常用项：

| 变量 | 默认 | 说明 |
|---|---|---|
| `BINANCE_USE_TESTNET` | `true` | **最容易出错的一项**。`false` = 实盘真实资金；两者界面完全一样 |
| `BIND_ADDRESS` | `127.0.0.1` | 改成 `0.0.0.0` 会让控制台对公网开放 |
| `PORT` | `27137` | 宿主机端口 |
| `DRY_RUN` | `false` | `true` 时只模拟下单 |
| `GLOBAL_TRADING_DISABLED` | `false` | 全局熔断，`true` 时拒绝启动任何机器人 |
| `AUTOQUANT_IMAGE` | `ghcr.io/.../auto-quant:latest` | 锁定版本时改成具体 tag |
| `MASTER_KEY` / `JWT_SECRET` | 自动生成 | **迁移时不要覆盖**，见上文 |
| `ADMIN_PASSWORD` | 自动生成 | 首次启动创建 owner 账户用 |

---

## 镜像从哪来

当前仓库没有自动构建和推送镜像的工作流。部署前请确认指定的镜像标签已发布，或使用本地构建的镜像，详见[部署指南](../docs/DEPLOYMENT.md)。

---

## 数据与备份

数据在 Docker 命名卷 `autoquant-data` 里，包含：

- SQLite 数据库（账户、凭据密文、交易历史、决策审计）
- 使用文件密钥时的 `.master.key` / `.jwt.secret`
- 服务日志

> ⚠️ `./up.sh backup` 仅打包数据卷。默认安装的 `MASTER_KEY` 保存在部署目录的 `.env` 中，须另行安全备份，恢复时使用原值才能解密交易所凭据。
> 卷内可能含文件密钥与加密凭据，请勿把备份放进共享目录或代码仓库。

这个卷丢失 = 交易所凭据与全部交易历史丢失，且无法恢复。
