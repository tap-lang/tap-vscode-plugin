"use strict";

// 索引层：把 `tap --dump-symbols` 产出的 JSON 变成可查询的跨文件符号索引。
// 位置在 dump 里是 1-based（lineBase: 1），这里统一换算成 LSP 的 0-based range。
// 本文件不依赖 `vscode` 模块，可在独立的语言服务器进程里直接运行。

const path = require("path");
const { URI } = require("vscode-uri");

// prelude 自动加载的符号不会出现在单文件 dump 里，单独维护。
// 与 symbols.js 保持一致：min/max/abs/square 属于 std.math，不是内建。
const BUILTINS = {
    print: "fn print(template: String, ...): i32",
    panic: "fn panic(message: String): i32",
    exit: "fn exit(code: i32): i32",
    is_ok: "fn is_ok<T, E>(value: Result<T, E>): bool",
    is_err: "fn is_err<T, E>(value: Result<T, E>): bool",
    unwrap_or: "fn unwrap_or<T, E>(value: Result<T, E>, fallback: T): T",
    unwrap: "fn unwrap<T>(value: Result<T, String>): T",
    expect: "fn expect<T>(value: Result<T, String>, message: String): T"
};

const BUILTIN_TYPES = new Set([
    "int", "uint",
    "i8", "u8", "i16", "u16", "i32", "u32", "i64", "u64", "i128", "u128",
    "f32", "f64", "bool", "char", "String", "c_string", "Result"
]);

// tap 真实关键字（与 syntaxes/tap.tmLanguage.json 对齐，含类型关键字）。
const KEYWORDS = [
    "as", "bool", "break", "char", "const", "continue", "c_string",
    "else", "elseif", "enum", "extern", "f32", "f64", "false", "fn",
    "for", "i8", "i16", "i32", "i64", "i128", "if", "impl", "import",
    "int", "let", "match", "mut", "null", "pub", "return", "sizeof",
    "String", "struct", "trait", "true", "u8", "u16", "u32", "u64",
    "u128", "uint", "while"
];

const KIND_LABEL = {
    function: "function",
    extern_function: "extern function",
    struct: "struct",
    field: "field",
    enum: "enum",
    variant: "variant",
    const: "constant",
    trait: "trait",
    method: "method",
    impl: "impl",
    param: "parameter"
};

// 只有 param 和 def 类型的作用域是局部的；其余都可视作顶层声明。
const LOCAL_KINDS = new Set(["param"]);

// 局部声明的悬停标题：dump 里的 decl 字段是 let / const / param。
const DECL_LABEL = {
    let: "local variable",
    const: "constant",
    param: "parameter"
};

// 字段、参数、常量的 detail 只存类型（`i32`），单独显示没有信息量，
// 补上名字才看得懂：`x: i32`、`p: Point`、`const MAX: i32`。
const DETAIL_IS_TYPE_ONLY = new Set(["field", "param"]);

function declarationText(symbol) {
    const detail = symbol.detail || "";
    if (symbol.kind === "const") return `const ${symbol.name}: ${detail || "?"}`;
    if (DETAIL_IS_TYPE_ONLY.has(symbol.kind)) return `${symbol.name}: ${detail || "?"}`;
    return detail || symbol.name;
}

function leaf(name) {
    if (typeof name !== "string" || !name) return "";
    const parts = name.split(".");
    return parts[parts.length - 1];
}

function qualifier(name) {
    if (typeof name !== "string") return undefined;
    const index = name.lastIndexOf(".");
    return index > 0 ? name.slice(0, index) : undefined;
}

function rangeOf(line1, column1, length) {
    const line = Math.max((Number(line1) || 1) - 1, 0);
    const character = Math.max((Number(column1) || 1) - 1, 0);
    const width = Math.max(Number(length) || 1, 1);
    return {
        start: { line, character },
        end: { line, character: character + width }
    };
}

// 计算某个出现/声明的实际区间。
// dump 里带限定名的出现（如 `math.square`、`p.x`）name 是整串、column 指向整串起点，
// 而 LSP 只需要末段（square / x）的 range，所以按 name 与 leaf 的长度差右移起点。
function occurrenceRange(item) {
    const full = typeof item.name === "string" ? item.name : "";
    const tail = leaf(full);
    const offset = Math.max(full.length - tail.length, 0);
    return rangeOf(item.line, (Number(item.column) || 1) + offset, tail.length || 1);
}

