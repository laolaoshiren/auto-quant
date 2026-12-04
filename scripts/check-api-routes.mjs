/**
 * 前后端接口对照 —— 前端 `api.ts` 声明的每个调用，后端 `server.ts` 是否真有那条路由。
 *
 * ## 为什么需要它
 *
 * 这个检查原来是**人工做的一次**（会话里对照两边清单），而它发现的东西值得每次
 * 都查：**前端调一条不存在的路由，只会在用户点下去的那一刻报错** ——
 * 类型系统看不见（`request<T>()` 只约束响应体），构建也看不见。
 *
 * ## 它检查两个方向，而第二个更要紧
 *
 * 1. **前端调了、后端没有** → 那是**坏掉的按钮**，每次点击都会失败。
 * 2. **后端有、前端没调** → 多数是给外部用的（首次注册、兼容旧前端、WebSocket
 *    升级），但也可能是**没人调的死路由** —— 而"没人调"本身不是错，
 *    所以这一侧只**报告**，不失败。
 *
 * （第 2 类里有几个是**刻意**的，见下面的 `INTENTIONALLY_UNCALLED`；
 *   判断依据写在 `docs/API.md` 与 `LoginPage.tsx` 里，不是我猜的。）
 *
 * ## 路径归一化
 *
 * `api.ts` 用模板插值（`` `/traders/${id}/stats` ``），`server.ts` 用参数名
 * （`/api/traders/:id/stats`）—— 两边都要化成同一个形状才比得了。
 *
 * ⚠️ **第一版只处理了模板插值**，于是 `/traders/:x/stats` 与 `/traders/:id/stats`
 * 被判成两条不同的路由，24 条带参数的前端调用全被误报成"后端没有"。
 * **问对问题之前，先让工具对。**
 */
import { readdirSync, readFileSync } from 'node:fs';

/*
 * ⚠️ 用 `process.cwd()` 而不是 `new URL('..', import.meta.url).pathname` ——
 * 后者会把**中文路径**百分号编码（`D:\项目\…` → `D:\%E9%A1%B9%E7%9B%AE\…`），
 * 于是 `readFileSync` 报 ENOENT 而错误信息里那一串看起来跟路径本身无关。
 * `npm run` 一律从仓库根执行，所以 cwd 就是这里要的那个根。
 */
const ROOT = `${process.cwd()}/`;
const apiSrc = readFileSync(`${ROOT}packages/web/src/lib/api.ts`, 'utf8');
const routesDir = `${ROOT}packages/server/src/api/routes`;
const routeFiles = readdirSync(routesDir)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .sort()
  .map((f) => readFileSync(`${routesDir}/${f}`, 'utf8'));
const serverSrc = [
  readFileSync(`${ROOT}packages/server/src/api/server.ts`, 'utf8'),
  ...routeFiles,
].join('\n');

/**
 * 后端有、前端**刻意**不调的端点。
 *
 * 这个名单不是"忽略列表"，而是一份**判断记录** —— 每一条都要能指出来源。
 */
const INTENTIONALLY_UNCALLED = new Map([
  ['POST /api/auth/register', 'LoginPage 明说"本系统没有注册入口，账号在服务首次启动时自动生成"'],
  ['POST /api/auth/password', 'docs/API.md：保留为同义端点，仅为了兼容浏览器中缓存的旧版前端'],
  ['GET /api/events', 'WebSocket 升级端点，由 `new WebSocket(...)` 连，不走 api.ts'],
]);

/** 把路径化成"形状"：参数一律写作 `:p`。 */
export const normalizePath = (p) =>
  p
    .replace(/\$\{[^}]*\}/g, ':p')
    .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ':p')
    .split('?')[0]
    .replace(/\/+$/, '');

