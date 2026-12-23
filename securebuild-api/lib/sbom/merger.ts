import { summarizeSBOM, type SBOMSummary } from "./summary.ts";

/**
 * SBOM Merger - Merges multiple SPDX SBOM documents into a single combined document
 */

import { createHash } from 'crypto';

export interface ExtractedLicensingInfo {
  licenseId: string;
  extractedText: string;
  name?: string;
  crossRefs?: string[];
  comment?: string;
}

export interface SPDXDocument {
  SPDXID: string;
  name: string;
  dataLicense: string;
  creationInfo: CreationInfo;
  packages: SPDXPackage[];
  relationships: SPDXRelationship[];
  documentNamespace: string;
  spdxVersion: string;
  documentDescribes?: string[];
  externalDocumentRefs?: ExternalDocumentRef[];
  files?: SPDXFile[];
  snippets?: SPDXSnippet[];
  annotations?: SPDXAnnotation[];
  hasExtractedLicensingInfos?: ExtractedLicensingInfo[];
  // reviewInformation is deprecated in SPDX 2.3
}

export interface CreationInfo {
  created: string;
  creators: string[];
  licenseListVersion?: string;
}

export interface SPDXPackage {
  SPDXID: string;
  name: string;
  downloadLocation: string;
  filesAnalyzed: boolean;
  externalRefs?: ExternalRef[];
  licenseConcluded?: string;
  licenseDeclared?: string;
  copyrightText?: string;
  versionInfo?: string;
  supplier?: string;
  originator?: string;
  packageFileName?: string;
  packageVerificationCode?: VerificationCode;
  checksums?: CheckSum[];
  homepage?: string;
  sourceInfo?: string;
  summary?: string;
  description?: string;
  comment?: string;
  attributionTexts?: string[];
}

export interface ExternalRef {
  referenceCategory: string;
  referenceType: string;
  referenceLocator: string;
  comment?: string;
}

export interface VerificationCode {
  packageVerificationCodeValue: string;
  packageVerificationCodeExcludedFiles?: string[];
}

export interface CheckSum {
  algorithm: string;
  checksumValue: string;
}

export interface SPDXRelationship {
  spdxElementId: string;
  relationshipType: string;
  relatedSpdxElement: string;
  comment?: string;
}

export interface ExternalDocumentRef {
  externalDocumentId: string;
  spdxDocument: string;
  checksum: CheckSum;
}

export interface SPDXFile {
  SPDXID: string;
  fileName: string;
  checksums?: CheckSum[];
  licenseConcluded?: string;
  copyrightText?: string;
  comment?: string;
}

export interface SPDXSnippet {
  SPDXID: string;
  snippetFromFile: string;
  ranges?: SPDXSnippetRange[];
  licenseConcluded?: string;
  copyrightText?: string;
  comment?: string;
  name?: string;
  snippetAttributionTexts?: string[];
}

export interface SPDXSnippetRange {
  startPointer: SPDXSnippetPointer;
  endPointer: SPDXSnippetPointer;
}

export interface SPDXSnippetPointer {
  offset?: number;
  lineNumber?: number;
  reference: string;
}

export interface SPDXAnnotation {
  spdxElementId: string;
  annotationType: string;
  annotator: string;
  annotationDate: string;
  annotationComment: string;
}

/**
 * Merges multiple SBOM JSON strings into a single combined SBOM
 */
export function mergeSBOMs(sbomStrings: string[]): string {
  if (sbomStrings.length === 0) {
    throw new Error('No SBOMs provided for merging');
  }

  if (sbomStrings.length === 1) {
    // Validate JSON before returning the original string without reserializing it.
    JSON.parse(sbomStrings[0]);
    return sbomStrings[0];
  }

  const merged = mergeSBOMDocuments(sbomStrings);
  const mergedJSON = JSON.stringify(merged, null, 2);

  console.log(`Successfully merged SBOMs - Total packages: ${merged.packages.length}, Total relationships: ${merged.relationships.length}`);

  return mergedJSON;
}

