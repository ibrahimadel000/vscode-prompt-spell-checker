// 🧩 Core spell-checking engine 🧩
// Ported from spell_assistant/engine.py
// Uses `nspell` with local dictionary-en aff/dic files, code-aware filters,
// and Google-grade Bayesian frequency re-ranking with Peter Norvig's typo model,
// phonetic Metaphone matching, compound word splitting, and bigram collocation context.

import * as fs from 'fs';
import * as path from 'path';
import { Misspelling, ExtensionConfig } from './types';
import { WORD_RE, getSkipSpans, shouldSkipWord, FilterOptions, normalizeApostrophes } from './codeFilters';
import { UserDictionary } from './userDictionary';
import { FREQUENT_WORDS, getWordFrequency } from './frequencyData';
import {
    CONTRACTION_MAP,
    FORCE_CONTRACTION_CHECK,
    COMMON_TYPOS,
    COMMON_BIGRAMS,
    getVowelMutations,
    getTranspositions,
    getRepeatedLetterCompressions,
    metaphone,
    splitCompoundWord,
    matchCase,
    levenshteinDistance,
    damerauLevenshteinDistance,
    BLOCKED_SUGGESTIONS,
    findContextualErrors
} from './typoRules';
import { SymSpellEngine } from './symSpell';

const nspell = require('nspell');

// Common everyday chat & developer words that Hunspell (dictionary-en) rejects in lowercase
// (e.g. dictionary-en only has uppercase "OK", causing lowercase "ok" to be auto-corrected to "of").
const BUILTIN_CHAT_WORDS = new Set<string>([
    'ok', 'okay', 'bro', 'pls', 'plz', 'thx', 'ty', 'btw', 'imo', 'tbh', 'fyi', 'idk', 'nvm', 'asap',
    'lol', 'lmao', 'yep', 'yup', 'nope', 'yeah', 'yea', 'nah', 'hey', 'yo', 'vs', 'etc', 'eg', 'ie',
    'id', 'ids', 'ui', 'ux', 'uiux', 'ai', 'ml', 'db', 'os', 'ip', 'pr', 'prs', 'qa', 'ci', 'cd',
    'js', 'ts', 'py', 'api', 'apis', 'cli', 'ide', 'llm', 'llms', 'sdk', 'url', 'urls', 'app', 'apps',
    'dev', 'prod', 'env', 'repo', 'repos', 'config', 'configs', 'auth',
    'codex', 'cursor', 'antigravity', 'copilot', 'claude', 'chatgpt', 'gemini',
    'vscode', 'vsix', 'ovsx', 'vsce', 'npm', 'npx', 'pnpm', 'yarn', 'tsx', 'jsx',
    'css', 'html', 'json', 'yaml', 'yml', 'sql', 'regex', 'localhost', 'github', 'gitlab',
    'docker', 'k8s', 'powershell', 'bash', 'zsh', 'wsl', 'macos', 'linux', 'windows',
    'electron', 'chromium', 'webview', 'sidebar', 'toolbar', 'statusbar', 'textarea',
    'checkbox', 'dropdown', 'tooltip', 'modal', 'mcp', 'rag', 'oauth', 'jwt', 'cors', 'crud',
    'graphql', 'grpc', 'webhook', 'webhooks', 'websocket', 'websockets', 'monorepo',
    'backend', 'frontend', 'fullstack', 'devops', 'todo', 'todos', 'fixme', 'readme',
    'changelog', 'gitignore', 'tsconfig', 'dockerfile', 'async', 'await', 'const', 'enum', 'enums',
    'param', 'params', 'arg', 'args', 'prop', 'props', 'attr', 'attrs', 'func', 'fn', 'var',
    'stdout', 'stderr', 'stdin', 'eof', 'nan'
]);

type NSpellInstance = {
    correct: (word: string) => boolean;
    suggest: (word: string) => string[];
    add: (word: string) => void;
};

export class SpellEngine {
    private checker: NSpellInstance | null = null;
    private symSpell: SymSpellEngine = new SymSpellEngine(2, 7, 30000);
    private suggestionCache: Map<string, string[]> = new Map();
    private readonly maxCacheSize = 4096;
    private ready: Promise<void>;
    private userDictionary: UserDictionary;
    private extensionPath: string;
    private extraWords: Set<string> = new Set();
    private sessionIgnored: Set<string> = new Set();
    private metaphoneIndex: Map<string, string[]> = new Map();

