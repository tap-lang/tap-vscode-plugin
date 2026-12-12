"use strict";

// tap 语言服务器：stdio 上的 LSP JSON-RPC 服务。
// 语言数据全部来自 `tap --dump-symbols`，本文件只负责协议、文档同步与调度。

const fs = require("fs");
const path = require("path");
const childProcess = require("child_process");
const {
    createConnection,
    TextDocuments,
    TextDocumentSyncKind,
    SymbolKind,
    CompletionItemKind,
    DocumentHighlightKind,
    DiagnosticSeverity,
    MarkupKind,
    ProposedFeatures
} = require("vscode-languageserver/node");
const { TextDocument } = require("vscode-languageserver-textdocument");
const { URI } = require("vscode-uri");
const { TapIndex, leaf } = require("./index");
const { foldingRanges } = require("../folding");
const { groupByFile } = require("../diagnostics");

const SYMBOL_KIND = {
    function: SymbolKind.Function,
    extern_function: SymbolKind.Function,
    struct: SymbolKind.Struct,
    field: SymbolKind.Field,
    enum: SymbolKind.Enum,
    variant: SymbolKind.EnumMember,
    const: SymbolKind.Constant,
    trait: SymbolKind.Interface,
    method: SymbolKind.Method,
    impl: SymbolKind.Class,
    param: SymbolKind.Variable
};

const COMPLETION_KIND = {
    keyword: CompletionItemKind.Keyword,
    function: CompletionItemKind.Function,
    extern_function: CompletionItemKind.Function,
    struct: CompletionItemKind.Struct,
    field: CompletionItemKind.Field,
    enum: CompletionItemKind.Enum,
    variant: CompletionItemKind.EnumMember,
    const: CompletionItemKind.Constant,
    trait: CompletionItemKind.Interface,
    method: CompletionItemKind.Method,
    impl: CompletionItemKind.Class,
    param: CompletionItemKind.Variable,
    variable: CompletionItemKind.Variable,
    type: CompletionItemKind.Struct,
    module: CompletionItemKind.Module
};

// 这些参数与 --dump-symbols 互斥，传给编译器前要剔除（含其后跟的值）。
const CONFLICTING_ARGS = new Set([
    "-o", "-ir", "-emit-llvm-ir", "-lex", "-parse", "-static", "-run-lli",
    "run", "check", "build", "--"
]);

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

let root = undefined;
let index = new TapIndex(undefined);
let executable = "tap";
let compilerArgs = [];
let excludePattern = "**/build/**";
let diagnosticsEnabled = true;
let checkSupported = false;
let configReady = Promise.resolve();
let ready = Promise.resolve();

function sanitizeArgs(args) {
    const result = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (CONFLICTING_ARGS.has(arg) || arg.startsWith("-emit-")) {
            if (arg === "-o") i++; // 跳过 -o 的路径参数
            continue;
        }
        result.push(arg);
    }
    return result;
}

function excludeRegExp() {
    if (typeof excludePattern !== "string" || !excludePattern.trim()) return undefined;
    let source = excludePattern.trim().replace(/[.+^${}()|[\]\\]/g, "\\$&");
    source = source.replace(/\*\*\//g, "(?:.*/)?")
        .replace(/\*\*/g, ".*")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]");
    try {
        return new RegExp("^" + source + "$");
    } catch (_error) {
        return undefined;
    }
}