const mergedVersion = 'SPDX-2.3';
const mergedTool = 'SecureBuild SBOM Merger';

// Decode and parse one input at a time. Keep only the first ID for each
// package and the distinct relationship keys, never the merged SPDX payload.
export function summarizeMergedSBOMs(inputs: readonly (string | ArrayBuffer)[]): SBOMSummary {
  const decoder = new TextDecoder();
  const decode = (input: string | ArrayBuffer) => typeof input === 'string' ? input : decoder.decode(input);
  if (inputs.length === 1) {
    return summarizeSBOM(JSON.parse(decode(inputs[0])));
  }

  const packageIds = new Map<string, string>();
  const relationships = new Set<string>();
  inputs.forEach((input, index) => {
    const doc = parseMergeInput(decode(input), index);
    const prefix = `Doc${index}`;
    // Local IDs only resolve within this document. References to a duplicate
    // package in another document use that package's first merged ID.
    const ids = new Map<string, string>();
    for (const pkg of doc.packages) {
      const key = createPackageKey(pkg);
      const id = prefixedId(prefix, pkg.SPDXID);
      const canonical = packageIds.get(key);
      if (!canonical) packageIds.set(key, id);
      ids.set(id, canonical ?? id);
    }

    for (const rel of doc.relationships) {
      relationships.add(relationshipKey(
        resolveFinalSPDXID(rel.spdxElementId, prefix, ids),
        rel.relationshipType,
        resolveFinalSPDXID(rel.relatedSpdxElement, prefix, ids),
      ));
    }
  });

  return {
    format: mergedVersion.replace(/^SPDX-/, 'SPDX '),
    components: packageIds.size,
    dependencies: relationships.size,
    generatedAt: new Date().toISOString(),
    tool: mergedTool,
  };
}

function prefixedId(prefix: string, id: string): string {
  return `SPDXRef-${prefix}-${id.replace(/^SPDXRef-/, '')}`;
}

function relationshipKey(from: string, type: string, to: string): string {
  return `${from}-${type}-${to}`;
}

export class UnsupportedSBOMFormatError extends Error {}

function isMergeableSPDX(value: unknown): value is SPDXDocument {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const document = value as Partial<SPDXDocument>;
  return typeof document.spdxVersion === 'string' &&
    document.spdxVersion.startsWith('SPDX-') &&
    Array.isArray(document.packages) &&
    Array.isArray(document.relationships);
}

function parseMergeInput(source: string, index: number): SPDXDocument {
  let document: unknown;
  try {
    document = JSON.parse(source);
  } catch (error) {
    console.warn(`Failed to parse SBOM document ${index}:`, error);
    throw new Error(`Failed to parse SBOM document ${index}: ${error}`);
  }
  if (!isMergeableSPDX(document)) {
    throw new UnsupportedSBOMFormatError('Multi-image SBOM merges require SPDX JSON with packages and relationships');
  }
  return document;
}

function mergeSBOMDocuments(sbomStrings: string[]): SPDXDocument {
  return createMergedDocument(sbomStrings.map(parseMergeInput));
}

/**
 * Creates a new merged SPDX document from multiple input documents
 */
