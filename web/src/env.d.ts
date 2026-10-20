// Build-time settings read through Vite (statically replaced at build; never a secret).
interface ImportMetaEnv {
  /** Public site origin for canonical URLs, og:url and the sitemap. Default https://valuescope.shop. */
  readonly VITE_SITE_ORIGIN?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
