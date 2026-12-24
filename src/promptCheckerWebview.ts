// 🧩 Prompt Checker Webview Panel 🧩
// Reactive Resume–inspired studio editor for reviewing misspellings,
// applying 1-click fixes, and pasting clean prompts directly back into chat or editor.

import * as vscode from 'vscode';
import { SpellEngine } from './spellEngine';
import { ExtensionConfig, ProofreadResult } from './types';
import { UserDictionary } from './userDictionary';
import { SelectionCapture } from './selectionCapture';
import { applyContextualPhraseFixes } from './typoRules';
import { AIProofreader } from './aiProofreader';

export class PromptCheckerPanel {
    public static currentPanel: PromptCheckerPanel | undefined;
    private readonly _panel: vscode.WebviewPanel;
    private readonly _extensionUri: vscode.Uri;
    private readonly _spellEngine: SpellEngine;
    private readonly _userDictionary: UserDictionary;
    private readonly _getConfig: () => ExtensionConfig;
    private _aiProofreader?: AIProofreader;
    private _onDictionaryChanged?: () => void;
    private _disposables: vscode.Disposable[] = [];
    private _currentText: string = '';
    private _initialCapturedText: string = '';
    private _targetEditor: vscode.TextEditor | undefined;
    private _targetRange: vscode.Range | undefined;
    private _origin: string | undefined;
    private _previousViewColumn: vscode.ViewColumn | undefined;
    private _focusTarget: string | undefined;
    private _captureMode: 'selection' | 'line' | 'none' | undefined;

    public static createOrShow(
        extensionUri: vscode.Uri,
        spellEngine: SpellEngine,
        userDictionary: UserDictionary,
        getConfig: () => ExtensionConfig,
        aiProofreader?: AIProofreader,
        initialText?: string,
        targetEditor?: vscode.TextEditor,
        targetRange?: vscode.Range,
        origin?: string,
        onDictionaryChanged?: () => void,
        previousViewColumn?: vscode.ViewColumn,
        focusTarget?: string,
        captureMode?: 'selection' | 'line' | 'none'
    ) {
        const column = vscode.ViewColumn.Beside;

        if (PromptCheckerPanel.currentPanel) {
            PromptCheckerPanel.currentPanel._panel.reveal(column);
            if (aiProofreader) {
                PromptCheckerPanel.currentPanel._aiProofreader = aiProofreader;
            }
            if (onDictionaryChanged) {
                PromptCheckerPanel.currentPanel._onDictionaryChanged = onDictionaryChanged;
            }
            // Always update origin, previousViewColumn & focusTarget so a previous chat never sticks
            PromptCheckerPanel.currentPanel._origin = origin;
            PromptCheckerPanel.currentPanel._previousViewColumn = previousViewColumn;
            PromptCheckerPanel.currentPanel._focusTarget = focusTarget;
            PromptCheckerPanel.currentPanel._captureMode = captureMode;
            if (initialText !== undefined && initialText.trim() !== '') {
                PromptCheckerPanel.currentPanel.setText(initialText, targetEditor, targetRange, origin, previousViewColumn, focusTarget, captureMode);
            }
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            'promptSpellChecker',
            'AI Prompt Spell Checker',
            column,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [extensionUri]
            }
        );