function codeBlock(text) {
    return "```tap\n" + text + "\n```";
}

// 把 Detail 里的参数串按顶层逗号切分，忽略 <> () [] {} 内部的逗号。
// 例如 "value: Result<T, E>, fallback: T" -> ["value: Result<T, E>", "fallback: T"]。
function splitParams(text) {
    const parts = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if ("<([{".indexOf(char) >= 0) depth++;
        else if (">)]}".indexOf(char) >= 0) depth = Math.max(depth - 1, 0);
        else if (char === "," && depth === 0) {
            parts.push(text.slice(start, i).trim());
            start = i + 1;
        }
    }
    const tail = text.slice(start).trim();
    if (tail) parts.push(tail);
    return parts;
}

// 从一个函数签名字符串里抽出签名帮助所需的 label 与参数列表。
// 支持 `fn foo(a: i32, b: String): i32`、`fn foo<T>(x: T): T` 以及内建签名。
function parseSignature(detail) {
    if (typeof detail !== "string") return undefined;
    const trimmed = detail.trim();
    const open = trimmed.indexOf("(");
    if (open < 0) return undefined;

    // 找到与第一个 `(` 匹配的 `)`，注意泛型里也可能是嵌套括号。
    let depth = 0;
    let close = -1;
    for (let i = open; i < trimmed.length; i++) {
        const char = trimmed[i];
        if (char === "(") depth++;
        else if (char === ")") {
            depth--;
            if (depth === 0) { close = i; break; }
        }
    }
    if (close < 0) return undefined;

    const paramsText = trimmed.slice(open + 1, close);
    const parameters = paramsText.trim() ? splitParams(paramsText).map((label) => ({ label })) : [];
    return { label: trimmed, parameters };
}

class TapIndex {
    constructor(workspaceRoot) {
        this.root = workspaceRoot ? path.resolve(workspaceRoot) : undefined;
        this.files = new Map();   // 规范化绝对路径 -> FileEntry
        this.byModule = new Map(); // 模块名 -> 规范化绝对路径
    }

    keyOf(fsPath) {
        return path.resolve(fsPath);
    }

    uriOf(fsPath) {
        return URI.file(path.resolve(fsPath)).toString();
    }

    // 目录模式：一份 JSON 覆盖整个工作区。
    replaceAll(json) {
        this.files.clear();
        this.byModule.clear();
        if (!json || !Array.isArray(json.files)) return;
        for (const entry of json.files) this.add(entry);
    }

    // 单文件模式：更新/插入一个文件。单文件 dump 的 module 恒为 null，
    // 此时保留目录模式已推导出的模块名，避免增量刷新把跨文件解析弄坏。
    setFile(json) {
        if (!json || typeof json.file !== "string") return;
        const key = this.keyOf(json.file);
        const previous = this.files.get(key);
        const moduleName = typeof json.module === "string"
            ? json.module
            : (previous ? previous.module : null);
        this.add(Object.assign({}, json, { module: moduleName }));
    }

    add(entry) {
        if (!entry || typeof entry.file !== "string") return;
        const key = this.keyOf(entry.file);
        const file = {
            file: key,
            module: typeof entry.module === "string" ? entry.module : null,
            symbols: Array.isArray(entry.symbols) ? entry.symbols : [],
            occurrences: Array.isArray(entry.occurrences) ? entry.occurrences : [],
            imports: Array.isArray(entry.imports) ? entry.imports : [],
            // 编译器标了这个文件这次没解析干净（符号可能残缺甚至为空）。
            // 索引照收：文件存在本身是有用的信息，缺符号总比整个索引断掉好。
            parseError: entry.parseError === true
        };
        this.files.set(key, file);
        if (file.module) this.byModule.set(file.module, key);
    }

    removeFile(fsPath) {
        const key = this.keyOf(fsPath);
        const file = this.files.get(key);
        if (file && file.module && this.byModule.get(file.module) === key) {
            this.byModule.delete(file.module);
        }
        this.files.delete(key);
    }

    allFiles() {
        return Array.from(this.files.values());
    }

    getFile(fsPath) {
        return this.files.get(this.keyOf(fsPath));
    }

    relative(fsPath) {
        if (!this.root) return path.basename(fsPath);
        return path.relative(this.root, path.resolve(fsPath)) || path.basename(fsPath);
    }

