// 🧩 SymSpell (Symmetric Delete) Engine with 80k English Frequency Corpus 🧩
// Universal O(1) edit-distance-1 & edit-distance-2 candidate generator and
// real-world corpus frequency scorer (Wolf Garbe's SymSpell algorithm).

import * as fs from 'fs';
import * as path from 'path';
import { damerauLevenshteinDistance } from './typoRules';

export interface SymSpellSuggestion {
    term: string;
    distance: number;
    count: number;
}

export class SymSpellEngine {
    private readonly maxEditDistance: number;
    private readonly prefixLength: number;
    private readonly maxIndexWords: number;
    private wordCounts: Map<string, number> = new Map();
    private wordScores: Map<string, number> = new Map();
    private deletes: Map<string, string[]> = new Map();
    private maxLogCount: number = 1;
    private loaded: boolean = false;

    constructor(maxEditDistance: number = 2, prefixLength: number = 7, maxIndexWords: number = 30000) {
        this.maxEditDistance = maxEditDistance;
        this.prefixLength = prefixLength;
        this.maxIndexWords = maxIndexWords;
    }

    public isLoaded(): boolean {
        return this.loaded;
    }

    /**
     * Loads an en-80k frequency dictionary file (format: "word count" per line, sorted desc by count).
     */
    public async loadFromExtensionPath(extensionPath: string): Promise<boolean> {
        const candidates = [
            path.join(extensionPath, 'assets', 'en-80k.txt'),
            path.join(__dirname, '..', 'assets', 'en-80k.txt'),
            path.join(__dirname, 'assets', 'en-80k.txt')
        ];

        let dictPath = '';
        for (const p of candidates) {
            if (fs.existsSync(p)) {
                dictPath = p;
                break;
            }
        }
        if (!dictPath) {
            return false;
        }

        const content = await fs.promises.readFile(dictPath, 'utf-8');
        const lines = content.split(/\r?\n/);

        this.wordCounts.clear();
        this.wordScores.clear();
        this.deletes.clear();

        let indexedCount = 0;
        let maxCount = 1;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!line) continue;
            const spaceIdx = line.indexOf(' ');
            if (spaceIdx <= 0) continue;

            const word = line.slice(0, spaceIdx).trim().toLowerCase();
            const count = Number(line.slice(spaceIdx + 1).trim());
            if (!word || !Number.isFinite(count) || count <= 0) continue;
            if (!/^[a-z]+$/.test(word)) continue;

            if (count > maxCount) {
                maxCount = count;
            }
            this.wordCounts.set(word, count);

            // Only build symmetric delete index for the top N real words (fast startup, tiny RAM)
            if (indexedCount < this.maxIndexWords && word.length >= 2) {
                this.indexWordDeletes(word);
                indexedCount++;
            }
        }

        this.maxLogCount = Math.log10(maxCount + 1);
        for (const [word, count] of this.wordCounts.entries()) {
            // Smooth log10 score mapped to 0..100000
            const score = Math.round((Math.log10(count + 1) / this.maxLogCount) * 100000);
            this.wordScores.set(word, score);
        }

        this.loaded = this.wordCounts.size > 0;
        return this.loaded;
    }

    /**
     * Returns true if the word exists in the 80k real English frequency corpus.
     */
    public hasWord(word: string): boolean {
        return this.wordCounts.has(word.toLowerCase());
    }

    /**
     * Returns raw corpus frequency count (0 if unknown).
     */
    public getCount(word: string): number {
        return this.wordCounts.get(word.toLowerCase()) || 0;
    }

    /**
     * Returns normalized log-frequency score in [0, 100000] (or 0 if unknown).
     */
    public getScore(word: string): number {
        return this.wordScores.get(word.toLowerCase()) || 0;
    }

    /**
     * Looks up spelling suggestions up to maxEditDistance (default 2) using Symmetric Delete hashing.
     * Results are sorted by (editDistance ASC, corpusFrequency DESC).
     */
    public lookup(input: string, maxResults: number = 10, maxDist: number = this.maxEditDistance): SymSpellSuggestion[] {
        if (!this.loaded) return [];
        const term = input.toLowerCase();
        if (!term || term.length < 2) return [];

        const distLimit = Math.min(maxDist, this.maxEditDistance);
        const candidates = new Set<string>();
        const results = new Map<string, SymSpellSuggestion>();

        // Exact check
        if (this.wordCounts.has(term)) {
            results.set(term, { term, distance: 0, count: this.wordCounts.get(term)! });
        }

        const keyPrefix = term.length > this.prefixLength ? term.slice(0, this.prefixLength) : term;
        const queue: Array<{ str: string; dist: number }> = [{ str: keyPrefix, dist: 0 }];
        const visited = new Set<string>([keyPrefix]);

        let qIdx = 0;
        while (qIdx < queue.length) {
            const current = queue[qIdx++];

            const postings = this.deletes.get(current.str);
            if (postings) {
                for (let i = 0; i < postings.length; i++) {
                    const suggestion = postings[i];
                    if (suggestion === term || candidates.has(suggestion)) continue;
                    if (Math.abs(suggestion.length - term.length) > distLimit) continue;

                    candidates.add(suggestion);
                    const d = damerauLevenshteinDistance(term, suggestion);
                    if (d <= distLimit) {
                        results.set(suggestion, {
                            term: suggestion,
                            distance: d,
                            count: this.wordCounts.get(suggestion) || 0
                        });
                    }
                }
            }

            if (current.dist < distLimit && current.str.length > 1) {
                const nextDist = current.dist + 1;
                for (let i = 0; i < current.str.length; i++) {
                    const del = current.str.slice(0, i) + current.str.slice(i + 1);
                    if (!visited.has(del)) {
                        visited.add(del);
                        queue.push({ str: del, dist: nextDist });
                    }
                }
            }
        }

        const sorted = Array.from(results.values());
        sorted.sort((a, b) => {
            if (a.distance !== b.distance) return a.distance - b.distance;
            return b.count - a.count;
        });

        return sorted.slice(0, maxResults);
    }

    private indexWordDeletes(word: string): void {
        const key = word.length > this.prefixLength ? word.slice(0, this.prefixLength) : word;
        const deleteSet = new Set<string>();
        deleteSet.add(key);

        const queue: Array<{ str: string; dist: number }> = [{ str: key, dist: 0 }];
        let qIdx = 0;
        while (qIdx < queue.length) {
            const current = queue[qIdx++];
            if (current.dist >= this.maxEditDistance || current.str.length <= 1) continue;

            const nextDist = current.dist + 1;
            for (let i = 0; i < current.str.length; i++) {
                const del = current.str.slice(0, i) + current.str.slice(i + 1);
                if (!deleteSet.has(del)) {
                    deleteSet.add(del);
                    queue.push({ str: del, dist: nextDist });
                }
            }
        }

        for (const delKey of deleteSet) {
            let list = this.deletes.get(delKey);
            if (!list) {
                list = [];
                this.deletes.set(delKey, list);
            }
            list.push(word);
        }
    }
}