    constructor(userDictionary: UserDictionary, extensionPath: string, extraKnownWords: string[] = []) {
        this.userDictionary = userDictionary;
        this.extensionPath = extensionPath;
        for (const w of extraKnownWords) {
            this.extraWords.add(w.toLowerCase());
        }
        this.ready = this.initialize();
    }

    private async initialize(): Promise<void> {
        try {
            const candidatePaths = [
                path.join(this.extensionPath, 'node_modules', 'dictionary-en'),
                path.join(__dirname, '..', 'node_modules', 'dictionary-en'),
                path.join(__dirname, 'node_modules', 'dictionary-en')
            ];

            let dictDir = '';
            for (const p of candidatePaths) {
                if (fs.existsSync(path.join(p, 'index.aff'))) {
                    dictDir = p;
                    break;
                }
            }

            if (!dictDir) {
                throw new Error('Could not find dictionary-en directory in candidate paths: ' + candidatePaths.join(', '));
            }

            const aff = await fs.promises.readFile(path.join(dictDir, 'index.aff'), 'utf-8');
            const dic = await fs.promises.readFile(path.join(dictDir, 'index.dic'), 'utf-8');

            this.checker = nspell(aff, dic);

            // Register informal contractions into checker so nspell generates them as suggestion targets
            for (const word of FORCE_CONTRACTION_CHECK) {
                this.checker!.add(word);
            }

            // Register built-in chat & dev words (including lowercase 'ok') so Hunspell never mangles them
            for (const word of BUILTIN_CHAT_WORDS) {
                this.checker!.add(word);
            }
            // Add extra default dev words
            for (const word of this.extraWords) {
                this.checker!.add(word);
            }
            // Add user dictionary words
            for (const word of this.userDictionary.getAllWords()) {
                this.checker!.add(word);
            }

            // Build Metaphone reverse index from frequent words & lowercase (non-proper-noun) dictionary words (length 3-16)
            this.metaphoneIndex.clear();
            const cleanDicWords = dic.split('\n')
                .map(l => l.split('/')[0].trim())
                .filter(w => /^[a-z]{3,16}$/.test(w));

            // First index frequent words
            for (const word of FREQUENT_WORDS) {
                const meta = metaphone(word);
                if (meta) {
                    if (!this.metaphoneIndex.has(meta)) {
                        this.metaphoneIndex.set(meta, []);
                    }
                    if (!this.metaphoneIndex.get(meta)!.includes(word)) {
                        this.metaphoneIndex.get(meta)!.push(word);
                    }
                }
            }

            // Then index full dictionary words (gives instant phonetic lookup for tennis, etc.)
            for (const word of cleanDicWords) {
                const meta = metaphone(word);
                if (meta) {
                    if (!this.metaphoneIndex.has(meta)) {
                        this.metaphoneIndex.set(meta, []);
                    }
                    if (!this.metaphoneIndex.get(meta)!.includes(word)) {
                        this.metaphoneIndex.get(meta)!.push(word);
                    }
                }
            }

            // Load real 80k Google Web Trillion English frequency dictionary for SymSpell
            const symLoaded = await this.symSpell.loadFromExtensionPath(this.extensionPath);
            console.log(
                '[Spell Assistant] Dictionary loaded from: ' + dictDir +
                (symLoaded ? ' | SymSpell 80k corpus ready' : ' | SymSpell corpus missing (using local fallback)')
            );
        } catch (error) {
            console.error('[Spell Assistant] Failed to load dictionary:', error);
        }
    }

    async waitReady(): Promise<void> {
        await this.ready;
    }

    isReady(): boolean {
        return this.checker !== null;
    }

    addWordToChecker(word: string): void {
        const lower = word.toLowerCase().trim();
        if (!lower) return;
        if (this.checker) {
            this.checker.add(lower);
            this.suggestionCache.clear();
        }
    }

    updateExtraWords(words: string[]): void {
        const nextSet = new Set<string>();
        for (const w of words) {
            const lower = w.toLowerCase().trim();
            if (lower) {
                nextSet.add(lower);
            }
        }
        // Remove words that are no longer in extraWords (unless in userDictionary)
        if (this.checker && typeof (this.checker as any).remove === 'function') {
            for (const oldWord of this.extraWords) {
                if (!nextSet.has(oldWord) && !this.userDictionary.hasWord(oldWord)) {
                    (this.checker as any).remove(oldWord);
                }
            }
        }
        this.extraWords = nextSet;
        if (this.checker) {
            for (const w of this.extraWords) {
                this.checker.add(w);
            }
        }
        this.suggestionCache.clear();
    }