// 老版本编译器（没有 tap_recovery_* 恢复点）遇到 lexer/parser 错误会直接 exit(1)，
// JSON 收尾的 `]` / `}` 来不及写出。这里扫描括号与字符串，找到 files 数组里最后一个
// 完整对象的边界并补齐收尾，尽量保留已经导出的文件，而不是整个索引归零。
//
// 新版编译器把致命错误变成了「这个文件按 parseError 导出、循环继续」，输出永远是
// 完整 JSON，不会走到这里 —— 这段留着是为了兼容用户机器上没升级的编译器。
function salvageTruncatedJson(text) {
    let inString = false;
    let escaped = false;
    let braces = 0;
    let brackets = 0;
    let lastComplete = -1;

    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (inString) {
            if (escaped) { escaped = false; continue; }
            if (char === "\\") { escaped = true; continue; }
            if (char === '"') inString = false;
            continue;
        }
        if (char === '"') { inString = true; continue; }
        if (char === "{") { braces++; continue; }
        if (char === "}") {
            braces--;
            // 顶层 "{" 后 braces=1，files 的 "[" 后 brackets=1；
            // 一个 file 对象结束时回到 braces=1 && brackets=1。
            if (braces === 1 && brackets === 1) lastComplete = i + 1;
            continue;
        }
        if (char === "[") { brackets++; continue; }
        if (char === "]") { brackets--; continue; }
    }

    if (lastComplete < 0) return undefined;
    return text.slice(0, lastComplete) + "\n  ]\n}";
}

function runDump(target) {
    return new Promise((resolve) => {
        const args = sanitizeArgs(compilerArgs).concat(["--dump-symbols", target]);
        childProcess.execFile(executable, args, {
            cwd: root || process.cwd(),
            maxBuffer: 32 * 1024 * 1024,
            timeout: 20000
        }, (error, stdout, stderr) => {
            // 语法的错误信息由 `tap check` 变成 Problems 里的诊断，这里没必要重复刷屏；
            // 只有编译器给的 `note:` 汇总（例如「2 of 220 file(s) had syntax errors」）
            // 才值得进输出面板。解析失败时则把第一行错误原样带上，方便排查。
            const stderrLines = String(stderr || "").split(/\r?\n/).filter((line) => line.trim());
            const notes = stderrLines.filter((line) => /^note:/.test(line.trim()));
            for (const note of notes) connection.console.log("[tap dump] " + note.trim());

            if (!stdout || !stdout.trim()) {
                if (error && error.message) connection.console.warn("[tap dump] " + error.message);
                else if (stderrLines.length) connection.console.warn("[tap dump] " + stderrLines[0]);
                resolve(undefined);
                return;
            }
            try {
                resolve(JSON.parse(stdout));
            } catch (parseError) {
                const recovered = salvageTruncatedJson(stdout);
                if (recovered) {
                    try {
                        const json = JSON.parse(recovered);
                        const count = json && Array.isArray(json.files) ? json.files.length : 0;
                        connection.console.warn(
                            `[tap dump] JSON truncated (old compiler exited early); `
                            + `recovered ${count} file(s) — upgrade tap for full output`);
                        resolve(json);
                        return;
                    } catch (_recoverError) {
                        // 回收后仍不合法，按下面的原始错误上报。
                    }
                }
                connection.console.error("[tap dump] invalid JSON: " + parseError.message);
                resolve(undefined);
            }
        });
    });
}

// 诊断依赖 `tap check`（只检查、不产出文件）。老编译器没有这个子命令，
// 不支持时干脆不发布，免得把参数解析错误当成源码错误报到编辑器里。
function probeCheckSupport() {
    return new Promise((resolve) => {
        childProcess.execFile(executable, ["--help"], {
            cwd: root || process.cwd(),
            timeout: 5000,
            maxBuffer: 4 * 1024 * 1024
        }, (error, stdout, stderr) => {
            if (error) { resolve(false); return; }
            const text = String(stdout || "") + String(stderr || "");
            resolve(/^\s*check\b/m.test(text) || /\btap check\b/.test(text));
        });
    });
}

