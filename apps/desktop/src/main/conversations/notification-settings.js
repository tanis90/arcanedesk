export const NOTIFICATION_SETTINGS_VERSION = 1;

/** Parse notifications.json. Missing files default on; malformed content defaults on with storageError.
 * @param {any} text */
export function parseNotificationSettings(text) {
  if (text === undefined || text === null) {
    return { enabled: true, storageError: false, schemaVersion: NOTIFICATION_SETTINGS_VERSION, updatedAt: null };
  }
  let data;
  try {
    data = JSON.parse(String(text));
  } catch {
    return { enabled: true, storageError: true, schemaVersion: NOTIFICATION_SETTINGS_VERSION, updatedAt: null };
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.enabled !== "boolean") {
    return { enabled: true, storageError: true, schemaVersion: NOTIFICATION_SETTINGS_VERSION, updatedAt: null };
  }
  if (data.schemaVersion !== undefined && data.schemaVersion !== NOTIFICATION_SETTINGS_VERSION) {
    return { enabled: true, storageError: true, schemaVersion: NOTIFICATION_SETTINGS_VERSION, updatedAt: null };
  }
  return {
    enabled: data.enabled,
    storageError: false,
    schemaVersion: NOTIFICATION_SETTINGS_VERSION,
    updatedAt: typeof data.updatedAt === "number" && Number.isFinite(data.updatedAt) ? data.updatedAt : null,
  };
}

/** @param {{enabled: boolean, updatedAt: number}} settings */
export function serializeNotificationSettings({ enabled, updatedAt }) {
  return JSON.stringify({ schemaVersion: NOTIFICATION_SETTINGS_VERSION, enabled, updatedAt });
}
