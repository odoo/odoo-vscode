"use strict";

import * as net from "net";
import * as path from "path";
import * as fs from "fs";
import * as semver from "semver";
import {homedir} from "os"
import {
    extensions,
    commands,
    ExtensionContext,
    ExtensionMode,
    StatusBarAlignment,
    ViewColumn,
    workspace,
    window,
    TextDocument,
    OutputChannel,
    Uri,
    ConfigurationTarget,
    Range,
    TextEditor,
    DecorationOptions,
    MarkdownString,
    ThemeColor,
} from "vscode";
import {
    LanguageClientOptions,
    ServerOptions,
} from "vscode-languageclient/node";
import { WelcomeWebView } from "./views/welcome/welcomeWebView";
import { CrashReportWebView } from './views/crash_report/crashReport';
import { ChangelogWebview } from "./views/changelog/changelogWebview";
import {
    clientStopped
} from './common/events'
import {
    onDidChangePythonInterpreterEvent
} from "./common/python";
import { getCurrentConfig } from "./common/utils";
import { getConfigurationStructure, stateInit } from "./common/validation";
import {
    migrateAfterDelay,
    migrateConfigToSettings,
    migrateShowHome
} from "./migration/migrateConfig";
import { SafeLanguageClient } from "./common/safeLanguageClient";
import { checkCompromisedDependencies } from "./common/supplyChainCheck";
import { constants } from "fs/promises";
import { ThemeIcon } from "vscode";


let CONFIG_HTML_MAP: Record<string, string> = {};
let CONFIG_FILE: any = undefined;

function getClientOptions(): LanguageClientOptions {
    return {
        // Register the server for plain text documents
        documentSelector: [
            { scheme: "file", language: "python" },
            { scheme: "file", language: "xml" },
            { scheme: "file", language: "csv" },
            { scheme: "file", language: "javascript" },
            { scheme: "file", language: "typescript" },
            { scheme: "untitled", language: "python" },
        ],
        synchronize: {
        },
    };
}

function validateState(context: ExtensionContext) {
    try {
        let globalState = context.globalState
        let stateVersion = globalState.get('Odoo.stateVersion', false)
        if (!stateVersion || stateVersion != stateInit['Odoo.stateVersion']) {
            for (let key of Object.keys(stateInit)) {
                let state = globalState.get(key, null)
                let versionState = stateInit[key]
                if (!state) {
                    globalState.update(key, versionState)
                }
                else {
                    let updates = false
                    let configurations = {}
                    if (key === 'Odoo.configurations' && Object.keys(state).length > 0) {
                        for (let configId of Object.keys(state)) {
                            let config = state[configId]
                            let configStruct = getConfigurationStructure()
                            for (let confKey of Object.keys(configStruct)) {
                                if (!(confKey in config)) {
                                    config[confKey] = configStruct[confKey]
                                    updates = true
                                }
                            }

                            configurations = {
                                ...configurations,
                                [configId]: config,
                            }
                        }
                    }
                    if (updates && key === 'Odoo.configurations') {
                        workspace.getConfiguration().update(key, configurations, ConfigurationTarget.Global)
                    }else if (updates) {
                        globalState.update(key, configurations)
                    }
                }

            }
            globalState.update('Odoo.stateVersion', stateInit['Odoo.stateVersion'])
        }

    }
    catch (error) {
        global.LSCLIENT.error(error);
        displayCrashMessage(context, error, global.SERVER_PID, 'func.validateState')
    }
}

function setMissingStateVariables(context: ExtensionContext) {
    const globalStateKeys = context.globalState.keys();
    let globalVariables = new Map<string, any>([
        ["Odoo.nextConfigId", stateInit["Odoo.nextConfigId"]],
        ["Odoo.stateVersion", stateInit["Odoo.stateVersion"]],
        ["Odoo.lastRecordedVersion", context.extension.packageJSON.version],
    ]);

    for (let key of globalVariables.keys()) {
        if (!globalStateKeys.includes(key)) {
            global.LSCLIENT.info(`${key} was missing in global state. Setting up the variable.`);
            context.globalState.update(key, globalVariables.get(key));
        }
    }
}

function isExtensionUpdated(context: ExtensionContext) {
    const currentSemVer = semver.parse(context.extension.packageJSON.version);
    const lastRecordedSemVer = semver.parse(context.globalState.get("Odoo.lastRecordedVersion", ""));

    if (currentSemVer > lastRecordedSemVer) return true;
    return false;
}

async function displayUpdatedNotification(context: ExtensionContext) {
    if(context.extensionMode === ExtensionMode.Development){
        return
    }

    window.showInformationMessage(
        "The Odoo extension has been updated.",
        "Show changelog",
        "Dismiss"
    ).then(selection => {
        switch (selection) {
            case "Show changelog":
                ChangelogWebview.render(context);
                break;
        }
    });
}