    // `import std.math as m` -> 别名 m 指向 module std.math 对应的文件。
    // alias 缺失时用模块末段（编译器 `import std.math;` 的默认可见名）。
    resolveAlias(file, name) {
        if (!file || !name) return undefined;
        for (const imp of file.imports) {
            const alias = imp.alias || (typeof imp.module === "string" ? leaf(imp.module) : undefined);
            if (alias === name || imp.module === name || imp.member === name) {
                const key = this.byModule.get(imp.module);
                if (key) return this.files.get(key);
            }
        }
        const direct = this.byModule.get(name);
        return direct ? this.files.get(direct) : undefined;
    }

    // 定位光标下的标识符。dump 里字段/形参的位置会回落到父声明起点，
    // 所以同一行可能有多个候选：先按名字精确匹配，再按最近列取。
    matchAt(file, position, word) {
        if (!file || !position) return undefined;
        const target = leaf(word);
        const candidates = [];

        const collect = (item) => {
            const name = item.name || "";
            const start = (Number(item.column) || 1) - 1;
            if ((Number(item.line) || 1) - 1 !== position.line) return;
            if (position.character < start || position.character > start + name.length) return;
            candidates.push({ name, start, item });
        };

        for (const occurrence of file.occurrences) collect(occurrence);
        for (const symbol of file.symbols) collect(symbol);

        const exact = candidates.find((candidate) => candidate.name === word);
        if (exact) return exact;
        const byLeaf = candidates.find((candidate) => leaf(candidate.name) === target);
        if (byLeaf) return byLeaf;
        if (!candidates.length) return undefined;
        candidates.sort((a, b) =>
            Math.abs(a.start - position.character) - Math.abs(b.start - position.character));
        return candidates[0];
    }

    // 解析光标下的符号，返回名字、作用域、定义所在的 symbol / occurrence / 文件。
    definitions(fsPath, position, word) {
        const file = this.getFile(fsPath);
        if (!file) return undefined;

        const matched = this.matchAt(file, position, word);
        const matchName = matched ? matched.name : (word || "");
        const name = leaf(matchName);
        if (!name) return undefined;

        const localSymbols = file.symbols.filter((symbol) => symbol.name === name);
        if (localSymbols.length) {
            return {
                name,
                scope: localSymbols.every((symbol) => LOCAL_KINDS.has(symbol.kind)) ? "local" : "top",
                symbols: localSymbols,
                file
            };
        }

        const defOccurrences = file.occurrences.filter(
            (occurrence) => occurrence.role === "def" && leaf(occurrence.name) === name);
        if (defOccurrences.length) {
            return { name, scope: "local", occurrences: defOccurrences, file };
        }

        const q = qualifier(matchName);
        if (q) {
            const target = this.resolveAlias(file, q);
            if (target) {
                const symbols = target.symbols.filter((symbol) => symbol.name === name);
                if (symbols.length) return { name, scope: "top", symbols, file: target };
            }
        }

        for (const imp of file.imports) {
            if (imp.member !== name && !imp.wildcard) continue;
            const key = this.byModule.get(imp.module);
            const target = key ? this.files.get(key) : undefined;
            if (!target) continue;
            const symbols = target.symbols.filter((symbol) => symbol.name === name);
            if (symbols.length) return { name, scope: "top", symbols, file: target };
        }

        return undefined;
    }

    definitionLocations(fsPath, position, word) {
        const found = this.definitions(fsPath, position, word);
        if (!found) return [];
        const uri = this.uriOf(found.file.file);
        const locations = [];
        for (const symbol of found.symbols || []) {
            locations.push({ uri, range: occurrenceRange(symbol) });
        }
        for (const occurrence of found.occurrences || []) {
            locations.push({ uri, range: occurrenceRange(occurrence) });
        }
        return dedupe(locations);
    }

    // 查找引用：顶层符号跨文件搜，局部符号限定在本文件并按所属函数过滤。
    references(fsPath, position, word, includeDeclaration) {
        const found = this.definitions(fsPath, position, word);
        if (!found) return [];

        const files = found.scope === "local" ? [found.file] : this.allFiles();
        const container = found.occurrences && found.occurrences.length
            ? found.occurrences[0].container
            : undefined;
        const locations = [];

        const push = (file, item) => {
            const name = leaf(item.name);
            if (name !== found.name) return;
            if (!includeDeclaration && item.role === "def") return;
            if (found.scope === "local" && container && item.container && item.container !== container) return;
            locations.push({ uri: this.uriOf(file.file), range: occurrenceRange(item) });
        };

        for (const file of files) {
            for (const occurrence of file.occurrences) push(file, occurrence);
            if (includeDeclaration) {
                for (const symbol of file.symbols) push(file, Object.assign({ role: "def" }, symbol));
            }
        }
        return dedupe(locations);
    }