async function loadConfig() {
    try {
        const config = await connection.workspace.getConfiguration({ section: "tap" }) || {};
        const candidate = typeof config.executablePath === "string" ? config.executablePath.trim() : "";
        executable = candidate || "tap";
        compilerArgs = Array.isArray(config.compilerArgs)
            ? config.compilerArgs.filter((item) => typeof item === "string")
            : [];
        excludePattern = typeof config.indexExclude === "string" ? config.indexExclude : "**/build/**";
        diagnosticsEnabled = config.enableDiagnostics !== false;
    } catch (_error) {
        // 客户端不支持 workspace/configuration 时用默认值，不影响服务可用性。
    }

    checkSupported = diagnosticsEnabled ? await probeCheckSupport() : false;
    if (diagnosticsEnabled && !checkSupported) {
        connection.console.warn("[tap diagnostics] compiler has no `check` subcommand; "
            + "diagnostics stay in the extension fallback path");
    }
}

// 串行化所有索引更新，避免目录重建与单文件刷新互相覆盖。
let queue = Promise.resolve();
function enqueue(task) {
    queue = queue.then(task).catch((error) => {
        connection.console.error("[tap index] " + (error && error.message ? error.message : String(error)));
    });
    return queue;
}

async function rebuildWorkspace() {
    const next = new TapIndex(root);
    if (root) {
        const json = await runDump(root);
        if (json && Array.isArray(json.files)) {
            const exclude = excludeRegExp();
            for (const file of json.files) {
                if (!exclude || !file.file) {
                    next.add(file);
                    continue;
                }
                const relative = path.relative(root, file.file).split(path.sep).join("/");
                if (!exclude.test(relative)) next.add(file);
            }
        }
    }
    index = next;
    const files = index.allFiles();
    const broken = files.filter((file) => file.parseError).length;
    // 坏文件不会再让编译器提前退出（0.2.5 起编译器自己就有恢复点），
    // 所以这里只需要汇报一下「有多少文件的符号是残缺的」。
    connection.console.log(`[tap index] ready: ${files.length} file(s)`
        + (broken ? `, ${broken} with parse errors` : ""));
}

async function refreshFile(fsPath) {
    const json = await runDump(fsPath);
    if (json && typeof json.file === "string") {
        index.setFile(json);
        if (json.parseError) {
            const label = index.relative(fsPath);
            connection.console.log(`[tap index] ${label}: syntax errors in this file; `
                + "symbols may be incomplete");
        }
    }
}

// ---------------------------------------------------------------------------
// 诊断：`tap check <file>` 只做编译期检查（无副作用），stderr 就是诊断。
// 编译器格式见 tap/src/helpers.c:vprint_diagnostic，解析由 ../diagnostics 完成。
// 只在打开 / 保存 / 外部修改时跑：编译器读的是磁盘内容，编辑中的未保存内容
// 无法参与检查，与其发布过期诊断不如等保存。
// ---------------------------------------------------------------------------

const DIAGNOSTIC_SEVERITY = {
    error: DiagnosticSeverity.Error,
    warning: DiagnosticSeverity.Warning,
    info: DiagnosticSeverity.Information,
    note: DiagnosticSeverity.Information
};

// 每个被检查文件发布过哪些 uri 的诊断，用清掉上一次留下、这次不再出现的条目。
const publishedByFile = new Map();
let diagnosticQueue = Promise.resolve();

function runCheck(fsPath) {
    return new Promise((resolve) => {
        // `check` 必须排在源文件之前，否则编译器会把它当成文件参数。
        const args = sanitizeArgs(compilerArgs).concat(["check", fsPath]);
        childProcess.execFile(executable, args, {
            cwd: root || process.cwd(),
            maxBuffer: 16 * 1024 * 1024,
            timeout: 20000
        }, (_error, stdout, stderr) => {
            resolve(String(stdout || "") + String(stderr || ""));
        });
    });
}

// 把编译输出变成 uri -> LSP 诊断数组。诊断可能指向被 import 的其它文件。
function collectDiagnostics(output, sourcePath) {
    const byFile = groupByFile(output, {
        sourcePath,
        cwd: root || process.cwd(),
        readLines: (filePath) => {
            const text = textFor(URI.file(filePath).toString(), filePath);
            return typeof text === "string" ? text.split(/\r?\n/) : undefined;
        }
    });

    const byUri = new Map();
    for (const [filePath, entries] of byFile) {
        byUri.set(URI.file(filePath).toString(), entries.map((entry) => ({
            range: entry.range,
            severity: DIAGNOSTIC_SEVERITY[entry.severity] || DiagnosticSeverity.Error,
            source: "tap",
            message: entry.message
        })));
    }
    return byUri;
}

