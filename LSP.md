# Tap 语言服务（Language Server）现状

本文记录 VS Code 插件中 Language Server 的**已有能力**与**待办事项**，作为后续迭代的基线。
对应代码：`server/index.js`（索引层）、`server/server.js`（协议层）、`extension.js`（客户端与命令），
以及两侧共用的 `diagnostics.js`（诊断解析）与 `folding.js`（折叠范围）。
当前版本：`0.2.7`。

## 架构

```
VS Code 扩展 (extension.js)
  │  LanguageClient (IPC)
  ▼
语言服务器 (server/out/server.js，esbuild 单文件 bundle)
  │  spawn: tap --dump-symbols <文件|目录>   → 符号索引
  │  spawn: tap check <文件>                → 诊断（stderr）
  ▼
tap 编译器
```

- 语言知识全部来自编译器 `--dump-symbols`（v2 JSON），服务器不自行解析语法。
- 诊断来自 `tap check` 的 stderr，解析器在 `diagnostics.js`。
- 折叠与符号无关，纯文本扫描（`folding.js`），不需要编译器参与。
- 协议、文档同步、调度在 JS 侧；索引与查询逻辑集中在 `server/index.js`。
- 编译器不可用（探测 `--version` 失败）时，扩展自动降级到 `symbols.js` 的正则索引，
  折叠同期改由扩展侧的 provider 提供。

## 已有能力

### 语言特性

| 特性 | Provider | 说明 |
|---|---|---|
| 定义跳转 | `definitionProvider` | `F12`；支持跨文件，如 `math.square` → `std/math.tp` |
| 类型定义 | `typeDefinitionProvider` | 复用同名 `struct`/`enum` 定义兜底（dump 不含类型注解） |
| 查找引用 | `referencesProvider` | `Shift+F12`；顶层符号跨文件搜索，局部符号限定本文件 |
| 悬停 | `hoverProvider` | 编译器真实签名、变量/参数的声明类型（`let total: i32`）、成员列表、文件行号；内建函数/类型兜底 |
| 补全 | `completionProvider` | 关键字、内建函数/类型、当前文件声明、局部定义、import 别名；`alias.` 成员补全跨模块解析 |
| 签名帮助 | `signatureHelpProvider` | 调用处显示参数签名与当前参数位置（自定义函数 + 内建函数） |
| 重命名 | `renameProvider`（含 prepare） | `F2` 跨文件重命名声明与引用；局部符号限定所属函数；拒绝内建符号 |
| 文档高亮 | `documentHighlightProvider` | 高亮光标符号在当前文件的全部出现，区分 Read/Write |
| 文件大纲 | `documentSymbolProvider` | `Ctrl+Shift+O`；字段/变体/方法作为父符号子节点 |
| 工作区符号 | `workspaceSymbolProvider` | `Ctrl+T`；按名字子串匹配 |
| 代码折叠 | `foldingRangeProvider` | 花括号块、块注释、连续 `//` 注释、`import` 组；纯文本扫描 |
| 诊断 | `publishDiagnostics`（推送） | 打开/保存时跑 `tap check`，`source: "tap"` |
| 文本同步 | `textDocumentSync` | Incremental（增量同步） |

### 诊断与折叠

- 诊断由服务器发布：`tap check <file>` 只做编译期检查（不产出文件、不链接，约 10–20ms），
  stderr 即诊断。触发时机为 `didOpen` / `didSave` / 外部文件变更 —— 编译器读磁盘内容，
  编辑中的未保存状态无法参与检查，与其发布过期诊断不如等保存。
- 解析在 `diagnostics.js`：支持 `error: 消息` + `--> 文件:行:列` + 源码片段的多行格式
  （片段行以 `->` 或空白开头，整段跳过），同时兼容旧的单行格式。诊断位置会被扩到
  该列的整个标识符；没有位置的消息挂在被检查文件开头。
