"use strict";

// tap 编译器诊断输出解析。扩展侧（Problems 面板兜底）与语言服务器共用这一份实现，
// 不依赖 `vscode` 与 LSP 模块，因此可以在独立进程里直接运行。
//
// 编译器当前格式（tap/src/helpers.c: vprint_diagnostic）：
//
//     error: 'value' is mutably borrowed and cannot be used here
//     --> tests/compile-fail/borrow/diagnostic_has_location.tp:7:9
//         4  fn main(): int {
//     ->  7      if (value == 1) {
//         8      ...
//
// 消息在第一行，`-->` 位置在第二行，之后最多 7 行源码片段。片段行必须以
// 「`->` 或空格开头」，列 0 开头的行才是下一条诊断 —— 不跳过片段的话，
// `    4  fn main(): int {` 会被当成诊断，位置也就只能钉在 1:1。

const path = require("path");

const SEVERITY_WORDS = "error|warning|info|note";

// 位置行：`--> <file>:<line>:<column>`。文件名本身可能带冒号（Windows 盘符），
// 所以从右往左取数字段。
const LOCATION_PATTERN = /^-->\s*(.+?):(\d+)(?::(\d+))?\s*$/;

// 旧式单行：`file:line:col: error: message` 或 `file:line - error: message`。
const INLINE_PATTERN = new RegExp(
    "^(.*?):(\\d+)(?::(\\d+))?(?::|\\s+-)\\s*(" + SEVERITY_WORDS + ")\\s*:?\\s*(.*)$", "i");

// 旧式括号：`file(line,col): error: message`。
const PAREN_PATTERN = new RegExp(
    "^(.*?)\\((\\d+)(?:,\\s*(\\d+))?\\)\\s*:?\\s*(" + SEVERITY_WORDS + ")\\s*:?\\s*(.*)$", "i");

// 只有行号：`line 7: error: message`。
const LINE_PATTERN = new RegExp(
    "^line\\s+(\\d+)(?:\\s*[:,]\\s*(?:column|col)?\\s*(\\d+))?\\s*:?\\s*("
    + SEVERITY_WORDS + ")\\s*:?\\s*(.*)$", "i");

// 只有级别：`error: message`。位置可能在紧随其后的 `-->` 行。
const HEADER_PATTERN = new RegExp("^(" + SEVERITY_WORDS + ")\\s*:\\s*(.*)$", "i");

// 源码片段行：`->  7  code` 或 `    4  code`。
function isSnippetLine(line) {
    return /^(?:->|\s)/.test(line);
}

function createEntry(severity, message, file, line, column, located) {
    return {
        file: file || undefined,
        line: located ? Math.max(Number(line) || 1, 1) : 0,
        column: located ? Math.max(Number(column) || 1, 1) : 0,
        severity: String(severity || "error").toLowerCase(),
        message: String(message || "").trim(),
        located: !!located
    };
}

// 把编译器输出（stdout 与 stderr 的拼接）解析成诊断数组。
// 返回项：{ file, line, column, severity, message, located }，line/column 是 1-based；
// located=false 表示这条消息没有任何位置信息（line/column 为 0）。
function parseCompilerOutput(text) {
    const entries = [];
    let pending;      // 已读到消息、还没读到 `-->` 的诊断
    let inSnippet = false;

    const flush = () => {
        if (pending) entries.push(pending);
        pending = undefined;
    };

    for (const line of String(text || "").split(/\r?\n/)) {
        if (inSnippet) {
            // 片段行以 `->` 或空白开头；空行也留在片段里。
            if (!line.trim() || isSnippetLine(line)) continue;
            inSnippet = false;
        }

        const trimmed = line.trim();
        if (!trimmed) continue;

        const location = LOCATION_PATTERN.exec(trimmed);
        if (location) {
            if (pending) {
                pending.file = location[1].trim();
                pending.line = Math.max(Number(location[2]) || 1, 1);
                pending.column = Math.max(Number(location[3]) || 1, 1);
                pending.located = true;
                entries.push(pending);
                pending = undefined;
            }
            inSnippet = true;
            continue;
        }

        const header = HEADER_PATTERN.exec(trimmed);
        if (header) {
            flush();
            pending = createEntry(header[1], header[2], undefined, 0, 0, false);
            continue;
        }

        const inline = INLINE_PATTERN.exec(trimmed);
        if (inline) {
            flush();
            entries.push(createEntry(inline[4], inline[5], inline[1], inline[2],
                inline[3] || 1, true));
            continue;
        }

        const paren = PAREN_PATTERN.exec(trimmed);
        if (paren) {
            flush();
            entries.push(createEntry(paren[4], paren[5], paren[1], paren[2],
                paren[3] || 1, true));
            continue;
        }

        const lineOnly = LINE_PATTERN.exec(trimmed);
        if (lineOnly) {
            flush();
            entries.push(createEntry(lineOnly[3], lineOnly[4], undefined, lineOnly[1],
                lineOnly[2] || 1, true));
        }
    }

    flush();
    return dedupe(entries);
}

