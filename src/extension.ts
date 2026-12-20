// 🧩 Extension Entry Point 🧩
// Activates the AI Chat Spell Assistant extension.

import * as vscode from 'vscode';
import { ExtensionConfig, DEFAULT_DEV_WORDS } from './types';
import { SpellEngine } from './spellEngine';
import { DiagnosticsProvider } from './diagnosticsProvider';
import { SpellCodeActionProvider } from './codeActionProvider';
import { UserDictionary } from './userDictionary';
import { StatusBarManager } from './statusBar';
import { PromptCheckerPanel } from './promptCheckerWebview';
import { SelectionCapture } from './selectionCapture';
import { AIProofreader } from './aiProofreader';

let statusBar: StatusBarManager;
let diagnosticsProvider: DiagnosticsProvider;
let spellEngine: SpellEngine;
let userDictionary: UserDictionary;
let aiProofreader: AIProofreader;

function getConfig(): ExtensionConfig {
    const cfg = vscode.workspace.getConfiguration('spellAssistant');
    const aiCfg = cfg.get<any>('aiProofreader', {});
    return {
        enabled: cfg.get<boolean>('enabled', true),
        checkOnType: cfg.get<boolean>('checkOnType', true),
        debounceMs: cfg.get<number>('debounceMs', 300),
        extraKnownWords: cfg.get<string[]>('extraKnownWords', []),
        targetLanguages: cfg.get<string[]>('targetLanguages', ['markdown', 'plaintext', 'git-commit', 'scminput']),
        ignoreCamelCase: cfg.get<boolean>('ignoreCamelCase', true),
        ignoreCodeBlocks: cfg.get<boolean>('ignoreCodeBlocks', true),
        ignoreUrls: cfg.get<boolean>('ignoreUrls', true),
        ignoreFilePaths: cfg.get<boolean>('ignoreFilePaths', true),
        ignoreAllCaps: cfg.get<boolean>('ignoreAllCaps', true),
        maxSuggestions: cfg.get<number>('maxSuggestions', 5),
        pasteDelayMs: cfg.get<number>('pasteDelayMs', 220),
        diagnosticSeverity: cfg.get<'error' | 'warning' | 'information'>('diagnosticSeverity', 'error'),
        aiProofreader: {
            enabled: aiCfg.enabled ?? true,
            provider: aiCfg.provider ?? 'auto',
            customEndpoint: aiCfg.customEndpoint,
            customApiKey: aiCfg.customApiKey,
            customModel: aiCfg.customModel,
            languageToolEndpoint: aiCfg.languageToolEndpoint
        }
    };
}