function createMergedDocument(docs: SPDXDocument[]): SPDXDocument {
  const now = new Date().toISOString();
  
  const merged: SPDXDocument = {
    SPDXID: 'SPDXRef-DOCUMENT',
    name: 'Combined SBOM',
    dataLicense: 'CC0-1.0',
    creationInfo: {
      created: now,
      creators: [`Tool: ${mergedTool}`],
    },
    spdxVersion: mergedVersion,
    documentNamespace: `https://securebuild.io/merged-sbom/${Date.now()}`,
    packages: [],
    relationships: [],
    documentDescribes: [],
    externalDocumentRefs: [],
    files: [],
    snippets: [],
    annotations: [],
    hasExtractedLicensingInfos: [],
  };

  const packageMap = new Map<string, SPDXPackage>(); // key: packageId, value: package
  const relationshipSet = new Map<string, SPDXRelationship>(); // key: serialized relationship, value: relationship
  const externalDocRefs = new Map<string, ExternalDocumentRef>();
  const allFiles = new Map<string, SPDXFile>();
  const allSnippets = new Map<string, SPDXSnippet>();
  const allAnnotations = new Map<string, SPDXAnnotation>();
  const allExtractedLicensingInfo = new Map<string, ExtractedLicensingInfo>();

  // Merge packages, avoiding duplicates
  docs.forEach((doc, docIndex) => {
    const docPrefix = `Doc${docIndex}`;
    const spdxIdMapping = new Map<string, string>();
    
    // Add external document reference
    if (doc.documentNamespace) {
      // Generate a proper checksum based on the document namespace
      const hash = createHash('sha1').update(doc.documentNamespace).digest('hex');
      
      externalDocRefs.set(doc.documentNamespace, {
        externalDocumentId: `DocumentRef-${docPrefix}`,
        spdxDocument: doc.documentNamespace,
        checksum: {
          algorithm: 'SHA1',
          checksumValue: hash,
        },
      });
    }

    doc.packages.forEach(pkg => {
      // First, create the package with prefixed SPDX ID
      const newPkg = {
        ...pkg,
        SPDXID: prefixedId(docPrefix, pkg.SPDXID),
      };
      
      // Create a unique package identifier based on name, version, and transformed SPDX ID
      const packageKey = createPackageKey(newPkg);
      
      const existingPkg = packageMap.get(packageKey);
      if (existingPkg) {
        // Package already exists, merge external refs and other metadata
        const mergedPkg = mergePackages(existingPkg, newPkg);
        packageMap.set(packageKey, mergedPkg);
        
        // Map the new package's SPDX ID to the existing package's SPDX ID
        spdxIdMapping.set(newPkg.SPDXID, existingPkg.SPDXID);
      } else {
        // New package, add to map
        packageMap.set(packageKey, newPkg);
        // Map the package's SPDX ID to itself (no change)
        spdxIdMapping.set(newPkg.SPDXID, newPkg.SPDXID);
      }
    });

    // Merge relationships with updated SPDX IDs
    doc.relationships.forEach(rel => {
      const newRel: SPDXRelationship = {
        spdxElementId: resolveFinalSPDXID(rel.spdxElementId, docPrefix, spdxIdMapping),
        relationshipType: rel.relationshipType,
        relatedSpdxElement: resolveFinalSPDXID(rel.relatedSpdxElement, docPrefix, spdxIdMapping),
        comment: rel.comment,
      };
      
      const relKey = relationshipKey(newRel.spdxElementId, newRel.relationshipType, newRel.relatedSpdxElement);
      relationshipSet.set(relKey, newRel);
    });

    // Merge other collections
    doc.files?.forEach(file => {
      const newFile = {
        ...file,
        SPDXID: prefixedId(docPrefix, file.SPDXID),
      };
      allFiles.set(newFile.SPDXID, newFile);
    });

    doc.snippets?.forEach(snippet => {
      const newSnippet = {
        ...snippet,
        SPDXID: prefixedId(docPrefix, snippet.SPDXID),
      };
      allSnippets.set(newSnippet.SPDXID, newSnippet);
    });

    doc.annotations?.forEach(annotation => {
      const newAnnotation = {
        ...annotation,
        spdxElementId: updateSPDXID(annotation.spdxElementId, docPrefix),
      };
      allAnnotations.set(`${newAnnotation.spdxElementId}-${newAnnotation.annotationDate}`, newAnnotation);
    });

    // Merge extracted licensing info, deduplicating by licenseId (case-insensitive)
    doc.hasExtractedLicensingInfos?.forEach((licenseInfo: ExtractedLicensingInfo) => {
      // Use lowercase licenseId as key for case-insensitive deduplication
      const normalizedKey = licenseInfo.licenseId.toLowerCase();
      
      // Only add if we haven't seen this license (case-insensitive) before
      if (!allExtractedLicensingInfo.has(normalizedKey)) {
        allExtractedLicensingInfo.set(normalizedKey, licenseInfo);
      }
    });

    // reviewInformation is deprecated in SPDX 2.3
  });

  // Convert maps back to arrays
  merged.packages = Array.from(packageMap.values());
  merged.relationships = Array.from(relationshipSet.values());
  merged.externalDocumentRefs = Array.from(externalDocRefs.values());
  merged.files = Array.from(allFiles.values());
  merged.snippets = Array.from(allSnippets.values());
  merged.annotations = Array.from(allAnnotations.values());
  merged.hasExtractedLicensingInfos = Array.from(allExtractedLicensingInfo.values());

  // Add document describes relationships for the merged packages
  merged.documentDescribes = merged.packages
    .filter(pkg => pkg.SPDXID !== 'SPDXRef-DOCUMENT')
    .map(pkg => pkg.SPDXID);

  return merged;
}

