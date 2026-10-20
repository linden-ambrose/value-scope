// "@boot" is aliased per build mode in vite.config.ts; both targets export this signature.
declare module "@boot" {
  export function boot(root: HTMLElement): void;
}
