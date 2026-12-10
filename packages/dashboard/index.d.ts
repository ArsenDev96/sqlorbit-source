export interface LoadedDashboardAssets {
  get(name: string): { contentType: string; body: Buffer } | undefined;
  names(): string[];
}

/** Loads the prebuilt dashboard (index.html, app.js, app.css, favicon.svg) into memory. */
export declare function loadDashboardAssets(dir?: string): LoadedDashboardAssets;
