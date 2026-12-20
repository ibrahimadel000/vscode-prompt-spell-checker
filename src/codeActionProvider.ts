// ─── Code Action Provider ────────────────────────────────────────────
// Provides Quick Fix actions (lightbulb menu) for misspelled words:
//  - Replace with suggestion
//  - Add word to dictionary

import * as vscode from 'vscode';
import { DIAGNOSTIC_SOURCE } from './diagnosticsProvider';

export class SpellCodeActionProvider implements vscode.CodeActionProvider {
    public static readonly providedCodeActionKinds = [
        vscode.CodeActionKind.QuickFix,
    ];

    private addWordCommand: string;

    constructor(addWordCommand: string = 'spellAssistant.addWord') {
        this.addWordCommand = addWordCommand;
    }

    provideCodeActions(
        document: vscode.TextDocument,
        range: vscode.Range | vscode.Selection,
        context: vscode.CodeActionContext,
        _token: vscode.CancellationToken
    ): vscode.CodeAction[] {
        const actions: vscode.CodeAction[] = [];
        let hasSpellDiagnostic = false;

        for (const diagnostic of context.diagnostics) {
            if (diagnostic.source !== DIAGNOSTIC_SOURCE) {
                continue;
            }
            hasSpellDiagnostic = true;

            const word = document.getText(diagnostic.range);

            // Parse suggestions from the diagnostic code
            let suggestions: string[] = [];
            try {
                if (typeof diagnostic.code === 'string') {
                    suggestions = JSON.parse(diagnostic.code);
                }
            } catch {
                // If parsing fails, no suggestions available
            }

            // Create a Quick Fix for each suggestion
            suggestions.forEach((suggestion, idx) => {
                const label = idx === 0 ? `Replace with "${suggestion}" (Best match)` : `Replace with "${suggestion}"`;
                const fixAction = new vscode.CodeAction(label, vscode.CodeActionKind.QuickFix);
                fixAction.edit = new vscode.WorkspaceEdit();
                fixAction.edit.replace(document.uri, diagnostic.range, suggestion);
                fixAction.diagnostics = [diagnostic];
                fixAction.isPreferred = idx === 0;
                actions.push(fixAction);
            });

            // "Add to dictionary" action
            const addAction = new vscode.CodeAction(
                `Add "${word}" to dictionary`,
                vscode.CodeActionKind.QuickFix
            );
            addAction.command = {
                command: this.addWordCommand,
                title: `Add "${word}" to dictionary`,
                arguments: [word],
            };
            addAction.diagnostics = [diagnostic];
            actions.push(addAction);

            // "Ignore for this session" action
            const ignoreAction = new vscode.CodeAction(
                `Ignore "${word}" for this session`,
                vscode.CodeActionKind.QuickFix
            );
            ignoreAction.command = {
                command: 'spellAssistant.ignoreWordSession',
                title: `Ignore "${word}" for this session`,
                arguments: [word],
            };
            ignoreAction.diagnostics = [diagnostic];
            actions.push(ignoreAction);
        }

        if (hasSpellDiagnostic) {
            // "⚡ Auto-fix all typos in document" action (once)
            const autoFixAll = new vscode.CodeAction(
                '⚡ Auto-fix all typos in document',
                vscode.CodeActionKind.QuickFix
            );
            autoFixAll.command = {
                command: 'spellAssistant.quickFixAll',
                title: 'Quick Fix All Typos in Editor'
            };
            actions.push(autoFixAll);

            // "🔍 Open in AI Prompt Checker" action (once)
            const openChecker = new vscode.CodeAction(
                '🔍 Open in AI Prompt Checker...',
                vscode.CodeActionKind.QuickFix
            );
            openChecker.command = {
                command: 'spellAssistant.openPromptChecker',
                title: 'Open AI Prompt Checker'
            };
            actions.push(openChecker);
        }

        return actions;
    }
}