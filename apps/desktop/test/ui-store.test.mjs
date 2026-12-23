import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { UiStore } from "../src/main/ui-store.js";

const tempFile = (name = "ui.json") => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "arcane-ui-store-"));
  return { dir, file: path.join(dir, name) };
};

test("missing ui.json uses safe defaults without storageError", () => {
  const { file } = tempFile();
  const store = new UiStore({ file });
  assert.deepEqual(store.snapshot(), {
    theme: "light",
    locale: "auto",
    pet: null,
    onboardingVersion: 0,
    storageError: false,
  });
  assert.equal(store.getTheme(), "light");
  assert.equal(store.getLocale(), "auto");
  assert.equal(store.getPet(), null);
  assert.equal(store.getOnboardingVersion(), 0);
});

test("reads existing fields and preserves unknown top-level keys on write", async () => {
  const { file } = tempFile();
  const pet = { mode: "inside", displayId: 1, corner: "rb", nx: 0.07, ny: 0.12 };
  writeFileSync(file, JSON.stringify({ theme: "dark", locale: "en-US", pet, onboardingVersion: 1, mode: "combat" }));
  const store = new UiStore({ file });
  assert.equal(store.getTheme(), "dark");
  assert.equal(store.getLocale(), "en-US");
  assert.deepEqual(store.getPet(), pet);
  assert.equal(store.getOnboardingVersion(), 1);
  assert.equal(store.snapshot().storageError, false);

  const result = await store.setTheme("light");
  assert.equal(result.ok, true);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.theme, "light");
  assert.equal(saved.locale, "en-US");
  assert.deepEqual(saved.pet, pet);
  assert.equal(saved.mode, "combat");
});

test("corrupt or invalid ui.json exposes storageError, uses defaults, and writes only after explicit change", async () => {
  const { file } = tempFile();
  writeFileSync(file, "{not json");
  const store = new UiStore({ file });
  assert.equal(store.snapshot().storageError, true);
  assert.equal(store.getTheme(), "light");
  assert.equal(readFileSync(file, "utf8"), "{not json");

  const saved = await store.setLocale("zh-CN");
  assert.equal(saved.ok, true);
  assert.equal(saved.locale, "zh-CN");
  assert.equal(saved.storageError, false);
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(parsed.locale, "zh-CN");
  assert.equal(parsed.theme, "light");
  assert.equal(parsed.pet, null);
  assert.equal(parsed.onboardingVersion, 0);
});

test("invalid known fields are reported and safe defaults are used until repaired", async () => {
  const { file } = tempFile();
  writeFileSync(file, JSON.stringify({
    theme: "purple",
    locale: "fr-FR",
    pet: { mode: "inside", corner: "??", nx: 2, ny: -1 },
    onboardingVersion: -2,
  }));
  const store = new UiStore({ file });
  assert.equal(store.snapshot().storageError, true);
  assert.equal(store.getTheme(), "light");
  assert.equal(store.getLocale(), "auto");
  assert.equal(store.getPet(), null);
  assert.equal(store.getOnboardingVersion(), 0);
  assert.ok(store.status().errors.length >= 4);

  const repaired = await store.setTheme("dark");
  assert.equal(repaired.ok, true);
  assert.equal(repaired.storageError, false);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(saved, { theme: "dark", locale: "auto", pet: null, onboardingVersion: 0 });
});

test("concurrent theme/locale/pet/onboarding updates serialize without clobbering each other", async () => {
  const { dir, file } = tempFile();
  const store = new UiStore({ file });
  const pet = { mode: "absolute", displayId: 2, x: 1200, y: 400 };
  const results = await Promise.all([
    store.setTheme("dark"),
    store.setLocale("en-US"),
    store.setPet(pet),
    store.setOnboardingVersion(1),
  ]);
  assert.ok(results.every((result) => result.ok));
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.theme, "dark");
  assert.equal(saved.locale, "en-US");
  assert.deepEqual(saved.pet, pet);
  assert.equal(saved.onboardingVersion, 1);
  assert.deepEqual(readdirSync(dir), ["ui.json"]);
});

test("invalid mutations are rejected without touching disk", async () => {
  const { file } = tempFile();
  const store = new UiStore({ file });
  assert.equal((await store.setTheme("neon")).code, "INVALID_THEME");
  assert.equal((await store.setLocale("de-DE")).code, "INVALID_LOCALE");
  assert.equal((await store.setPet({ mode: "inside", corner: "zz", nx: 0, ny: 0 })).code, "INVALID_PET_POSITION");
  assert.equal((await store.setOnboardingVersion(-1)).code, "INVALID_ONBOARDING_VERSION");
  assert.equal(store.snapshot().storageError, false);
  assert.throws(() => readFileSync(file, "utf8"));
});

test("update applies multiple validated fields in one atomic write", async () => {
  const { dir, file } = tempFile();
  const store = new UiStore({ file });
  const result = await store.update({
    theme: "dark",
    locale: "zh-CN",
    pet: { mode: "inside", displayId: 1, corner: "lt", nx: 0.1, ny: 0.2 },
    onboardingVersion: 1,
  });
  assert.equal(result.ok, true);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.theme, "dark");
  assert.equal(saved.locale, "zh-CN");
  assert.equal(saved.onboardingVersion, 1);
  assert.deepEqual(readdirSync(dir), ["ui.json"]);
});