async function refreshDiagnostics(fsPath) {
    if (!diagnosticsEnabled || !checkSupported) return;
    const next = collectDiagnostics(await runCheck(fsPath), fsPath);

    const previous = publishedByFile.get(fsPath) || new Set();
    for (const uri of previous) {
        if (!next.has(uri)) connection.sendDiagnostics({ uri, diagnostics: [] });
    }
    for (const [uri, diagnostics] of next) connection.sendDiagnostics({ uri, diagnostics });
    publishedByFile.set(fsPath, new Set(next.keys()));
}

function scheduleDiagnostics(fsPath) {
    // 等配置就绪（含 `check` 探测）再检查，避免用默认值抢跑。
    diagnosticQueue = diagnosticQueue
        .then(() => configReady)
        .then(() => refreshDiagnostics(fsPath))
        .catch((error) => {
            connection.console.error("[tap diagnostics] "
                + (error && error.message ? error.message : String(error)));
        });
    return diagnosticQueue;
}

function clearAllDiagnostics() {
    for (const uris of publishedByFile.values()) {
        for (const uri of uris) connection.sendDiagnostics({ uri, diagnostics: [] });
    }
    publishedByFile.clear();
}

function wordAt(document, position) {
    const lineStart = { line: position.line, character: 0 };
    const lineEnd = { line: position.line, character: position.character + 256 };
    let text = document.getText({ start: lineStart, end: lineEnd });
    text = text.slice(0, Math.max(position.character, 0) + 64);

    let start = position.character;
    let end = position.character;
    const isWord = (char) => !!char && /[A-Za-z0-9_.]/.test(char);
    while (start > 0 && isWord(text[start - 1])) start--;
    while (end < text.length && isWord(text[end])) end++;

    const word = text.slice(start, end).replace(/^\.+|\.+$/g, "");
    return word || undefined;
}

function contextOf(params) {
    const uri = params.textDocument.uri;
    const document = documents.get(uri);
    return {
        uri,
        fsPath: URI.parse(uri).fsPath,
        document,
        word: document ? wordAt(document, params.position) : undefined
    };
}

// 取光标所在行、光标之前的文本，用于判定补全前缀与成员访问的限定名。
function linePrefix(document, position) {
    if (!document) return "";
    const start = { line: position.line, character: 0 };
    const text = document.getText({ start, end: position });
    return text || "";
}

// 从行前缀解析 (prefix, qualifier)：
//   `math.sq`   -> prefix="sq",   qualifier="math"
//   `Point.`    -> prefix="",     qualifier="Point"
//   `let v: i3` -> prefix="i3",   qualifier=undefined
function completionContext(document, position) {
    const text = linePrefix(document, position);
    const member = /([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z0-9_]*)$/.exec(text);
    if (member) return { prefix: member[2], qualifier: member[1] };
    const plain = /([A-Za-z0-9_]*)$/.exec(text);
    return { prefix: plain ? plain[1] : "", qualifier: undefined };
}

