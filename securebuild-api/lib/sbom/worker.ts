import { performance } from 'node:perf_hooks';
import { move, transferableSymbol, valueSymbol } from 'piscina';
import { mergeSBOMs, summarizeMergedSBOMs, UnsupportedSBOMFormatError } from './merger.ts';

export interface SBOMTask {
  documents: ArrayBuffer[];
  mode: 'single' | 'merge' | 'summary';
}

export type SBOMResult =
  | { body: ArrayBuffer; startedAt: number; runMs: number }
  | { unsupportedFormat: string };

export default function processSBOM({ documents, mode }: SBOMTask) {
  const startedAt = performance.now();
  const decoder = new TextDecoder();
  const inputs = documents.map(buffer => decoder.decode(buffer));

  try {
    let json: string;
    switch (mode) {
      case 'single':
        // Preserve the single-image route's compact JSON response. A batch
        // with one available document still returns the original text.
        json = JSON.stringify(JSON.parse(inputs[0]));
        break;
      case 'merge':
        json = mergeSBOMs(inputs);
        break;
      case 'summary':
        json = JSON.stringify(summarizeMergedSBOMs(inputs));
        break;
    }
    const body = new TextEncoder().encode(json).buffer;
    return move({
      [valueSymbol]: { body, startedAt, runMs: performance.now() - startedAt } satisfies SBOMResult,
      [transferableSymbol]: [body],
    });
  } catch (error) {
    // Custom error prototypes do not survive transfer between threads.
    if (error instanceof UnsupportedSBOMFormatError) {
      return { unsupportedFormat: error.message };
    }
    throw error;
  }
}
