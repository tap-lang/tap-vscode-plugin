# tap 语言支持

tap 编程语言的 VS Code 扩展。

## 功能特性

- 为 `.tp` 和 `.tap` 文件提供语法高亮，支持 `struct`、`enum`、`const`、
  `extern`、`while`、`match` 和 `sizeof` 等关键字，以及类型标注和自定义类型名
- 行注释与块注释、括号匹配、自动闭合、缩进和代码折叠
- 函数、导入、变量、条件、循环和 `print` 调用的代码片段
- 编译并运行当前文件、生成 LLVM IR、词法分析和语法分析等命令
- 在 VS Code 的"问题"面板中显示编译器诊断，文件打开或保存时由 `tap check` 自动刷新
- 基于语言服务器的导航：跨文件跳转到定义、查找引用、带编译器签名的悬停提示、代码补全、签名帮助、重命名、文档高亮、文件大纲、工作区符号搜索和代码折叠
- 为 VS Code 任务提供 `$tap` 问题匹配器

## 命令

- `tap: Compile File`
- `tap: Run File`
- `tap: Emit LLVM IR`
- `tap: Lex File`
- `tap: Parse File`

如果编译器不能以 `tap` 命令在 `PATH` 中找到，请设置 `tap.executablePath`。
所有命令的参数列表都可以配置，源文件路径会自动追加到参数末尾：编译是 `tap <文件>`，
运行走编译器的 `run` 子命令（`tap run <文件>`），一步完成编译并执行。

```json
{
    "tap.executablePath": "tap",
    "tap.compilerArgs": [],
    "tap.workingDirectory": "",
    "tap.environment": {},
    "tap.compileArgs": [],
    "tap.runArgs": ["run"],
    "tap.emitIRArgs": ["-emit-llvm-ir"],
    "tap.lexArgs": ["-lex"],
    "tap.parseArgs": ["-parse"],
    "tap.enableDiagnostics": true,
    "tap.clearDiagnosticsOnRun": true,
    "tap.enableLanguageServer": true,
    "tap.enableNavigation": true,
    "tap.indexExclude": "**/build/**"
}
```

`tap.emitIRArgs` 默认为 `-emit-llvm-ir`，会在工作目录下写出 `output.ll`。
要改输出位置，在参数里加上 `-o` 和目标路径。

## 导航

导航功能由**语言服务器**提供，它读取编译器的 `tap --dump-symbols` 输出。
语言服务器会建立一个覆盖整个工作区的索引，包含声明、标识符出现位置、导入别名和模块路径，
因此能够解析跨文件引用：

- `F12` 或 `Ctrl+click` — 跳转到定义，包括导入的函数和类型
  （`math.square` 通过 `import std.math` 解析）
- `Shift+F12` — 在整个工作区查找所有引用
- 悬停 — 编译器签名（如 `fn main(): i32`）、变量与参数声明时的类型
  （`let total: i32`、`items: Vec<i32>`、`slot: &mut i32`）、结构体/枚举成员，
  以及 prelude 内建函数（如 `print` 和 `unwrap`）
- 代码补全 — 关键字、内建函数/类型、当前文件的声明与局部变量，
  以及 `alias.` 后的模块成员（输入时或输入 `.` 触发）
- 签名帮助 — 输入调用参数时显示签名并高亮当前参数（由 `(` 和 `,` 触发）
- 重命名 — `F2` 重命名声明并同步更新工作区所有引用；局部符号只在所属函数内，
  内建符号会被拒绝
- 文档高亮 — 高亮光标符号在当前文件的声明与全部使用
- 代码折叠 — `Ctrl+Shift+[` 折叠花括号块、块注释、连续注释块与 `import` 组
- `Ctrl+Shift+O` — 文件大纲和面包屑导航
- `Ctrl+T` — 工作区符号搜索

语言服务器需要支持 `--dump-symbols` 的编译器版本，请相应地设置 `tap.executablePath`。
如果编译器无法启动，扩展会自动回退到内置的正则索引，并显示一条警告。
将 `tap.enableLanguageServer` 设为 `false` 可始终使用该内置索引。