// 找到光标所在的调用括号，返回 callee 与当前参数序号（0-based）。
// 例如 print(x, p.|) -> { callee: "print", activeParameter: 1 }
function enclosingCall(document, position) {
    if (!document) return undefined;
    const all = document.getText();
    const lines = all.split(/\r?\n/);
    let absolute = 0;
    for (let i = 0; i < position.line && i < lines.length; i++) absolute += lines[i].length + 1;
    const before = all.slice(0, Math.min(absolute + position.character, all.length));

    // 自后向前找第一个未闭合的 '('，忽略字符串内的括号。
    // 反向扫描时遇到引号就翻转 inString（前面偶数个反斜杠才算未转义）。
    let depth = 0;
    let inString = false;
    let open = -1;
    for (let i = before.length - 1; i >= 0; i--) {
        const char = before[i];
        if (char === '"') {
            let slashes = 0;
            for (let j = i - 1; j >= 0 && before[j] === "\\"; j--) slashes++;
            if (slashes % 2 === 0) inString = !inString;
            continue;
        }
        if (inString) continue;
        if (char === ")") { depth++; continue; }
        if (char === "(") {
            if (depth === 0) { open = i; break; }
            depth--;
        }
    }
    if (open < 0) return undefined;

    const calleeMatch = /([A-Za-z_][A-Za-z0-9_.]*)\s*$/.exec(before.slice(0, open));
    if (!calleeMatch) return undefined;

    const args = before.slice(open + 1);
    let active = 0;
    depth = 0;
    inString = false;
    let escaped = false;
    for (let i = 0; i < args.length; i++) {
        const char = args[i];
        if (inString) {
            if (escaped) { escaped = false; continue; }
            if (char === "\\") { escaped = true; continue; }
            if (char === '"') inString = false;
            continue;
        }
        if (char === '"') { inString = true; continue; }
        if ("<([{".indexOf(char) >= 0) depth++;
        else if (">)]}".indexOf(char) >= 0) depth = Math.max(depth - 1, 0);
        else if (char === "," && depth === 0) active++;
    }
    return { callee: calleeMatch[1], activeParameter: active };
}

// 文本缓存：已打开文档直接用编辑器内容，其余从磁盘读并按 mtime 缓存。
const textCache = new Map();
function textFor(uri, fsPath) {
    const document = documents.get(uri);
    if (document) return document.getText();
    try {
        const stat = fs.statSync(fsPath);
        const cached = textCache.get(uri);
        if (cached && cached.mtimeMs === stat.mtimeMs) return cached.text;
        const text = fs.readFileSync(fsPath, "utf8");
        textCache.set(uri, { mtimeMs: stat.mtimeMs, text });
        return text;
    } catch (_error) {
        return undefined;
    }
}

// dump 里局部 def（`let` 变量、函数参数）的列会回退到 `let`/函数起点，
// 直接拿来重命名会改错字符。这里按整词把 range 对齐到该行真正的标识符；
// 已经对齐的不改动。
function snapRange(text, range, name) {
    if (!text || !name) return range;
    const line = text.split(/\r?\n/)[range.start.line];
    if (line === undefined) return range;
    if (line.slice(range.start.character, range.end.character) === name) return range;

    const isWord = (char) => !!char && /[A-Za-z0-9_]/.test(char);
    const find = (from) => {
        for (let i = Math.max(from, 0); i + name.length <= line.length; i++) {
            if (line.slice(i, i + name.length) !== name) continue;
            if (!isWord(line[i - 1]) && !isWord(line[i + name.length])) return i;
        }
        return -1;
    };
    let start = find(range.start.character);
    if (start < 0) start = find(0);
    if (start < 0) return range;
    return {
        start: { line: range.start.line, character: start },
        end: { line: range.start.line, character: start + name.length }
    };
}

function snapLocations(locations, name) {
    return locations.map((location) => {
        const text = textFor(location.uri, URI.parse(location.uri).fsPath);
        return { uri: location.uri, range: snapRange(text, location.range, name) };
    });
}

connection.onInitialize((params) => {
    root = params.rootUri
        ? URI.parse(params.rootUri).fsPath
        : (params.rootPath || undefined);
    index = new TapIndex(root);

    return {
        capabilities: {
            textDocumentSync: TextDocumentSyncKind.Incremental,
            definitionProvider: true,
            typeDefinitionProvider: true,
            referencesProvider: true,
            hoverProvider: true,
            completionProvider: {
                triggerCharacters: [".", ":"]
            },
            signatureHelpProvider: {
                triggerCharacters: ["(", ","]
            },
            renameProvider: { prepareProvider: true },
            documentHighlightProvider: true,
            documentSymbolProvider: true,
            workspaceSymbolProvider: true,
            foldingRangeProvider: true,
            workspace: {
                workspaceFolders: { supported: true }
            }
        },
        serverInfo: {
            name: "tap-language-server",
            version: "0.2.4"
        }
    };
});

