/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Optional absolute API origin (e.g. a Render service). Unset = same-origin /api. */
  readonly VITE_API_URL?: string;
  /** Optional Socket.IO origin. Unset = HTTP polling only, which is the default. */
  readonly VITE_SOCKET_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