    // 文档高亮：当前文件内与光标同符号的所有出现。
    // kind：1=Text、2=Read、3=Write（LSP DocumentHighlightKind）。
    highlights(fsPath, position, word) {
        const file = this.getFile(fsPath);
        if (!file) return [];
        const found = this.definitions(fsPath, position, word);
        if (!found || !found.name) return [];

        const owner = ownerOf(found);
        const items = [];
        for (const occurrence of file.occurrences) {
            if (!acceptOccurrence(found, occurrence, owner)) continue;
            items.push({ range: occurrenceRange(occurrence), kind: occurrence.role === "def" ? 3 : 2 });
        }
        for (const symbol of file.symbols) {
            if (!acceptSymbol(found, symbol, owner)) continue;
            items.push({ range: occurrenceRange(symbol), kind: 3 });
        }
        return dedupeRanges(items);
    }

    // 重命名锚点：当前符号的 range 与占位名；内建符号或找不到定义时返回 undefined。
    renameTarget(fsPath, position, word) {
        const file = this.getFile(fsPath);
        if (!file) return undefined;
        const found = this.definitions(fsPath, position, word);
        if (!isRenamable(found)) return undefined;
        const matched = this.matchAt(file, position, word);
        if (!matched) return undefined;
        return { range: occurrenceRange(matched.item), placeholder: found.name };
    }

    // 跨文件重命名位置（总是包含声明）。作用域规则与 references 一致。
    renameLocations(fsPath, position, word) {
        const found = this.definitions(fsPath, position, word);
        if (!isRenamable(found)) return undefined;

        const files = found.scope === "local" ? [found.file] : this.allFiles();
        const owner = ownerOf(found);
        const locations = [];
        for (const file of files) {
            for (const occurrence of file.occurrences) {
                if (!acceptOccurrence(found, occurrence, owner)) continue;
                locations.push({ uri: this.uriOf(file.file), range: occurrenceRange(occurrence) });
            }
            for (const symbol of file.symbols) {
                if (!acceptSymbol(found, symbol, owner)) continue;
                locations.push({ uri: this.uriOf(file.file), range: occurrenceRange(symbol) });
            }
        }
        return dedupe(locations);
    }

    hover(fsPath, position, word, lines) {
        const found = this.definitions(fsPath, position, word);
        const name = leaf(word);
        const blocks = [];

        if (found) {
            for (const symbol of found.symbols || []) {
                const label = KIND_LABEL[symbol.kind] || symbol.kind || "declaration";
                const location = `${this.relative(found.file.file)}:${symbol.line}`;
                let text = `_${label}_ — \`${location}\`\n\n`
                    + codeBlock(declarationText(symbol));

                const members = found.file.symbols.filter(
                    (member) => member.container === symbol.name
                        && ["field", "variant", "method"].indexOf(member.kind) >= 0);
                if (members.length) {
                    text += "\n\n" + members.map((member) =>
                        member.detail && member.kind !== "variant"
                            ? `- \`${member.name}: ${member.detail}\``
                            : `- \`${member.name}\``).join("\n");
                }
                blocks.push(text);
            }

            // 局部变量：显示它声明时写下来的类型（`let value: i32`），
            // 光标落在使用处时回溯到最近的那个声明，同名遮蔽也不会串。
            const defs = found.occurrences || [];
            if (defs.length) {
                const declaration = this.declarationFor(found.file, name, position, defs, lines) || defs[0];
                const decl = declaration.decl || "let";
                const label = DECL_LABEL[decl] || "local";
                const location = `${this.relative(found.file.file)}:${declaration.line}`;
                const text = declaration.type
                    ? `${decl} ${declaration.name}: ${declaration.type}`
                    : declaration.name;
                blocks.push(`_${label}_ — \`${location}\`\n\n` + codeBlock(text));
            }
        }

        if (!blocks.length && name) {
            if (Object.prototype.hasOwnProperty.call(BUILTINS, name)) {
                blocks.push(codeBlock(BUILTINS[name]));
            } else if (BUILTIN_TYPES.has(name)) {
                blocks.push(codeBlock(`${name} (builtin type)`));
            }
        }

        return blocks.length ? blocks.join("\n\n---\n\n") : undefined;
    }

