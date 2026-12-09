/**
 * ## 颜色令牌为什么是 `rgb(var(...) / <alpha-value>)` 而不是十六进制
 *
 * 这套界面支持**多套模板**（`src/templates/`）：每套模板是一种完全不同的外壳
 * 与配色，但它们共用同一批页面组件。颜色写死十六进制的话，每套模板都要复制
 * 一份配置并重新编译；改成 CSS 变量之后，模板只需覆盖变量，页面代码不动。
 *
 * 默认值在 `index.css` 的 `:root` 里，**就是原来的配色**。
 *
 * ## ⚠️ 三元组是必需的，不是风格问题
 *
 * Tailwind 编译透明度修饰符的方式是把它塞进 `rgb(... / <alpha>)`：
 *
 *     bg-accent/10   →   rgb(var(--aq-accent-rgb) / 0.1)
 *
 * 而 `--aq-accent` 是十六进制（`#7060f5`），于是编译结果
 * `rgb(#7060f5 / 0.1)` **不是合法 CSS** —— 浏览器整条声明丢弃。
 *
 * 危险在于它是**静默**的：类名生成了、构建过了、控制台干净，只是那一层
 * 底色/边框根本不存在。仓库里 `down/10`、`warn/50`、`accent/10` 这类写法
 * 有一百多处（徽章底、提示条底、选中行底、焦点环），全部会一起失效 ——
 * 界面不会"坏"，只会变得寡淡。
 *
 * 更隐蔽的是它**在 `@apply` 里会直接报错**（"The `border-base-850/70`
 * class does not exist"）—— 报错只出现在那几行，容易被当成个别问题修掉，
 * 而剩下几十处继续静默失效。这条真的发生过。
 *
 * 所以每个颜色令牌在 `index.css` 里都配了一份空格分隔的 `R G B`，
 * 这里统一走 `token()`。**两份值必须同步改** —— 只改一份的话，`bg-accent`
 * 与 `bg-accent/10` 会变成两个色，而且不会有任何报错。
 */
const token = (name) => `rgb(var(--aq-${name}-rgb) / <alpha-value>)`;

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        base: {
          950: token('base-950'),
          900: token('base-900'),
          850: token('base-850'),
          800: token('base-800'),
          750: token('base-750'),
          700: token('base-700'),
          600: token('base-600'),
        },
        ink: {
          hi: token('ink'),
          mid: token('ink-mid'),
          lo: token('ink-lo'),
          faint: token('ink-faint'),
          strong: token('ink-strong'),
          soft: token('ink-soft'),
        },
        up: token('up'),
        down: token('down'),
        accent: token('accent'),
        'accent-hi': token('accent-hi'),
        warn: token('warn'),
        overlay: 'rgb(var(--aq-overlay) / var(--aq-overlay-alpha))',
      },

      fontFamily: {
        sans: [
          '"Plus Jakarta Sans Variable"',
          '"HarmonyOS Sans SC"',
          '"MiSans"',
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Microsoft YaHei UI"',
          '"Microsoft YaHei"',
          'system-ui',
          '-apple-system',
          '"Segoe UI"',
          'sans-serif',
        ],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },

      /*
       * 字号整体上移一档。
       *
       * 原来基线 13px、最小 10px —— 1080p 上已偏小，2K/4K 上基本读不了。
       * 现在最小的辅助字号是 11px，正文 14px。
       *
       * ⚠️ **`base` 必须等于正文尺寸，也就是等于 `body` 的默认值。**
       *
       * 这里踩过一个坑，值得写下来：重设计时我把 `body` 设成 14px，却把 `base`
       * 定义成 13px、让 `md` 去当"正文默认"。而**几乎所有组件都显式写着
       * `text-base`**（126 处 / 33 个文件）—— 它们全是 13px。
       * 于是"我已经把字号调大了"这句话在大部分界面上**根本没有生效**，
       * 用户看到的还是改版前的大小。这个不一致连写它的人都会绕进去。
       *
       * 标准 Tailwind 里 `text-base` 就是正文尺寸；让别的键占据那个位置、
       * 让 `base` 比它更小，是纯粹的自找麻烦。
       *
       * 现在：`base` = 14px = 正文默认。想调正文大小，改这一行就够。
       */
      fontSize: {
        /*
         * 迁移期兼容别名。
         *
         * `2xs` 原本是 10px，是最小的一档。重设计后最小的辅助字号是 11px，
         * 但**不能直接删掉这个键**：Tailwind 对不存在的类不报错，只是不生成
         * 样式 —— 7 个文件里 27 处 `text-2xs` 会静默失去字号，变得和正文一样大，
         * 而这种问题只会在页面上肉眼看出来。
         *
         * 所以保留为 11px 的别名，让老页面先"不变丑"地过渡，
         * 新代码一律用下面的正式档位。全部页面迁移完后可以删掉。
         */
        '2xs': ['11px', '16px'],
        xs: ['11px', '16px'], // 仅辅助信息：角标、单位、表头
        sm: ['12px', '18px'], // 密集列表
        base: ['14px', '21px'], // **正文默认** —— 与 body 一致
        md: ['14px', '21px'], // base 的同义别名（老代码仍在用）
        lg: ['16px', '24px'], // 强调正文、侧栏导航项
        xl: ['18px', '26px'], // 小标题
        '2xl': ['22px', '30px'], // 卡片数值
        '3xl': ['28px', '34px'], // 关键指标
        '4xl': ['36px', '42px'], // 首屏核心数字
      },

      /* 圆角比原来大一点：小圆角在深色界面上显得"硬" */
      borderRadius: {
        DEFAULT: '6px',
        md: '8px',
        lg: '10px',
      },

      boxShadow: {
        /* 阴影由 tokens.css CSS 变量按主题驱动：深色低噪微分离，浅色通透柔和 */
        panel: 'var(--aq-shadow-panel)',
        raised: 'var(--aq-shadow-raised)',
        overlay: 'var(--aq-shadow-overlay)',
      },

      keyframes: {
        pulseSoft: { '0%, 100%': { opacity: '1' }, '50%': { opacity: '0.45' } },
        fadeIn: { from: { opacity: '0' }, to: { opacity: '1' } },
        slideUp: {
          from: { opacity: '0', transform: 'translateY(6px) scale(0.99)' },
          to: { opacity: '1', transform: 'translateY(0) scale(1)' },
        },
        slideInRight: {
          from: { opacity: '0', transform: 'translateX(8px)' },
          to: { opacity: '1', transform: 'translateX(0)' },
        },
      },
      opacity: {
        12: '0.12',
        14: '0.14',
      },
      animation: {
        'pulse-soft': 'pulseSoft 1.8s ease-in-out infinite',
        'fade-in': 'fadeIn 140ms ease-out',
        'slide-up': 'slideUp 160ms cubic-bezier(0.16, 1, 0.3, 1)',
        'slide-in-right': 'slideInRight 180ms cubic-bezier(0.16, 1, 0.3, 1)',
      },

      /*
       * 屏幕适配用 em 而不是 px。
       *
       * 交易界面最怕浏览器缩放把布局搞乱：用 px 断点时，用户放大到 150%
       * 会出现"字变大了但列还是那么窄"的挤压。em 断点会跟着字号一起变，
       * 缩放后仍然拿到合适的列数。
       */
      screens: {
        sm: '40em',
        md: '48em',
        lg: '64em',
        xl: '80em',
        '2xl': '96em',
        '3xl': '120em',
      },
    },
  },
  plugins: [],
};
