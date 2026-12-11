// Everything one user's tool call needs that is not an argument: their folders, settings and (later) their caches. One per signed-in
// user (hosted) or one per process (local). Engine code never reads process.env or a module-level cache directly.
import path from "node:path";

export type Ctx = {
  root: string;            // the repo: recipes/, skills/, concepts.json
  specDir: string;         // Rent Manager's API structure
  dataDir: string;         // out/ and local/ live here: the user's own folder when hosted, the repo locally
  outDir: string;          // saved results (RM_OUT overrides)
  hosted: boolean;
  env: NodeJS.ProcessEnv;  // the settings (locally: the OS environment with .env on top)
  mask: boolean;           // RM_MASK_PII
  delivery: "auto" | "mcp" | "file";
  bigRows: number; sampleRows: number;
  maxRows: number; maxRowsHard: number;   // RM_MAX_ROWS / RM_MAX_ROWS_HARD
  fanoutBudget: number;
  now: () => Date;
  /** One GET to Rent Manager as this user (read-only, allowlisted, throttled), body as text. Missing = no Rent Manager access. */
  rmGet?: (path: string, params: Record<string, string>, o: { timeoutMs?: number; location?: string; bytes?: boolean; rawQuery?: string }) =>
    Promise<{ status: number; headers: Headers; text: string; bytes?: Uint8Array }>;
  /** One listed write (rm.ts WRITE_PATHS) as this user, in the user's default location. Missing = writes are off (the default). */
  rmWrite?: (path: string, body: unknown) => Promise<{ status: number; text: string }>;
  writeLog?: { dir: string; who: string };   // hosted: the write log's folder (the volume, per user) and who is signed in; locally local/
  rmBase?: string;         // the Rent Manager base URL (a PDF link Rent Manager returns is fetched only from this host)
  fileCheck?: (url: string) => URL;   // tests only: which signed file links may be fetched (default: https *.rentmanager.com)
  location?: string;       // this call's location (the tool's location argument), else the user's default
  userLocation?: string;   // the user's default location (RM_LOCATION locally, the signed-in location when hosted)
  fanout: { ids: Set<string>; t0: number };   // per-record call budget window (per user)
  /** This user's caches (never shared between users): live property lists and unit address directories per location. */
  cache: { props: Map<string, [number, unknown]>; units: Map<string, [number, unknown]>; aliasesRebuilt: boolean; paramsShown: Map<string, number> };
};

/** int(env) >= 1, else the default (server.py _env_int). */
export function envInt(env: NodeJS.ProcessEnv, name: string, dflt: number): number {
  const v = env[name] ?? "";
  if (!v) return dflt;
  return /^\s*[+-]?\d+\s*$/.test(v) ? Math.max(1, parseInt(v, 10)) : dflt;
}

/** How a person runs the local commands (from the project folder); every message uses these. */
export const CMD = { setup: "node web/src/setup.ts", doctor: "node web/src/doctor.ts" };

export function makeCtx(o: { root: string; dataDir?: string; hosted?: boolean; env?: NodeJS.ProcessEnv; now?: () => Date; rmGet?: Ctx["rmGet"]; rmWrite?: Ctx["rmWrite"]; writeLog?: Ctx["writeLog"]; rmBase?: string; userLocation?: string }): Ctx {
  const env = o.env ?? {}, hosted = Boolean(o.hosted), dataDir = o.dataDir ?? o.root, maxRows = envInt(env, "RM_MAX_ROWS", 5000);
  const dm = (env.RM_DELIVERY ?? "auto").trim().toLowerCase();
  return {
    env, root: o.root, specDir: path.join(o.root, "spec"), dataDir, outDir: env.RM_OUT || path.join(dataDir, "out"), hosted,
    mask: ["1", "true", "yes", "on"].includes((env.RM_MASK_PII ?? "").trim().toLowerCase()),
    delivery: hosted ? "mcp" : dm === "mcp" || dm === "file" ? dm : "auto",   // a hosted user never sees the server's disk
    bigRows: envInt(env, "RM_BIG_ROWS", 1000), sampleRows: envInt(env, "RM_SAMPLE_ROWS", 10),
    maxRows, maxRowsHard: Math.max(maxRows, envInt(env, "RM_MAX_ROWS_HARD", 20000)),
    fanoutBudget: /^\s*[+-]?\d+\s*$/.test(env.RM_FANOUT_BUDGET ?? "") ? parseInt(env.RM_FANOUT_BUDGET!, 10) : 50,
    now: o.now ?? (() => new Date()), rmGet: o.rmGet, rmWrite: o.rmWrite, writeLog: o.writeLog, rmBase: o.rmBase, userLocation: o.userLocation ?? env.RM_LOCATION, fanout: { ids: new Set(), t0: 0 },
    cache: { props: new Map(), units: new Map(), aliasesRebuilt: false, paramsShown: new Map() },
  };
}
