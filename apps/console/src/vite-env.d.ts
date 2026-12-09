/// <reference types="vite/client" />
interface ImportMetaEnv {
  readonly VITE_GATEWAY_URL?: string;
  readonly VITE_ALLOWED_GATEWAY_ORIGINS?: string;
  readonly VITE_CONSOLE_TOKEN?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