- 上一次发布过的 uri 会被记录，修好文件后旧诊断自动清空；`tap.enableDiagnostics: false`
  时全部清空并停止检查。
- 折叠在 `folding.js`：先剥离注释与字符串（含 `'x'` 字符字面量），再配对花括号；
  `}` 独占一行时折叠到它前一行，`{` 单独成行时从上一行签名开始。dump 只有起始位置、
  没有结束位置，因此折叠不用索引；语言服务器缺席时由扩展侧
  `registerFoldingRangeProvider` 用同一份实现兜底。

### 索引与数据

- 数据源：`tap --dump-symbols` v2 JSON，单文件模式与目录模式均支持。
- 跨文件解析：`import std.math as m` 的别名 → 模块 → 目标文件；带点名按末段匹配。
- 位置换算：dump 的 1-based 行列 → LSP 的 0-based range。
- 坏文件：编译器自带错误恢复点（`tap_bail` / `tap_recovery_*`），坏文件导出成带
  `"parseError": true` 的空壳或残缺树，**JSON 永远完整**。索引照收空壳 ——
  「这个文件存在、只是这次没解析出来」比整份索引断掉有用。
- 截断容错：`salvageTruncatedJson()` 只对**旧编译器**生效（没有恢复点时 `exit(1)` 会
  留下缺 `]` / `}` 的 JSON），此时回收已写出的完整文件对象，并在日志里提示升级。
- 生命周期：启动与配置变更时全量重建；`didOpen` / `didSave` / `didChangeWatchedFiles`
  单文件刷新；更新队列串行化避免竞态。

### 悬停里的类型（0.2.7）

- 编译器在 `def` 类 occurrence 上多导两个字段：`decl`（`let` / `const` / `param`）与
  `type`（源码里**写出来的**标注，泛型带实参，如 `Vec<Vec<i32>>`、`[i32; 4]`、`&mut i32`）。
- 悬停一个使用处时，`declarationFor()` 会回溯到最近的声明：先按 `container`（所在函数）
  过滤，再用缩进排掉已经离开作用域的同名声明（`if` 块里遮蔽的 `let total: i64` 不会
  串到块后面的 `return total`），最后取位置不晚于光标的最后一个。
- 字段 / 参数 / 常量不再只显示裸类型：`x: i32`、`p: Point`、`const LIMIT: i32`。
  补全里局部变量也带 `name: type`。
- 已知限制：只显示标注类型，不做推断 —— `let n = 10` 只显示 `let n`。字面量在 tap 里是
  多态的（`10` 既能当 `i32` 也能当 `i64`），导出阶段给不出确定类型，硬猜会误导。

### 扩展侧保留（非 LSP）

- Compile / Run / Emit IR / Lex / Parse 五个命令，带进度、取消、OutputChannel。
- 语言服务器未启动时（无可用编译器），Problems 诊断由扩展侧解析编译器输出，
  与服务器共用 `diagnostics.js` 的解析器；服务器在跑时扩展侧不再发布，避免重复。
- 内置函数签名表：prelude 真实函数（`print` / `panic` / `exit` / `is_ok` / `is_err` /
  `unwrap_or` / `unwrap` / `expect`）。

## 待办 / 已知限制

### 语言特性缺口

- [x] ~~补全（`completionProvider`）~~ — 0.2.2 已实现（关键字/内建/声明/局部/别名/成员）。
- [x] ~~签名帮助（`signatureHelpProvider`）~~ — 0.2.2 已实现（参数签名 + activeParameter）。
- [x] ~~重命名（`renameProvider`）~~ — 0.2.3 已实现（跨文件、prepare、拒绝内建）。
- [x] ~~文档高亮（`documentHighlightProvider`）~~ — 0.2.3 已实现（Read/Write 区分）。
- [x] ~~代码折叠（`foldingRangeProvider`）~~ — 0.2.4 已实现（花括号/注释/导入，文本扫描）。

### 诊断