        PromptCheckerPanel.currentPanel = new PromptCheckerPanel(
            panel,
            extensionUri,
            spellEngine,
            userDictionary,
            getConfig,
            aiProofreader,
            initialText ?? '',
            targetEditor,
            targetRange,
            origin,
            onDictionaryChanged,
            previousViewColumn,
            focusTarget,
            captureMode
        );
    }

    private constructor(
        panel: vscode.WebviewPanel,
        extensionUri: vscode.Uri,
        spellEngine: SpellEngine,
        userDictionary: UserDictionary,
        getConfig: () => ExtensionConfig,
        aiProofreader: AIProofreader | undefined,
        initialText: string,
        targetEditor?: vscode.TextEditor,
        targetRange?: vscode.Range,
        origin?: string,
        onDictionaryChanged?: () => void,
        previousViewColumn?: vscode.ViewColumn,
        focusTarget?: string,
        captureMode?: 'selection' | 'line' | 'none'
    ) {
        this._panel = panel;
        this._extensionUri = extensionUri;
        this._spellEngine = spellEngine;
        this._userDictionary = userDictionary;
        this._getConfig = getConfig;
        this._aiProofreader = aiProofreader;
        this._onDictionaryChanged = onDictionaryChanged;
        this._currentText = initialText;
        this._initialCapturedText = initialText;
        this._targetEditor = targetEditor;
        this._targetRange = targetRange;
        this._origin = origin;
        this._previousViewColumn = previousViewColumn;
        this._focusTarget = focusTarget;
        this._captureMode = captureMode;

        this._panel.webview.html = this._getHtmlForWebview();

        this._panel.onDidDispose(() => this.dispose(), null, this._disposables);

        this._panel.webview.onDidReceiveMessage(
            async message => {
                switch (message.command) {
                    case 'ready': {
                        this._panel.webview.postMessage({
                            command: 'loadText',
                            text: this._currentText,
                            hasEditorTarget: !!(this._targetEditor && this._targetRange)
                        });
                        this._analyzeAndSend(this._currentText);
                        break;
                    }
                    case 'checkText': {
                        this._currentText = message.text;
                        this._analyzeAndSend(message.text);
                        break;
                    }
                    case 'copyToClipboard': {
                        const rawText = message.text || '';
                        const config = this._getConfig();
                        const ignoredSet = this._toIgnoredSet(message.ignoredWords);
                        const cleanText = this._runLocalFix(rawText, config, ignoredSet).fixedText;
                        this._currentText = cleanText;

                        if (cleanText !== rawText) {
                            this._panel.webview.postMessage({
                                command: 'loadText',
                                text: cleanText,
                                hasEditorTarget: !!(this._targetEditor && this._targetRange)
                            });
                            this._analyzeAndSend(cleanText);
                        }

                        await vscode.env.clipboard.writeText(cleanText);
                        vscode.window.setStatusBarMessage('📋 Copied clean prompt to clipboard!', 3000);
                        break;
                    }
                    case 'replaceInEditor': {
                        const rawText = message.text || '';
                        const config = this._getConfig();
                        const ignoredSet = this._toIgnoredSet(message.ignoredWords);
                        const cleanText = this._runLocalFix(rawText, config, ignoredSet).fixedText;
                        this._currentText = cleanText;

                        if (this._targetEditor && this._targetRange) {
                            await this._targetEditor.edit(editBuilder => {
                                editBuilder.replace(this._targetRange!, cleanText);
                            });
                            vscode.window.setStatusBarMessage('✅ Replaced clean prompt in editor!', 3000);
                        } else {
                            await vscode.env.clipboard.writeText(cleanText);
                            vscode.window.setStatusBarMessage('📋 Copied clean prompt to clipboard.', 3000);
                        }
                        break;
                    }
                    case 'fixAndPasteToChat': {
                        try {
                            this._currentText = message.text;
                            const originalText = message.text || '';
                            if (!originalText.trim()) {
                                this._panel.webview.postMessage({ command: 'fixAndPasteFailed', error: 'Prompt is empty' });
                                break;
                            }
                            const config = this._getConfig();
                            const ignoredSet = this._toIgnoredSet(message.ignoredWords);

                            // Always apply the exact #1 Best Match suggestions from Alt+Q's SymSpell 80k engine
                            const cleanText = this._runLocalFix(originalText, config, ignoredSet).fixedText;

                            await vscode.env.clipboard.writeText(cleanText);
                            await new Promise(resolve => setTimeout(resolve, 80));

                            const targetEd = this._targetEditor;
                            const targetRg = this._targetRange;
                            const savedOrigin = this._origin;
                            const savedViewColumn = this._previousViewColumn;
                            const savedFocusTarget = this._focusTarget;
                            const savedCaptureMode = this._captureMode;
                            const savedOriginalText = this._initialCapturedText || originalText;

                            this.dispose();
                            await new Promise(resolve => setTimeout(resolve, 120));

                            if (targetEd && targetRg) {
                                try {
                                    const success = await targetEd.edit(editBuilder => {
                                        editBuilder.replace(targetRg, cleanText);
                                    });
                                    if (success) {
                                        vscode.window.setStatusBarMessage('⚡ Fixed & replaced in editor!', 4000);
                                        break;
                                    }
                                } catch {}
                                await SelectionCapture.pasteToOS(45, false, savedFocusTarget, savedCaptureMode);
                                vscode.window.setStatusBarMessage('⚡ Fixed & pasted in editor!', 4000);
                            } else {
                                await SelectionCapture.pasteToChat(savedOrigin, 45, false, config.pasteDelayMs ?? 220, savedViewColumn, savedFocusTarget, savedCaptureMode, savedOriginalText, cleanText);
                                vscode.window.setStatusBarMessage('⚡ Fixed & pasted back into chat!', 4000);
                            }
                        } catch (err) {
                            console.error('[PromptChecker] fixAndPasteToChat failed:', err);
                            this._panel.webview.postMessage({
                                command: 'fixAndPasteFailed',
                                error: 'Fix & Paste failed — please try again'
                            });
                        }
                        break;
                    }
                    case 'applyAiAutoFix': {
                        const originalText = message.text || '';
                        if (!originalText.trim()) {
                            this._panel.webview.postMessage({ command: 'aiAutoFixDone', changes: [] });
                            break;
                        }
                        try {
                            const config = this._getConfig();
                            const ignoredSet = this._toIgnoredSet(message.ignoredWords);
                            const result = this._runLocalFix(originalText, config, ignoredSet);
                            this._currentText = result.fixedText;
                            this._panel.webview.postMessage({
                                command: 'loadText',
                                text: result.fixedText,
                                hasEditorTarget: !!(this._targetEditor && this._targetRange)
                            });
                            this._panel.webview.postMessage({
                                command: 'aiAutoFixDone',
                                changes: result.changes || []
                            });
                            this._analyzeAndSend(result.fixedText);
                            const count = result.changes ? result.changes.length : 0;
                            vscode.window.setStatusBarMessage(`⚡ Auto-fixed ${count} issue(s)!`, 3000);
                        } catch (err) {
                            console.error('[PromptChecker] applyAiAutoFix failed:', err);
                            this._panel.webview.postMessage({
                                command: 'aiAutoFixDone',
                                changes: [],
                                error: 'Auto-fix failed — please try again'
                            });
                        }
                        break;
                    }
                    case 'addWord': {
                        if (message.word) {
                            await this._userDictionary.addWord(message.word);
                            this._spellEngine.addWordToChecker(message.word);
                            this._onDictionaryChanged?.();
                            vscode.window.setStatusBarMessage(`Added "${message.word}" to dictionary.`, 3000);
                            this._analyzeAndSend(this._currentText);
                        }
                        break;
                    }
                    case 'ignoreWordSession': {
                        if (message.word) {
                            this._spellEngine.ignoreWordForSession(message.word);
                            this._onDictionaryChanged?.();
                            this._analyzeAndSend(this._currentText);
                        }
                        break;
                    }
                    case 'pasteFromClipboard': {
                        const clipText = await vscode.env.clipboard.readText();
                        if (clipText && clipText.trim()) {
                            this._currentText = clipText;
                            this._panel.webview.postMessage({
                                command: 'loadText',
                                text: clipText,
                                hasEditorTarget: !!(this._targetEditor && this._targetRange)
                            });
                            this._analyzeAndSend(clipText);
                        } else {
                            vscode.window.showWarningMessage('Clipboard contains no text.');
                        }
                        break;
                    }
                }
            },
            null,
            this._disposables
        );
    }

    private _toIgnoredSet(words: unknown): Set<string> {
        return new Set<string>(
            Array.isArray(words) ? words.map((w: unknown) => String(w).toLowerCase()) : []
        );
    }

    private _runLocalFix(text: string, config: ExtensionConfig, ignoredSet: Set<string>): ProofreadResult {
        if (this._aiProofreader) {
            return this._aiProofreader.proofreadLocal(text, config, ignoredSet);
        }
        const leadingWs = text.match(/^\s*/)?.[0] || '';
        const trailingWs = text.match(/\s*$/)?.[0] || '';
        const core = text.slice(leadingWs.length, text.length - trailingWs.length);
        const { text: phraseFixed } = applyContextualPhraseFixes(core);
        let cleanCore = phraseFixed;
        const misspellings = this._spellEngine.findMisspellings(cleanCore, config);
        const sorted = [...misspellings].sort((a, b) => b.start - a.start);
        const changes: { original: string; fixed: string; reason: string }[] = [];
        for (const m of sorted) {
            if (ignoredSet.has(m.word.toLowerCase())) continue;
            if (m.suggestions && m.suggestions.length > 0 && m.suggestions[0] !== m.word) {
                changes.unshift({ original: m.word, fixed: m.suggestions[0], reason: 'Spelling suggestion' });
                cleanCore = cleanCore.slice(0, m.start) + m.suggestions[0] + cleanCore.slice(m.end);
            }
        }
        return {
            originalText: text,
            fixedText: leadingWs + cleanCore + trailingWs,
            changes,
            providerUsed: 'Local SymSpell Engine',
            durationMs: 0
        };
    }

    public setText(text: string, targetEditor?: vscode.TextEditor, targetRange?: vscode.Range, origin?: string, previousViewColumn?: vscode.ViewColumn, focusTarget?: string, captureMode?: 'selection' | 'line' | 'none') {
        this._currentText = text;
        this._initialCapturedText = text;
        this._targetEditor = targetEditor;
        this._targetRange = targetRange;
        this._origin = origin;
        this._previousViewColumn = previousViewColumn;
        this._focusTarget = focusTarget;
        this._captureMode = captureMode;
        this._panel.webview.postMessage({
            command: 'loadText',
            text: this._currentText,
            hasEditorTarget: !!(targetEditor && targetRange)
        });
        this._analyzeAndSend(this._currentText);
    }

    private _analyzeAndSend(text: string) {
        const config = this._getConfig();
        const misspellings = this._spellEngine.findMisspellings(text, config);
        this._panel.webview.postMessage({
            command: 'spellResults',
            misspellings: misspellings.map(m => ({
                word: m.word,
                start: m.start,
                end: m.end,
                suggestions: m.suggestions
            }))
        });
    }

    public dispose() {
        PromptCheckerPanel.currentPanel = undefined;
        this._panel.dispose();
        while (this._disposables.length) {
            const x = this._disposables.pop();
            if (x) {
                x.dispose();
            }
        }
    }

    private _escapeHtml(str: string): string {
        if (!str) return '';
        return str
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    private _getNonce(): string {
        let text = '';
        const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        for (let i = 0; i < 32; i++) {
            text += possible.charAt(Math.floor(Math.random() * possible.length));
        }
        return text;
    }

    private _getHtmlForWebview(): string {
        const nonce = this._getNonce();
        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src data:;">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>AI Prompt Spell Assistant</title>
    <style>
        :root {
            /* Reactive Resume–inspired Neutral Studio Elevation System */
            --bg-canvas: var(--vscode-editor-background, #09090b);
            --bg-surface: #111114;
            --bg-control: #18181b;
            --bg-control-hover: #222227;
            --bg-popover: #141418;

            --fg: var(--vscode-editor-foreground, #fafafa);
            --fg-secondary: #d4d4d8;
            --fg-muted: var(--vscode-descriptionForeground, #a1a1aa);
            --fg-subtle: #71717a;

            --border: rgba(255, 255, 255, 0.08);
            --border-strong: rgba(255, 255, 255, 0.15);
            --border-focus: rgba(99, 102, 241, 0.65);
            --ring-focus: 0 0 0 3px rgba(99, 102, 241, 0.16);
            --specular: inset 0 1px 0 rgba(255, 255, 255, 0.045);

            /* Primary CTA: Crisp Indigo Studio Accent */
            --primary-bg: linear-gradient(180deg, #6366f1 0%, #4f46e5 100%);
            --primary-hover: linear-gradient(180deg, #7477f5 0%, #554ce8 100%);
            --primary-border: rgba(165, 180, 252, 0.35);
            --primary-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 1px 2px rgba(0, 0, 0, 0.4), 0 4px 14px rgba(79, 70, 229, 0.32);
            --primary-fg: #ffffff;

            /* Semantic Tokens */
            --typo: #f43f5e;
            --typo-fg: #fda4af;
            --typo-soft: rgba(244, 63, 94, 0.1);
            --typo-border: rgba(244, 63, 94, 0.26);

            --clean: #10b981;
            --clean-fg: #34d399;
            --clean-soft: rgba(16, 185, 129, 0.1);
            --clean-border: rgba(16, 185, 129, 0.28);

            --amber: #f59e0b;
            --amber-fg: #fbbf24;
            --amber-soft: rgba(245, 158, 11, 0.11);
            --amber-border: rgba(245, 158, 11, 0.28);

            --indigo-fg: #a5b4fc;
            --indigo-soft: rgba(99, 102, 241, 0.13);
            --indigo-border: rgba(99, 102, 241, 0.34);

            --radius-sm: 6px;
            --radius-md: 8px;
            --radius-lg: 12px;
            --ease: cubic-bezier(0.16, 1, 0.3, 1);
        }

        * {
            box-sizing: border-box;
            margin: 0;
            padding: 0;
            -webkit-font-smoothing: antialiased;
            -moz-osx-font-smoothing: grayscale;
        }

        body {
            font-family: var(--vscode-font-family, 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif);
            font-size: var(--vscode-font-size, 13px);
            color: var(--fg);
            background-color: var(--bg-canvas);
            background-image:
                radial-gradient(600px circle at 0% 0%, rgba(99, 102, 241, 0.065), transparent 55%),
                radial-gradient(500px circle at 100% 100%, rgba(16, 185, 129, 0.035), transparent 50%);
            padding: 14px 18px 16px;
            display: flex;
            flex-direction: column;
            gap: 10px;
            height: 100vh;
            overflow: hidden;
            user-select: none;
        }

        /* ── Top Studio Header ───────────────────────────────────── */
        .header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            flex-shrink: 0;
            padding-bottom: 10px;
            border-bottom: 1px solid var(--border);
        }

        .brand {
            display: inline-flex;
            align-items: center;
            gap: 10px;
            min-width: 0;
        }

        .brand-mark {
            width: 26px;
            height: 26px;
            border-radius: 7px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            background: linear-gradient(135deg, rgba(99, 102, 241, 0.22), rgba(79, 70, 229, 0.08));
            border: 1px solid var(--indigo-border);
            box-shadow: var(--specular);
            color: var(--indigo-fg);
            flex-shrink: 0;
        }

        .brand-title-group {
            display: flex;
            align-items: center;
            gap: 8px;
            min-width: 0;
        }

        .brand-name {
            font-size: 13.5px;
            font-weight: 600;
            letter-spacing: -0.02em;
            color: var(--fg);
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .engine-pill {
            font-size: 10px;
            font-weight: 500;
            letter-spacing: 0.01em;
            color: var(--fg-muted);
            background: var(--bg-control);
            border: 1px solid var(--border);
            border-radius: 999px;
            padding: 2px 7px;
            white-space: nowrap;
        }

        .header-right {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            flex-shrink: 0;
        }

        .stats-pill {
            font-size: 11px;
            color: var(--fg-muted);
            font-variant-numeric: tabular-nums;
            padding: 4px 9px;
            background: var(--bg-surface);
            border: 1px solid var(--border);
            border-radius: var(--radius-sm);
            white-space: nowrap;
        }

        .status-pill {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            font-size: 11px;
            font-weight: 600;
            padding: 4px 10px;
            border-radius: 999px;
            border: 1px solid transparent;
            font-family: inherit;
            transition: all 0.15s var(--ease);
            white-space: nowrap;
        }

        .status-dot {
            width: 6px;
            height: 6px;
            border-radius: 50%;
            display: inline-block;
            flex-shrink: 0;
        }

        .status-clean {
            background: var(--clean-soft);
            border-color: var(--clean-border);
            color: var(--clean-fg);
            cursor: default;
        }

        .status-clean .status-dot {
            background: var(--clean);
            box-shadow: 0 0 8px rgba(16, 185, 129, 0.55);
        }

        .status-errors {
            background: var(--typo-soft);
            border-color: var(--typo-border);
            color: var(--typo-fg);
            cursor: pointer;
        }

        .status-errors:hover {
            background: rgba(244, 63, 94, 0.18);
            border-color: rgba(244, 63, 94, 0.45);
        }

        .status-errors .status-dot {
            background: var(--typo);
            box-shadow: 0 0 8px rgba(244, 63, 94, 0.6);
        }

        /* ── Studio Command Bar (Toolbar) ────────────────────────── */
        .command-bar {
            display: flex;
            align-items: center;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 8px;
            flex-shrink: 0;
        }

        .mode-group {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            flex-wrap: wrap;
        }

        .mode-pill {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 9px;
            border-radius: var(--radius-sm);
            background: var(--bg-surface);
            border: 1px solid var(--border);
            color: var(--fg-muted);
            font-family: inherit;
            font-size: 11px;
            font-weight: 500;
            cursor: pointer;
            transition: all 0.14s var(--ease);
            white-space: nowrap;
        }

        .mode-pill:hover {
            color: var(--fg);
            background: var(--bg-control);
            border-color: var(--border-strong);
        }

        .mode-pill.alt-w:hover {
            border-color: var(--amber-border);
            background: rgba(245, 158, 11, 0.08);
        }

        .mode-pill.alt-w .kbd {
            background: var(--amber-soft);
            border-color: var(--amber-border);
            color: var(--amber-fg);
        }

        .mode-pill.alt-q.active {
            color: var(--fg);
            background: rgba(99, 102, 241, 0.09);
            border-color: var(--indigo-border);
        }

        .mode-pill.alt-q .kbd {
            background: var(--indigo-soft);
            border-color: var(--indigo-border);
            color: var(--indigo-fg);
        }

        .utility-segment {
            display: inline-flex;
            align-items: center;
            background: var(--bg-surface);
            border: 1px solid var(--border);
            border-radius: var(--radius-md);
            padding: 2px;
            gap: 2px;
        }

        .util-btn {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            padding: 4px 8px;
            border-radius: 5px;
            background: transparent;
            border: none;
            color: var(--fg-muted);
            font-family: inherit;
            font-size: 11px;
            font-weight: 500;
            cursor: pointer;
            transition: all 0.12s var(--ease);
            white-space: nowrap;
        }

        .util-btn:hover:not(:disabled) {
            color: var(--fg);
            background: var(--bg-control-hover);
        }

        .util-btn:disabled {
            opacity: 0.35;
            cursor: not-allowed;
        }

        .util-sep {
            width: 1px;
            height: 14px;
            background: var(--border);
            margin: 0 2px;
        }

        /* ── Studio Editor Surface ───────────────────────────────── */
        .editor-shell {
            position: relative;
            flex: 1;
            min-height: 170px;
            background: var(--bg-surface);
            border: 1px solid var(--border);
            border-radius: var(--radius-lg);
            box-shadow: var(--specular), 0 8px 24px rgba(0, 0, 0, 0.28);
            overflow: hidden;
            transition: border-color 0.16s var(--ease), box-shadow 0.16s var(--ease);
        }

        .editor-shell:focus-within {
            border-color: var(--border-focus);
            box-shadow: var(--specular), var(--ring-focus), 0 8px 28px rgba(0, 0, 0, 0.32);
        }

        .editor-highlights,
        textarea#promptInput {
            position: absolute;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            margin: 0;
            padding: 18px 20px;
            box-sizing: border-box;
            font-family: var(--vscode-editor-font-family, 'JetBrains Mono', Menlo, Monaco, Consolas, monospace);
            font-size: 13.5px;
            line-height: 1.72;
            letter-spacing: -0.01em;
            white-space: pre-wrap;
            word-break: break-word;
            overflow-wrap: break-word;
            tab-size: 4;
            scrollbar-gutter: stable;
        }

        .editor-highlights {
            pointer-events: none;
            overflow-y: hidden;
            overflow-x: hidden;
            z-index: 1;
            color: transparent;
            user-select: none;
            -webkit-user-select: none;
        }

        .editor-highlights mark.misspelled {
            color: transparent;
            background-color: rgba(244, 63, 94, 0.08);
            text-decoration: underline wavy var(--typo) 1.6px;
            -webkit-text-decoration: underline wavy var(--typo) 1.6px;
            text-decoration-color: var(--typo);
            text-underline-offset: 4px;
            border-radius: 3px;
            transition: background-color 0.12s var(--ease);
        }

        .editor-highlights mark.misspelled.active-hover {
            background-color: rgba(244, 63, 94, 0.2);
        }

        textarea#promptInput {
            z-index: 2;
            background: transparent;
            color: var(--fg);
            border: none;
            outline: none;
            resize: none;
            overflow-y: auto;
            caret-color: #818cf8;
            user-select: text;
        }

        textarea#promptInput::placeholder {
            color: var(--fg-subtle);
            opacity: 0.65;
        }

        /* ── Empty State ─────────────────────────────────────────── */
        .empty-overlay {
            position: absolute;
            inset: 0;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            gap: 14px;
            z-index: 5;
            pointer-events: none;
            padding: 24px;
            text-align: center;
            background: var(--bg-surface);
        }

        .empty-overlay.hidden {
            display: none !important;
        }

        .empty-badge {
            width: 40px;
            height: 40px;
            border-radius: 10px;
            display: flex;
            align-items: center;
            justify-content: center;
            background: var(--indigo-soft);
            border: 1px solid var(--indigo-border);
            color: var(--indigo-fg);
        }

        .empty-title {
            font-size: 14px;
            font-weight: 600;
            letter-spacing: -0.015em;
            color: var(--fg);
        }

        .empty-subtitle {
            font-size: 12px;
            color: var(--fg-muted);
            max-width: 360px;
            line-height: 1.45;
        }

        .empty-shortcuts-card {
            display: flex;
            flex-direction: column;
            gap: 8px;
            background: var(--bg-control);
            border: 1px solid var(--border);
            border-radius: var(--radius-md);
            padding: 12px 14px;
            width: 100%;
            max-width: 410px;
            text-align: left;
        }

        .empty-shortcut-row {
            display: flex;
            align-items: center;
            gap: 10px;
            font-size: 11.5px;
        }

        .empty-shortcut-text {
            display: flex;
            flex-direction: column;
            gap: 1px;
        }

        .empty-shortcut-text strong {
            color: var(--fg);
            font-weight: 600;
        }

        .empty-shortcut-text span {
            color: var(--fg-muted);
            font-size: 11px;
        }

        .empty-paste-btn {
            pointer-events: auto;
        }

        /* ── Live 1-Click Typo Inspector Tray ────────────────────── */
        .typo-tray {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            padding: 8px 11px;
            border-radius: var(--radius-md);
            background: var(--bg-surface);
            border: 1px solid var(--typo-border);
            box-shadow: var(--specular);
            flex-shrink: 0;
        }

        .typo-tray-left {
            display: flex;
            align-items: center;
            flex-wrap: wrap;
            gap: 6px;
            min-width: 0;
        }

        .typo-tray-label {
            font-size: 10.5px;
            font-weight: 600;
            text-transform: uppercase;
            letter-spacing: 0.05em;
            color: var(--typo-fg);
            margin-right: 2px;
            white-space: nowrap;
        }

        .typo-chip {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            padding: 3px 8px;
            border-radius: var(--radius-sm);
            background: var(--bg-control);
            border: 1px solid var(--border);
            color: var(--fg);
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
            font-size: 11px;
            cursor: pointer;
            transition: all 0.13s var(--ease);
        }

        .typo-chip:hover {
            border-color: var(--clean-border);
            background: var(--clean-soft);
            transform: translateY(-1px);
        }

        .typo-chip del {
            color: var(--typo-fg);
            text-decoration: line-through;
            opacity: 0.85;
        }

        .typo-chip ins {
            color: var(--clean-fg);
            text-decoration: none;
            font-weight: 600;
        }

        .typo-tray-more {
            font-size: 10.5px;
            color: var(--fg-muted);
        }

        .typo-fix-all-pill {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 4px 9px;
            border-radius: var(--radius-sm);
            background: var(--indigo-soft);
            border: 1px solid var(--indigo-border);
            color: var(--indigo-fg);
            font-family: inherit;
            font-size: 11px;
            font-weight: 600;
            cursor: pointer;
            white-space: nowrap;
            flex-shrink: 0;
            transition: all 0.13s var(--ease);
        }

        .typo-fix-all-pill:hover {
            background: rgba(99, 102, 241, 0.22);
            color: #ffffff;
        }

        /* ── Inline Diff Preview Banner ──────────────────────────── */
        .diff-banner {
            display: flex;
            flex-direction: column;
            gap: 6px;
            padding: 8px 11px;
            border-radius: var(--radius-md);
            background: var(--bg-surface);
            border: 1px solid var(--clean-border);
            box-shadow: var(--specular);
            font-size: 11.5px;
            flex-shrink: 0;
        }

        .diff-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
        }

        .diff-count {
            color: var(--clean-fg);
            font-weight: 600;
            font-size: 11px;
        }

        .diff-actions {
            display: inline-flex;
            align-items: center;
            gap: 4px;
        }

        .diff-list {
            display: flex;
            flex-wrap: wrap;
            gap: 5px;
        }

        .diff-chip {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 2px 7px;
            border-radius: 5px;
            background: var(--bg-control);
            border: 1px solid var(--border);
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
            font-size: 10.5px;
        }

        .diff-chip del {
            color: var(--typo-fg);
            text-decoration: line-through;
        }

        .diff-chip ins {
            color: var(--clean-fg);
            text-decoration: none;
            font-weight: 600;
        }

        .diff-arrow {
            color: var(--fg-subtle);
        }

        .diff-more {
            color: var(--fg-muted);
            font-size: 10.5px;
            align-self: center;
        }

        /* ── Bottom Action Dock ──────────────────────────────────── */
        .action-dock {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            flex-shrink: 0;
            flex-wrap: wrap;
            padding-top: 2px;
        }

        .action-dock-left {
            display: flex;
            align-items: center;
            gap: 8px;
            flex-wrap: wrap;
        }

        .dock-hint {
            font-size: 11px;
            color: var(--fg-subtle);
            white-space: nowrap;
        }

        .btn {
            display: inline-flex;
            align-items: center;
            gap: 7px;
            padding: 7px 13px;
            border-radius: var(--radius-md);
            border: 1px solid transparent;
            font-family: inherit;
            font-size: 12px;
            font-weight: 500;
            cursor: pointer;
            transition: all 0.14s var(--ease);
            white-space: nowrap;
        }

        .btn:active:not(:disabled) {
            transform: scale(0.98);
        }

        .btn:disabled {
            opacity: 0.42;
            cursor: not-allowed;
            pointer-events: none;
        }

        .btn-sm {
            padding: 4px 9px;
            font-size: 11px;
            border-radius: var(--radius-sm);
        }

        .btn-primary {
            background: var(--primary-bg);
            color: var(--primary-fg);
            border-color: var(--primary-border);
            box-shadow: var(--primary-shadow);
            font-weight: 600;
        }

        .btn-primary:hover {
            background: var(--primary-hover);
            box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.28), 0 6px 18px rgba(99, 102, 241, 0.42);
        }

        .btn-secondary {
            background: var(--bg-control);
            color: var(--fg-secondary);
            border-color: var(--border);
            box-shadow: var(--specular);
        }

        .btn-secondary:hover {
            background: var(--bg-control-hover);
            border-color: var(--border-strong);
            color: var(--fg);
        }

        .btn-ghost {
            background: transparent;
            color: var(--fg-muted);
            border-color: transparent;
        }

        .btn-ghost:hover {
            color: var(--fg);
            background: var(--bg-control);
        }

        .kbd {
            display: inline-flex;
            align-items: center;
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
            font-size: 10px;
            font-weight: 600;
            padding: 1px 5px;
            border-radius: 4px;
            background: rgba(255, 255, 255, 0.06);
            border: 1px solid var(--border);
            color: var(--fg-muted);
            letter-spacing: 0.01em;
        }

        .kbd-light {
            background: rgba(255, 255, 255, 0.16);
            border-color: rgba(255, 255, 255, 0.28);
            color: #ffffff;
        }

        /* ── Suggestion Popover ──────────────────────────────────── */
        .speller-context-menu {
            position: fixed;
            z-index: 10000;
            min-width: 236px;
            max-width: 320px;
            background: var(--bg-popover);
            color: var(--fg);
            border: 1px solid var(--border-strong);
            border-radius: 10px;
            box-shadow: var(--specular), 0 18px 42px rgba(0, 0, 0, 0.62), 0 2px 6px rgba(0, 0, 0, 0.35);
            padding: 5px;
            display: flex;
            flex-direction: column;
            gap: 2px;
            font-size: 12.5px;
            animation: menuIn 0.12s var(--ease);
            transform-origin: top left;
        }

        @keyframes menuIn {
            from { opacity: 0; transform: scale(0.97) translateY(-3px); }
            to { opacity: 1; transform: scale(1) translateY(0); }
        }

        .menu-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 5px 8px 5px;
        }

        .menu-typo-pill {
            display: inline-flex;
            align-items: center;
            background: var(--typo-soft);
            border: 1px solid var(--typo-border);
            color: var(--typo-fg);
            padding: 2px 8px;
            border-radius: 6px;
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
            font-size: 11px;
            font-weight: 600;
        }

        .menu-label {
            font-size: 10px;
            font-weight: 600;
            text-transform: uppercase;
            letter-spacing: 0.06em;
            color: var(--fg-subtle);
        }

        .menu-suggestions-list {
            display: flex;
            flex-direction: column;
            gap: 1px;
            max-height: 196px;
            overflow-y: auto;
        }

        .menu-item {
            display: flex;
            align-items: center;
            justify-content: space-between;
            width: 100%;
            padding: 6px 8px;
            border-radius: var(--radius-sm);
            background: transparent;
            color: var(--fg-secondary);
            border: none;
            font-family: inherit;
            font-size: 12.5px;
            cursor: pointer;
            text-align: left;
            transition: background 0.1s var(--ease), color 0.1s var(--ease);
        }

        .menu-item:hover,
        .menu-item.active {
            background: rgba(99, 102, 241, 0.18);
            color: #ffffff;
        }

        .suggestion-item {
            font-weight: 600;
        }

        .sugg-left {
            display: flex;
            align-items: center;
            gap: 8px;
        }

        .sugg-idx {
            width: 16px;
            height: 16px;
            border-radius: 4px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
            font-size: 10px;
            font-weight: 600;
            background: rgba(255, 255, 255, 0.06);
            border: 1px solid var(--border);
            color: var(--fg-muted);
        }

        .menu-item.active .sugg-idx,
        .menu-item:hover .sugg-idx {
            background: rgba(255, 255, 255, 0.16);
            border-color: rgba(255, 255, 255, 0.25);
            color: #ffffff;
        }

        .sugg-best {
            font-size: 10px;
            font-weight: 600;
            color: var(--clean-fg);
            background: var(--clean-soft);
            border: 1px solid var(--clean-border);
            border-radius: 999px;
            padding: 1px 6px;
        }

        .menu-divider {
            height: 1px;
            background: var(--border);
            margin: 4px 4px;
        }

        .action-item {
            display: flex;
            align-items: center;
            gap: 8px;
            font-size: 11.5px;
            color: var(--fg-muted);
            padding: 5px 8px;
        }

        .action-item:hover {
            color: var(--fg);
        }

        .action-icon {
            opacity: 0.75;
            flex-shrink: 0;
        }

        .no-suggestions-text {
            padding: 8px 10px;
            color: var(--fg-subtle);
            font-style: italic;
            font-size: 11.5px;
        }

        /* ── Toast ───────────────────────────────────────────────── */
        .toast {
            position: fixed;
            bottom: 66px;
            left: 50%;
            transform: translateX(-50%) translateY(14px);
            background: var(--bg-popover);
            color: var(--fg);
            border: 1px solid var(--border-strong);
            font-weight: 500;
            font-size: 12px;
            padding: 7px 14px;
            border-radius: 999px;
            opacity: 0;
            pointer-events: none;
            transition: all 0.18s var(--ease);
            box-shadow: var(--specular), 0 12px 28px rgba(0, 0, 0, 0.5);
            z-index: 20000;
            display: flex;
            align-items: center;
            gap: 6px;
        }

        .toast.show {
            opacity: 1;
            transform: translateX(-50%) translateY(0);
        }

        ::-webkit-scrollbar {
            width: 8px;
            height: 8px;
        }

        ::-webkit-scrollbar-thumb {
            background: rgba(255, 255, 255, 0.12);
            border-radius: 4px;
        }

        ::-webkit-scrollbar-thumb:hover {
            background: rgba(255, 255, 255, 0.22);
        }

        @media (prefers-reduced-motion: reduce) {
            *, *::before, *::after {
                animation-duration: 0.01ms !important;
                transition-duration: 0.01ms !important;
            }
        }
    </style>
</head>
<body>
    <!-- ── Top Studio Header ─────────────────────────────────── -->
    <header class="header">
        <div class="brand">
            <span class="brand-mark">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M12 20h9"/>
                    <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>
                </svg>
            </span>
            <div class="brand-title-group">
                <span class="brand-name">Prompt Spell Studio</span>
                <span class="engine-pill">SymSpell 80k</span>
            </div>
        </div>

        <div class="header-right">
            <span id="statsPill" class="stats-pill">0 words · 0 chars</span>
            <button type="button" id="statusBadge" class="status-pill status-clean" title="Spell check status">
                <span class="status-dot"></span>
                <span id="statusText">Clean</span>
            </button>
        </div>
    </header>

    <!-- ── Studio Command Bar ────────────────────────────────── -->
    <section class="command-bar">
        <div class="mode-group">
            <button type="button" class="mode-pill alt-w" id="cardAltW" title="Alt+W fixes & pastes directly in-place with 0 clicks">
                <kbd class="kbd">Alt+W</kbd>
                <span>Instant Fix</span>
            </button>
            <button type="button" class="mode-pill alt-q active" id="cardAltQ" title="Alt+Q opens this interactive studio inspector">
                <kbd class="kbd">Alt+Q</kbd>
                <span>Inspector</span>
            </button>
        </div>

        <div class="utility-segment">
            <button type="button" class="util-btn" id="btnJumpTypo" title="Jump to next typo (Tab)">
                <kbd class="kbd">Tab</kbd>
                <span>Next typo</span>
            </button>
            <span class="util-sep"></span>
            <button type="button" class="util-btn" id="btnUndo" title="Undo (Ctrl+Z)" disabled>
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="1 4 1 10 7 10"></polyline>
                    <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"></path>
                </svg>
                <span>Undo</span>
            </button>
            <button type="button" class="util-btn" id="btnRedo" title="Redo (Ctrl+Shift+Z)" disabled>
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="23 4 23 10 17 10"></polyline>
                    <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>
                </svg>
                <span>Redo</span>
            </button>
            <span class="util-sep"></span>
            <button type="button" class="util-btn" id="btnClear" title="Clear editor">
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
                <span>Clear</span>
            </button>
        </div>
    </section>

    <!-- ── Interactive Editor Canvas ─────────────────────────── -->
    <div class="editor-shell" id="editorContainer">
        <div class="editor-highlights" id="editorHighlights"></div>
        <textarea
            id="promptInput"
            placeholder="Type or paste your prompt here to inspect typos and phrases..."
            spellcheck="false"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="off"
        >${this._escapeHtml(this._currentText)}</textarea>
        <div id="emptyOverlay" class="empty-overlay${this._currentText && this._currentText.trim().length > 0 ? ' hidden' : ''}">
            <div class="empty-badge">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>
                </svg>
            </div>
            <div class="empty-title">Ready to Proofread</div>
            <div class="empty-subtitle">Start typing directly or use a shortcut from any AI chat box or editor.</div>

            <div class="empty-shortcuts-card">
                <div class="empty-shortcut-row">
                    <kbd class="kbd">Alt+W</kbd>
                    <div class="empty-shortcut-text">
                        <strong>Instant In-Place Fix</strong>
                        <span>Fixes typos &amp; pastes directly back with 0 clicks</span>
                    </div>
                </div>
                <div class="empty-shortcut-row">
                    <kbd class="kbd">Alt+Q</kbd>
                    <div class="empty-shortcut-text">
                        <strong>Interactive Studio</strong>
                        <span>Inspect squigglies, pick suggestions (1–5), or Fix &amp; Paste</span>
                    </div>
                </div>
            </div>

            <button id="btnEmptyPaste" class="btn btn-secondary btn-sm empty-paste-btn" type="button">
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
                <span>Paste from Clipboard</span>
            </button>
        </div>
    </div>

    <!-- ── Live 1-Click Typo Inspector Tray ──────────────────── -->
    <div id="typoQuickBar" class="typo-tray" style="display:none;"></div>

    <!-- ── Inline Diff Preview Banner ────────────────────────── -->
    <div id="diffBanner" class="diff-banner" style="display:none;">
        <div class="diff-header">
            <span id="diffCount" class="diff-count">0 changes applied</span>
            <div class="diff-actions">
                <button id="btnDiffUndo" class="btn btn-ghost btn-sm" title="Undo these changes">Undo</button>
                <button id="btnDiffClose" class="btn btn-ghost btn-sm" title="Dismiss preview">×</button>
            </div>
        </div>
        <div id="diffList" class="diff-list"></div>
    </div>

    <!-- ── Bottom Action Dock ────────────────────────────────── -->
    <footer class="action-dock">
        <div class="action-dock-left">
            <button id="btnFixAndPaste" class="btn btn-primary" title="Auto-fix all typos & paste back (Ctrl+Shift+Enter)">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>
                </svg>
                <span id="btnFixAndPasteText">Fix &amp; Paste</span>
                <kbd class="kbd kbd-light">Ctrl+Shift+↵</kbd>
            </button>

            <button id="btnAiAutoFix" class="btn btn-secondary" title="Auto-fix all typos inside this editor">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M12 3v3m6.364 1.636l-2.121 2.121M21 12h-3m1.636 6.364l-2.121-2.121M12 21v-3m-6.364 1.636l2.121-2.121M3 12h3m-1.636-6.364l2.121 2.121"></path>
                </svg>
                <span>Auto-Fix All</span>
            </button>

            <button id="btnCopy" class="btn btn-secondary" title="Fix & copy clean prompt (Ctrl+Enter)">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                </svg>
                <span>Copy Clean</span>
                <kbd class="kbd">Ctrl+↵</kbd>
            </button>

            <button id="btnReplaceEditor" class="btn btn-secondary" style="display:none;" title="Replace in code editor">
                <span>Replace in Editor</span>
            </button>
        </div>

        <span class="dock-hint">Click any typo or press 1–5</span>
    </footer>

    <!-- ── Floating Suggestion Popover ───────────────────────── -->
    <div id="spellerContextMenu" class="speller-context-menu" style="display: none;">
        <div class="menu-header">
            <div class="menu-typo-pill">
                <span id="menuTypoWord">word</span>
            </div>
            <span class="menu-label">Suggestions</span>
        </div>
        <div id="menuSuggestionsList" class="menu-suggestions-list"></div>
        <div class="menu-divider"></div>
        <button id="menuBtnAddDict" class="menu-item action-item">
            <svg class="action-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <line x1="12" y1="5" x2="12" y2="19"></line>
                <line x1="5" y1="12" x2="19" y2="12"></line>
            </svg>
            <span>Add "<span id="menuDictWord">word</span>" to dictionary</span>
        </button>
        <button id="menuBtnIgnore" class="menu-item action-item">
            <svg class="action-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="10"></circle>
                <line x1="4.93" y1="4.93" x2="19.07" y2="19.07"></line>
            </svg>
            <span>Ignore for this session</span>
        </button>
    </div>

    <div id="toast" class="toast">
        <span id="toastIcon">✓</span>
        <span id="toastText">Copied to clipboard</span>
    </div>

    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        const textarea = document.getElementById('promptInput');
        const editorHighlights = document.getElementById('editorHighlights');
        const statusBadge = document.getElementById('statusBadge');
        const statusText = document.getElementById('statusText');
        const statsPill = document.getElementById('statsPill');
        const btnFixAndPaste = document.getElementById('btnFixAndPaste');
        const btnCopy = document.getElementById('btnCopy');
        const btnAiAutoFix = document.getElementById('btnAiAutoFix');
        const btnUndo = document.getElementById('btnUndo');
        const btnRedo = document.getElementById('btnRedo');
        const btnReplaceEditor = document.getElementById('btnReplaceEditor');
        const btnClear = document.getElementById('btnClear');
        const btnJumpTypo = document.getElementById('btnJumpTypo');
        const typoQuickBar = document.getElementById('typoQuickBar');
        const diffBanner = document.getElementById('diffBanner');
        const diffList = document.getElementById('diffList');
        const diffCount = document.getElementById('diffCount');
        const btnDiffUndo = document.getElementById('btnDiffUndo');
        const btnDiffClose = document.getElementById('btnDiffClose');
        const toast = document.getElementById('toast');
        const toastIcon = document.getElementById('toastIcon');
        const toastText = document.getElementById('toastText');
        const cardAltW = document.getElementById('cardAltW');
        const cardAltQ = document.getElementById('cardAltQ');
        const emptyOverlay = document.getElementById('emptyOverlay');
        const btnEmptyPaste = document.getElementById('btnEmptyPaste');

        const spellerContextMenu = document.getElementById('spellerContextMenu');
        const menuTypoWord = document.getElementById('menuTypoWord');
        const menuDictWord = document.getElementById('menuDictWord');
        const menuSuggestionsList = document.getElementById('menuSuggestionsList');
        const menuBtnAddDict = document.getElementById('menuBtnAddDict');
        const menuBtnIgnore = document.getElementById('menuBtnIgnore');

        let currentMisspellings = [];
        let ignoredWords = new Set();
        let activeMisspelling = null;
        let debounceTimer = null;
        let toastTimer = null;
        let historyStack = [];
        let redoStack = [];
        const aiFixOrigHtml = btnAiAutoFix ? btnAiAutoFix.innerHTML : '';

        function resetActionButtons() {
            if (btnFixAndPaste) {
                btnFixAndPaste.disabled = false;
                const btnSpan = document.getElementById('btnFixAndPasteText');
                if (btnSpan) {
                    const hasEditor = btnReplaceEditor && btnReplaceEditor.style.display !== 'none';
                    btnSpan.textContent = hasEditor ? 'Fix & Replace in Editor' : 'Fix & Paste';
                }
            }
            if (btnAiAutoFix) {
                btnAiAutoFix.disabled = false;
                if (aiFixOrigHtml) {
                    btnAiAutoFix.innerHTML = aiFixOrigHtml;
                }
            }
        }

        function hideDiffBanner() {
            if (diffBanner) diffBanner.style.display = 'none';
            if (diffList) diffList.innerHTML = '';
        }

        function renderDiffBanner(changes) {
            if (!diffBanner || !diffList || !diffCount || !Array.isArray(changes) || changes.length === 0) {
                hideDiffBanner();
                return;
            }
            const shown = changes.slice(0, 8);
            diffCount.textContent = changes.length + (changes.length === 1 ? ' change applied' : ' changes applied');
            diffList.innerHTML = shown.map(c => {
                const orig = escapeHtml(c.original || '');
                const fixed = escapeHtml(c.replacement || c.fixed || '');
                return '<span class="diff-chip"><del>' + orig + '</del><span class="diff-arrow">→</span><ins>' + fixed + '</ins></span>';
            }).join('') + (changes.length > shown.length ? '<span class="diff-more">+' + (changes.length - shown.length) + ' more</span>' : '');
            diffBanner.style.display = 'flex';
        }

        function updateEmptyState() {
            if (!textarea.value || textarea.value.trim().length === 0) {
                if (emptyOverlay) emptyOverlay.classList.remove('hidden');
            } else {
                if (emptyOverlay) emptyOverlay.classList.add('hidden');
            }
        }

        function pushHistory() {
            historyStack.push(textarea.value);
            if (historyStack.length > 50) historyStack.shift();
            redoStack = [];
            updateUndoState();
        }

        function updateUndoState() {
            if (btnUndo) btnUndo.disabled = historyStack.length === 0;
            if (btnRedo) btnRedo.disabled = redoStack.length === 0;
        }

        function undo() {
            if (historyStack.length === 0) return;
            clearTimeout(debounceTimer);
            hideDiffBanner();
            redoStack.push(textarea.value);
            const prev = historyStack.pop();
            textarea.value = prev;
            updateUndoState();
            updateEmptyState();
            updateStats();
            renderHighlights();
            vscode.postMessage({ command: 'checkText', text: prev });
            showToast('Undid change', '↺');
        }

        function redo() {
            if (redoStack.length === 0) return;
            clearTimeout(debounceTimer);
            hideDiffBanner();
            historyStack.push(textarea.value);
            const next = redoStack.pop();
            textarea.value = next;
            updateUndoState();
            updateEmptyState();
            updateStats();
            renderHighlights();
            vscode.postMessage({ command: 'checkText', text: next });
            showToast('Redid change', '↻');
        }

        function showToast(text, icon = '✓') {
            if (toastTimer) clearTimeout(toastTimer);
            toastText.textContent = text;
            toastIcon.textContent = icon;
            toast.classList.add('show');
            toastTimer = setTimeout(() => {
                toast.classList.remove('show');
                toastTimer = null;
            }, 1700);
        }

        function updateStats() {
            const val = textarea.value;
            const words = val.trim() ? val.trim().split(/\\s+/).length : 0;
            const chars = val.length;
            const tokens = Math.ceil(words * 1.33);
            statsPill.textContent = (words > 0 ? '~' + tokens + ' tokens · ' : '') + words + (words === 1 ? ' word' : ' words') + ' · ' + chars + ' chars';
        }

        function escapeHtml(str) {
            if (!str) return '';
            return str
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#039;');
        }

        function syncSizeAndScroll() {
            editorHighlights.scrollTop = textarea.scrollTop;
            editorHighlights.scrollLeft = textarea.scrollLeft;
        }

        textarea.addEventListener('scroll', syncSizeAndScroll);
        window.addEventListener('resize', syncSizeAndScroll);

        function renderHighlights() {
            const text = textarea.value;
            syncSizeAndScroll();

            if (!text) {
                editorHighlights.innerHTML = '';
                return;
            }

            const activeErrors = currentMisspellings.filter(m => !ignoredWords.has(m.word.toLowerCase()));

            if (activeErrors.length === 0) {
                editorHighlights.innerHTML = escapeHtml(text);
                return;
            }

            const sorted = [...activeErrors].sort((a, b) => a.start - b.start);
            let html = '';
            let lastIndex = 0;

            for (let i = 0; i < sorted.length; i++) {
                const m = sorted[i];
                if (m.start < lastIndex || m.start >= text.length) continue;

                const slice = text.slice(m.start, m.end);
                const normSlice = slice.replace(/[\\u2018\\u2019\\u00B4]/g, "'").toLowerCase();
                if (normSlice !== m.word.toLowerCase()) {
                    continue;
                }

                html += escapeHtml(text.slice(lastIndex, m.start));
                html += '<mark class="misspelled" data-start="' + m.start + '" data-end="' + m.end + '" data-word="' + escapeHtml(m.word) + '">' + escapeHtml(slice) + '</mark>';
                lastIndex = m.end;
            }

            html += escapeHtml(text.slice(lastIndex));
            if (text.endsWith('\\n')) {
                html += '\\n';
            }

            editorHighlights.innerHTML = html;
        }

        textarea.addEventListener('input', () => {
            updateEmptyState();
            updateStats();
            renderHighlights();
            clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
                vscode.postMessage({ command: 'checkText', text: textarea.value });
            }, 150);
        });

        function findMisspelling(clientX, clientY, textOffset) {
            const marks = editorHighlights.querySelectorAll('mark.misspelled');
            for (const mark of marks) {
                const rect = mark.getBoundingClientRect();
                if (
                    clientX >= rect.left - 4 && clientX <= rect.right + 4 &&
                    clientY >= rect.top - 4 && clientY <= rect.bottom + 6
                ) {
                    const start = parseInt(mark.getAttribute('data-start'), 10);
                    const end = parseInt(mark.getAttribute('data-end'), 10);
                    const found = currentMisspellings.find(m => m.start === start && m.end === end);
                    if (found && !ignoredWords.has(found.word.toLowerCase())) {
                        return { misspelling: found, rect };
                    }
                }
            }

            if (typeof textOffset === 'number' && textOffset >= 0) {
                for (const m of currentMisspellings) {
                    if (ignoredWords.has(m.word.toLowerCase())) continue;
                    if (textOffset >= m.start && textOffset <= m.end) {
                        const mark = editorHighlights.querySelector('mark[data-start="' + m.start + '"][data-end="' + m.end + '"]');
                        const rect = mark ? mark.getBoundingClientRect() : null;
                        return { misspelling: m, rect };
                    }
                }
            }

            return null;
        }

        function showContextMenu(clickX, clickY, misspelling, rect) {
            activeMisspelling = misspelling;
            menuTypoWord.textContent = misspelling.word;
            menuDictWord.textContent = misspelling.word;

            menuSuggestionsList.innerHTML = '';
            if (misspelling.suggestions && misspelling.suggestions.length > 0) {
                misspelling.suggestions.slice(0, 5).forEach((sugg, idx) => {
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = 'menu-item suggestion-item' + (idx === 0 ? ' active' : '');
                    btn.innerHTML =
                        '<div class="sugg-left">' +
                            '<span class="sugg-idx">' + (idx + 1) + '</span>' +
                            '<span>' + escapeHtml(sugg) + '</span>' +
                        '</div>' +
                        (idx === 0 ? '<span class="sugg-best">Best</span>' : '');
                    btn.onclick = (e) => {
                        e.stopPropagation();
                        applySuggestion(misspelling, sugg);
                    };
                    menuSuggestionsList.appendChild(btn);
                });
            } else {
                const empty = document.createElement('div');
                empty.className = 'no-suggestions-text';
                empty.textContent = 'No suggestions found';
                menuSuggestionsList.appendChild(empty);
            }

            spellerContextMenu.style.display = 'flex';

            const menuWidth = spellerContextMenu.offsetWidth || 240;
            const menuHeight = spellerContextMenu.offsetHeight || 200;

            let posX = clickX;
            let posY = clickY + 6;

            if (rect) {
                posX = rect.left;
                posY = rect.bottom + 5;
                if (posY + menuHeight > window.innerHeight - 10) {
                    posY = rect.top - menuHeight - 5;
                }
            }

            if (posX + menuWidth > window.innerWidth - 10) {
                posX = window.innerWidth - menuWidth - 10;
            }
            if (posX < 10) posX = 10;
            if (posY + menuHeight > window.innerHeight - 10) {
                posY = window.innerHeight - menuHeight - 10;
            }
            if (posY < 10) posY = 10;

            spellerContextMenu.style.left = posX + 'px';
            spellerContextMenu.style.top = posY + 'px';
        }

        function hideContextMenu() {
            spellerContextMenu.style.display = 'none';
            activeMisspelling = null;
        }

        textarea.addEventListener('contextmenu', (e) => {
            const match = findMisspelling(e.clientX, e.clientY);
            if (match) {
                e.preventDefault();
                showContextMenu(e.clientX, e.clientY, match.misspelling, match.rect);
            } else {
                hideContextMenu();
            }
        });

        textarea.addEventListener('click', (e) => {
            hideContextMenu();
            setTimeout(() => {
                if (textarea.selectionStart === textarea.selectionEnd) {
                    const cursorPos = textarea.selectionStart;
                    const match = findMisspelling(e.clientX, e.clientY, cursorPos);
                    if (match) {
                        showContextMenu(e.clientX, e.clientY, match.misspelling, match.rect);
                    }
                }
            }, 40);
        });

        textarea.addEventListener('mousemove', (e) => {
            const match = findMisspelling(e.clientX, e.clientY);
            const marks = editorHighlights.querySelectorAll('mark.misspelled');
            marks.forEach(m => m.classList.remove('active-hover'));
            if (match && match.rect) {
                const activeMark = editorHighlights.querySelector('mark[data-start="' + match.misspelling.start + '"]');
                if (activeMark) activeMark.classList.add('active-hover');
            }
        });

        document.addEventListener('click', (e) => {
            if (!spellerContextMenu.contains(e.target) && e.target !== textarea && e.target !== statusBadge && !statusBadge.contains(e.target)) {
                hideContextMenu();
            }
        });

        function getMenuSuggestionButtons() {
            return Array.from(menuSuggestionsList.querySelectorAll('button.suggestion-item'));
        }

        function setActiveSuggestionIndex(idx) {
            const items = getMenuSuggestionButtons();
            if (items.length === 0) return;
            const wrapped = ((idx % items.length) + items.length) % items.length;
            items.forEach((btn, i) => btn.classList.toggle('active', i === wrapped));
        }

        function jumpToNextTypo() {
            const activeErrors = currentMisspellings
                .filter(m => !ignoredWords.has(m.word.toLowerCase()))
                .sort((a, b) => a.start - b.start);
            if (activeErrors.length === 0) {
                showToast('No typos to jump to', '✓');
                return;
            }
            const cursor = textarea.selectionEnd || 0;
            const next = activeErrors.find(m => m.start >= cursor && !(activeMisspelling && m.start === activeMisspelling.start))
                || activeErrors[0];
            textarea.focus();
            textarea.setSelectionRange(next.start, next.end);
            const mark = editorHighlights.querySelector('mark[data-start="' + next.start + '"][data-end="' + next.end + '"]');
            const rect = mark ? mark.getBoundingClientRect() : null;
            showContextMenu(rect ? rect.left : 24, rect ? rect.bottom : 80, next, rect);
        }

        window.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                hideContextMenu();
                return;
            }
            const menuOpen = spellerContextMenu && spellerContextMenu.style.display !== 'none' && activeMisspelling;
            if (menuOpen) {
                const items = getMenuSuggestionButtons();
                if (e.key === 'ArrowDown' && items.length > 0) {
                    e.preventDefault();
                    const cur = items.findIndex(b => b.classList.contains('active'));
                    setActiveSuggestionIndex(cur + 1);
                    return;
                }
                if (e.key === 'ArrowUp' && items.length > 0) {
                    e.preventDefault();
                    const cur = items.findIndex(b => b.classList.contains('active'));
                    setActiveSuggestionIndex(cur <= 0 ? items.length - 1 : cur - 1);
                    return;
                }
                if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.shiftKey && items.length > 0) {
                    e.preventDefault();
                    const activeBtn = items.find(b => b.classList.contains('active')) || items[0];
                    activeBtn.click();
                    return;
                }
                if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key >= '1' && e.key <= '5') {
                    const idx = parseInt(e.key, 10) - 1;
                    if (items[idx]) {
                        e.preventDefault();
                        items[idx].click();
                        return;
                    }
                }
            }
            if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
                const hasTypos = currentMisspellings.some(m => !ignoredWords.has(m.word.toLowerCase()));
                if (hasTypos && (menuOpen || document.activeElement === textarea)) {
                    e.preventDefault();
                    jumpToNextTypo();
                }
            }
        });

        function applySuggestion(misspelling, replacement) {
            const original = textarea.value;
            // Guard against stale offsets during typing debounce
            const slice = original.slice(misspelling.start, misspelling.end);
            const normSlice = slice.replace(/[\\u2018\\u2019\\u00B4]/g, "'").toLowerCase();
            if (normSlice !== misspelling.word.toLowerCase()) {
                vscode.postMessage({ command: 'checkText', text: original });
                return;
            }

            pushHistory();
            const newText = original.slice(0, misspelling.start) + replacement + original.slice(misspelling.end);
            textarea.value = newText;

            const newCursor = misspelling.start + replacement.length;
            textarea.setSelectionRange(newCursor, newCursor);
            textarea.focus();

            hideContextMenu();
            updateEmptyState();
            updateStats();
            renderHighlights();

            vscode.postMessage({ command: 'checkText', text: newText });
            showToast('Replaced "' + misspelling.word + '" → "' + replacement + '"', '✓');
        }

        menuBtnAddDict.addEventListener('click', () => {
            if (activeMisspelling) {
                const word = activeMisspelling.word;
                ignoredWords.add(word.toLowerCase());
                hideContextMenu();
                vscode.postMessage({ command: 'addWord', word });
                showToast('Added "' + word + '" to dictionary', '+');
            }
        });

        menuBtnIgnore.addEventListener('click', () => {
            if (activeMisspelling) {
                const word = activeMisspelling.word;
                ignoredWords.add(word.toLowerCase());
                hideContextMenu();
                vscode.postMessage({ command: 'ignoreWordSession', word });
                renderHighlights();
                renderResults(currentMisspellings);
                showToast('Ignored "' + word + '" for this session', '✓');
            }
        });

        // Only intercept Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y when our custom fix-history stack has entries;
        // otherwise let native textarea undo/redo work normally when typing manually!
        textarea.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
                if (e.shiftKey) {
                    if (redoStack.length > 0) {
                        e.preventDefault();
                        redo();
                    }
                } else if (historyStack.length > 0) {
                    e.preventDefault();
                    undo();
                }
            } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
                if (redoStack.length > 0) {
                    e.preventDefault();
                    redo();
                }
            } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'Enter') {
                e.preventDefault();
                btnFixAndPaste.click();
            } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                btnCopy.click();
            }
        });

        if (cardAltW) {
            cardAltW.addEventListener('click', () => {
                if (textarea.value.trim().length > 0) {
                    btnFixAndPaste.click();
                } else {
                    showToast('Alt+W fixes & pastes directly in your chat or editor', '⚡');
                }
            });
        }

        if (cardAltQ) {
            cardAltQ.addEventListener('click', () => {
                textarea.focus();
                showToast('Alt+Q opens this interactive studio', '🔍');
            });
        }

        if (statusBadge) {
            statusBadge.addEventListener('click', () => {
                if (statusBadge.classList.contains('status-errors')) {
                    jumpToNextTypo();
                }
            });
        }

        btnFixAndPaste.addEventListener('click', () => {
            const text = textarea.value;
            if (!text || !text.trim()) {
                showToast('Prompt is empty', '⚠️');
                return;
            }
            btnFixAndPaste.disabled = true;
            const btnSpan = document.getElementById('btnFixAndPasteText');
            if (btnSpan) {
                btnSpan.textContent = 'Fixing & Pasting...';
            }
            vscode.postMessage({
                command: 'fixAndPasteToChat',
                text: text,
                ignoredWords: Array.from(ignoredWords)
            });
            showToast('Fixing & pasting clean prompt...', '⚡');
        });

        btnCopy.addEventListener('click', () => {
            if (!textarea.value || !textarea.value.trim()) {
                showToast('Nothing to copy', '⚠️');
                return;
            }
            vscode.postMessage({
                command: 'copyToClipboard',
                text: textarea.value,
                ignoredWords: Array.from(ignoredWords)
            });
            const origSpan = btnCopy.querySelector('span');
            if (origSpan) {
                const prev = origSpan.textContent;
                origSpan.textContent = 'Copied!';
                btnCopy.style.borderColor = 'var(--clean-border)';
                btnCopy.style.color = 'var(--clean-fg)';
                setTimeout(() => {
                    origSpan.textContent = prev;
                    btnCopy.style.borderColor = '';
                    btnCopy.style.color = '';
                }, 1400);
            }
            showToast('Copied clean prompt', '✓');
        });

        btnReplaceEditor.addEventListener('click', () => {
            if (!textarea.value || !textarea.value.trim()) {
                showToast('Nothing to replace', '⚠️');
                return;
            }
            vscode.postMessage({
                command: 'replaceInEditor',
                text: textarea.value,
                ignoredWords: Array.from(ignoredWords)
            });
            showToast('Replaced clean prompt in editor', '✓');
        });

        if (btnAiAutoFix) {
            btnAiAutoFix.addEventListener('click', () => {
                if (!textarea.value || !textarea.value.trim()) {
                    showToast('Enter a prompt to auto-fix', '⚠️');
                    return;
                }
                pushHistory();
                btnAiAutoFix.disabled = true;
                btnAiAutoFix.innerHTML = '<span>Fixing...</span>';
                vscode.postMessage({
                    command: 'applyAiAutoFix',
                    text: textarea.value,
                    ignoredWords: Array.from(ignoredWords)
                });
            });
        }

        if (btnUndo) btnUndo.addEventListener('click', undo);
        if (btnRedo) btnRedo.addEventListener('click', redo);
        if (btnJumpTypo) btnJumpTypo.addEventListener('click', () => jumpToNextTypo());

        if (btnDiffUndo) {
            btnDiffUndo.addEventListener('click', () => {
                hideDiffBanner();
                undo();
            });
        }
        if (btnDiffClose) {
            btnDiffClose.addEventListener('click', hideDiffBanner);
        }

        if (btnEmptyPaste) {
            btnEmptyPaste.addEventListener('click', (e) => {
                e.stopPropagation();
                vscode.postMessage({ command: 'pasteFromClipboard' });
            });
        }

        btnClear.addEventListener('click', () => {
            clearTimeout(debounceTimer);
            if (textarea.value.trim()) {
                pushHistory();
            }
            textarea.value = '';
            currentMisspellings = [];
            ignoredWords.clear();
            hideDiffBanner();
            updateEmptyState();
            updateStats();
            renderHighlights();
            renderResults([]);
            textarea.focus();
            showToast('Cleared editor', '✓');
        });

        window.addEventListener('message', event => {
            const msg = event.data;
            switch (msg.command) {
                case 'loadText':
                    clearTimeout(debounceTimer);
                    textarea.value = msg.text || '';
                    resetActionButtons();
                    const btnText = document.getElementById('btnFixAndPasteText');
                    if (msg.hasEditorTarget) {
                        if (btnText) btnText.textContent = 'Fix & Replace in Editor';
                        btnFixAndPaste.title = 'Fix all typos and replace in editor (Ctrl+Shift+Enter)';
                        btnReplaceEditor.style.display = 'inline-flex';
                    } else {
                        if (btnText) btnText.textContent = 'Fix & Paste';
                        btnFixAndPaste.title = 'Fix all typos and paste (Ctrl+Shift+Enter)';
                        btnReplaceEditor.style.display = 'none';
                    }
                    updateEmptyState();
                    updateStats();
                    renderHighlights();
                    textarea.focus();
                    break;
                case 'aiAutoFixDone':
                    resetActionButtons();
                    if (msg.error) {
                        showToast(msg.error, '⚠️');
                    } else if (Array.isArray(msg.changes) && msg.changes.length > 0) {
                        renderDiffBanner(msg.changes);
                    } else {
                        hideDiffBanner();
                    }
                    break;
                case 'fixAndPasteFailed':
                    resetActionButtons();
                    if (msg.error) {
                        showToast(msg.error, '⚠️');
                    }
                    break;
                case 'spellResults':
                    currentMisspellings = msg.misspellings || [];
                    renderHighlights();
                    renderResults(currentMisspellings);
                    break;
            }
        });

        function renderTypoQuickBar(activeErrors) {
            if (!typoQuickBar) return;
            const fixable = activeErrors.filter(m => m.suggestions && m.suggestions.length > 0 && m.suggestions[0] !== m.word);
            if (fixable.length === 0) {
                typoQuickBar.style.display = 'none';
                typoQuickBar.innerHTML = '';
                return;
            }

            typoQuickBar.innerHTML = '';
            const left = document.createElement('div');
            left.className = 'typo-tray-left';

            const label = document.createElement('span');
            label.className = 'typo-tray-label';
            label.textContent = 'Quick fix';
            left.appendChild(label);

            const shown = fixable.slice(0, 6);
            shown.forEach(m => {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'typo-chip';
                chip.title = 'Replace "' + m.word + '" with "' + m.suggestions[0] + '"';
                chip.innerHTML = '<del>' + escapeHtml(m.word) + '</del><span class="diff-arrow">→</span><ins>' + escapeHtml(m.suggestions[0]) + '</ins>';
                chip.addEventListener('click', () => applySuggestion(m, m.suggestions[0]));
                left.appendChild(chip);
            });

            if (fixable.length > shown.length) {
                const more = document.createElement('span');
                more.className = 'typo-tray-more';
                more.textContent = '+' + (fixable.length - shown.length) + ' more';
                left.appendChild(more);
            }

            const fixAllBtn = document.createElement('button');
            fixAllBtn.type = 'button';
            fixAllBtn.className = 'typo-fix-all-pill';
            fixAllBtn.textContent = 'Fix all (' + fixable.length + ')';
            fixAllBtn.addEventListener('click', () => btnAiAutoFix && btnAiAutoFix.click());

            typoQuickBar.appendChild(left);
            typoQuickBar.appendChild(fixAllBtn);
            typoQuickBar.style.display = 'flex';
        }

        function renderResults(misspellings) {
            const activeErrors = misspellings.filter(m => !ignoredWords.has(m.word.toLowerCase()));
            renderTypoQuickBar(activeErrors);

            if (activeErrors.length === 0) {
                statusBadge.className = 'status-pill status-clean';
                statusBadge.title = 'No typos detected';
                const hasText = textarea.value.trim().length > 0;
                statusText.textContent = hasText ? '100% Clean' : 'Clean';
                return;
            }

            statusBadge.className = 'status-pill status-errors';
            statusBadge.title = 'Click to jump to next typo';
            statusText.textContent = activeErrors.length + (activeErrors.length === 1 ? ' typo' : ' typos');
        }

        updateEmptyState();
        updateStats();
        renderHighlights();
        vscode.postMessage({ command: 'ready' });
    </script>
</body>
</html>`;
    }
}
