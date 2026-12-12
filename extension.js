"use strict";

const childProcess = require("child_process");
const fs = require("fs");
const path = require("path");
const vscode = require("vscode");
const symbols = require("./symbols");
const diagnosticParser = require("./diagnostics");
const folding = require("./folding");
const { LanguageClient, TransportKind } = require("vscode-languageclient/node");

const DIAGNOSTIC_SOURCE = "tap";
const COMMANDS = [
    {
        id: "tap.compileFile",
        label: "Compile",
        configKey: "compileArgs",
        defaultArgs: []
    },
    {
        id: "tap.runFile",
        label: "Run",
        configKey: "runArgs",
        defaultArgs: ["run"]
    },
    {
        id: "tap.emitIR",
        label: "Emit LLVM IR",
        configKey: "emitIRArgs",
        defaultArgs: ["-emit-llvm-ir"]
    },
    {
        id: "tap.lexFile",
        label: "Lex",
        configKey: "lexArgs",
        defaultArgs: ["-lex"]
    },
    {
        id: "tap.parseFile",
        label: "Parse",
        configKey: "parseArgs",
        defaultArgs: ["-parse"]
    }
];

let outputChannel;
let diagnosticCollection;
let languageClient;

function activate(context) {
    outputChannel = vscode.window.createOutputChannel("tap");
    diagnosticCollection = vscode.languages.createDiagnosticCollection(DIAGNOSTIC_SOURCE);

    context.subscriptions.push(outputChannel);
    context.subscriptions.push(diagnosticCollection);

    for (const command of COMMANDS) {
        context.subscriptions.push(
            vscode.commands.registerCommand(command.id, (resourceUri) => runCompiler(command, resourceUri))
        );
    }

    startLanguageServices(context);
}

// 语言服务默认走 Language Server（数据来自编译器 dump）；编译器不可用时
// 自动回退到内置的正则索引，保证没有配置 tap.executablePath 时仍可用。
function startLanguageServices(context) {
    const config = vscode.workspace.getConfiguration("tap");
    const useLanguageServer = config.get("enableLanguageServer", true);
    const executablePath = config.get("executablePath", "tap");
    const executable = typeof executablePath === "string" ? executablePath.trim() : "tap";

    const serverModule = context.asAbsolutePath(path.join("server", "out", "server.js"));
    // 从源码调试时 bundle 可能还没构建（npm run build:server），缺了它就别起
    // LanguageClient —— 否则用户只会看到一条 module not found 的报错。
    const bundleReady = fs.existsSync(serverModule);

    if (useLanguageServer && bundleReady && executable && compilerAvailable(executable)) {
        const serverOptions = {
            run: { module: serverModule, transport: TransportKind.ipc },
            debug: {
                module: serverModule,
                transport: TransportKind.ipc,
                options: { execArgv: ["--nolazy", "--inspect=6009"] }
            }
        };
        const clientOptions = {
            documentSelector: [{ scheme: "file", language: "tap" }],
            synchronize: {
                fileEvents: vscode.workspace.createFileSystemWatcher("**/*.{tp,tap}")
            }
        };

        languageClient = new LanguageClient(
            "tapLanguageServer",
            "Tap Language Server",
            serverOptions,
            clientOptions
        );
        context.subscriptions.push(languageClient.start());
        return;
    }

    if (useLanguageServer) {
        vscode.window.showWarningMessage(
            bundleReady
                ? "tap: Language Server 未启动（找不到可用的 tap 编译器），已使用内置符号索引。"
                : "tap: 语言服务器未构建（先运行 npm run build:server），已使用内置符号索引。"
        );
    }
    if (config.get("enableNavigation", true)) {
        symbols.registerNavigation(context);
    }
    registerFolding(context);
}

// 折叠范围不需要符号索引（纯文本扫描），语言服务器缺席时也要可用。
function registerFolding(context) {
    const provider = vscode.languages.registerFoldingRangeProvider({ language: "tap" }, {
        provideFoldingRanges(document) {
            return folding.foldingRanges(document.getText())
                .map((range) => new vscode.FoldingRange(range.startLine, range.endLine, range.kind));
        }
    });
    context.subscriptions.push(provider);
}