/** 跳过字符串字面量（' / " / `），返回闭合引号之后的索引。 */
function skipString(src, i) {
  const quote = src[i];
  i += 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (quote === '`' && ch === '$' && src[i + 1] === '{') {
      i += 2;
      let depth = 1;
      while (i < src.length && depth > 0) {
        const inner = src[i];
        if (inner === '\'' || inner === '"' || inner === '`') {
          i = skipString(src, i);
          continue;
        }
        if (inner === '/' && src[i + 1] === '/') {
          while (i < src.length && src[i] !== '\n') i += 1;
          continue;
        }
        if (inner === '/' && src[i + 1] === '*') {
          const end = src.indexOf('*/', i + 2);
          i = end < 0 ? src.length : end + 2;
          continue;
        }
        if (inner === '{') depth += 1;
        else if (inner === '}') depth -= 1;
        i += 1;
      }
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return i;
}

/** 跳过注释（// 与 /* *\/），返回新索引；若不在注释起点则返回 -1。 */
function skipComment(src, i) {
  if (src[i] === '/' && src[i + 1] === '/') {
    const nl = src.indexOf('\n', i + 2);
    return nl < 0 ? src.length : nl + 1;
  }
  if (src[i] === '/' && src[i + 1] === '*') {
    const end = src.indexOf('*/', i + 2);
    return end < 0 ? src.length : end + 2;
  }
  return -1;
}

/** 去掉注释但保留字符串字面量，避免注释里的示例代码干扰静态分析。 */
function stripComments(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const afterComment = skipComment(src, i);
    if (afterComment >= 0) {
      out += ' ';
      i = afterComment;
      continue;
    }
    const ch = src[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const end = skipString(src, i);
      out += src.slice(i, end);
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 定位括号/尖括号配对闭合位置（跳过字符串与 `=>`）。 */
function findBalancedEnd(src, openIdx, openCh, closeCh) {
  let depth = 1;
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipString(src, i);
      continue;
    }
    if (openCh === '<' && ch === '=' && src[i + 1] === '>') {
      i += 2;
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) depth -= 1;
    i += 1;
  }
  return depth === 0 ? i - 1 : -1;
}

/** 从无注释的 `request(...)` 实参文本拆出前两个顶层参数（path 与 options）。 */
function splitTopLevelArgs(argText) {
  const args = [];
  let start = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let i = 0;
  while (i < argText.length) {
    const ch = argText[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipString(argText, i);
      continue;
    }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === ',' && paren === 0 && brace === 0 && bracket === 0) {
      args.push(argText.slice(start, i).trim());
      start = i + 1;
    }
    i += 1;
  }
  const tail = argText.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

/** 从第一个参数抽字面量路径，从 options 抽 HTTP Method（默认 GET）。 */
function extractMethodAndPath(argText) {
  const [pathExpr, optionsExpr] = splitTopLevelArgs(argText);
  if (!pathExpr) return null;
  const pathMatch = pathExpr.match(/^([`'"])([\s\S]+)\1$/);
  if (!pathMatch) return null;
  const path = normalizePath(pathMatch[2]);
  if (!path.startsWith('/')) return null;

  let method = 'GET';
  if (optionsExpr) {
    const methodMatch = optionsExpr.match(/(?:^|[{,\s])method\s*:\s*['"]([A-Za-z]+)['"]/);
    if (methodMatch) method = methodMatch[1].toUpperCase();
  }
  return { method, path };
}

/** 从两个源文件里抽出调用的路径+方法与注册的路由+方法。导出是为了能被测试直接验证。 */
export function collectRoutes(apiSource = apiSrc, serverSource = serverSrc) {
  const cleanApi = stripComments(apiSource);
  const apiDecl = cleanApi.match(/export\s+const\s+api\s*=\s*\{/);
  let scanSlice = cleanApi;
  if (apiDecl && apiDecl.index !== undefined) {
    const openBrace = cleanApi.indexOf('{', apiDecl.index);
    const closeBrace = findBalancedEnd(cleanApi, openBrace, '{', '}');
    if (closeBrace > openBrace) scanSlice = cleanApi.slice(openBrace + 1, closeBrace);
  }

  const frontend = new Map();
  let braceDepth = 0;
  let currentProp = '';
  let i = 0;
  while (i < scanSlice.length) {
    const ch = scanSlice[i];
    if (ch === '\'' || ch === '"' || ch === '`') {
      i = skipString(scanSlice, i);
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < scanSlice.length && /[A-Za-z0-9_$]/.test(scanSlice[j])) j += 1;
      const ident = scanSlice.slice(i, j);
      let k = j;
      while (k < scanSlice.length && /\s/.test(scanSlice[k])) k += 1;
      if (braceDepth === 0 && scanSlice[k] === ':') {
        currentProp = ident;
        i = k + 1;
        continue;
      }
      const prevCh = i > 0 ? scanSlice[i - 1] : '';
      if (ident === 'request' && prevCh !== '.' && (scanSlice[k] === '<' || scanSlice[k] === '(')) {
        let parenIdx = k;
        if (scanSlice[k] === '<') {
          const endAngle = findBalancedEnd(scanSlice, k, '<', '>');
          if (endAngle > k) {
            let afterAngle = endAngle + 1;
            while (afterAngle < scanSlice.length && /\s/.test(scanSlice[afterAngle])) afterAngle += 1;
            parenIdx = scanSlice[afterAngle] === '(' ? afterAngle : -1;
          } else {
            parenIdx = -1;
          }
        }
        if (parenIdx >= 0 && scanSlice[parenIdx] === '(') {
          const closeParen = findBalancedEnd(scanSlice, parenIdx, '(', ')');
          if (closeParen > parenIdx) {
            const parsed = extractMethodAndPath(scanSlice.slice(parenIdx + 1, closeParen));
            if (parsed) {
              const key = `${parsed.method} ${parsed.path}`;
              if (!frontend.has(key)) frontend.set(key, []);
              frontend.get(key).push(currentProp || 'anonymous');
            }
            i = closeParen + 1;
            continue;
          }
        }
      }
      i = j;
      continue;
    }
    i += 1;
  }

  const cleanServer = stripComments(serverSource);
  const backend = new Map();
  for (const m of cleanServer.matchAll(/app\.(get|post|patch|put|delete)\(\s*(['"`])([^'"`]+)\2/g)) {
    const method = m[1].toUpperCase();
    const path = normalizePath(m[3]);
    const key = `${method} ${path}`;
    if (!backend.has(key)) backend.set(key, []);
    backend.get(key).push(method);
  }

  return { frontend, backend };
}

/* -------------------------------------------------------------------------- */
/*  作为脚本运行                                                               */
/* -------------------------------------------------------------------------- */

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  const { frontend, backend } = collectRoutes();
  console.log(`前端声明 ${frontend.size} 条调用 · 后端注册 ${backend.size} 条路由`);

  const backendMethodsByPath = new Map();
  for (const key of backend.keys()) {
    const space = key.indexOf(' ');
    const method = key.slice(0, space);
    const path = key.slice(space + 1);
    if (!backendMethodsByPath.has(path)) backendMethodsByPath.set(path, []);
    backendMethodsByPath.get(path).push(method);
  }

  const missing = [];
  for (const [key, names] of frontend) {
    const space = key.indexOf(' ');
    const method = key.slice(0, space);
    const path = key.slice(space + 1);
    const apiPath = `/api${path}`;
    if (!backend.has(`${method} ${apiPath}`)) {
      const otherMethods = backendMethodsByPath.get(apiPath);
      if (otherMethods && otherMethods.length > 0) {
        missing.push(`${method} ${path}（HTTP Method 不匹配，后端仅注册 [${otherMethods.join(',')}]；api.ts: ${names.join(', ')}）`);
      } else {
        missing.push(`${method} ${path}（api.ts: ${names.join(', ')}）`);
      }
    }
  }

  const uncalled = [];
  for (const key of backend.keys()) {
    const space = key.indexOf(' ');
    const method = key.slice(0, space);
    const path = key.slice(space + 1);
    const bare = path.replace(/^\/api/, '');
    if (frontend.has(`${method} ${bare}`)) continue;
    if (INTENTIONALLY_UNCALLED.has(key)) continue;
    uncalled.push(`${path} [${method}]`);
  }

  if (missing.length > 0) {
    console.error(`\n✗ 前端调了但后端没有的路由（这些按钮点了必然失败）：`);
    for (const m of missing) console.error(`    ${m}`);
  }

  if (uncalled.length > 0) {
    console.warn(`\n⚠ 后端有、前端没调的端点（可能只是给外部用的，请确认）：`);
    for (const u of uncalled.sort()) console.warn(`    ${u}`);
  }

  if (missing.length === 0) {
    console.log('✓ 前端声明的每一条调用都有对应路由');
    console.log(`  （刻意不调的有 ${INTENTIONALLY_UNCALLED.size} 个，见脚本里的判断记录）`);
  }

  process.exit(missing.length > 0 ? 1 : 0);
}