    removeWordFromChecker(word: string): void {
        const lower = word.toLowerCase().trim();
        if (!lower) return;
        this.sessionIgnored.delete(lower);
        if (this.checker && typeof (this.checker as any).remove === 'function') {
            (this.checker as any).remove(lower);
        }
        this.suggestionCache.clear();
    }

    ignoreWordForSession(word: string): void {
        const lower = word.toLowerCase().trim();
        if (!lower) return;
        this.sessionIgnored.add(lower);
    }

    isIgnoredForSession(word: string): boolean {
        return this.sessionIgnored.has(word.toLowerCase().trim());
    }

    /**
     * Real corpus frequency score (0..100000) backed by 80k English Google Web Trillion data,
     * falling back to local priority table for contractions/dev terms.
     */
    private getFrequencyScore(word: string): number {
        const lower = word.toLowerCase();
        if (this.symSpell.isLoaded()) {
            const corpusScore = this.symSpell.getScore(lower);
            if (corpusScore > 0) {
                return corpusScore;
            }
        }
        return getWordFrequency(lower);
    }

    findMisspellings(text: string, config: ExtensionConfig): Misspelling[] {
        if (!this.checker) {
            console.warn('[Spell Assistant] findMisspellings called but checker is not ready!');
            return [];
        }

        const filterOptions: FilterOptions = {
            ignoreCamelCase: config.ignoreCamelCase,
            ignoreCodeBlocks: config.ignoreCodeBlocks,
            ignoreUrls: config.ignoreUrls,
            ignoreFilePaths: config.ignoreFilePaths,
            ignoreAllCaps: config.ignoreAllCaps,
        };

        const skipSpans = getSkipSpans(text, filterOptions);
        const misspellings: Misspelling[] = [];
        const contextualSpans = new Set<string>();

        // 1. Google-grade contextual collocation & malapropism detection (e.g. "plea tanned" -> "play tennis")
        const contextualErrors = findContextualErrors(text);
        for (const ce of contextualErrors) {
            if (shouldSkipWord(text, ce.word, ce.start, ce.end, skipSpans, filterOptions)) {
                continue;
            }
            contextualSpans.add(`${ce.start}:${ce.end}`);
            const [contextBefore, contextAfter] = this.getContext(text, ce.start, ce.end);
            misspellings.push({
                word: ce.word,
                start: ce.start,
                end: ce.end,
                suggestions: ce.suggestions,
                contextBefore,
                contextAfter,
            });
        }

        WORD_RE.lastIndex = 0;
        let match: RegExpExecArray | null;

        while ((match = WORD_RE.exec(text)) !== null) {
            const rawWord = match[0];
            const word = normalizeApostrophes(rawWord);
            const start = match.index;
            const end = start + rawWord.length;
            const normalized = word.replace(/'/g, '').toLowerCase();

            // Skip if this span was already identified and flagged by contextual check
            if (contextualSpans.has(`${start}:${end}`)) {
                continue;
            }
            if (shouldSkipWord(text, word, start, end, skipSpans, filterOptions)) {
                continue;
            }
            if (this.userDictionary.hasWord(normalized) || this.userDictionary.hasWord(word.toLowerCase())) {
                continue;
            }
            if (BUILTIN_CHAT_WORDS.has(normalized) || BUILTIN_CHAT_WORDS.has(word.toLowerCase())) {
                continue;
            }
            if (this.extraWords.has(normalized) || this.extraWords.has(word.toLowerCase())) {
                continue;
            }
            if (this.sessionIgnored.has(normalized) || this.sessionIgnored.has(word.toLowerCase())) {
                continue;
            }

            // Valid English words with apostrophes (e.g. "can't", "don't", "won't", "isn't", "they're")
            // must NEVER be falsely flagged as typos.
            if (word.includes("'") && this.checker.correct(word)) {
                continue;
            }

            // A missing apostrophe contraction is when word has no apostrophe but is in FORCE_CONTRACTION_CHECK
            const isMissingApostrophe = !word.includes("'") && FORCE_CONTRACTION_CHECK.has(normalized);
            const isKnownTypo = !word.includes("'") && !this.userDictionary.hasWord(normalized) && COMMON_TYPOS.hasOwnProperty(normalized);
            const isCorrect = this.checker.correct(word);

            if (!isCorrect || isMissingApostrophe || isKnownTypo) {
                const [contextBefore, contextAfter] = this.getContext(text, start, end);
                const prevWord = contextBefore.split(/\s+/).pop()?.replace(/[^a-zA-Z']/g, '').toLowerCase() || '';
                const nextWord = contextAfter.split(/\s+/).shift()?.replace(/[^a-zA-Z']/g, '').toLowerCase() || '';

                const suggestions = this.getSuggestions(
                    word,
                    normalized,
                    isMissingApostrophe,
                    config.maxSuggestions,
                    prevWord,
                    nextWord
                );

                misspellings.push({
                    word,
                    start,
                    end,
                    suggestions,
                    contextBefore,
                    contextAfter,
                });
            }
        }

        misspellings.sort((a, b) => a.start - b.start);
        return misspellings;
    }

    /**
     * Google-grade suggestion generation and frequency re-ranking:
     * 1. Exact typo mapping (dant -> don't, pley -> play, tannes -> tennis).
     * 2. Compound word splitting (infront -> in front, alot -> a lot).
     * 3. Phonetic Metaphone retrieval from full English dictionary.
     * 4. Vowel mutations & letter transpositions.
     * 5. Hunspell engine suggestions.
     * 6. Bigram collocation context scoring (play tennis, don't play, i don't).
     * 7. Strict quality: strips unpunctuated contraction duplicates.
     */
    private getSuggestions(
        word: string,
        normalized: string,
        isMissingApostrophe: boolean,
        maxSuggestions: number,
        prevWord: string = '',
        nextWord: string = ''
    ): string[] {
        if (!this.checker) { return []; }

        // Fast LRU cache lookup (repeated typos return in ~0.01ms)
        const cacheKey = `${word}|${normalized}|${isMissingApostrophe ? 1 : 0}|${maxSuggestions}|${prevWord}|${nextWord}`;
        const cached = this.suggestionCache.get(cacheKey);
        if (cached) {
            return cached;
        }

        const rawCandidates = new Set<string>();
        const repeatedCandidateSet = new Set<string>();
        const vowelCandidateSet = new Set<string>();
        const transpositionCandidateSet = new Set<string>();
        const phoneticCandidateSet = new Set<string>();

        // 0. Repeated letter squashing (e.g. 'sooooo' -> 'so', 'pleeease' -> 'please', 'cooool' -> 'cool')
        const squashedList = getRepeatedLetterCompressions(normalized);
        for (const sq of squashedList) {
            if (this.checker.correct(sq) || CONTRACTION_MAP[sq] || COMMON_TYPOS[sq]) {
                const target = CONTRACTION_MAP[sq] || sq;
                rawCandidates.add(target);
                repeatedCandidateSet.add(target.toLowerCase());
            }
        }

        // 1. Exact typo dictionary match
        if (COMMON_TYPOS[normalized]) {
            for (const c of COMMON_TYPOS[normalized]) {
                rawCandidates.add(c);
            }
        }

        // 2. Contraction match
        if (CONTRACTION_MAP[normalized]) {
            rawCandidates.add(CONTRACTION_MAP[normalized]);
        }

        // 3. Glued compound words — only when BOTH halves are common English words
        const compoundSplit = splitCompoundWord(
            normalized,
            (w) => this.checker!.correct(w),
            (w) => this.symSpell.isLoaded() ? this.symSpell.getScore(w) >= 55000 : getWordFrequency(w) >= 2500
        );
        if (compoundSplit) {
            rawCandidates.add(compoundSplit);
        }

        // 4. Universal SymSpell O(1) edit-distance-1 & edit-distance-2 lookup over 80k real corpus
        let symCount = 0;
        if (this.symSpell.isLoaded()) {
            const symMatches = this.symSpell.lookup(normalized, 25, 2);
            symCount = symMatches.length;
            for (const m of symMatches) {
                rawCandidates.add(m.term);
                if (CONTRACTION_MAP[m.term]) {
                    rawCandidates.add(CONTRACTION_MAP[m.term]);
                }
            }
        }

        // 5. Phonetic Metaphone matching (filtered by edit distance so unrelated words don't leak in)
        const wordMeta = metaphone(normalized);
        const maxPhoneticDist = normalized.length >= 7 ? 3 : 2;
        if (wordMeta && this.metaphoneIndex.has(wordMeta)) {
            for (const match of this.metaphoneIndex.get(wordMeta)!) {
                if (Math.abs(match.length - normalized.length) <= 2) {
                    const d = damerauLevenshteinDistance(normalized, match);
                    if (d <= maxPhoneticDist) {
                        rawCandidates.add(match);
                        phoneticCandidateSet.add(match.toLowerCase());
                    }
                }
            }
        }

        // 6. Vowel mutations (e.g. 'dant' -> 'dont' -> "don't", 'pley' -> 'play')
        const vowelMutations = getVowelMutations(normalized);
        for (const vm of vowelMutations) {
            if (this.checker.correct(vm) || CONTRACTION_MAP[vm]) {
                rawCandidates.add(vm);
                vowelCandidateSet.add(vm.toLowerCase());
                if (CONTRACTION_MAP[vm]) {
                    rawCandidates.add(CONTRACTION_MAP[vm]);
                    vowelCandidateSet.add(CONTRACTION_MAP[vm].toLowerCase());
                }
            }
        }

        // 7. Letter transpositions (e.g. 'teh' -> 'the')
        const transpositions = getTranspositions(normalized);
        for (const tr of transpositions) {
            if (this.checker.correct(tr) || CONTRACTION_MAP[tr]) {
                rawCandidates.add(tr);
                transpositionCandidateSet.add(tr.toLowerCase());
                if (CONTRACTION_MAP[tr]) {
                    rawCandidates.add(CONTRACTION_MAP[tr]);
                    transpositionCandidateSet.add(CONTRACTION_MAP[tr].toLowerCase());
                }
            }
        }

        // 8. Hunspell fallback ONLY when SymSpell is unavailable or found very few candidates
        if (!this.symSpell.isLoaded() || symCount < 5 || word.includes("'")) {
            const hunspellSuggestions = this.checker.suggest(word);
            for (const hs of hunspellSuggestions) {
                rawCandidates.add(hs);
                const lowerHs = hs.toLowerCase();
                if (CONTRACTION_MAP[lowerHs]) {
                    rawCandidates.add(CONTRACTION_MAP[lowerHs]);
                }
            }
        }

        // 8. Quality normalization: Convert any unpunctuated contraction (e.g. 'dont' -> "don't")
        // and eliminate unpunctuated informal forms from final suggestions
        const candidates = new Set<string>();
        for (const c of rawCandidates) {
            const lowerC = c.toLowerCase();
            if (CONTRACTION_MAP[lowerC] && !lowerC.includes("'")) {
                candidates.add(CONTRACTION_MAP[lowerC]);
            } else {
                candidates.add(c);
            }
        }

        // 9. Edit-Distance-First Bayesian Frequency & Context Scoring
        const scoredCandidates: { candidate: string; score: number }[] = [];
        const cleanNormalized = normalized.replace(/'/g, '');
        const commonTypoList = COMMON_TYPOS[normalized]?.map(w => w.toLowerCase()) || [];

        // Check if we have any strong distance-1 single-word match (so compound splits don't override real words)
        let hasStrongEdit1Word = false;
        for (const candidate of candidates) {
            const normCand = candidate.toLowerCase();
            if (normCand.includes(' ') || BLOCKED_SUGGESTIONS.has(normCand)) continue;
            const cleanCand = normCand.replace(/'/g, '');
            if (damerauLevenshteinDistance(cleanNormalized, cleanCand) === 1 && this.getFrequencyScore(normCand) >= 2000) {
                hasStrongEdit1Word = true;
                break;
            }
        }

        for (const candidate of candidates) {
            const normCand = candidate.toLowerCase();
            if (BLOCKED_SUGGESTIONS.has(normCand)) {
                continue;
            }

            const cleanCand = normCand.replace(/['\s]/g, '');
            const dist = damerauLevenshteinDistance(cleanNormalized, cleanCand);
            const freq = this.getFrequencyScore(normCand);

            // Base score: real 80k Google Web Trillion log-frequency (0..100000)
            let score = freq;

            // Primary tier: edit distance dominates over frequency/heuristics
            // (transpositions count as distance 1 via Damerau-Levenshtein).
            // Skip distance penalty for repeated-letter compressions (e.g. 'sooooo' -> 'so').
            if (repeatedCandidateSet.has(normCand)) {
                score += 650000;
            } else if (dist === 0) {
                score += 220000;
            } else if (dist === 1) {
                score += 200000;
            } else if (dist === 2) {
                score += 80000;
            } else {
                score -= (dist - 2) * 60000;
            }

            // Slight tie-breaker when first letter matches (users rarely mistype the first character)
            if (cleanNormalized[0] && cleanCand[0] === cleanNormalized[0]) {
                score += 12000;
            }

            // Slight tie-breaker when last letter matches (helps 'wrold'->'world', 'anoter'->'another')
            if (cleanNormalized.length > 2 && cleanCand[cleanCand.length - 1] === cleanNormalized[cleanNormalized.length - 1]) {
                score += 5000;
            }

            // Exact typo map bonus
            if (commonTypoList.includes(normCand)) {
                score += 600000;
            }

            // Contraction map bonus
            if (CONTRACTION_MAP[normalized]?.toLowerCase() === normCand) {
                score += 700000;
            }

            // Compound word split bonus: only compete strongly if NO strong distance-1 single word exists
            if (compoundSplit && compoundSplit.toLowerCase() === normCand) {
                if (hasStrongEdit1Word) {
                    score -= 120000;
                } else {
                    const parts = normCand.split(' ');
                    const avgFreq = parts.reduce((acc, p) => acc + this.getFrequencyScore(p), 0) / parts.length;
                    score += Math.min(80000, Math.round(avgFreq * 0.6));
                }
            }

            // Phonetic match bonus (gentle tie-breaker, never overrides a much more common word)
            if (phoneticCandidateSet.has(normCand)) {
                score += 8000;
            }

            // Vowel mutation bonus (gentle tie-breaker)
            if (vowelCandidateSet.has(normCand)) {
                score += 5000;
            }

            // Transposition bonus (gentle tie-breaker — already rewarded as dist=1)
            if (transpositionCandidateSet.has(normCand)) {
                score += 5000;
            }

            // Missing apostrophe priority
            if (isMissingApostrophe && candidate.includes("'")) {
                score += 200000;
            }

            // Bigram collocation context bonus
            if (prevWord) {
                const b1 = `${prevWord} ${normCand}`;
                if (COMMON_BIGRAMS.has(b1)) {
                    score += 350000;
                }
                if (COMMON_TYPOS[prevWord]) {
                    for (const pt of COMMON_TYPOS[prevWord]) {
                        const b2 = `${pt.toLowerCase()} ${normCand}`;
                        if (COMMON_BIGRAMS.has(b2)) {
                            score += 350000;
                        }
                    }
                }
                if (CONTRACTION_MAP[prevWord]) {
                    const b3 = `${CONTRACTION_MAP[prevWord].toLowerCase()} ${normCand}`;
                    if (COMMON_BIGRAMS.has(b3)) {
                        score += 350000;
                    }
                }
            }
            if (nextWord) {
                const bNext = `${normCand} ${nextWord}`;
                if (COMMON_BIGRAMS.has(bNext)) {
                    score += 350000;
                }
            }

            scoredCandidates.push({
                candidate: matchCase(word, candidate),
                score
            });
        }

        // Sort descending by score
        scoredCandidates.sort((a, b) => b.score - a.score);

        // Deduplicate while preserving order
        const finalSuggestions: string[] = [];
        const seen = new Set<string>();

        for (const item of scoredCandidates) {
            const lower = item.candidate.toLowerCase();
            if (!seen.has(lower)) {
                seen.add(lower);
                finalSuggestions.push(item.candidate);
                if (finalSuggestions.length >= maxSuggestions) {
                    break;
                }
            }
        }

        if (this.suggestionCache.size >= this.maxCacheSize) {
            const oldestKey = this.suggestionCache.keys().next().value;
            if (oldestKey !== undefined) {
                this.suggestionCache.delete(oldestKey);
            }
        }
        this.suggestionCache.set(cacheKey, finalSuggestions);
        return finalSuggestions;
    }

    private getContext(text: string, start: number, end: number, radius: number = 70): [string, string] {
        const before = text.slice(Math.max(0, start - radius), start).replace(/\s+/g, ' ').trim();
        const after = text.slice(end, Math.min(text.length, end + radius)).replace(/\s+/g, ' ').trim();
        return [before, after];
    }
}