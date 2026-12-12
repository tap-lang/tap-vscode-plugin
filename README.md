# tap Language Support

VS Code extension for the tap programming language.

## Features

- Syntax highlighting for `.tp` and `.tap` files, including `struct`, `enum`,
  `const`, `extern`, `while`, `match`, and `sizeof`, plus type annotations and
  user-defined type names
- Line and block comments, bracket matching, auto-closing pairs, indentation, and folding
- Snippets for functions, imports, variables, conditions, loops, and print calls
- Commands for compiling and running the active file, emitting LLVM IR, lexing, and parsing
- Compiler diagnostics in the VS Code Problems panel, refreshed by `tap check`
  whenever a file is opened or saved
- Language Server backed navigation: cross-file go to definition, find
  references, hover with compiler signatures, completion, signature help,
  rename, document highlight, file outline, workspace symbol search, and code
  folding
- A `$tap` problem matcher for VS Code tasks

## Commands

- `tap: Compile File`
- `tap: Run File`
- `tap: Emit LLVM IR`
- `tap: Lex File`
- `tap: Parse File`

Set `tap.executablePath` if the compiler is not available as `tap` on your `PATH`.
All command argument lists are configurable. The source file path is appended
automatically: Compile runs `tap <file>`, while Run goes through the compiler's
`run` subcommand (`tap run <file>`) so the program is built and executed in one
step.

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

`tap.emitIRArgs` defaults to `-emit-llvm-ir`, which writes `output.ll` in the working
directory. Add `-o` with a path to change the destination.

## Navigation

Navigation is provided by a **Language Server** that reads the compiler's
`tap --dump-symbols` output. It builds a workspace-wide index of declarations,
identifier occurrences, import aliases and module paths, so it resolves
cross-file references:

- `F12` or `Ctrl+click` — go to definition, including imported functions and
  types (`math.square` resolves through `import std.math`)
- `Shift+F12` — find all references across the workspace
- Hover — compiler signatures (for example `fn main(): i32`), the declared type
  of a variable or parameter (`let total: i32`, `items: Vec<i32>`, `slot: &mut i32`),
  struct / enum members, and prelude builtins such as `print` and `unwrap`
- Completion — keywords, builtin functions/types, declarations and local
  variables in the file, and module members after `alias.` (triggered by typing
  or `.`)
- Signature help — parameter signatures while typing a call, with the active
  parameter highlighted (triggered by `(` and `,`)
- Rename — `F2` renames a declaration and every reference across the workspace;
  local symbols stay within their function, and builtins are refused
- Document highlight — highlights the declaration and all uses of the symbol
  under the cursor in the current file
- Folding — `Ctrl+Shift+[` folds brace blocks, block comments, comment blocks,
  and `import` groups
- `Ctrl+Shift+O` — file outline and breadcrumbs
- `Ctrl+T` — workspace symbol search

The server needs a compiler built with `--dump-symbols` support; set
`tap.executablePath` accordingly. If the compiler cannot be started, the
extension automatically falls back to the built-in regex index and shows a
warning. Set `tap.enableLanguageServer` to `false` to always use that index.

In fallback mode, `tap.enableNavigation` turns navigation on or off and
`tap.indexExclude` selects which files are indexed. The built-in index reads
`fn`, `let`, `const`, `struct`, `enum`, and `trait` declarations with regular
expressions; it does not resolve import aliases or qualified names.

## Diagnostics

Diagnostics come from `tap check` (no output files, no linking) and appear in
the Problems panel as soon as a file is opened or saved. The compiler prints
each error with its location and a source snippet:

```text
error: expected token `;`, but got `identifier`
--> tests/compile-fail/parser/blank_lines.tp:7:5
    5  fn main() {
    6      let n = 10
->  7      print(n);
    8  }
```

Messages without a location (for example a missing prelude) are attached to the
top of the checked file. Set `tap.enableDiagnostics` to `false` to turn this off.
Diagnostics require a compiler with the `check` subcommand; with an older
compiler the server stays quiet instead of reporting the rejected arguments as
source errors. When the language server is disabled, the compiler commands
publish diagnostics themselves and also understand older single-line formats
(`file:line:col: error: message`, `file(line,col): error: message`).

## Build and Run

This extension is a plain JavaScript VS Code extension. It does not need a
TypeScript compile step before running.

### Prerequisites

- VS Code 1.67.0 or newer
- Node.js and npm
- The tap compiler, available as `tap` on `PATH` or configured with
  `tap.executablePath`

The extension needs its npm dependencies (`npm install`) and a bundled language
server (`npm run build:server`, which esbuild writes to `server/out/server.js`).
`vsce package` runs that build step automatically; when running from source,
run it yourself — without the bundle the extension falls back to the built-in
regex index and says so in a warning.

### Debug in VS Code

1. Open this folder in VS Code and run `npm install && npm run build:server`.
2. Press `F5`, or run `Run and Debug: Start Debugging`.
3. A new Extension Development Host window opens.
4. Open a `.tp` or `.tap` file in that window to test highlighting, snippets,
   commands, and diagnostics.

The included `.vscode/launch.json` already points VS Code at this extension
folder.

### Package a VSIX

Install the VS Code extension packaging tool if you do not already have it:

```bash
npm install -g @vscode/vsce
```

Then package the extension from this repository root:

```bash
vsce package
```

This creates a file like:

```text
tap-vscode-plugin-0.2.7.vsix
```

### Install the Packaged Extension

Install the generated VSIX from the command line:

```bash
code --install-extension tap-vscode-plugin-0.2.7.vsix
```

You can also install it from VS Code with `Extensions: Install from VSIX...`.

### Configure the Compiler Path

If `tap` is not on `PATH`, add this to your VS Code settings:

```json
{
    "tap.executablePath": "C:\\projects\\tap\\build\\tap.exe"
}
```

If the compiler needs an explicit standard library path, set it through the
extension environment:

```json
{
    "tap.environment": {
        "TAP_STD_PATH": "/path/to/tap/std",
        "TAP_RUNTIME_PATH": "/path/to/tap/build"
    }
}
```

`tap.workingDirectory` and environment values support `${workspaceFolder}`,
`${file}`, `${fileDirname}`, and `${cwd}`.

### Use the Problem Matcher in Tasks

The extension already publishes diagnostics on its own, so a build task needs no
problem matcher:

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

A `$tap` matcher is still contributed for one-line output of the form
`path:line:col: error: message` (older compilers and wrappers). It cannot match
the compiler's current three-line format — the message comes first and the
`--> path:line:col` line follows, which VS Code's multi-line matchers do not
support — so use the Problems panel from the extension for that.

## Example

```tap
import std.math;

fn main(): i32 {
    let value: i32 = math.square(5);
    print("{}\n", value);
    return 0;
}
```
