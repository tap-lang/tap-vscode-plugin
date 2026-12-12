# Changelog

## [0.2.7] - 2026-12-13

- Hover shows the declared type of local variables and parameters: `let total: i32`,
  `slot: &mut i32`, `items: Vec<i32>`, `grid: [i32; 4]`, `nested: Vec<Vec<i32>>`.
  The compiler's `--dump-symbols` now emits `decl` (`let` / `const` / `param`) and
  `type` on definition occurrences.
- Hovering a use goes back to the nearest declaration, ignoring same-named
  variables that already left their block (indentation-aware), and fields,
  parameters and constants now read `x: i32` instead of a bare type.
- Completion detail for locals shows the type as well.

## [0.2.6] - 2026-12-13

- Fix `tap: Emit LLVM IR`: the default arguments were `-ir`, which the compiler
  rejects with `unknown option -ir`. The command now passes `-emit-llvm-ir`
  (override the destination with `-o` in `tap.emitIRArgs`).
- Docs: use the compiler's real diagnostic format and a real test file in the
  diagnostics example, document that `tap check` is required for server-side
  diagnostics, and state that the `$tap` problem matcher only understands
  one-line output (the extension publishes the current multi-line format
  itself). Bumped the VSIX name in the packaging instructions.

## [0.2.5] - 2026-12-13

- Take advantage of the compiler's new error recovery point: `--dump-symbols`
  no longer aborts on the first unparsable file. Files that fail to parse are
  exported with `"parseError": true` (an empty shell when not even a partial
  tree could be built), so the JSON is always complete and the whole workspace
  stays indexed. The index reports how many files have parse errors.
- Keep `salvageTruncatedJson()` as a compatibility path for older compilers and
  make its log message say so.

## [0.2.4] - 2026-12-13

- Add code folding (`foldingRangeProvider`): brace blocks, block comments,
  runs of `//` comments, and consecutive `import` lines. Braces inside strings,
  character literals and comments are ignored. Folding is text-based, so it also
  works without a compiler (registered client-side in fallback mode).
- Publish diagnostics from the language server: it runs `tap check` (check only,
  no output files) when a file is opened or saved, so errors appear in the
  Problems panel without running a compile command.
- Fix diagnostic locations: the parser now understands the compiler's multi-line
  format (`error: ...` + `--> file:line:col` + source snippet). Previously the
  snippet lines were treated as messages and every error was pinned to `1:1`.
  Diagnostics now also cover the identifier at the reported column, and stale
  ones are cleared when a file is fixed.
- The extension only publishes diagnostics itself when the language server is
  disabled, so a single error is never reported twice.

## [0.2.3] - 2026-12-13

- Add rename (`F2` with prepare) across files: updates declarations and every
  reference, scopes local symbols to their function, and refuses builtins.
- Add document highlight: highlights the declaration and all uses of the symbol
  under the cursor in the current file (read/write distinguished).
- Align ranges to the real identifier with the editor text, and fix the
  underlying compiler positions for `let` variables, function parameters, struct
  fields and enum variants so qualified names like `p.x` / `math.square`
  resolve to the trailing segment.

## [0.2.2] - 2026-12-13

- Add completion support: keywords, builtin functions and types, declarations in
  the current file, local definitions, and module aliases. Member completions
  after `alias.` resolve through imports to the target module's symbols.
- Add signature help: on a call, show the callee's signature with parameters and
  track the active parameter, for both user-defined and prelude builtin functions.

## [0.2.1] - 2026-12-13

- Recover a usable symbol index when `tap --dump-symbols` exits early on a
  compile-fail file and leaves the JSON unterminated. The server now salvages
  the last complete file objects instead of reporting zero files.

## [0.2.0] - 2026-12-12

- Add a Language Server speaking LSP over stdio/IPC, backed by the compiler's
  `tap --dump-symbols` output (requires a compiler built with symbol export).
- Provide cross-file go to definition, find references, hover with compiler
  signatures, document symbols, and workspace symbols from the dump index.
- Resolve `import` aliases and qualified names (`math.square`) to declarations
  in the target module.
- Add `tap.enableLanguageServer` (default `true`); fall back to the built-in
  regex index with a warning when no usable compiler is found.
- Bundle the server with esbuild at package time and require VS Code 1.67+.

## [Unreleased]


- [2026-09-19] Add a hover provider: hovering a variable shows its type
  annotation and the definition of that type (struct/enum member list); hovering
  a function shows its signature; hovering a parameter shows its `name: type`.
  Builtin functions and types get a hover too.
- [2026-09-21] Highlight the missing keywords `const`, `struct`, `enum`,
  `extern`, `while`, `match`, and `sizeof`, the operators `=>`, `!`, `%`, and
  `&`, and user-defined type names in declarations, annotations, and struct
  literals.
- [2026-09-21] Give function definition names `entity.name.function.definition`
  instead of `support.function.call`.
- [2026-09-21] Index `const`, `struct`, and `enum` declarations, add go to type
  definition from a variable to its declared type, and recognize builtin types.
- [2026-09-19] Highlight `- .stdout` / `- .stderr` / `- .exit` test expectations inside
  `-- test` blocks. `.stdout` and `.exit` use `markup.inserted` (green) and
  `.stderr` uses `invalid` (red) in the default VS Code themes.
- [2026-09-19] Add go to definition, find references, document symbols, and
  workspace symbol search backed by a workspace index of `fn` and `let`
  declarations.
- [2026-09-19] Add `tap.enableNavigation` and `tap.indexExclude` settings.
- Rename the language extension to tap.
- Add `.tp` and `.tap` file association.
- Add richer tap syntax highlighting, snippets, and language configuration.
- Add commands for run, LLVM IR emission, lexing, and parsing.
- Add compile command, configurable compiler arguments, compiler environment
  variables, cancellation support, Problems diagnostics, and a `$tap` task
  problem matcher.
