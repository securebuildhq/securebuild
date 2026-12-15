export interface SBOMSummary {
  format: string;
  components: number;
  dependencies: number;
  generatedAt?: string;
  /** Display text with the first SPDX tool or the joined CycloneDX tool names. */
  tool?: string;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function count(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function cycloneDXTool(tools: unknown): string | undefined {
  const entries = Array.isArray(tools) ? tools : record(tools).components;
  return Array.isArray(entries)
    ? entries.map(entry => string(record(entry).name)).filter(Boolean).join(", ") || undefined
    : undefined;
}

export function summarizeSBOM(value: unknown): SBOMSummary {
  const document = record(value);
  const spdxVersion = string(document.spdxVersion);
  if (spdxVersion || document.SPDXID) {
    const creation = record(document.creationInfo);
    const creators = Array.isArray(creation.creators) ? creation.creators : [];
    const tool = creators.find((creator): creator is string => (
      typeof creator === "string" && creator.startsWith("Tool:")
    ));
    return {
      format: spdxVersion ? spdxVersion.replace(/^SPDX-?/, "SPDX ") : "SPDX",
      components: count(document.packages),
      dependencies: count(document.relationships),
      generatedAt: string(creation.created),
      tool: tool?.replace(/^Tool:\s*/, ""),
    };
  }

  if (document.bomFormat === "CycloneDX") {
    const version = string(document.specVersion);
    const metadata = record(document.metadata);
    return {
      format: version ? `CycloneDX ${version}` : "CycloneDX",
      components: count(document.components),
      dependencies: count(document.dependencies),
      generatedAt: string(metadata.timestamp),
      tool: cycloneDXTool(metadata.tools),
    };
  }

  return {
    format: "Unknown",
    components: count(document.components) || count(document.packages),
    dependencies: count(document.dependencies) || count(document.relationships) || count(document.files),
  };
}
