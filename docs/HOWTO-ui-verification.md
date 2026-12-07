# UI 验证方法

> 2026-12-06 更新：已彻底废止旧版 `playwright-core` 无头脚本（`ui-smoke` / `ui-audit` 等已删除）及已退役的 `ai_team` 看板验收流程；UI 改动与线上页面巡检统一使用 **Antigravity 内置真实浏览器（`browser` 子代理）**直连目标页做交互与视觉验收。
>
> ⚠️ 仓库约定（`docs/AGENTS.md` §3.2）：**说"这个页面好了"之前，必须在真实浏览器里点过它。**
> 编译通过不等于能用。

---

## 1. 标准验证方式（内置浏览器 + 用完即关）

1. **直接访问线上或本地独立调试页**（线上优先；本地开发验证用独立端口 + 独立 `DATA_DIR`，不干扰用户实例）；
2. **保护用户标签页、单调试页复用**：若右侧已有用户手动打开的标签页，须单独新建 1 个调试标签页并全程复用它，绝不覆盖或关闭用户手动页签；
3. **核心核验清单**：
   - **主链路渲染**：`/` 总览、`/traders` 机器人列表、`/traders/<id>` 详情页完整渲染，无白屏、无横向滚动溢出；
   - **控制台与网络**：0 Console Error、0 意外 `401`/`500` 报错，静态资源优先命中 `.br`/`.gz` 预压缩；
   - **切页与刷新性能（零串行瀑布 / 零假停更）**：
     - 从后台标签页切回前台后状态立即追平，不出现误报「状态停更」黄条（真实 `systemError` 仍须正常告警）；
     - 从详情页切回 `/traders` 列表时，全部机器人的净值迷你曲线均有真实多点曲线（不得退化成 2 点直线或空白虚线）；
     - 币种图标首帧立即渲染本地色标首字母底图，外链加载慢时不出现空白占位；
   - **主题与交互**：深色 / 浅色两套主题对比度、徽章、卡片层次一致；表单提交、弹窗开关、筛选/排序、刷新后状态落库一致。
4. **验收收尾铁律（保护用户页签）**：
   - 完成页面验收后，**只关闭本次由 `browser` 子代理自己新建的调试标签页**；**用户手动打开的标签页严禁自动关闭**（若直接复用了用户页签，则不得调用 `page.close()`）；
   - 随后再释放该 `browser` 子代理以回收内存。

---

## 2. 本地端口转发排查：旧隧道进程残留会让检查**假失败**

### 症状

同一枚 token 用 `curl` 直连后端 `/api/auth/me` 返回 `200`，但经本地转发端口访问页面却全路由跳转 `/login` 或返回旧版本。

### 根因

本地有残留的 `ssh` 隧道进程占着同一端口，新隧道因端口占用退出，请求仍被旧残留隧道发往历史连接；若本机同时开启代理软件（如 Clash `198.18.0.0/15` fake-IP 段），同名域名在不同时刻可能解析到不同出口。

### 修法

```powershell
# 每次建隧道前先清掉残留，再改用全新本地端口
Get-Process ssh -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 2
ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -N -L 27201:172.17.0.1:27137 <server-alias>
```

**判据**：先确认 `/api/health` 与 `/api/auth/me` 均返回 `200`，再进入页面验收；否则先修隧道，不要误判产品代码。

---

## 3. 离线签发测试用 owner token 的两个坑

如需在独立调试实例中通过 `signToken` 构造测试 token，注意两点：

```ts
// 坑①：JWT secret 优先读环境变量 JWT_SECRET，否则读 <数据目录>/.jwt.secret
const secret = readFileSync('<数据目录>/.jwt.secret', 'utf8').trim();

// 坑②：credAt 必须通过 users.credentialsChangedAt(id) 读取并归一化为数字，
//      避免空字符串 "" 与 0 不等导致令牌被误判为已撤销
const credAt = users.credentialsChangedAt(id) ?? 0;

signToken({ sub: id, username, role, credAt }, secret);
```

token 有效期 30 天并带滑动续期（剩余不足一半时响应头返回 `x-refreshed-token`），连续自动化调试时按需读取续期头或重新签发即可。