export async function activate(context: vscode.ExtensionContext) {
    console.log('[Spell Assistant] Activating extension...');

    // Initialize OS-level selection capture (Ctrl+C helper for webview chat inputs)
    SelectionCapture.init(context.extensionPath);

    const config = getConfig();
    userDictionary = new UserDictionary(context);
    const combinedDevWords = [...DEFAULT_DEV_WORDS, ...config.extraKnownWords];
    spellEngine = new SpellEngine(userDictionary, context.extensionPath, combinedDevWords);
    aiProofreader = new AIProofreader(spellEngine);
    statusBar = new StatusBarManager();
    diagnosticsProvider = new DiagnosticsProvider(spellEngine);

    await spellEngine.waitReady();
    console.log('[Spell Assistant] SpellEngine is ready:', spellEngine.isReady());

    diagnosticsProvider.activate(getConfig);

    // 📊 Connect live document diagnostics with status bar typo counter
    diagnosticsProvider.onDiagnosticsUpdated = (doc, count) => {
        const activeEd = vscode.window.activeTextEditor;
        if (activeEd && activeEd.document.uri.toString() === doc.uri.toString()) {
            statusBar.update(getConfig().enabled, count, true);
        }
    };

    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(editor => {
            const currentCfg = getConfig();
            if (!editor) {
                statusBar.update(currentCfg.enabled, undefined, false);
                return;
            }
            const count = diagnosticsProvider.getDiagnosticCount(editor.document.uri);
            statusBar.update(currentCfg.enabled, count, diagnosticsProvider.isTargetDocument(editor.document, currentCfg));
        })
    );

    // Register Quick Fix actions for target languages and untitled documents
    const selectors: vscode.DocumentSelector = [
        ...config.targetLanguages.map(lang => ({ language: lang })),
        { scheme: 'untitled' }
    ];
    context.subscriptions.push(
        vscode.languages.registerCodeActionsProvider(
            selectors,
            new SpellCodeActionProvider(),
            { providedCodeActionKinds: SpellCodeActionProvider.providedCodeActionKinds }
        )
    );

    // 🎯 Helper to capture target text and range intelligently
    // Priority:
    // 1) OS-level selection capture (works anywhere keyboard focus is, including AI chat box!)
    // 2) Active Monaco text editor selection (if user is inside an editor)
    // 3) Word under cursor in active editor
    // 4) Clipboard fallback
    async function getTargetTextAndRange(editor?: vscode.TextEditor): Promise<{
        text: string;
        targetEditor?: vscode.TextEditor;
        targetRange?: vscode.Range;
        isOsCaptured?: boolean;
        focusTarget?: string;
        captureMode?: 'selection' | 'line' | 'none';
    }> {
        const activeEd = editor || vscode.window.activeTextEditor;

        // 1️⃣ Priority: OS Global Selection Capture (AI Chat box, webviews, external controls, or editor)
        // Captures directly from whatever control currently has keyboard focus, plus its UIA focusTarget!
        const osCaptured = await SelectionCapture.captureFromOSWithMode(true);
        const osCapturedText = osCaptured.text;
        if (osCapturedText && osCapturedText.trim()) {
            let targetEditor: vscode.TextEditor | undefined;
            let targetRange: vscode.Range | undefined;
            let isOsCaptured = true;

            // Only link targetEditor if the user explicitly had this exact selection highlighted in activeEd.
            // When user is typing or selecting in AI Chat, activeEd is just the background tab and must NOT be linked.
            if (activeEd && !activeEd.selection.isEmpty) {
                const edSelection = activeEd.document.getText(activeEd.selection).trim();
                const trimmedCaptured = osCapturedText.trim();
                if (edSelection === trimmedCaptured) {
                    targetEditor = activeEd;
                    targetRange = activeEd.selection;
                    isOsCaptured = false;
                }
            }

            return {
                // Preserve exact leading/trailing spaces (double-click selection in Windows/Chromium includes trailing space)
                text: osCapturedText,
                targetEditor,
                targetRange,
                isOsCaptured,
                focusTarget: osCaptured.focusTarget,
                captureMode: osCaptured.mode
            };
        }

        // 2️⃣ Fallback: Active Monaco text editor selection (if user is inside an editor)
        if (activeEd && !activeEd.selection.isEmpty) {
            return {
                text: activeEd.document.getText(activeEd.selection),
                targetEditor: activeEd,
                targetRange: activeEd.selection,
                isOsCaptured: false
            };
        }

        // 3️⃣ Fallback: Current line in active Monaco editor
        if (activeEd) {
            const currentLine = activeEd.document.lineAt(activeEd.selection.active.line);
            if (currentLine && currentLine.text.trim().length > 0) {
                return {
                    text: currentLine.text,
                    targetEditor: activeEd,
                    targetRange: currentLine.range,
                    isOsCaptured: false
                };
            }
        }

        // 4️⃣ Return empty (do not check stale old clipboard!)
        return {
            text: '',
            targetEditor: undefined,
            targetRange: undefined,
            isOsCaptured: false
        };
    }

    // 💡 Alt+Q: Select text → open Prompt Checker panel with it directly
    const quickFixWord = async (args?: { origin?: string }) => {
        const editor = vscode.window.activeTextEditor;
        const previousViewColumn = vscode.window.tabGroups.activeTabGroup?.viewColumn;
        const target = await getTargetTextAndRange(editor);
        // Only trust live `when`-clause origin; never guess from stale SQLite state.vscdb
        const origin = args?.origin;

        // Open the Prompt Checker panel with the selected text (or empty if nothing selected)
        PromptCheckerPanel.createOrShow(
            context.extensionUri,
            spellEngine,
            userDictionary,
            getConfig,
            aiProofreader,
            target.text || '',
            target.targetEditor,
            target.targetRange,
            origin,
            () => diagnosticsProvider.recheckAll(getConfig()),
            previousViewColumn,
            target.focusTarget,
            target.captureMode
        );
    };

    context.subscriptions.push(
        vscode.commands.registerCommand('spellAssistant.quickFixWord', quickFixWord)
    );

    // 🚀 Open AI Prompt Spell Checker (Interactive Text Box with Misspellings & Direct Copy)
    const openPromptChecker = async (args?: { origin?: string }) => {
        const editor = vscode.window.activeTextEditor;
        const previousViewColumn = vscode.window.tabGroups.activeTabGroup?.viewColumn;
        const target = await getTargetTextAndRange(editor);
        // Only trust live `when`-clause origin; never guess from stale SQLite state.vscdb
        const origin = args?.origin;

        PromptCheckerPanel.createOrShow(
            context.extensionUri,
            spellEngine,
            userDictionary,
            getConfig,
            aiProofreader,
            target.text,
            target.targetEditor,
            target.targetRange,
            origin,
            () => diagnosticsProvider.recheckAll(getConfig()),
            previousViewColumn,
            target.focusTarget,
            target.captureMode
        );
    };

    context.subscriptions.push(
        vscode.commands.registerCommand('spellAssistant.openPromptChecker', openPromptChecker)
    );

    // ⚡ Instant Auto-Fix & Paste (Alt+W) — uses the exact same SymSpell 80k engine as Alt+Q
    const quickFixAndCopy = async () => {
        statusBar.showLoading('Fixing prompt...');
        const statusDisposable = vscode.window.setStatusBarMessage('$(loading~spin) ⚡ Fixing prompt...');

        try {
            const editor = vscode.window.activeTextEditor;
            const target = await getTargetTextAndRange(editor);
            const originalText = target.text;

            if (!originalText || !originalText.trim()) {
                statusBar.showWarning('No text captured (Try Alt+Q)', 3000);
                vscode.window.setStatusBarMessage('⚠️ No text captured. Tip: Press Alt+Q to open the Spell Inspector.', 3500);
                return;
            }

            const currentConfig = getConfig();
            const result = aiProofreader.proofreadLocal(originalText, currentConfig);
            const fixedText = result.fixedText;

            // If no changes were needed
            if (fixedText === originalText) {
                const preview = originalText.length > 35 ? originalText.slice(0, 35) + '...' : originalText;
                statusBar.showSuccess('Prompt is clean (No typos)', 3000);
                vscode.window.setStatusBarMessage(`✅ No typos found in: "${preview}"`, 3000);
                return;
            }

            await vscode.env.clipboard.writeText(fixedText);

            const previewBefore = originalText.trim().length > 25 ? originalText.trim().slice(0, 25) + '...' : originalText.trim();
            const previewAfter = fixedText.trim().length > 25 ? fixedText.trim().slice(0, 25) + '...' : fixedText.trim();

            if (target.targetEditor && target.targetRange) {
                await target.targetEditor.edit(b => b.replace(target.targetRange!, fixedText));
                statusBar.showSuccess(`Fixed in editor (${result.changes.length})`, 3500);
                vscode.window.setStatusBarMessage(`⚡ Fixed: "${previewBefore}" → "${previewAfter}"`, 4000);
            } else {
                await new Promise(r => setTimeout(r, 80));
                await SelectionCapture.pasteToOS(45, false);
                statusBar.showSuccess(`Fixed & pasted (${result.changes.length})`, 3500);
                vscode.window.setStatusBarMessage(`⚡ Fixed & pasted: "${previewAfter}"`, 4000);
            }
        } catch (err) {
            console.error('[QuickFixAndCopy] Error:', err);
            statusBar.showWarning('Auto-fix failed', 3000);
            vscode.window.setStatusBarMessage('❌ Auto-fix failed.', 3000);
        } finally {
            statusDisposable.dispose();
        }
    };

    context.subscriptions.push(
        vscode.commands.registerCommand('spellAssistant.quickFixAndCopy', quickFixAndCopy)
    );

    // ✨ AI Proofread alias command
    context.subscriptions.push(
        vscode.commands.registerCommand('spellAssistant.aiProofread', quickFixAndCopy)
    );

    // 💬 Contact Developer / Report Issue command
    context.subscriptions.push(
        vscode.commands.registerCommand('spellAssistant.contactDeveloper', () => {
            vscode.env.openExternal(
                vscode.Uri.parse('mailto:ibrahimalsharjabi69@gmail.com?subject=AI%20Chat%20Spell%20Assistant%20Feedback%20%2F%20Issue')
            );
        })
    );

    // Alt+Q: Scan document or open prompt checker
    context.subscriptions.push(
        vscode.commands.registerCommand('spellAssistant.scanDocument', (args?: { origin?: string }) => {
            const editor = vscode.window.activeTextEditor;
            if (editor) {
                diagnosticsProvider.checkDocument(editor.document, getConfig());
                vscode.window.showInformationMessage('Spell check complete.');
            } else {
                openPromptChecker(args);
            }
        })
    );

    // Alt+W: Quick fix all typos in document
    context.subscriptions.push(
        vscode.commands.registerCommand('spellAssistant.quickFixAll', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                await quickFixAndCopy();
                return;
            }

            const originalDocText = editor.document.getText();
            const currentConfig = getConfig();
            const result = aiProofreader.proofreadLocal(originalDocText, currentConfig);

            if (result.fixedText === originalDocText) {
                vscode.window.showInformationMessage('✅ No typos found! Document is clean.');
                return;
            }

            const fullRange = new vscode.Range(
                editor.document.positionAt(0),
                editor.document.positionAt(originalDocText.length)
            );

            await editor.edit(builder => builder.replace(fullRange, result.fixedText));
            diagnosticsProvider.checkDocument(editor.document, currentConfig);
            const totalFixed = Math.max(1, result.changes.length);
            vscode.window.showInformationMessage(`⚡ Fixed ${totalFixed} typo(s) across document.`);
        })
    );

    // Toggle spell checking on/off
    context.subscriptions.push(
        vscode.commands.registerCommand('spellAssistant.toggle', () => {
            const cfg = vscode.workspace.getConfiguration('spellAssistant');
            const currentlyEnabled = cfg.get<boolean>('enabled', true);
            cfg.update('enabled', !currentlyEnabled, vscode.ConfigurationTarget.Global);
        })
    );

    // Add word to dictionary
    context.subscriptions.push(
        vscode.commands.registerCommand('spellAssistant.addWord', async (word?: string) => {
            if (!word) {
                const editor = vscode.window.activeTextEditor;
                if (editor && !editor.selection.isEmpty) {
                    word = editor.document.getText(editor.selection);
                } else {
                    word = await vscode.window.showInputBox({
                        prompt: 'Enter a word to add to your dictionary',
                        placeHolder: 'word',
                    });
                }
            }

            if (word) {
                await userDictionary.addWord(word);
                spellEngine.addWordToChecker(word);
                vscode.window.showInformationMessage('Added "' + word + '" to dictionary.');
                diagnosticsProvider.recheckAll(getConfig());
            }
        })
    );

    // Ignore word for this session only
    context.subscriptions.push(
        vscode.commands.registerCommand('spellAssistant.ignoreWordSession', (word?: string) => {
            if (!word) {
                const editor = vscode.window.activeTextEditor;
                if (editor && !editor.selection.isEmpty) {
                    word = editor.document.getText(editor.selection);
                }
            }
            if (word) {
                spellEngine.ignoreWordForSession(word);
                vscode.window.setStatusBarMessage(`Ignored "${word}" for this session.`, 3000);
                diagnosticsProvider.recheckAll(getConfig());
            }
        })
    );

    // Manage custom dictionary (view / add / remove words)
    context.subscriptions.push(
        vscode.commands.registerCommand('spellAssistant.manageDictionary', async () => {
            const words = userDictionary.getAllWords();
            const addItem: vscode.QuickPickItem = {
                label: '$(add) Add a new word...',
                description: 'Save a word permanently to your dictionary'
            };
            const items: vscode.QuickPickItem[] = [
                addItem,
                ...words.map(w => ({
                    label: `$(trash) ${w}`,
                    description: 'Select to remove from dictionary'
                }))
            ];

            const picked = await vscode.window.showQuickPick(items, {
                placeHolder: words.length > 0
                    ? `Manage Custom Dictionary (${words.length} saved word${words.length === 1 ? '' : 's'})`
                    : 'Your custom dictionary is empty — add a word'
            });

            if (!picked) {
                return;
            }

            if (picked === addItem) {
                const newWord = await vscode.window.showInputBox({
                    prompt: 'Enter a word to add to your dictionary',
                    placeHolder: 'e.g. myprojectname'
                });
                if (newWord && newWord.trim()) {
                    const clean = newWord.trim();
                    await userDictionary.addWord(clean);
                    spellEngine.addWordToChecker(clean);
                    diagnosticsProvider.recheckAll(getConfig());
                    vscode.window.showInformationMessage(`Added "${clean}" to dictionary.`);
                }
                return;
            }

            const wordToRemove = picked.label.replace(/^\$\(trash\)\s*/, '').trim();
            if (wordToRemove) {
                await userDictionary.removeWord(wordToRemove);
                spellEngine.removeWordFromChecker(wordToRemove);
                diagnosticsProvider.recheckAll(getConfig());
                vscode.window.showInformationMessage(`Removed "${wordToRemove}" from dictionary.`);
            }
        })
    );

    // Status bar Quick Pick menu
    context.subscriptions.push(
        vscode.commands.registerCommand('spellAssistant.statusBarMenu', async () => {
            const currentCfg = getConfig();
            const picked = await vscode.window.showQuickPick(
                [
                    {
                        label: '$(sparkle) Open Prompt Checker',
                        description: 'Alt+Q',
                        action: 'open'
                    },
                    {
                        label: '$(wand) Quick Fix All Typos in Editor',
                        description: 'Alt+W',
                        action: 'fixAll'
                    },
                    {
                        label: '$(book) Manage Custom Dictionary',
                        description: `${userDictionary.getAllWords().length} word(s)`,
                        action: 'dict'
                    },
                    {
                        label: currentCfg.enabled ? '$(circle-slash) Disable Spell Checking' : '$(check) Enable Spell Checking',
                        description: currentCfg.enabled ? 'Currently On' : 'Currently Off',
                        action: 'toggle'
                    }
                ],
                { placeHolder: 'AI Chat Spell Assistant' }
            );

            if (!picked) return;
            if (picked.action === 'open') {
                await openPromptChecker();
            } else if (picked.action === 'fixAll') {
                await vscode.commands.executeCommand('spellAssistant.quickFixAll');
            } else if (picked.action === 'dict') {
                await vscode.commands.executeCommand('spellAssistant.manageDictionary');
            } else if (picked.action === 'toggle') {
                await vscode.commands.executeCommand('spellAssistant.toggle');
            }
        })
    );

    // Listen for configuration changes
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('spellAssistant')) {
                const newConfig = getConfig();
                if (event.affectsConfiguration('spellAssistant.extraKnownWords')) {
                    spellEngine.updateExtraWords([...DEFAULT_DEV_WORDS, ...newConfig.extraKnownWords]);
                }
                const activeEd = vscode.window.activeTextEditor;
                diagnosticsProvider.recheckAll(newConfig);
                if (activeEd) {
                    const count = diagnosticsProvider.getDiagnosticCount(activeEd.document.uri);
                    statusBar.update(newConfig.enabled, count, diagnosticsProvider.isTargetDocument(activeEd.document, newConfig));
                } else {
                    statusBar.update(newConfig.enabled);
                }
            }
        })
    );

    context.subscriptions.push(statusBar);
    context.subscriptions.push(diagnosticsProvider);

    statusBar.update(config.enabled);
    console.log('[Spell Assistant] Activated successfully.');
}

export function deactivate() {
    console.log('[Spell Assistant] Deactivated.');
}