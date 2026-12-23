interface Params {
  isLoaded: boolean;
  DBUri: string;
  authMethod?: string;
  DB_URI: string;
  R2_ACCESS_KEY: string;
  R2_SECRET_KEY: string;
  R2_ENDPOINT: string;
  R2_IMAGE_SCANS_BUCKET_NAME: string;
  R2_USE_DYNAMIC_FOLDER: string;
}

const params: Params = {
  isLoaded: false,
  DBUri: process.env["SECUREBUILD_PG_URI"] || process.env["DB_URI"]!,
  DB_URI: process.env["SECUREBUILD_PG_URI"] || process.env["DB_URI"]!,
  R2_ACCESS_KEY: process.env["R2_ACCESS_KEY"] || "",
  R2_SECRET_KEY: process.env["R2_SECRET_KEY"] || "",
  R2_ENDPOINT: process.env["R2_ENDPOINT"] || "",
  R2_IMAGE_SCANS_BUCKET_NAME: process.env["R2_IMAGE_SCANS_BUCKET_NAME"] || "",
  R2_USE_DYNAMIC_FOLDER: process.env["R2_USE_DYNAMIC_FOLDER"] || "true",
};

export async function loadParams() {
  params.isLoaded = true;
}

export async function getParam(key: keyof Params): Promise<string> {
  if (!params.isLoaded) {
    await loadParams();
  }

  switch (key) {
    case "DB_URI":
    case "DBUri":
      return params.DBUri;
    case "R2_ACCESS_KEY":
      return params.R2_ACCESS_KEY;
    case "R2_SECRET_KEY":
      return params.R2_SECRET_KEY;
    case "R2_ENDPOINT":
      return params.R2_ENDPOINT;
    case "R2_IMAGE_SCANS_BUCKET_NAME":
      return params.R2_IMAGE_SCANS_BUCKET_NAME;
    case "R2_USE_DYNAMIC_FOLDER":
      return params.R2_USE_DYNAMIC_FOLDER;
    default:
      throw new Error(`unknown param ${key}`);
  }
}

// Read once per API process. A malformed override should not take down the
// API or silently remove the memory bound on outstanding SBOM batches.
export function getSBOMPoolOptions(env: Record<string, string | undefined> = process.env) {
  function integer(key: string, fallback: number, min: number, max: number) {
    const raw = env[key]?.trim();
    if (!raw) return fallback;

    const value = Number(raw);
    if (/^\d+$/.test(raw) && value >= min && value <= max) return value;
    console.warn(`Invalid ${key}, expected an integer from ${min} to ${max}. Using ${fallback}.`);
    return fallback;
  }

  const maxThreads = integer('SBOM_POOL_MAX_THREADS', 2, 1, 128);
  return {
    // Piscina only restores the minimum after aborting a running job.
    // At zero, the last worker can exit with a full queue and strand it.
    minThreads: integer('SBOM_POOL_MIN_THREADS', 1, 1, maxThreads),
    maxThreads,
    maxQueue: integer('SBOM_POOL_MAX_QUEUE', 2, 1, 2_147_483_647),
    idleTimeout: integer('SBOM_POOL_IDLE_TIMEOUT_MS', 60_000, 0, 2_147_483_647),
  };
}
