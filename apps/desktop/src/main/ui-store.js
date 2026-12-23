// User-level UI preferences (theme / locale / pet position / onboarding).
// Reads are synchronous for startup; all mutations share one serial
// read-modify-write queue and land through replaceFile().

import { readFileSync } from "node:fs";
import { replaceFile } from "./atomic-file.js";
import { validatePetPosition } from "./pet-position.js";

export const UI_THEMES = Object.freeze(["light", "dark"]);
export const UI_LOCALES = Object.freeze(["auto", "zh-CN", "en-US"]);
export const UI_DEFAULTS = Object.freeze({
  theme: "light",
  locale: "auto",
  pet: null,
  onboardingVersion: 0,
});
const KNOWN_FIELDS = new Set(["theme", "locale", "pet", "onboardingVersion"]);
const clone = (value) => structuredClone(value);

/** Pure validation of a parsed ui.json object. Invalid known fields use safe defaults and report errors. */
export function validateUiStateData(data) {
  const errors = [];
  if (data == null) {
    return { state: clone(UI_DEFAULTS), extras: {}, errors };
  }
  if (typeof data !== "object" || Array.isArray(data)) {
    return {
      state: clone(UI_DEFAULTS),
      extras: {},
      errors: ["ui.json must contain a JSON object"],
    };
  }
  const state = { ...UI_DEFAULTS };
  if (data.theme !== undefined) {
    if (UI_THEMES.includes(data.theme)) state.theme = data.theme;
    else errors.push("Invalid theme");
  }
  if (data.locale !== undefined) {
    if (UI_LOCALES.includes(data.locale)) state.locale = data.locale;
    else errors.push("Invalid locale");
  }
  if (data.pet !== undefined && data.pet !== null) {
    const validated = validatePetPosition(data.pet);
    if (validated.ok) state.pet = validated.value;
    else errors.push(validated.error ?? "Invalid pet position");
  }
  if (data.onboardingVersion !== undefined) {
    if (Number.isInteger(data.onboardingVersion) && data.onboardingVersion >= 0) {
      state.onboardingVersion = data.onboardingVersion;
    } else {
      errors.push("Invalid onboardingVersion");
    }
  }
  const extras = {};
  for (const [key, value] of Object.entries(data)) {
    if (!KNOWN_FIELDS.has(key)) extras[key] = value;
  }
  return { state, extras, errors };
}

const validTheme = (value) => UI_THEMES.includes(value);
const validLocale = (value) => UI_LOCALES.includes(value);

export class UiStore {
  /** @param {{file: string}} options */
  constructor({ file }) {
    this.file = file;
    this.state = clone(UI_DEFAULTS);
    this.extras = {};
    this.errors = [];
    this.writeFailed = false;
    this.queue = Promise.resolve();
    this.#reloadFromDisk();
  }

  #readFromDisk() {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return { data: null, errors: [], missing: true };
      return { data: undefined, errors: [`Unable to read ui.json: ${error?.message ?? error}`] };
    }
    return { data: parsed, errors: [], missing: false };
  }

  #reloadFromDisk() {
    const read = this.#readFromDisk();
    if (read.errors.length) {
      this.errors = read.errors;
      this.state = clone(UI_DEFAULTS);
      this.extras = {};
      return;
    }
    const validated = validateUiStateData(read.data);
    this.state = validated.state;
    this.extras = validated.extras;
    this.errors = validated.errors;
  }

  snapshot() {
    return {
      theme: this.state.theme,
      locale: this.state.locale,
      pet: clone(this.state.pet),
      onboardingVersion: this.state.onboardingVersion,
      storageError: Boolean(this.errors.length || this.writeFailed),
    };
  }

  status() {
    return {
      ...this.snapshot(),
      storageError: Boolean(this.errors.length || this.writeFailed),
      errors: [...this.errors],
    };
  }

  getTheme() { return this.state.theme; }
  getLocale() { return this.state.locale; }
  getPet() { return clone(this.state.pet); }
  getOnboardingVersion() { return this.state.onboardingVersion; }
  hasStorageError() { return Boolean(this.errors.length || this.writeFailed); }

  #enqueue(patch) {
    const run = async () => {
      this.#reloadFromDisk();
      const base = {
        ...this.extras,
        theme: this.state.theme,
        locale: this.state.locale,
        pet: this.state.pet,
        onboardingVersion: this.state.onboardingVersion,
      };
      const next = { ...base, ...patch };
      try {
        replaceFile(this.file, `${JSON.stringify(next, null, 2)}\n`);
      } catch (error) {
        this.writeFailed = true;
        return {
          ok: false,
          code: "UI_WRITE_FAILED",
          error: error?.message ?? String(error),
          ...this.snapshot(),
          storageError: true,
        };
      }
      const extras = {};
      for (const [key, value] of Object.entries(next)) {
        if (!KNOWN_FIELDS.has(key)) extras[key] = value;
      }
      this.extras = extras;
      this.state = {
        theme: next.theme,
        locale: next.locale,
        pet: next.pet,
        onboardingVersion: next.onboardingVersion,
      };
      this.errors = [];
      this.writeFailed = false;
      return { ok: true, ...this.snapshot() };
    };
    const operation = this.queue.then(run, run);
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  setTheme(theme) {
    if (!validTheme(theme)) {
      return Promise.resolve({ ok: false, code: "INVALID_THEME", ...this.snapshot() });
    }
    return this.#enqueue({ theme });
  }

  setLocale(pref) {
    if (!validLocale(pref)) {
      return Promise.resolve({ ok: false, code: "INVALID_LOCALE", ...this.snapshot() });
    }
    return this.#enqueue({ locale: pref });
  }

  setPet(pet) {
    const validated = validatePetPosition(pet);
    if (!validated.ok) {
      return Promise.resolve({ ok: false, code: "INVALID_PET_POSITION", ...this.snapshot() });
    }
    return this.#enqueue({ pet: validated.value });
  }

  setOnboardingVersion(version) {
    if (!Number.isInteger(version) || version < 0) {
      return Promise.resolve({ ok: false, code: "INVALID_ONBOARDING_VERSION", ...this.snapshot() });
    }
    return this.#enqueue({ onboardingVersion: version });
  }

  /** Atomic multi-field update; validates every provided field before writing once. */
  update(patch = {}) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      return Promise.resolve({ ok: false, code: "INVALID_UPDATE", ...this.snapshot() });
    }
    const next = {};
    for (const [key, value] of Object.entries(patch)) {
      if (key === "theme") {
        if (!validTheme(value)) return Promise.resolve({ ok: false, code: "INVALID_THEME", ...this.snapshot() });
        next.theme = value;
      } else if (key === "locale") {
        if (!validLocale(value)) return Promise.resolve({ ok: false, code: "INVALID_LOCALE", ...this.snapshot() });
        next.locale = value;
      } else if (key === "pet") {
        const validated = validatePetPosition(value);
        if (!validated.ok) return Promise.resolve({ ok: false, code: "INVALID_PET_POSITION", ...this.snapshot() });
        next.pet = validated.value;
      } else if (key === "onboardingVersion") {
        if (!Number.isInteger(value) || value < 0) {
          return Promise.resolve({ ok: false, code: "INVALID_ONBOARDING_VERSION", ...this.snapshot() });
        }
        next.onboardingVersion = value;
      } else if (key && key !== "__proto__" && key !== "constructor" && key !== "prototype") {
        // Preserve legacy/unknown user fields (for example the old mode key) through atomic writes.
        next[key] = value;
      }
    }
    return this.#enqueue(next);
  }
}

export { validLocale, validTheme };