function updateLastRecordedVersion(context: ExtensionContext) {
    context.globalState.update("Odoo.lastRecordedVersion", context.extension.packageJSON.version);
}

function startLangServerTCP(addr: number,
    outputChannel: OutputChannel
): SafeLanguageClient {
    const serverOptions: ServerOptions = () => {
        return new Promise((resolve /*, reject */) => {
            const clientSocket = new net.Socket();
            clientSocket.connect(addr, "127.0.0.1", () => {
                resolve({
                    reader: clientSocket,
                    writer: clientSocket,
                });
            });
        });
    };

    const clientOptions: LanguageClientOptions = getClientOptions();

    clientOptions.outputChannel = outputChannel;

    return new SafeLanguageClient(
        'odooServer',
        `Odoo Server`,
        serverOptions,
        clientOptions
    );
}

function startLangServer(
    command: string,
    args: string[],
    cwd: string,
    outputChannel: OutputChannel
): SafeLanguageClient {
    const serverOptions: ServerOptions = {
        command,
        args,
        options: { cwd, env: process.env },
    };
    const clientOptions: LanguageClientOptions = getClientOptions();
    clientOptions.outputChannel = outputChannel;

    return new SafeLanguageClient('odooServer', 'Odoo Server', serverOptions, clientOptions);
}

const RESTART_COMMAND_MD = `[$(list-unordered) Show all configurations](command:odoo.showServerConfig "Show all configurations")\n
[$(debug-restart) Reload Server and Configuration](command:odoo.restartServer "Reload Server and Configuration")`;