connection.onInitialized(() => {
    configReady = loadConfig();
    ready = configReady.then(() => enqueue(rebuildWorkspace));
});

connection.onDidChangeConfiguration(() => {
    configReady = loadConfig();
    ready = configReady.then(() => {
        if (!diagnosticsEnabled) clearAllDiagnostics();
        return enqueue(rebuildWorkspace).then(() => {
            // 配置变更后按新配置重新检查已打开的文档。
            for (const document of documents.all()) {
                scheduleDiagnostics(URI.parse(document.uri).fsPath);
            }
        });
    });
});

connection.onDidChangeWatchedFiles((params) => {
    for (const change of params.changes || []) {
        const fsPath = URI.parse(change.uri).fsPath;
        if (change.type === 3) { // Deleted
            enqueue(async () => index.removeFile(fsPath));
            publishedByFile.delete(fsPath);
            connection.sendDiagnostics({ uri: change.uri, diagnostics: [] });
        } else {
            enqueue(async () => refreshFile(fsPath));
            scheduleDiagnostics(fsPath);
        }
    }
});

documents.onDidOpen((event) => {
    const fsPath = URI.parse(event.document.uri).fsPath;
    enqueue(async () => refreshFile(fsPath));
    scheduleDiagnostics(fsPath);
});

documents.onDidSave((event) => {
    const fsPath = URI.parse(event.document.uri).fsPath;
    enqueue(async () => refreshFile(fsPath));
    scheduleDiagnostics(fsPath);
});

connection.onDefinition(async (params) => {
    await ready;
    const context = contextOf(params);
    if (!context.word) return null;
    return snapLocations(index.definitionLocations(context.fsPath, params.position, context.word), leaf(context.word));
});

connection.onTypeDefinition(async (params) => {
    await ready;
    const context = contextOf(params);
    if (!context.word) return null;
    // dump 不含类型注解，用同名 struct / enum 定义兜底。
    return snapLocations(index.definitionLocations(context.fsPath, params.position, context.word), leaf(context.word));
});

connection.onReferences(async (params) => {
    await ready;
    const context = contextOf(params);
    if (!context.word) return [];
    const includeDeclaration = !!(params.context && params.context.includeDeclaration);
    return snapLocations(
        index.references(context.fsPath, params.position, context.word, includeDeclaration),
        leaf(context.word));
});

connection.onHover(async (params) => {
    await ready;
    const context = contextOf(params);
    if (!context.word) return null;
    const document = documents.get(params.textDocument.uri);
    const lines = document ? document.getText().split(/\r?\n/) : undefined;
    const value = index.hover(context.fsPath, params.position, context.word, lines);
    if (!value) return null;
    return { contents: { kind: MarkupKind.Markdown, value } };
});

connection.onCompletion(async (params) => {
    await ready;
    const uri = params.textDocument.uri;
    const document = documents.get(uri);
    if (!document) return { isIncomplete: false, items: [] };
    const fsPath = URI.parse(uri).fsPath;
    const { prefix, qualifier } = completionContext(document, params.position);
    const items = index.completions(fsPath, prefix, qualifier).map((item) => ({
        label: item.label,
        kind: COMPLETION_KIND[item.kind] || CompletionItemKind.Text,
        detail: item.detail,
        insertText: item.label
    }));
    return { isIncomplete: false, items };
});

