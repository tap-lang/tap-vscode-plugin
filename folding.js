"use strict";

// 代码折叠范围。扩展侧（无语言服务器时的兜底）与语言服务器共用这一份实现。
//
// 为什么是文本扫描而不是 dump：`tap --dump-symbols` 只导出声明的**起始**位置，
// 没有结束位置，无法据此算出块尾。折叠完全靠注释/字符串剥离后的花括号配对，
// 因此不需要编译器参与，配置不完整时折叠依然可用。

// `'a'` / `'\n'` 的结束引号位置；无法在同行闭合时返回 -1。
function charLiteralEnd(line, start) {
    let cursor = start + 1;
    if (line[cursor] === "\\") cursor += 2;
    else cursor += 1;
    return line[cursor] === "'" ? cursor : -1;
}

// 把一行里的注释与字符串内容替换成等长空格，剩下的部分可以直接数字符。
// 返回 { code, openBlock }，openBlock 为 true 表示这一行结束时仍在块注释里。
function maskLine(line, state) {
    let code = "";
    let cursor = 0;
    while (cursor < line.length) {
        const char = line[cursor];

        if (state.inBlockComment) {
            if (char === "*" && line[cursor + 1] === "/") {
                state.inBlockComment = false;
                code += "  ";
                cursor += 2;
                continue;
            }
            code += " ";
            cursor++;
            continue;
        }

        if (char === "/" && line[cursor + 1] === "/") {
            code += " ".repeat(line.length - cursor);
            break;
        }

        if (char === "/" && line[cursor + 1] === "*") {
            state.inBlockComment = true;
            code += "  ";
            cursor += 2;
            continue;
        }

        if (char === '"') {
            code += " ";
            cursor++;
            while (cursor < line.length) {
                const inner = line[cursor];
                if (inner === "\\") {
                    code += "  ";
                    cursor += 2;
                    continue;
                }
                code += " ";
                cursor++;
                if (inner === '"') break;
            }
            continue;
        }

        if (char === "'") {
            const close = charLiteralEnd(line, cursor);
            if (close > cursor) {
                code += " ".repeat(close - cursor + 1);
                cursor = close + 1;
                continue;
            }
        }

        code += char;
        cursor++;
    }
    return code;
}

function foldingRanges(text) {
    const lines = String(text || "").split(/\r?\n/);
    if (lines.length < 2) return [];

    const ranges = [];
    const masked = new Array(lines.length);

    // 第一遍：剥离注释与字符串，顺便记下块注释的折叠范围。
    const state = { inBlockComment: false };
    let blockStart = -1;
    for (let i = 0; i < lines.length; i++) {
        const wasInBlock = state.inBlockComment;
        masked[i] = maskLine(lines[i], state);

        if (!wasInBlock && state.inBlockComment) blockStart = i;
        if (wasInBlock && !state.inBlockComment && blockStart >= 0) {
            if (i > blockStart) ranges.push({ startLine: blockStart, endLine: i, kind: "comment" });
            blockStart = -1;
        }
    }
    if (state.inBlockComment && blockStart >= 0 && lines.length - 1 > blockStart) {
        // 未闭合的块注释折叠到文件末尾，比整段展开好。
        ranges.push({ startLine: blockStart, endLine: lines.length - 1, kind: "comment" });
    }

    // 第二遍：花括号配对。`}` 独占一行时收在它前一行，让右括号保持可见。
    const stack = [];
    for (let i = 0; i < lines.length; i++) {
        const code = masked[i];
        for (let c = 0; c < code.length; c++) {
            const char = code[c];
            if (char === "{") {
                stack.push({ line: i, alone: code.trim() === "{" });
                continue;
            }
            if (char !== "}") continue;

            const open = stack.pop();
            if (!open || i <= open.line) continue;

            // `{` 单独成行（Allman 风格）时从上一行的签名开始折叠，预览更有信息量。
            const startLine = open.alone && open.line > 0 ? open.line - 1 : open.line;
            // 收尾行只有花括号（`}` / `};` / `},` / `})`）时折叠到它前一行，
            // 让右括号留在外面；否则折到这一行本身。
            const closing = /^}\s*[;,:)]*$/.test(code.trim());
            const endLine = closing ? i - 1 : i;
            if (endLine > startLine) ranges.push({ startLine, endLine, kind: "region" });
        }
    }

    // 连续 `//` 注释行合成一个折叠段（与 VS Code 原生行为一致）。
    let commentStart = -1;
    for (let i = 0; i <= lines.length; i++) {
        const isLineComment = i < lines.length && /^\s*\/\//.test(lines[i]);
        if (isLineComment) {
            if (commentStart < 0) commentStart = i;
            continue;
        }
        if (commentStart >= 0 && i - 1 > commentStart) {
            ranges.push({ startLine: commentStart, endLine: i - 1, kind: "comment" });
        }
        commentStart = -1;
    }

    // 连续的 `import` 行合成一个折叠段。
    let importStart = -1;
    for (let i = 0; i <= lines.length; i++) {
        const isImport = i < lines.length && /^import\s/.test(lines[i].trim());
        if (isImport) {
            if (importStart < 0) importStart = i;
            continue;
        }
        if (importStart >= 0 && i - 1 > importStart) {
            ranges.push({ startLine: importStart, endLine: i - 1, kind: "imports" });
        }
        importStart = -1;
    }

    // 按起始行排序，同起点时先大范围后小范围；去掉完全重复的段。
    const seen = new Set();
    const result = [];
    for (const range of ranges) {
        const key = [range.startLine, range.endLine, range.kind].join(":");
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(range);
    }
    result.sort((a, b) => (a.startLine - b.startLine) || (b.endLine - a.endLine));
    return result;
}

module.exports = { foldingRanges };