// Diagnostic messages embed user-controlled config values (paths, rejected
// values); escape Markdown syntax before it reaches the trusted tooltip so a
// config value can't render as a link/command or break the tooltip's layout.
function escapeMarkdown(text: string): string {
    return text
        .replace(/\\/g, '\\\\')
        .replace(/([`*_{}[\]()#+\-.!|>~])/g, '\\$1')
        .replace(/\r?\n/g, ' ');
}

// configEntry fields from CONFIG_FILE are either a plain string, a `{value,
// sources, info}` sourced object, or absent — and `.value` can legitimately be
// an empty string, so `field.value || field` would fall through to the whole
// object/array and render as "[object Object]". Extract the string explicitly.
function sourcedStringValue(field: any): string {
    if (field && typeof field === 'object') {
        return typeof field.value === 'string' ? field.value : '';
    }
    return typeof field === 'string' ? field : '';
}

async function setStatusConfig(context: ExtensionContext) {
    const config = await getCurrentConfig(context);
    let icon: string;
    let text_git = "";
    switch (global.LOADING_STATUS) {
        case "LOADING":
            icon = "$(loading~spin) ";
            break;
        case "READY":
            icon = "";
            break;
        case "GIT_LOCKED":
            icon = "$(lock) ";
            text_git = " (awaiting git)";
            break;
        default:
            icon = "";
            break;
    }
    let text = (config ? `Odoo (${config})` : `Odoo (default)`);
    global.STATUS_BAR.text = icon + text + text_git;

    let configEntry = getCurrentConfigEntry(context);

    // Scope to the selected profile (untagged messages always count); if it
    // can't be resolved, fail open rather than hide real diagnostics.
    const allMessages: DiagnosticMessage[] = [...(global.CONFIG_RELOAD_DIAGNOSTICS ?? []), ...(global.ASYNC_DIAGNOSTICS ?? [])];
    const messages = configEntry
        ? allMessages.filter(m => !m.profile || m.profile === configEntry.name)
        : allMessages;
    const maxLevel = messages.reduce((max, m) => Math.max(max, m.level), 0);
    if (maxLevel >= 2) {
        global.STATUS_BAR.backgroundColor = new ThemeColor("statusBarItem.errorBackground");
    } else if (maxLevel === 1) {
        global.STATUS_BAR.backgroundColor = new ThemeColor("statusBarItem.warningBackground");
    } else if (maxLevel === 0) {
        global.STATUS_BAR.backgroundColor = new ThemeColor("statusBarItem.successBackground");
    } else {
        global.STATUS_BAR.backgroundColor = undefined;
    }

    let tooltipMd = '';
    if (config !== 'Disabled') {
        if (configEntry) {
            const odooPath = sourcedStringValue(configEntry.odoo_path);
            const pythonPath = sourcedStringValue(configEntry.python_path);
            let addonsPaths: string[] = [];
            if (Array.isArray(configEntry.addons_paths)) {
                addonsPaths = configEntry.addons_paths.map(sourcedStringValue).filter(Boolean);
            }
            tooltipMd += `**Odoo Path:** ${odooPath ? escapeMarkdown(odooPath) : 'Not set'}  \n`;
            tooltipMd += `**Addons Paths:**  \n`

            if (addonsPaths.length > 0) {
                for (const ap of addonsPaths) {
                    tooltipMd += `  - ${escapeMarkdown(ap)}  \n`;
                }
            } else {
                tooltipMd += `  Not set  \n`;
            }
            tooltipMd += `\n\n**Python Path:**  ${pythonPath ? escapeMarkdown(pythonPath) : 'Not set'}  \n`;
            tooltipMd += `\n---\n`;
        }
        if (messages.length > 0) {
            tooltipMd += `***Issues***\n\n`;
            for (const m of messages) {
                let msgIcon: string;
                if (m.level >= 2) {
                    msgIcon = "$(error)";
                } else if (m.level === 1) {
                    msgIcon = "$(warning)";
                } else {
                    msgIcon = "$(info)";
                }
                tooltipMd += `${msgIcon} ${escapeMarkdown(m.message)}  \n`;
            }
            tooltipMd += `\n---\n`;
        }
    }
    tooltipMd += RESTART_COMMAND_MD;
    global.STATUS_BAR.tooltip = new MarkdownString(tooltipMd, true);
    global.STATUS_BAR.tooltip.isTrusted = {enabledCommands: ["odoo.restartServer", "odoo.showServerConfig"]};
}
async function changeSelectedConfig(context: ExtensionContext, configName: string) {
  try {
    await workspace.getConfiguration().update("Odoo.selectedProfile", configName, ConfigurationTarget.Workspace);
    return true;
  } catch (err) {
    window.showErrorMessage(`Failed to change configuration: ${err}`);
    return false;
  }
}

async function findLastLogFile(context: ExtensionContext, pid: number) {
    let prefix = "odoo_logs";
    let suffix =  `.${pid}.log`
    let cwd = path.join(__dirname, "..", "..");
    if (context.extensionMode === ExtensionMode.Development) {
        cwd = path.join(cwd, "..", "odoo-ls", "server", "target", "debug");
    }
    let directory = path.join(cwd, "logs");
    const files = fs.readdirSync(directory);

    // filter files with format 'prefix-yyyy-MM-dd-HH'
    const logFiles = files.filter(file => {
        const regex = new RegExp(`^${prefix}\.\\d{4}-\\d{2}-\\d{2}-\\d{2}${suffix}$`);
        return regex.test(file);
    });

    if (logFiles.length === 0) {
        return null;
    }

    // Sort files by date
    logFiles.sort((a, b) => {
        const dateA = a.slice(prefix.length + 1); // delete prefix and dot
        const dateB = b.slice(prefix.length + 1);
        return dateB.localeCompare(dateA);
    });

    // Retourner le chemin complet du dernier fichier de log
    return path.join(directory, logFiles[0]);
}

async function displayCrashMessage(context: ExtensionContext, crashInfo: string, pid = 0, recentMessages: string = null, command: string = null, outputChannel = global.LSCLIENT.outputChannel) {
    // Capture the content of the file active when the crash happened
    let activeFile: TextDocument;
    if (window.activeTextEditor) {
        activeFile = window.activeTextEditor.document;
    } else {
        activeFile = null;
    }
    const selection = await window.showErrorMessage(
        "The Odoo extension encountered an error and crashed. Do you wish to send a crash report ?",
        "Send crash report",
        "Open logs",
        "Cancel"
    );

    let log_file = await findLastLogFile(context, pid);

    switch (selection) {
        case ("Send crash report"):
            CrashReportWebView.render(context, activeFile, crashInfo, command, log_file, recentMessages);
            break
        case ("Open logs"):
            outputChannel.show();
            break
    }
}

async function initLanguageServerClient(context: ExtensionContext, outputChannel: OutputChannel, autoStart = false) {
    let client : SafeLanguageClient;
    try {
        if (!workspace.getConfiguration().get("Odoo.disablePythonLanguageServerPopup", false)){
            displayDisablePythonLSMessage();
        }

        global.SERVER_PID = 0;
        let serverPath = "./odoo_ls_server.exe";
        if (process.platform !== 'win32') {
            serverPath = "./odoo_ls_server"
        }

        if (context.extensionMode === ExtensionMode.Development) {
            // Development - Run the server manually
            await commands.executeCommand('setContext', 'odoo.showCrashNotificationCommand', true);
            client = startLangServerTCP(2087, outputChannel);
        } else {
            // Production - Client is going to run the server (for use within `.vsix` package)
            const cwd = path.join(__dirname, "..", "..");
            let log_level = String(workspace.getConfiguration().get("Odoo.serverLogLevel"));
            let config_path_result = workspace.getConfiguration().get("Odoo.serverConfigPath");
            let config_path: string = config_path_result === undefined ? "" : config_path_result as string;
            let args = ["--log-level", log_level];
            if (config_path.trim() !== "") {
                args.push("--config-path", config_path);
            }
            client = startLangServer(serverPath, args, cwd, outputChannel);
        }

        context.subscriptions.push(
            client.onNotification("$Odoo/loadingStatusUpdate", async (status: string) => {
                switch (status) {
                    case "start":
                        global.LOADING_STATUS = "LOADING";
                        break;
                    case "stop":
                        global.LOADING_STATUS = "READY";
                        break;
                    case "git_locked":
                        global.LOADING_STATUS = "GIT_LOCKED";
                        break;
                }
                await setStatusConfig(context);
            }),
            client.onNotification("$Odoo/setPid", async(params) => {
                global.SERVER_PID = params["server_pid"];
            }),
            client.onNotification("$Odoo/setConfiguration", async (payload: { html: Record<string, string>, configFile: any, diagnostics?: Array<DiagnosticMessage> }) =>  {
                CONFIG_HTML_MAP = payload.html || {};
                CONFIG_FILE = payload.configFile;
                global.CONFIG_RELOAD_DIAGNOSTICS = payload.diagnostics ?? [];
                const selected = workspace.getConfiguration().get("Odoo.selectedProfile") as string;
                if (selected === "Disabled" ){
                    // Stop the client if the selected profile is "Disabled"
                    // We already got the configurations
                    await stopClient();
                }
                await setStatusConfig(context);
            }),
            client.onNotification("$Odoo/invalid_python_path", async(params) => {
                await window.showInformationMessage(
                    "The Python path configured for Odoo is invalid. Some functionality may not work correctly. Please update the configuration.",
                );
            }),
            client.onNotification("$Odoo/jsLsStatus", async (running: boolean) => {
                global.IS_JS_LS_RUNNING = running;
                if (running) {
                    await displayDisableJsLSMessage();
                }
            }),
            client.onNotification("Odoo/displayCrashNotification", async (params) => {
                await displayCrashMessage(context, params["crashInfo"], params["pid"], params["recentMessages"]);
            }),
            client.onNotification("$Odoo/restartNeeded", async () => {
                await restartClient();
                global.LOADING_STATUS = "READY";
                global.CONFIG_RELOAD_DIAGNOSTICS = [];
                global.ASYNC_DIAGNOSTICS = [];
                await setStatusConfig(context);
            }),
            client.onNotification("$Odoo/diagnostic_config", async (params: { action: string, messages: Array<{level: number, message: string}> }) => {
                if (params.action === "replace") {
                    global.ASYNC_DIAGNOSTICS = [];
                    global.ASYNC_DIAGNOSTICS.push(...params.messages);
                } else if (params.action === "extend") {
                    if (!global.ASYNC_DIAGNOSTICS) {
                        global.ASYNC_DIAGNOSTICS = [];
                    }
                    global.ASYNC_DIAGNOSTICS.push(...params.messages);
                }
                await setStatusConfig(context);
            })
        );
        global.PATH_VARIABLES = {"userHome" : homedir().replaceAll("\\","/")};
        if (autoStart) {
            await client.start();
        }
        return client;
    } catch (error) {
        outputChannel.appendLine("Couldn't Start Language server.");
        outputChannel.appendLine(error);
        await displayCrashMessage(context, error, global.SERVER_PID, "N/A", 'initLanguageServer', outputChannel);
    }
}

function extractDateFromFileName(fileName: string): Date | null {
    const regex = /^odoo_logs_\d{1,7}\.(\d{4})-(\d{2})-(\d{2})-(\d{2})\.log$/;
    const match = fileName.match(regex);

    if (match) {
        const [_, year, month, day] = match;
        return new Date(parseInt(year), parseInt(month) - 1, parseInt(day));
    }

    return null;
}

function deleteOldFiles(context: ExtensionContext) {
    const logDir = Uri.joinPath(context.extensionUri, 'logs');
    fs.access(logDir.fsPath, constants.W_OK, (err) => {
        if (!err) {
            const files = fs.readdirSync(logDir.fsPath).filter(fn => fn.startsWith('odoo_logs_'));
            let dateLimit = new Date();
            dateLimit.setDate(dateLimit.getDate() - 2);

            for (const file of files) {
                const date = extractDateFromFileName(file);
                if (date && date < dateLimit) {
                    fs.unlinkSync(Uri.joinPath(logDir, file).fsPath);
                }
            }
        }
    });
}

async function initStatusBar(context: ExtensionContext): Promise<void> {
    global.STATUS_BAR = window.createStatusBarItem(StatusBarAlignment.Left, 100);
    global.STATUS_BAR.command = "odoo.clickStatusBar";
    context.subscriptions.push(global.STATUS_BAR);
    await setStatusConfig(context);
    global.STATUS_BAR.show();
}


async function initializeSubscriptions(context: ExtensionContext): Promise<void> {
    let terminal = window.terminals.find(t => t.name === 'close-odoo-client')
    if (!terminal){
        window.createTerminal({ name: `close-odoo-client`, hideFromUser:true})
    }

    context.subscriptions.push(
        window.onDidCloseTerminal(async (terminal) => {
        if (terminal.name === 'close-odoo-client') await stopClient();
        }),

        // Listen to changes to the selected Configuration
        workspace.onDidChangeConfiguration(async (event) => {
            try {
                if (!global.CAN_QUEUE_CONFIG_CHANGE) return;

                if (global.CLIENT_IS_STOPPING) {
                    global.CAN_QUEUE_CONFIG_CHANGE = false;
                    await waitForClientStop();
                    global.CAN_QUEUE_CONFIG_CHANGE = true;
                }

                if (!global.IS_PYTHON_EXTENSION_READY){
                    onDidChangePythonInterpreterEvent.fire(null);
                }
                const selected = workspace.getConfiguration().get("Odoo.selectedProfile") as string;
                if (selected === "Disabled") {
                    await setStatusConfig(context);
                    return;
                }
                let client = global.LSCLIENT;
                if (!client) {
                    global.LSCLIENT = await initLanguageServerClient(context, global.OUTPUT_CHANNEL);
                    client = global.LSCLIENT;
                }
                if (client.needsStart()) {
                    await client.start();
                }
                await setStatusConfig(context);
                if (event.affectsConfiguration("Odoo.disablePythonLanguageServerPopup") && !workspace.getConfiguration().get("Odoo.disablePythonLanguageServerPopup", false)){
                    displayDisablePythonLSMessage()
                }
                if (event.affectsConfiguration("Odoo.disableJsLanguageServerPopup") && !workspace.getConfiguration().get("Odoo.disableJsLanguageServerPopup", false)){
                    displayDisableJsLSMessage();
                }
               // Restart LS client if log_level or config_path changes
               if (
                   event.affectsConfiguration("Odoo.serverLogLevel") ||
                   event.affectsConfiguration("Odoo.serverConfigPath")
               ) {
                   await stopClient();
                   global.LSCLIENT = await initLanguageServerClient(context, global.OUTPUT_CHANNEL);
                   await global.LSCLIENT.start();
                   await setStatusConfig(context);
                   return;
               }
            }
            catch (error) {
                global.LSCLIENT?.error(error);
                await displayCrashMessage(context, error, global.SERVER_PID, 'event.onDidChangeConfiguration');
            }
        }),


        // COMMANDS
        commands.registerCommand("odoo.openWelcomeView", async () => {
            try {
                WelcomeWebView.render(context);
            }
            catch (error) {
                global.LSCLIENT.error(error)
                await displayCrashMessage(context, error, global.SERVER_PID, 'odoo.openWelcomeView')
            }
        }),
        commands.registerCommand("odoo.clearState", async () => {
            try {
                for (let key of context.globalState.keys()) {
                    global.LSCLIENT.info(`Wiping ${key} from global storage.`);
                    await context.globalState.update(key, undefined);
                }

                for (let key of context.workspaceState.keys()) {
                    global.LSCLIENT.info(`Wiping ${key} from workspace storage.`);
                    await context.workspaceState.update(key, undefined);
                }
                await commands.executeCommand("workbench.action.reloadWindow");
            }
            catch (error) {
                global.LSCLIENT.error(error);
                await displayCrashMessage(context, error, global.SERVER_PID, 'odoo.clearState');
            }
        }),
        commands.registerCommand("odoo.openChangelogView", () => {
            ChangelogWebview.render(context);
        }),
        commands.registerCommand('odoo.clickStatusBar', async () => {
            await showConfigProfileQuickPick(context);
        }),
        commands.registerCommand(
            "odoo.disablePythonLanguageServerCommand", setPythonLSNone
            ),
        commands.registerCommand(
            "odoo.disableJsLanguageServerCommand", showJsExtensionToDisable
            ),
        commands.registerCommand(
            "odoo.restartServer", async () => {
                await restartClient();
                global.CONFIG_RELOAD_DIAGNOSTICS = [];
                global.ASYNC_DIAGNOSTICS = [];
                global.LOADING_STATUS = "READY";
                await setStatusConfig(context);
        }),
        commands.registerCommand("odoo.showServerConfig", async () => {
            showConfigPreview("__all__");
        }),
    );

    if (context.extensionMode === ExtensionMode.Development) {
        context.subscriptions.push(
            commands.registerCommand(
                "odoo.testCrashMessage", async () => {
                    await displayCrashMessage(context, "Test crash message", global.SERVER_PID);
                }
            )
        );
    }
}

function generateHSLColors(count: number): string[] {
    const colors: string[] = [
        "hsl(200, 70%, 55%)",
        
        "hsl(30, 70%, 55%)",
        
        "hsl(60, 70%, 55%)",
        
        "hsl(100, 70%, 55%)",
    ];
    const saturation = 70;
    const lightness = 65;
    const angle = 137.508;
    const baseHue = 100

    for (let i = 4; i < count; i++) {
        const hue = (baseHue + i * angle) % 360;
        const hsl = `hsl(${hue.toFixed(1)}, ${saturation}%, ${lightness}%)`;
        colors.push(hsl);
    }

    return colors;
}

async function initializeCSVSemanticTokenProvider(context: ExtensionContext): Promise<void> {
    const rainbowCsv = extensions.getExtension('mechatroner.rainbow-csv');

    if (rainbowCsv && rainbowCsv.isActive) {
    console.log('Rainbow CSV is active, disabling decorations.');
    return;
    }
    const activeEditor = window.activeTextEditor;

    if (activeEditor) {
        triggerUpdateDecorations(activeEditor);
    }

    context.subscriptions.push(
        window.onDidChangeActiveTextEditor(editor => {
        if (editor) triggerUpdateDecorations(editor);
        }),
        workspace.onDidChangeTextDocument(event => {
        if (window.activeTextEditor && event.document === window.activeTextEditor.document) {
            triggerUpdateDecorations(window.activeTextEditor);
        }
        })
    );

    function triggerUpdateDecorations(editor: TextEditor) {
        if (!editor || editor.document.languageId !== 'csv') return;

        const text = editor.document.getText();
        const lines = text.split(/\r?\n/);

        let maxColumns = 0;
        const allRows = lines.map(line => line.split(','));
        for (const row of allRows) {
            if (row.length > maxColumns) maxColumns = row.length;
        }

        const baseColor: [number, number, number] = [255, 125, 135];

        const colors = generateHSLColors(maxColumns);

        const decorationTypes = colors.map(color =>
            window.createTextEditorDecorationType({ color })
        );

        const decorationsArray: DecorationOptions[][] = colors.map(() => []);

        for (let lineIdx = 0; lineIdx < allRows.length; lineIdx++) {
            const columns = allRows[lineIdx];
            let colStart = 0;

            for (let colIdx = 0; colIdx < columns.length; colIdx++) {
            const colText = columns[colIdx];
            const startPos = colStart;
            const endPos = colStart + colText.length;

            const range = new Range(lineIdx, startPos, lineIdx, endPos);
            decorationsArray[colIdx].push({ range });

            colStart = endPos + 1; // +1 for the comma
            }
        }

        decorationTypes.forEach((decType, idx) => {
            editor.setDecorations(decType, decorationsArray[idx]);
        });
    }
}

function handleMigration(context){
    migrateConfigToSettings(context)
    migrateAfterDelay(context)
    if (isExtensionUpdated(context)) {
        migrateShowHome(context);
    }
}

export function getCurrentConfigEntry(context: ExtensionContext): any | undefined {
    if (!CONFIG_FILE || !CONFIG_FILE.config) return undefined;
    const selected = workspace.getConfiguration().get("Odoo.selectedProfile") as string;
    const configName = selected && selected !== "" ? selected : "default";
    return CONFIG_FILE.config.find((c: any) => c.name === configName);
}

export function getCurrentConfigFromConfigFile(context: ExtensionContext): { odooPath?: string, addons?: string[] } | undefined {
    const entry = getCurrentConfigEntry(context);
    if (!entry) return undefined;
    const odooPath = sourcedStringValue(entry.odoo_path) || undefined;
    let addons: string[] = [];
    if (Array.isArray(entry.addons_paths)) {
        addons = entry.addons_paths.map(sourcedStringValue).filter(Boolean);
    }
    return { odooPath, addons };
}

export async function activate(context: ExtensionContext): Promise<void> {
    try {
        global.CAN_QUEUE_CONFIG_CHANGE = true;
        global.CONFIG_RELOAD_DIAGNOSTICS = [];
        global.ASYNC_DIAGNOSTICS = [];
        global.IS_JS_LS_RUNNING = false;
        checkCompromisedDependencies(context);
        global.OUTPUT_CHANNEL = window.createOutputChannel('Odoo', 'python');
        global.LSCLIENT = await initLanguageServerClient(context, global.OUTPUT_CHANNEL);
        // Initialize some settings on the extension's launch if they're missing from the state.
        setMissingStateVariables(context);
        validateState(context);
        handleMigration(context)


        await initStatusBar(context);
        await initializeSubscriptions(context);
        await initializeCSVSemanticTokenProvider(context);

        switch (context.globalState.get('Odoo.displayWelcomeView', null)) {
            case null:
                context.globalState.update('Odoo.displayWelcomeView', true);
                WelcomeWebView.render(context);
                break;
            case true:
                WelcomeWebView.render(context);
                break;
        }

        // Check if the extension was updated since the last time.
        if (isExtensionUpdated(context)) await displayUpdatedNotification(context);

        // We update the last used version on every run.
        updateLastRecordedVersion(context);

        deleteOldFiles(context);
        global.LSCLIENT.info('Starting the extension.');
        await setStatusConfig(context);
        await global.LSCLIENT.start();
    }
    catch (error) {
        displayCrashMessage(context, error, global.SERVER_PID, 'odoo.activate');
        global.LSCLIENT?.error(error);
    }
}

async function waitForClientStop() {
    return new Promise<void>(resolve => {
        clientStopped.event(e => {
            resolve();
        })
    });
}

async function stopClient() {
    if (global.LSCLIENT && !global.CLIENT_IS_STOPPING) {
        global.LSCLIENT.info("[stopClient] Stopping LS Client.");
        global.LOADING_STATUS = "READY";
        global.CONFIG_RELOAD_DIAGNOSTICS = [];
        global.ASYNC_DIAGNOSTICS = [];
        global.CLIENT_IS_STOPPING = true;
        await global.LSCLIENT.stop(15000);
        global.CLIENT_IS_STOPPING = false;
        clientStopped.fire(null);
        global.LSCLIENT.info("[stopClient] LS Client stopped.");
    } else {
        global.LSCLIENT?.info(`[stopClient] Skipped — LSCLIENT=${!!global.LSCLIENT}, CLIENT_IS_STOPPING=${global.CLIENT_IS_STOPPING}`);
    }
}

async function restartClient() {
    if (!global.LSCLIENT) return;
    if (global.CLIENT_IS_STOPPING) {
        global.LSCLIENT.info("[restartClient] Client is stopping, waiting...");
        await waitForClientStop();
    }
    if (global.LSCLIENT.needsStart()) {
        global.LSCLIENT.info("[restartClient] Client needs start — starting.");
        await global.LSCLIENT.start();
        global.LSCLIENT.info("[restartClient] Client started.");
    } else {
        global.LSCLIENT.info("[restartClient] Restarting LS Client.");
        await global.LSCLIENT.restart();
        global.LSCLIENT.info("[restartClient] Client restarted.");
    }
}

export async function deactivate(): Promise<void> {
    if (global.LSCLIENT) {
        return global.LSCLIENT.dispose();
    }
}

async function setPythonLSNone() {
    await workspace.getConfiguration('python').update('languageServer', 'None', ConfigurationTarget.Workspace)
        .then(
            () => window.showInformationMessage('Python language server set to None for current workspace for Odoo LS to function properly'),
            (error) => window.showErrorMessage(`Failed to update setting: ${error}`)
        );
}

async function showJsExtensionToDisable() {
    try {
        const ext = extensions.getExtension('vscode.typescript-language-features');

        if (ext) {
            await commands.executeCommand(
                'workbench.extensions.search',
                '@builtin typescript-language-features'
            );
        }
    } catch (error) {
        window.showErrorMessage(`Failed to display javascript builtin extension: ${error}`);
    }
}

function isJsLSAlreadyDisabled(): boolean {
    const ext = extensions.getExtension('vscode.typescript-language-features');
    if (ext) {
        return !ext.isActive;
    };
    return true;
}

async function displayDisablePythonLSMessage() {
    if (!global.IS_PYTHON_EXTENSION_READY){
        return
    }
    // if python.languageServer is already None do not show the pop-up
    if (workspace.getConfiguration('python').get("languageServer") == "None"){
        return
    }
    window.showInformationMessage(
        "Disable Python Addon Language server for a better experience",
        "Yes",
        "No",
        "Don't Show again",
    ).then(async selection => {
        switch (selection) {
            case "Yes":
                await setPythonLSNone();
                break;
            case "Don't Show again":
                await workspace.getConfiguration().update("Odoo.disablePythonLanguageServerPopup", true, ConfigurationTarget.Global)
        }
    });
}

async function displayDisableJsLSMessage() {
    if (!global.IS_JS_LS_RUNNING) {
        return;
    }
    if (workspace.getConfiguration().get("Odoo.disableJsLanguageServerPopup", false)) {
        return;
    }
    if (isJsLSAlreadyDisabled()) {
        return;
    }
    window.showInformationMessage(
        "To avoid conflicting results between vscode and OdooLS for javascript files, we recommend disabling the built-in Javascript/Typescript language extension.",
        "Yes, show me the extension",
        "No",
        "Don't Show again",
    ).then(async selection => {
        switch (selection) {
            case "Yes, show me the extension":
                await showJsExtensionToDisable();
                break;
            case "Don't Show again":
                await workspace.getConfiguration().update("Odoo.disableJsLanguageServerPopup", true, ConfigurationTarget.Global);
                break;
        }
    });
}

async function showConfigProfileQuickPick(context: ExtensionContext) {
  if (!CONFIG_HTML_MAP || Object.keys(CONFIG_HTML_MAP).length === 0) {
    window.showErrorMessage("No configuration profiles available. Please wait for the server to send configurations.");
    return;
  }

  // Remove the special __all__ key for the list, but keep for preview
  let profiles = Object.keys(CONFIG_HTML_MAP).filter(k => k !== "__all__");
  // Filter out profiles that are abstract (abstract === true)
  if (CONFIG_FILE && Array.isArray(CONFIG_FILE.config)) {
    const abstractProfiles = new Set(
      CONFIG_FILE.config.filter((c: any) => c.abstract === true).map((c: any) => c.name)
    );
    profiles = profiles.filter(name => !abstractProfiles.has(name));
  }

  if (profiles.length === 0) {
    window.showErrorMessage("No configuration profiles found.");
    return;
  }

  const allConfigsLabel = "$(list-unordered) Show all configurations";
  const items = [
    {
      label: allConfigsLabel,
      description: "",
      alwaysShow: true,
      buttons: [
        {
          iconPath: new ThemeIcon("eye"),
          tooltip: "Preview all configurations",
        }
      ]
    },
    ...profiles.map((profile) => ({
      label: profile,
      description: "",
      alwaysShow: true,
      buttons: [
        {
          iconPath: new ThemeIcon("eye"),
          tooltip: "Preview configuration",
        }
      ]
    })),
    {
        label: "Disabled",
        alwaysShow: true,
    }
  ];

  const quickPick = window.createQuickPick();
  quickPick.items = items;
  quickPick.title = "Select Odoo Configuration Profile";
  quickPick.matchOnDescription = true;
  quickPick.matchOnDetail = true;
  quickPick.canSelectMany = false;

  quickPick.onDidTriggerItemButton(async (e) => {
    if (e.item.label === allConfigsLabel) {
      showConfigPreview("__all__");
    } else {
      showConfigPreview(e.item.label);
    }
  });

  quickPick.onDidAccept(async () => {
    quickPick.hide();
    const selection = quickPick.selectedItems[0];
    if (selection) {
      if (selection.label === allConfigsLabel) {
        showConfigPreview("__all__");
      } else {
        const ok = await changeSelectedConfig(context, selection.label);
        if (ok) {
            global.CONFIG_RELOAD_DIAGNOSTICS = [];
            global.ASYNC_DIAGNOSTICS = [];
            if (selection.label === "Disabled") {
                await stopClient();
            } else {
                await restartClient();
            }
            global.LOADING_STATUS = "READY";
            await setStatusConfig(context);
        }
      }
    }
  });

  quickPick.show();
}

function showConfigPreview(profileName: string) {
  if (!CONFIG_HTML_MAP || Object.keys(CONFIG_HTML_MAP).length === 0) {
    window.showErrorMessage("No configuration profiles available. Please wait for the server to send configurations.");
    return;
  }
  const html = CONFIG_HTML_MAP[profileName];
  if (!html) {
    window.showErrorMessage("No config HTML found for this profile.");
    return;
  }
  const panel = window.createWebviewPanel(
    'odooConfigPreview',
    'Odoo Config Preview',
    ViewColumn.Active,
    {
      retainContextWhenHidden: true,
    }
  );
  // Replace file:/// links with vscode://file/ links
  panel.webview.html = html.replace(
    /href="file:\/\/\/([^"]+)"/g,
    (match, filePath) => {
      const decodedPath = decodeURIComponent(filePath);
      const vscodeUri = `vscode://file/${decodedPath}`;
      return `href="${vscodeUri}"`;
    }
  );
}