connection.onSignatureHelp(async (params) => {
    await ready;
    const uri = params.textDocument.uri;
    const document = documents.get(uri);
    if (!document) return null;
    const fsPath = URI.parse(uri).fsPath;
    const call = enclosingCall(document, params.position);
    if (!call) return null;
    const signature = index.signatureOf(fsPath, call.callee);
    if (!signature) return null;
    const active = Math.min(call.activeParameter, Math.max(signature.parameters.length - 1, 0));
    return {
        signatures: [signature],
        activeSignature: 0,
        activeParameter: active
    };
});

connection.onDocumentHighlight(async (params) => {
    await ready;
    const context = contextOf(params);
    if (!context.word) return [];
    const name = leaf(context.word);
    const text = textFor(context.uri, context.fsPath);
    return index.highlights(context.fsPath, params.position, context.word).map((item) => ({
        range: snapRange(text, item.range, name),
        kind: item.kind === 3
            ? DocumentHighlightKind.Write
            : (item.kind === 2 ? DocumentHighlightKind.Read : DocumentHighlightKind.Text)
    }));
});

connection.onPrepareRename(async (params) => {
    await ready;
    const context = contextOf(params);
    if (!context.word) return null;
    const target = index.renameTarget(context.fsPath, params.position, context.word);
    if (!target) return null;
    const text = textFor(context.uri, context.fsPath);
    return { range: snapRange(text, target.range, target.placeholder), placeholder: target.placeholder };
});

connection.onRenameRequest(async (params) => {
    await ready;
    const newName = typeof params.newName === "string" ? params.newName.trim() : "";
    // tap 标识符：字母或下划线开头，后接字母数字下划线。
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(newName)) {
        throw new Error("invalid identifier: " + params.newName);
    }
    const context = contextOf(params);
    if (!context.word) return null;
    const target = index.renameTarget(context.fsPath, params.position, context.word);
    if (!target) return null;
    const locations = index.renameLocations(context.fsPath, params.position, context.word);
    if (!locations || !locations.length) return null;

    const changes = Object.create(null);
    for (const location of locations) {
        if (!changes[location.uri]) changes[location.uri] = [];
        const text = textFor(location.uri, URI.parse(location.uri).fsPath);
        changes[location.uri].push({
            range: snapRange(text, location.range, target.placeholder),
            newText: newName
        });
    }
    return { changes };
});

connection.onDocumentSymbol(async (params) => {
    await ready;
    const fsPath = URI.parse(params.textDocument.uri).fsPath;
    const symbols = index.documentSymbols(fsPath);
    const parents = symbols.filter((symbol) => !symbol.container);
    const childrenByContainer = new Map();

    for (const symbol of symbols) {
        if (!symbol.container) continue;
        const list = childrenByContainer.get(symbol.container) || [];
        list.push(toDocumentSymbol(symbol));
        childrenByContainer.set(symbol.container, list);
    }

    return parents.map((symbol) => {
        const result = toDocumentSymbol(symbol);
        result.children = childrenByContainer.get(symbol.name) || [];
        return result;
    });
});

function toDocumentSymbol(symbol) {
    return {
        name: symbol.name,
        detail: symbol.detail,
        kind: SYMBOL_KIND[symbol.kind] || SymbolKind.Variable,
        range: symbol.range,
        selectionRange: symbol.range,
        children: []
    };
}

connection.onWorkspaceSymbol(async (params) => {
    await ready;
    return index.workspaceSymbols(params.query).map((symbol) => ({
        name: symbol.name,
        kind: SYMBOL_KIND[symbol.kind] || SymbolKind.Variable,
        containerName: symbol.container,
        location: { uri: symbol.uri, range: symbol.range }
    }));
});

// 折叠不需要索引，直接用编辑器里的文本（未打开的文件退回磁盘内容）。
connection.onFoldingRanges((params) => {
    const uri = params.textDocument.uri;
    const text = textFor(uri, URI.parse(uri).fsPath);
    if (!text) return [];
    return foldingRanges(text).map((range) => ({
        startLine: range.startLine,
        endLine: range.endLine,
        kind: range.kind
    }));
});

documents.listen(connection);
connection.listen();
