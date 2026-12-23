import { move } from 'piscina';
import { mergeSBOMs, summarizeMergedSBOMs, UnsupportedSBOMFormatError } from './merger.ts';

export interface SBOMTask {
  documents: ArrayBuffer[];
  mode: 'single' | 'merge' | 'summary';
}

export default function processSBOM({ documents, mode }: SBOMTask) {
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
    return move(new TextEncoder().encode(json).buffer);
  } catch (error) {
    // Custom error prototypes do not survive transfer between threads.
    if (error instanceof UnsupportedSBOMFormatError) {
      return { unsupportedFormat: error.message };
    }
    throw error;
  }
}