在回退模式下，`tap.enableNavigation` 用于开关导航功能，`tap.indexExclude` 用于选择索引哪些文件。
内置索引用正则表达式读取 `fn`、`let`、`const`、`struct`、`enum` 和 `trait` 声明；
它无法解析导入别名或限定名。

## 诊断

诊断来自 `tap check`（不产出文件、不链接）：文件打开或保存后立即出现在"问题"面板中。
编译器会为每条错误打印位置和源码片段：

```text
error: expected token `;`, but got `identifier`
--> tests/compile-fail/parser/blank_lines.tp:7:5
    5  fn main() {
    6      let n = 10
->  7      print(n);
    8  }
```

没有位置信息的消息（例如找不到 prelude）会被挂在被检查文件的开头。
设置 `tap.enableDiagnostics` 为 `false` 可关闭诊断。
诊断需要带 `check` 子命令的编译器；编译器较旧时服务器不会发布诊断，
以免把"参数不被接受"误报成源码错误。语言服务器未启动、由编译命令自己发布诊断时，
旧的单行格式（`file:line:col: error: message`、`file(line,col): error: message`）同样能识别。

## 构建与运行

本扩展是纯 JavaScript 的 VS Code 扩展，运行前无需 TypeScript 编译步骤。

### 前置条件

- VS Code 1.67.0 或更高版本
- Node.js 和 npm
- tap 编译器，可在 `PATH` 中以 `tap` 命令调用，或通过 `tap.executablePath` 配置路径

扩展需要先装好 npm 依赖（`npm install`），并构建语言服务器 bundle
（`npm run build:server`，esbuild 输出到 `server/out/server.js`）。
`vsce package` 会自动执行这个构建步骤；从源码运行时需要自己跑 ——
缺少 bundle 时扩展会回退到内置正则索引，并弹出提示。

### 在 VS Code 中调试

1. 在 VS Code 中打开此文件夹，运行 `npm install && npm run build:server`。
2. 按 `F5`，或运行"运行和调试：启动调试"。
3. 会打开一个新的"扩展开发宿主"窗口。
4. 在该窗口中打开一个 `.tp` 或 `.tap` 文件，测试高亮、代码片段、命令和诊断。

项目自带的 `.vscode/launch.json` 已经将 VS Code 指向此扩展目录。

### 打包为 VSIX

如果尚未安装 VS Code 扩展打包工具，请先安装：

```bash
npm install -g @vscode/vsce
```

然后在仓库根目录打包扩展：

```bash
vsce package
```

这会生成类似下面的文件：

```text
tap-vscode-plugin-0.2.7.vsix
```

### 安装打包好的扩展

通过命令行安装生成的 VSIX：

```bash
code --install-extension tap-vscode-plugin-0.2.7.vsix
```

也可以在 VS Code 中通过"扩展：从 VSIX 安装..."来安装。

### 配置编译器路径

如果 `tap` 不在 `PATH` 中，请在 VS Code 设置中添加：

```json
{
    "tap.executablePath": "C:\\projects\\tap\\build\\tap.exe"
}
```

如果编译器需要显式指定标准库路径，可通过扩展的环境变量设置：

```json
{
    "tap.environment": {
        "TAP_STD_PATH": "/path/to/tap/std",
        "TAP_RUNTIME_PATH": "/path/to/tap/build"
    }
}
```

`tap.workingDirectory` 和环境变量的值支持 `${workspaceFolder}`、`${file}`、
`${fileDirname}` 和 `${cwd}`。

### 在任务中使用问题匹配器

扩展本身已经会发布诊断，因此构建任务不需要问题匹配器：

```json
{
    "version": "2.0.0",
    "tasks": [
        {
            "label": "tap: compile current file",
            "type": "shell",
            "command": "tap",
            "args": ["${file}"],
            "problemMatcher": [],
            "group": "build"
        }
    ]
}
```

扩展仍然提供 `$tap` 匹配器，用于 `path:line:col: error: message` 这类单行输出
（旧编译器或包装脚本）。它无法匹配编译器当前的三行格式 —— 消息在前、
`--> path:line:col` 在后，而 VS Code 的多行匹配器不支持这种顺序 ——
这种情况请使用扩展提供的"问题"面板。

## 示例

```tap
import std.math;

fn main(): i32 {
    let value: i32 = math.square(5);
    print("{}\n", value);
    return 0;
}
```
