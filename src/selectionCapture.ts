// 🧩 Selection Capture via OS Keystroke + Windows UI Automation Focus Restoration 🧩
// Captures selected text from ANY focused control in VS Code / Antigravity (including Codex,
// Antigravity Chat, Copilot Chat, Claude Code, Cline, or any webview iframe) by simulating
// Ctrl+C at the OS level, recording the exact Windows UIA focus rectangle, and restoring
// focus directly into the originating input control before pasting back.

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { execFile, spawn } from 'child_process';

/**
 * Pure helper that surgically replaces the captured original segment inside a full chat input.
 * Used when a cross-origin webview (like Codex in Antigravity) collapses the text selection on blur.
 */
export function replaceCapturedSegment(
    fullText: string,
    originalText: string,
    cleanText: string
): { text: string; matched: boolean } {
    if (!originalText || !originalText.trim()) {
        return { text: fullText, matched: false };
    }
    const fullNorm = fullText.replace(/\r\n/g, '\n');
    const origNorm = originalText.replace(/\r\n/g, '\n');
    const cleanNorm = cleanText.replace(/\r\n/g, '\n');

    // 1. Exact full-input match
    if (fullNorm === origNorm) {
        return { text: cleanNorm, matched: true };
    }
    if (fullNorm.trim() === origNorm.trim()) {
        const lead = fullNorm.match(/^\s*/)?.[0] || '';
        const trail = fullNorm.match(/\s*$/)?.[0] || '';
        return { text: lead + cleanNorm.trim() + trail, matched: true };
    }

    // 2. Single-word selection: prefer whole-word boundary match (last occurrence) so e.g. "ok" never matches inside "book"
    const origTrim = origNorm.trim();
    if (/^[A-Za-z0-9']+$/.test(origTrim)) {
        const escaped = origTrim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const wordRe = new RegExp(`(?<![A-Za-z0-9'])${escaped}(?![A-Za-z0-9'])`, 'g');
        let lastMatch: RegExpExecArray | null = null;
        let m: RegExpExecArray | null;
        while ((m = wordRe.exec(fullNorm)) !== null) {
            lastMatch = m;
        }
        if (lastMatch) {
            const replacement = cleanNorm.trim();
            const idx = lastMatch.index;
            return {
                text: fullNorm.slice(0, idx) + replacement + fullNorm.slice(idx + origTrim.length),
                matched: true
            };
        }
    }

    // 3. Exact substring match (last occurrence, preserving any surrounding whitespace)
    const exactIdx = fullNorm.lastIndexOf(origNorm);
    if (exactIdx !== -1) {
        return {
            text: fullNorm.slice(0, exactIdx) + cleanNorm + fullNorm.slice(exactIdx + origNorm.length),
            matched: true
        };
    }

    // 4. Trimmed substring match (last occurrence)
    const trimIdx = fullNorm.lastIndexOf(origTrim);
    if (trimIdx !== -1) {
        return {
            text: fullNorm.slice(0, trimIdx) + cleanNorm.trim() + fullNorm.slice(trimIdx + origTrim.length),
            matched: true
        };
    }

    return { text: fullText, matched: false };
}

export class SelectionCapture {
    private static _helperPath: string | undefined;

    public static init(extensionPath: string) {
        const candidate = path.join(extensionPath, 'bin', 'copy_selection.exe');
        if (fs.existsSync(candidate)) {
            SelectionCapture._helperPath = candidate;
            console.log('[SelectionCapture] Native copy helper found at:', candidate);
        } else {
            console.warn('[SelectionCapture] Native copy helper not found at:', candidate);
        }
    }

    /**
     * Attempts to capture whatever text is currently highlighted in the active OS window / control,
     * along with whether it came from an explicit user selection ('selection') or auto-line copy ('line'),
     * and the Windows UI Automation focusTarget descriptor of the active input control.
     */
    public static async captureFromOSWithMode(autoSelectLine: boolean = true): Promise<{
        text: string;
        mode: 'selection' | 'line' | 'none';
        focusTarget?: string;
    }> {
        const platform = process.platform;
        if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
            return { text: '', mode: 'none' };
        }
        if (platform === 'win32' && !SelectionCapture._helperPath) {
            return { text: '', mode: 'none' };
        }

        let capturedFocusTarget: string | undefined;

        const runKeystroke = (action: 'copy' | 'copy-line'): Promise<void> => {
            return new Promise<void>((resolve) => {
                if (platform === 'win32') {
                    const args = action === 'copy-line'
                        ? ['--copy-line', '--capture-focus']
                        : ['--capture-focus'];
                    execFile(SelectionCapture._helperPath!, args, (err, stdout) => {
                        if (err) { console.warn('[SelectionCapture] Win helper error:', err); }
                        if (stdout && typeof stdout === 'string') {
                            const match = stdout.match(/FOCUS_TARGET:([^\r\n]+)/);
                            if (match && match[1]) {
                                capturedFocusTarget = match[1].trim();
                            }
                        }
                        resolve();
                    });
                } else if (platform === 'darwin') {
                    const script = action === 'copy-line'
                        ? 'tell application "System Events" to key code 123 using {shift down, command down}\ntell application "System Events" to keystroke "c" using {command down}'
                        : 'tell application "System Events" to keystroke "c" using {command down}';
                    execFile('osascript', ['-e', script], (err) => {
                        if (err) { console.warn('[SelectionCapture] macOS osascript error:', err); }
                        resolve();
                    });
                } else if (platform === 'linux') {
                    const cmd = action === 'copy-line'
                        ? 'xdotool key --clearmodifiers shift+Home ctrl+c'
                        : 'xdotool key --clearmodifiers ctrl+c';
                    const { exec } = require('child_process');
                    exec(cmd, (err: any) => {
                        if (err) { console.warn('[SelectionCapture] Linux xdotool error:', err); }
                        resolve();
                    });
                } else {
                    resolve();
                }
            });
        };

        const runCopyHelper = async (action: 'copy' | 'copy-line'): Promise<string> => {
            const marker = `__SPELL_SEL_MARKER_${Date.now()}_${Math.random().toString(36).slice(2)}__`;
            try {
                await vscode.env.clipboard.writeText(marker);
                await runKeystroke(action);

                const deadline = Date.now() + 450;
                while (Date.now() < deadline) {
                    await new Promise((r) => setTimeout(r, 20));
                    try {
                        const current = await vscode.env.clipboard.readText();
                        if (current && current !== marker) {
                            return current;
                        }
                    } catch {}
                }
            } catch {}
            return '';
        };

        let prevClipboard = '';
        try {
            prevClipboard = (await vscode.env.clipboard.readText()) || '';
        } catch {
            prevClipboard = '';
        }

        try {
            // 1. Try regular Ctrl+C / Cmd+C (if user already highlighted text)
            let text = await runCopyHelper('copy');
            if (text && text.trim()) {
                return { text, mode: 'selection', focusTarget: capturedFocusTarget };
            }

            // 2. If nothing selected and autoSelectLine is true, try selecting line then copy
            if (autoSelectLine) {
                text = await runCopyHelper('copy-line');
                if (text && text.trim()) {
                    return { text, mode: 'line', focusTarget: capturedFocusTarget };
                }
            }

            return { text: '', mode: 'none', focusTarget: capturedFocusTarget };
        } catch (e) {
            console.error('[SelectionCapture] Capture failed:', e);
            return { text: '', mode: 'none' };
        } finally {
            // Always restore the user's previous clipboard so capture never clobbers it
            try {
                await vscode.env.clipboard.writeText(prevClipboard);
            } catch {}
        }
    }

    /**
     * Backward-compatible string wrapper around captureFromOSWithMode.
     */
    public static async captureFromOS(autoSelectLine: boolean = true): Promise<string> {
        const result = await SelectionCapture.captureFromOSWithMode(autoSelectLine);
        return result.text;
    }

    /**
     * Simulates paste at the OS level (Ctrl+V on Windows/Linux, Cmd+V on macOS).
     * On Windows, when `focusTarget` is supplied, restores focus directly into the originating
     * input element (via Windows UI Automation SetFocus with a safe coordinate fallback for
     * cross-origin Electron webview iframes like Codex in Antigravity) before pasting.
     */
    public static async pasteToOS(
        delayMs: number = 30,
        replaceSelection: boolean = false,
        focusTarget?: string,
        captureMode?: 'selection' | 'line' | 'none'
    ): Promise<boolean> {
        const platform = process.platform;
        if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
            return false;
        }

        // On Windows, copy_selection.exe handles --delay natively; avoid sleeping twice.
        if (platform !== 'win32' && delayMs > 0) {
            await new Promise((r) => setTimeout(r, delayMs));
        }

        return new Promise<boolean>((resolve) => {
            if (platform === 'win32') {
                if (!SelectionCapture._helperPath) {
                    resolve(false);
                    return;
                }
                const pasteFlag = replaceSelection
                    ? '--replace-paste'
                    : (captureMode === 'line' ? '--line-paste' : '--paste');
                const args = [pasteFlag];
                if (focusTarget) {
                    args.push('--focus-target', focusTarget);
                }
                if (delayMs > 0) {
                    args.push('--delay', delayMs.toString());
                }
                execFile(SelectionCapture._helperPath!, args, (err) => {
                    if (err) {
                        console.warn('[SelectionCapture] Paste error:', err);
                        resolve(false);
                    } else {
                        resolve(true);
                    }
                });
            } else if (platform === 'darwin') {
                const script = replaceSelection
                    ? 'tell application "System Events" to keystroke "a" using {command down}\ntell application "System Events" to keystroke "v" using {command down}'
                    : 'tell application "System Events" to keystroke "v" using {command down}';
                execFile('osascript', ['-e', script], (err) => {
                    resolve(!err);
                });
            } else if (platform === 'linux') {
                const cmd = replaceSelection
                    ? 'xdotool key --clearmodifiers ctrl+a ctrl+v'
                    : 'xdotool key --clearmodifiers ctrl+v';
                const { exec } = require('child_process');
                exec(cmd, (err: any) => {
                    resolve(!err);
                });
            } else {
                resolve(false);
            }
        });
    }

    /**
     * Pastes clipboard content directly back into the AI Chat box where text was selected from.
     * Combines VS Code workbench pane focus commands with OS-level Windows UI Automation focus
     * restoration so cross-origin webview iframes (Codex, Cline, Claude Code, Copilot, Antigravity)
     * reliably receive focus and paste cleanly without wiping unrelated text.
     */
    private static runWinSmartPaste(
        originalText: string,
        cleanText: string,
        delayMs: number,
        focusTarget?: string,
        captureMode?: 'selection' | 'line' | 'none'
    ): Promise<boolean> {
        return new Promise((resolve) => {
            if (process.platform !== 'win32' || !SelectionCapture._helperPath) {
                resolve(false);
                return;
            }
            const args = ['--smart-paste', '--capture-mode', captureMode || 'selection'];
            if (focusTarget) {
                args.push('--focus-target', focusTarget);
            }
            if (delayMs > 0) {
                args.push('--delay', delayMs.toString());
            }
            try {
                const child = spawn(SelectionCapture._helperPath, args, { windowsHide: true });
                let settled = false;
                const finish = (ok: boolean) => {
                    if (!settled) {
                        settled = true;
                        resolve(ok);
                    }
                };
                child.on('error', (err) => {
                    console.warn('[SelectionCapture] Smart paste spawn error:', err);
                    finish(false);
                });
                child.on('close', (code) => {
                    finish(code === 0);
                });
                const payload = `${Buffer.from(originalText, 'utf8').toString('base64')}\n${Buffer.from(cleanText, 'utf8').toString('base64')}\n`;
                child.stdin?.end(payload, 'utf8');
            } catch (err) {
                console.warn('[SelectionCapture] Smart paste failed:', err);
                resolve(false);
            }
        });
    }

    public static async pasteToChat(
        origin?: string,
        delayMs: number = 30,
        replaceAll: boolean = false,
        focusWaitMs: number = 220,
        previousViewColumn?: vscode.ViewColumn,
        focusTarget?: string,
        captureMode?: 'selection' | 'line' | 'none',
        originalText?: string,
        cleanText?: string
    ): Promise<boolean> {
        const focusEditorGroupByColumn = async (col?: vscode.ViewColumn) => {
            const cmds = [
                'workbench.action.focusFirstEditorGroup',
                'workbench.action.focusSecondEditorGroup',
                'workbench.action.focusThirdEditorGroup',
                'workbench.action.focusFourthEditorGroup',
                'workbench.action.focusFifthEditorGroup',
                'workbench.action.focusSixthEditorGroup',
                'workbench.action.focusSeventhEditorGroup',
                'workbench.action.focusEighthEditorGroup'
            ];
            const idx = typeof col === 'number' && col >= 1 && col <= cmds.length ? col - 1 : -1;
            if (idx >= 0) {
                try {
                    await vscode.commands.executeCommand(cmds[idx]);
                    return;
                } catch {}
            }
            try {
                await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
            } catch {}
        };

        try {
            if (origin === 'codex-primary' || origin === 'codex') {
                // Codex in Primary (Left) Sidebar (default in Antigravity / Cursor / VS Code Activity Bar)
                try {
                    await vscode.commands.executeCommand('workbench.action.focusSideBar');
                } catch {}
                try {
                    await vscode.commands.executeCommand('chatgpt.sidebarView.focus');
                } catch {}
            } else if (origin === 'codex-secondary') {
                // Codex explicitly in Secondary (Right) Sidebar
                try {
                    await vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar');
                } catch {}
                try {
                    await vscode.commands.executeCommand('chatgpt.sidebarSecondaryView.focus');
                } catch {}
            } else if (origin === 'sidebar') {
                // Universal Primary Sidebar focus (Codex, Cline, Roo Code, Continue, Claude Code, Copilot, etc.)
                try {
                    await vscode.commands.executeCommand('workbench.action.focusSideBar');
                } catch {}
            } else if (origin === 'auxiliaryBar') {
                // Universal Secondary Sidebar focus
                try {
                    await vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar');
                } catch {}
            } else if (origin === 'panel') {
                // Universal Bottom Panel focus
                try {
                    await vscode.commands.executeCommand('workbench.action.focusPanel');
                } catch {}
            } else if (origin === 'webview-editor') {
                // Codex / Claude Code / Copilot opened as an Editor Tab Webview
                await focusEditorGroupByColumn(previousViewColumn);
            } else if (origin === 'antigravity') {
                // Antigravity Agent Panel (Right Sidebar)
                let focused = false;
                try {
                    await vscode.commands.executeCommand('antigravity.agentSidePanel.focus');
                    focused = true;
                } catch {}
                if (!focused) {
                    try {
                        await vscode.commands.executeCommand('workbench.action.focusAuxiliaryBar');
                        focused = true;
                    } catch {}
                }
                if (!focused) {
                    try {
                        await vscode.commands.executeCommand('antigravity.toggleChatFocus');
                    } catch {}
                }
            } else if (origin === 'copilot') {
                // VS Code / Copilot Native Chat
                try {
                    await vscode.commands.executeCommand('workbench.action.chat.focusInput');
                } catch {
                    try {
                        await vscode.commands.executeCommand('workbench.action.chat.open');
                    } catch {}
                }
            }
            // If origin is undefined, do NOT force-open any other chat; UIA focusTarget will restore the exact input.
        } catch (e) {
            console.warn('[SelectionCapture] Error focusing chat:', e);
        }

        // Wait for DOM & webview iframe layout transition before restoring OS/UIA input focus
        await new Promise((r) => setTimeout(r, Math.max(0, focusWaitMs)));

        // Single-process atomic smart-paste on Windows for Alt+Q -> Fix & Paste:
        // Restores focus once, checks if selection survived, and if Codex/webview collapsed it,
        // runs Ctrl+A -> Ctrl+C -> surgical replace -> Ctrl+V inside the same process without
        // ever losing focus between steps.
        if (
            process.platform === 'win32' &&
            SelectionCapture._helperPath &&
            !replaceAll &&
            originalText &&
            originalText.trim() &&
            cleanText !== undefined
        ) {
            const ok = await SelectionCapture.runWinSmartPaste(
                originalText,
                cleanText,
                delayMs,
                focusTarget,
                captureMode
            );
            if (ok) {
                return true;
            }
        }

        // Restore exact OS/UIA input focus (crucial for cross-origin webview iframes like Codex) and paste
        return SelectionCapture.pasteToOS(delayMs, replaceAll, focusTarget, captureMode);
    }
}