    // 局部声明的挑选：优先同容器的定义，再按缩进排掉已经离开作用域的那些
    // （`if` 块里遮蔽的 `let total: i64` 不该出现在块后面的 `return total` 上），
    // 最后取位置不晚于光标的最靠后一个。拿不到源码文本时只按位置兜底。
    declarationFor(file, name, position, defs, lines) {
        // dump 的行列是 1-based，这里统一换成 0-based 再和 LSP 的 position 比。
        const candidates = (defs || [])
            .filter((occurrence) => leaf(occurrence.name) === name)
            .map((occurrence) => ({
                occurrence,
                line: (Number(occurrence.line) || 1) - 1,
                column: (Number(occurrence.column) || 1) - 1
            }))
            .sort((a, b) => (a.line - b.line) || (a.column - b.column));
        if (!candidates.length) return undefined;

        const at = this.matchAt(file, position, "");
        const container = at && at.item ? at.item.container : undefined;
        const scoped = container
            ? candidates.filter((candidate) => candidate.occurrence.container === container)
            : [];
        const pool = scoped.length ? scoped : candidates;

        const indentOf = (lineIndex) => {
            const text = Array.isArray(lines) ? lines[lineIndex] : undefined;
            return typeof text === "string" ? text.length - text.trimStart().length : undefined;
        };
        const cursorIndent = indentOf(position.line);
        const visible = pool.filter((candidate) => {
            if (candidate.line > position.line) return false; // 还没声明
            if (candidate.line === position.line && candidate.column > position.character) return false;
            const indent = indentOf(candidate.line);
            return indent === undefined || cursorIndent === undefined || indent <= cursorIndent;
        });

        // 已按位置排序，最后一个可达的就是最近的那个声明。
        const reachable = visible.length ? visible : pool;
        return reachable[reachable.length - 1].occurrence;
    }

    // 补全候选。prefix 是光标前的标识符片段，qualifier 是 `alias.` / `Type.` 的限定名。
    // 返回 { label, kind, detail }，kind 用字符串，LSP CompletionItemKind 映射交给 server 层。
    completions(fsPath, prefix, qualifier) {
        const items = [];
        const seen = new Set();
        const add = (label, kind, detail) => {
            if (!label || seen.has(label)) return;
            seen.add(label);
            items.push({ label, kind, detail });
        };

        // 成员访问：`alias.` 解析到目标模块的顶层符号；`Type.` 解析到字段/方法。
        if (qualifier) {
            const file = this.getFile(fsPath);
            const target = file ? this.resolveAlias(file, qualifier) : undefined;
            const source = target || file;
            if (source) {
                for (const symbol of source.symbols) {
                    if (!target && symbol.container && symbol.container !== qualifier) continue;
                    add(leaf(symbol.name), symbol.kind, symbol.detail);
                }
            }
            return items;
        }

        // 普通补全：关键字 + 内建函数/类型 + 当前文件声明 + 局部定义 + 已导入别名。
        const needle = (prefix || "").toLowerCase();
        const matches = (name) => !needle || name.toLowerCase().startsWith(needle);

        for (const keyword of KEYWORDS) if (matches(keyword)) add(keyword, "keyword");
        for (const name of Object.keys(BUILTINS)) if (matches(name)) add(name, "function", BUILTINS[name]);
        for (const name of BUILTIN_TYPES) if (matches(name)) add(name, "type");

        const file = this.getFile(fsPath);
        if (file) {
            for (const symbol of file.symbols) {
                if (!matches(leaf(symbol.name))) continue;
                add(leaf(symbol.name), symbol.kind, symbol.detail);
            }
            for (const occurrence of file.occurrences) {
                if (occurrence.role !== "def") continue;
                if (!matches(leaf(occurrence.name))) continue;
                add(leaf(occurrence.name), "variable",
                    occurrence.type ? `${occurrence.name}: ${occurrence.type}` : undefined);
            }
            for (const imp of file.imports) {
                const alias = imp.alias || (typeof imp.module === "string" ? leaf(imp.module) : undefined);
                if (alias && matches(alias)) add(alias, "module", imp.module);
            }
        }
        return items;
    }