- [x] ~~诊断迁到服务器~~ — 0.2.4 已实现（`tap check`，服务器发布，扩展侧降级时兜底）。
- [x] ~~多行诊断格式~~ — 0.2.4 已实现（`error:` + `-->` + 片段，片段整段跳过）。
- [ ] **编辑中诊断**：目前只在打开/保存时检查。若要实时，需要编译器支持从 stdin
      读取内容（或写临时文件），否则检查的是磁盘旧内容。
- [ ] **相关文件的诊断归属**：同一份 `check` 输出里若同时含被 import 模块的错误，
      按文件名归并即可（已支持），但多个文件互相检查时会互相覆盖。

### 索引与性能

- [ ] **`didChange` 实时刷新**：目前编辑中不刷新索引，跳转依赖上次打开/保存的快照。
- [ ] **dump 缓存**：基于文件内容哈希 + 依赖哈希缓存 dump，避免重复调用编译器。
- [x] ~~字段/形参位置偏移~~ — 0.2.3 已在 parser 为 `let` 变量、函数参数、结构体字段、
      枚举变体盖真实位置戳；服务端另用原文对齐作为旧编译器版本的兜底。

### 编译器侧

- [x] ~~让 `--dump-symbols` 遇到坏文件时跳过而不是 `exit(1)`~~ — 0.2.5 已在编译器侧实现：
      `helpers.c` 新增恢复点（`tap_recovery_install/remove` + `tap_bail`），lexer 的致命错误
      与不可恢复的语法错改走 `tap_bail()`；`lsp_dump.c` 每个文件套一层恢复点，坏文件导出
      `parseError` 空壳后继续下一个。服务端回收逻辑保留，只服务于没升级的编译器。
- [x] ~~为字段、变体、形参在 parser 中盖真实位置戳~~ — 0.2.3 已完成（同时覆盖 `let` 变量
      与结构体/枚举名，诊断定位也因此从关键字移到名字）。

## 验证方法

### 命令行端到端

```bash
cd /path/to/tap-lang/tap-vscode-plugin
node /tmp/lsp-e2e.js                       # 定义/引用/hover/大纲/工作区符号/内建函数
node /tmp/lsp-completion-e2e.js            # 补全 / 签名帮助
node /tmp/lsp-hover-type-e2e.js            # 悬停类型：let/参数/泛型/数组/借用/遮蔽/字段/常量
node /tmp/lsp-rename-e2e.js                # 重命名 / 文档高亮
node /tmp/lsp-fold-diag-e2e.js             # 折叠范围 / 服务器诊断发布与清除
node /tmp/lsp-no-check-test.js             # 老编译器（无 `check`）不发布诊断
node /tmp/tap-diag-verify.js               # 诊断分组 + 折叠 + 扩展降级接线（mock vscode）
node /tmp/lsp-parse-error-e2e.js           # 工作区含坏文件时索引仍完整（编译器恢复点）
node /tmp/doc-audit.js                     # 文档与编译器一致性（设置项/命令/默认参数/示例路径/示例可运行）
node /tmp/lsp-truncated-test.js            # 旧编译器截断 JSON 的回收路径
node server/out/server.js --stdio          # 单独启动服务器（挂起等待输入）
```

### VS Code 内

- 输出面板（`Ctrl+Shift+U`）选 **Tap Language Server**：
  `[tap index] ready: N file(s)` 表示索引就绪；带上 `, M with parse errors` 说明有 M 个
  文件语法没通过（符号可能残缺）；`recovered N file(s)` 表示用的是旧编译器，发生了截断回收。
- 详细日志：settings.json 加 `"tapLanguageServer.trace.server": "verbose"`。
- 功能探针：`F12` 在 `math.square` 上能跳到 `std/math.tp` 即为 LSP 模式；跳不到则为正则降级。
- 常见问题：`tap` 不在 PATH 且未配置 `tap.executablePath` 时会走正则降级，
  需设为绝对路径（本机：`/path/to/tap-lang/tap/build/tap`）。
