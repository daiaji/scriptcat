// Typed native-messaging host manifest generation: the manifest is built as a typed object and
// serialized, never assembled via string templating/replacement. Chrome requires allowed_origins
// (chrome-extension:// URLs); Firefox requires allowed_extensions (add-on IDs).

const CHROME_EXTENSION_ID_RE = /^[a-p]{32}$/;
// Matches Firefox gecko.id values we accept in the installer (braced UUID or email-style).
const FIREFOX_ADDON_ID_RE =
  /^(?:\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}|[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+)$/;

export type ManifestGenResult = { ok: true; manifest: NativeMessagingManifest } | { ok: false; reason: string };

export type ManifestBrowserFamily = "chrome" | "firefox";

/** Chrome native messaging host manifest shape. */
export interface ChromeNativeMessagingManifest {
  name: "com.scriptcat.native_host";
  description: string;
  path: string;
  type: "stdio";
  allowed_origins: string[];
}

/** Firefox native messaging host manifest shape (MDN: allowed_extensions, not allowed_origins). */
export interface FirefoxNativeMessagingManifest {
  name: "com.scriptcat.native_host";
  description: string;
  path: string;
  type: "stdio";
  allowed_extensions: string[];
}

export type NativeMessagingManifest = ChromeNativeMessagingManifest | FirefoxNativeMessagingManifest;

export function isValidChromeExtensionId(id: string): boolean {
  return CHROME_EXTENSION_ID_RE.test(id);
}

export function isValidFirefoxAddonId(id: string): boolean {
  return FIREFOX_ADDON_ID_RE.test(id);
}

/** @deprecated Use isValidChromeExtensionId — kept for existing call sites. */
export function isValidExtensionId(id: string): boolean {
  return isValidChromeExtensionId(id);
}

/**
 * Builds the manifest object for the target browser family.
 * - chrome: extensionIds must be 32-char a-p Chrome IDs → allowed_origins
 * - firefox: extensionIds must be gecko addon IDs → allowed_extensions
 */
export function generateManifest(params: {
  extensionIds: string[];
  hostExecutablePath: string;
  browserFamily?: ManifestBrowserFamily;
}): ManifestGenResult {
  const family = params.browserFamily ?? "chrome";
  if (params.extensionIds.length === 0) {
    return { ok: false, reason: "NO_EXTENSION_IDS" };
  }
  if (params.hostExecutablePath.length === 0) {
    return { ok: false, reason: "EMPTY_HOST_PATH" };
  }

  if (family === "firefox") {
    for (const id of params.extensionIds) {
      if (!isValidFirefoxAddonId(id)) {
        return { ok: false, reason: `INVALID_FIREFOX_ADDON_ID:${id}` };
      }
    }
    return {
      ok: true,
      manifest: {
        name: "com.scriptcat.native_host",
        description: "ScriptCat Native Messaging Host + MCP Bridge",
        path: params.hostExecutablePath,
        type: "stdio",
        allowed_extensions: [...params.extensionIds],
      },
    };
  }

  for (const id of params.extensionIds) {
    if (!isValidChromeExtensionId(id)) {
      return { ok: false, reason: `INVALID_EXTENSION_ID:${id}` };
    }
  }

  return {
    ok: true,
    manifest: {
      name: "com.scriptcat.native_host",
      description: "ScriptCat Native Messaging Host + MCP Bridge",
      path: params.hostExecutablePath,
      type: "stdio",
      allowed_origins: params.extensionIds.map((id) => `chrome-extension://${id}/`),
    },
  };
}

/**
 * Serializes to the exact bytes written to disk: UTF-8 without a byte-order mark.
 */
export function serializeManifest(manifest: NativeMessagingManifest): string {
  return JSON.stringify(manifest, null, 2) + "\n";
}

/** Host-side allow-list entries stored in config.json (exact argv match). */
export function hostAllowedOriginForId(id: string, family: ManifestBrowserFamily): string {
  if (family === "firefox") {
    return id;
  }
  return `chrome-extension://${id}/`;
}