function compilerAvailable(executable) {
    try {
        const result = childProcess.spawnSync(executable, ["--version"], {
            timeout: 2000,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"]
        });
        return !result.error && result.status === 0;
    } catch (_error) {
        return false;
    }
}

async function deactivate() {
    if (languageClient) {
        await languageClient.stop();
        languageClient = undefined;
    }
}

async function getSourceFile(resourceUri) {
    if (resourceUri && resourceUri.scheme === "file") {
        return resourceUri;
    }

    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        vscode.window.showWarningMessage("Open a tap source file first.");
        return undefined;
    }

    const document = editor.document;
    if (document.uri.scheme !== "file") {
        vscode.window.showWarningMessage("tap commands can only run saved files.");
        return undefined;
    }

    if (document.isDirty) {
        const saved = await document.save();
        if (!saved) {
            vscode.window.showWarningMessage("Save the file before running tap.");
            return undefined;
        }
    }

    return document.uri;
}

async function runCompiler(command, resourceUri) {
    const sourceUri = await getSourceFile(resourceUri);
    if (!sourceUri) return;

    const config = vscode.workspace.getConfiguration("tap");
    const executablePath = config.get("executablePath", "tap");
    const executable = typeof executablePath === "string" ? executablePath.trim() : "tap";
    if (!executable) {
        vscode.window.showErrorMessage("Set tap.executablePath before running the tap compiler.");
        return;
    }

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(sourceUri);
    const defaultCwd = workspaceFolder ? workspaceFolder.uri.fsPath : path.dirname(sourceUri.fsPath);
    const cwd = resolveWorkingDirectory(config.get("workingDirectory", ""), sourceUri, workspaceFolder) || defaultCwd;
    const compilerArgs = getStringArray(config, "compilerArgs", []);
    const actionArgs = getStringArray(config, command.configKey, command.defaultArgs);
    const commandArgs = [...compilerArgs, ...actionArgs, sourceUri.fsPath];

    outputChannel.clear();
    outputChannel.show(true);
    outputChannel.appendLine(`> ${formatArgument(executable)} ${commandArgs.map(formatArgument).join(" ")}`);
    outputChannel.appendLine("");

    await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: `tap: ${command.label}`,
        cancellable: true
    }, (_progress, token) => {
        return executeCompiler(executable, commandArgs, {
            actionLabel: command.label,
            cwd,
            env: processEnv(config, sourceUri, workspaceFolder, cwd),
            sourceUri,
            token
        });
    });
}

function executeCompiler(executable, commandArgs, options) {
    return new Promise((resolve) => {
        const child = childProcess.spawn(executable, commandArgs, {
            cwd: options.cwd,
            env: options.env,
            shell: false
        });

        let finished = false;
        let wasCancelled = false;
        let compilerOutput = "";

        const cancellation = options.token.onCancellationRequested(() => {
            wasCancelled = true;
            outputChannel.appendLine("");
            outputChannel.appendLine("Cancelling tap compiler...");
            child.kill();
        });

        child.stdout.on("data", (data) => {
            const text = data.toString();
            compilerOutput += text;
            outputChannel.append(text);
        });

        child.stderr.on("data", (data) => {
            const text = data.toString();
            compilerOutput += text;
            outputChannel.append(text);
        });

        child.on("error", (error) => {
            if (finished) return;
            finished = true;
            cancellation.dispose();
            outputChannel.appendLine("");
            outputChannel.appendLine(`Failed to start tap: ${error.message}`);
            vscode.window.showErrorMessage("Could not start the tap compiler. Check tap.executablePath.");
            resolve();
        });

        child.on("close", (code, signal) => {
            if (finished) return;
            finished = true;
            cancellation.dispose();

            updateDiagnostics(compilerOutput, options.sourceUri, options.cwd);

            outputChannel.appendLine("");
            if (wasCancelled) {
                outputChannel.appendLine(`tap ${options.actionLabel.toLowerCase()} was cancelled.`);
                vscode.window.setStatusBarMessage(`tap: ${options.actionLabel} cancelled`, 3000);
            } else if (signal) {
                outputChannel.appendLine(`tap ${options.actionLabel.toLowerCase()} stopped by signal ${signal}.`);
                vscode.window.showErrorMessage(`tap: ${options.actionLabel} stopped by signal ${signal}.`);
            } else {
                outputChannel.appendLine(`tap ${options.actionLabel.toLowerCase()} finished with exit code ${code}.`);
                if (code === 0) {
                    vscode.window.setStatusBarMessage(`tap: ${options.actionLabel} succeeded`, 3000);
                } else {
                    vscode.window.showErrorMessage(`tap: ${options.actionLabel} failed with exit code ${code}.`);
                }
            }

            resolve();
        });
    });
}