    // 签名帮助：给定被调用函数名（可能带限定名），解析出 label + 参数列表。
    signatureOf(fsPath, callee) {
        const name = leaf(callee);
        if (!name) return undefined;

        // 内建函数（prelude 不在 dump 中）。
        if (Object.prototype.hasOwnProperty.call(BUILTINS, name)) {
            return parseSignature(BUILTINS[name]);
        }

        const file = this.getFile(fsPath);
        const q = qualifier(callee);
        let source = file;
        if (q && file) {
            const target = this.resolveAlias(file, q);
            if (target) source = target;
        }
        if (source) {
            for (const symbol of source.symbols) {
                if (leaf(symbol.name) === name && symbol.detail && symbol.detail.includes("(")) {
                    const parsed = parseSignature(symbol.detail);
                    if (parsed) return parsed;
                }
            }
        }

        // 兜底：全局按名字找函数声明。
        for (const candidate of this.allFiles()) {
            for (const symbol of candidate.symbols) {
                if (leaf(symbol.name) === name && symbol.detail && symbol.detail.includes("(")) {
                    const parsed = parseSignature(symbol.detail);
                    if (parsed) return parsed;
                }
            }
        }
        return undefined;
    }

    // 只返回原始字段，LSP SymbolKind 映射交给 server 层。
    documentSymbols(fsPath) {
        const file = this.getFile(fsPath);
        if (!file) return [];
        return file.symbols
            .filter((symbol) => symbol.kind !== "param")
            .map((symbol) => ({
                name: symbol.name,
                kind: symbol.kind,
                detail: symbol.detail || symbol.container || symbol.kind,
                container: symbol.container,
                uri: this.uriOf(file.file),
                range: rangeOf(symbol.line, symbol.column, leaf(symbol.name).length)
            }));
    }

    workspaceSymbols(query) {
        const needle = (query || "").toLowerCase();
        const results = [];
        for (const file of this.allFiles()) {
            for (const symbol of file.symbols) {
                if (symbol.kind === "param") continue;
                if (needle && leaf(symbol.name).toLowerCase().indexOf(needle) < 0) continue;
                results.push({
                    name: symbol.name,
                    kind: symbol.kind,
                    container: symbol.container,
                    uri: this.uriOf(file.file),
                    range: rangeOf(symbol.line, symbol.column, leaf(symbol.name).length)
                });
            }
        }
        return results;
    }
}

function dedupe(locations) {
    const seen = new Set();
    const result = [];
    for (const location of locations) {
        const key = [location.uri,
            location.range.start.line, location.range.start.character,
            location.range.end.line, location.range.end.character].join(":");
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(location);
    }
    return result;
}

function dedupeRanges(items) {
    const seen = new Set();
    const result = [];
    for (const item of items) {
        const r = item.range;
        const key = [r.start.line, r.start.character, r.end.line, r.end.character].join(":");
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(item);
    }
    return result;
}

// 重命名/高亮的归属容器：优先取出现位置的 container（所属函数），其次取符号自身的。
function ownerOf(found) {
    if (found.occurrences && found.occurrences.length) return found.occurrences[0].container;
    if (found.symbols && found.symbols.length) return found.symbols[0].container;
    return undefined;
}

// 内建函数/类型没有声明可改，禁止重命名。
function isRenamable(found) {
    if (!found || !found.name) return false;
    if (Object.prototype.hasOwnProperty.call(BUILTINS, found.name)) return false;
    if (BUILTIN_TYPES.has(found.name)) return false;
    return Array.isArray(found.symbols) || Array.isArray(found.occurrences);
}

// 局部符号按所属函数（owner）过滤，避免同名不同作用域相互污染。
function acceptOccurrence(found, occurrence, owner) {
    if (leaf(occurrence.name) !== found.name) return false;
    if (found.scope === "local" && owner && occurrence.container && occurrence.container !== owner) return false;
    return true;
}

function acceptSymbol(found, symbol, owner) {
    if (leaf(symbol.name) !== found.name) return false;
    if (found.scope === "local") {
        if (symbol.container && owner && symbol.container !== owner) return false;
    } else if (owner && symbol.container && symbol.container !== owner) {
        // 顶层成员（字段/变体/方法）：只接受同一容器的声明，避免误改同名成员。
        return false;
    }
    return true;
}

module.exports = {
    TapIndex,
    BUILTINS,
    BUILTIN_TYPES,
    KEYWORDS,
    parseSignature,
    splitParams,
    leaf,
    qualifier
};
