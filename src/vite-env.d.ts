/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Dirección de registro del panel de SD Tech Systems (opcional). */
  readonly VITE_PANEL_URL?: string;
  /** Clave de esta app en el panel (opcional). */
  readonly VITE_PANEL_KEY?: string;
}