/**
 * Creates a unique key for a package based on its identifying characteristics
 */
function createPackageKey(pkg: SPDXPackage): string {
  // Use name, version, and primary external ref (like package manager info) as key
  let key = `${pkg.name}:${pkg.versionInfo || ''}`;
  
  // Add primary external reference for more specificity
  const primaryRef = pkg.externalRefs?.find(ref => 
    ref.referenceCategory === 'PACKAGE-MANAGER' || ref.referenceCategory === 'PACKAGE_MANAGER'
  );
  
  if (primaryRef) {
    key += `:${primaryRef.referenceType}:${primaryRef.referenceLocator}`;
  }
  
  return key;
}

/**
 * Merges two packages with the same key, combining their metadata
 */
function mergePackages(existing: SPDXPackage, newPkg: SPDXPackage): SPDXPackage {
  const merged = { ...existing };
  
  // Merge external references, avoiding duplicates
  const existingRefKeys = new Set(
    existing.externalRefs?.map(ref => `${ref.referenceCategory}:${ref.referenceType}:${ref.referenceLocator}`) || []
  );
  
  const newRefs = newPkg.externalRefs?.filter(ref => {
    const key = `${ref.referenceCategory}:${ref.referenceType}:${ref.referenceLocator}`;
    return !existingRefKeys.has(key);
  }) || [];
  
  merged.externalRefs = [...(existing.externalRefs || []), ...newRefs];
  
  // Merge checksums
  const existingChecksumKeys = new Set(
    existing.checksums?.map(checksum => `${checksum.algorithm}:${checksum.checksumValue}`) || []
  );
  
  const newChecksums = newPkg.checksums?.filter(checksum => {
    const key = `${checksum.algorithm}:${checksum.checksumValue}`;
    return !existingChecksumKeys.has(key);
  }) || [];
  
  merged.checksums = [...(existing.checksums || []), ...newChecksums];
  
  // Prefer more specific license information
  if (merged.licenseConcluded === 'NOASSERTION' && newPkg.licenseConcluded !== 'NOASSERTION') {
    merged.licenseConcluded = newPkg.licenseConcluded;
  }
  if (merged.licenseDeclared === 'NOASSERTION' && newPkg.licenseDeclared !== 'NOASSERTION') {
    merged.licenseDeclared = newPkg.licenseDeclared;
  }
  
  return merged;
}

/**
 * Resolves the final SPDX ID after applying document prefix and deduplication mapping
 */
function resolveFinalSPDXID(id: string, docPrefix: string, spdxIdMapping: Map<string, string>): string {
  // First apply document prefix transformation
  const prefixed = updateSPDXID(id, docPrefix);
  
  // Then check if this ID has been mapped due to package deduplication
  return spdxIdMapping.get(prefixed) ?? prefixed;
}

/**
 * Updates SPDX IDs with document prefix, handling special cases
 */
function updateSPDXID(id: string, docPrefix: string): string {
  if (id === 'SPDXRef-DOCUMENT') {
    // For relationships, we should reference the main document, not create a DocumentRef-
    // DocumentRef- prefixes are for external document references, not SPDX elements
    return 'SPDXRef-DOCUMENT';
  }
  
  if (id.startsWith('DocumentRef-')) {
    return id; // Already a document reference
  }
  
  return prefixedId(docPrefix, id);
}