function getStringArray(config, key, defaultValue) {
    const value = config.get(key, defaultValue);
    if (!Array.isArray(value)) {
        return defaultValue;
    }

    return value.filter((item) => typeof item === "string");
}

function resolveWorkingDirectory(value, sourceUri, workspaceFolder) {
    if (typeof value !== "string" || !value.trim()) {
        return undefined;
    }

    const expanded = expandVariables(value.trim(), sourceUri, workspaceFolder);
    return path.isAbsolute(expanded)
        ? expanded
        : path.resolve(workspaceFolder ? workspaceFolder.uri.fsPath : path.dirname(sourceUri.fsPath), expanded);
}

function getEnvironment(config, sourceUri, workspaceFolder, cwd) {
    const value = config.get("environment", {});
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return {};
    }

    const environment = {};
    for (const [key, item] of Object.entries(value)) {
        if (typeof item === "string") {
            environment[key] = expandVariables(item, sourceUri, workspaceFolder, cwd);
        }
    }

    return environment;
}

function expandVariables(value, sourceUri, workspaceFolder, cwd) {
    const workspacePath = workspaceFolder ? workspaceFolder.uri.fsPath : "";
    const filePath = sourceUri.fsPath;
    const fileDirname = path.dirname(filePath);

    return value
        .replace(/\$\{workspaceFolder\}/g, workspacePath)
        .replace(/\$\{file\}/g, filePath)
        .replace(/\$\{fileDirname\}/g, fileDirname)
        .replace(/\$\{cwd\}/g, cwd || workspacePath || fileDirname);
}

function updateDiagnostics(output, sourceUri, cwd) {
    const config = vscode.workspace.getConfiguration("tap");
    if (!config.get("enableDiagnostics", true) || !diagnosticCollection) {
        return;
    }

    // 语言服务器在 didOpen / didSave 自己发布诊断，扩展侧不再重复发布，
    // 否则同一条错误会被两边各写一次，后发布的覆盖前一条。
    if (languageClient) return;

    if (config.get("clearDiagnosticsOnRun", true)) {
        diagnosticCollection.clear();
    }
    publishDiagnostics(output, sourceUri, cwd);
}

// 编译器输出形如 `error: ...` + `--> 文件:行:列` + 源码片段，
// 解析交给 diagnostics.js（与语言服务器共用同一份实现）。
function publishDiagnostics(output, sourceUri, cwd) {
    const byFile = diagnosticParser.groupByFile(output, {
        sourcePath: sourceUri.fsPath,
        cwd,
        readLines: (filePath) => {
            const key = vscode.Uri.file(filePath).toString();
            const document = vscode.workspace.textDocuments.find(
                (candidate) => candidate.uri.toString() === key);
            return document ? document.getText().split(/\r?\n/) : undefined;
        }
    });

    for (const [filePath, entries] of byFile) {
        const uri = vscode.Uri.file(filePath);
        const diagnostics = entries.map((entry) => {
            const range = new vscode.Range(
                entry.range.start.line, entry.range.start.character,
                entry.range.end.line, entry.range.end.character);
            const diagnostic = new vscode.Diagnostic(
                range,
                entry.message || "tap error",
                severityFromText(entry.severity)
            );
            diagnostic.source = DIAGNOSTIC_SOURCE;
            return diagnostic;
        });
        diagnosticCollection.set(uri, diagnostics);
    }
}

function severityFromText(value) {
    switch ((value || "error").toLowerCase()) {
        case "warning":
            return vscode.DiagnosticSeverity.Warning;
        case "info":
        case "note":
            return vscode.DiagnosticSeverity.Information;
        default:
            return vscode.DiagnosticSeverity.Error;
    }
}

function processEnv(config, sourceUri, workspaceFolder, cwd) {
    return Object.assign({}, process.env, getEnvironment(config, sourceUri, workspaceFolder, cwd));
}

function formatArgument(value) {
    return /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

module.exports = {
    activate,
    deactivate
};