function dedupe(entries) {
    const seen = new Set();
    const result = [];
    for (const entry of entries) {
        const key = [entry.file || "", entry.line, entry.column, entry.severity, entry.message].join("\u0000");
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(entry);
    }
    return result;
}

// 把诊断里的文件名解析成绝对路径。
// `basePath` 是被检查的源文件：只打印文件名的旧编译器版本按它兜底。
// `cwd` 是编译器进程的工作目录（`-->` 里的相对路径相对它）。
function resolveDiagnosticPath(file, options) {
    const settings = options || {};
    const basePath = settings.sourcePath;
    const name = typeof file === "string" ? file.trim() : "";
    if (!name || name === "<stdin>") return basePath;
    if (basePath && name === path.basename(basePath)) return basePath;
    if (path.isAbsolute(name)) return name;
    const cwd = settings.cwd || (basePath ? path.dirname(basePath) : process.cwd());
    return path.resolve(cwd, name);
}

// 由 1-based 行列算 LSP 风格 range（0-based），并把末端扩到整个标识符，
// 让高亮落在 `value` 而不是 `v` 上。行不存在时退化成 1 字符宽。
function rangeFromLines(lines, line, column) {
    const index = Math.max((Number(line) || 1) - 1, 0);
    const text = Array.isArray(lines) ? (lines[index] || "") : "";
    const start = Math.min(Math.max((Number(column) || 1) - 1, 0), text.length);
    const isWord = (char) => !!char && /[A-Za-z0-9_]/.test(char);

    let end = start;
    if (isWord(text[start])) {
        while (end < text.length && isWord(text[end])) end++;
    } else if (start < text.length) {
        end = start + 1;
    }
    if (end <= start) end = start + 1;

    return {
        start: { line: index, character: start },
        end: { line: index, character: end }
    };
}

// 把编译器输出按文件分组并算好 range：Map<绝对路径, [{ range, severity, message, located }]>。
// `options.readLines(filePath)` 由调用方提供（编辑器里的文本 / 磁盘内容），
// 缺失时 range 退化成光标所在的 1 个字符。
function groupByFile(output, options) {
    const settings = options || {};
    const readLines = typeof settings.readLines === "function" ? settings.readLines : undefined;
    const byFile = new Map();

    for (const entry of parseCompilerOutput(output)) {
        const filePath = resolveDiagnosticPath(entry.file, settings);
        if (!filePath) continue;

        const lines = readLines ? readLines(filePath) : undefined;
        const range = rangeFromLines(lines, entry.located ? entry.line : 1, entry.located ? entry.column : 1);
        const list = byFile.get(filePath) || [];
        list.push({
            range,
            severity: entry.severity,
            message: entry.message,
            located: entry.located
        });
        byFile.set(filePath, list);
    }
    return byFile;
}

module.exports = {
    parseCompilerOutput,
    resolveDiagnosticPath,
    rangeFromLines,
    groupByFile
};
