declare module '*/cli-adapters/capabilities.mjs' {
  type Result = { ok: true; via?: 'api' | 'hook' | 'screen' | 'arg'; reason?: never }
    | { ok: false; via?: never; reason: string; params?: { cli: string } };
  export const UNVERIFIED_VERSION: string;
  type Manifest = { readonly label: string; readonly supports: Readonly<Record<string, unknown>> };
  export function canLead(manifest?: Manifest): boolean;
  export function belowMinimum(version: string | null | undefined, minimum: string): boolean;
  export function support(manifest: Manifest,
    key: string, version?: string | null): Result;
  type InstallManifest = { readonly command: string; readonly install: { readonly npm?: string; readonly commands?: Readonly<{ windows: string; unix: string }>;
    readonly update?: Readonly<{ npm?: readonly string[]; self?: readonly string[]; selfArgs?: readonly string[] }> } };
  export type UpdatePlan = { runs: 'npm' | 'self' | null; command: string | null };
  export function releaseVersion(value: unknown): string | null;
  export function newerVersion(latest: string | null | undefined, installed: string | null | undefined): boolean;
  export function updatePlan(manifest: InstallManifest, installation: { installed: boolean; via?: string; incomplete?: true } | null | undefined,
    windows: boolean): UpdatePlan | null;
  export function switchUnverified(manifest: Manifest, version: string): boolean;
}
