import assert from "node:assert/strict";
import test from "node:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultStateHome, stateLocationDirectory } from "../packages/client/src/state-location.ts";
import { stateDirectory } from "../packages/client/src/node.ts";
import { posixPaths } from "./fixtures/windows.ts";

test("default state lives in Application Support on macOS and under XDG_STATE_HOME on Linux", posixPaths, () => {
  const home = homedir();
  assert.equal(defaultStateHome({ mac: "Moguri", xdg: "moguri" }, "darwin", { XDG_STATE_HOME: "/generated/xdg-state" }), join(home, "Library", "Application Support", "Moguri"));
  assert.equal(defaultStateHome({ mac: "Moguri", xdg: "moguri" }, "linux", {}), join(home, ".local", "state", "moguri"));
  assert.equal(defaultStateHome({ mac: "Moguri", xdg: "moguri" }, "linux", { XDG_STATE_HOME: "/generated/xdg-state" }), "/generated/xdg-state/moguri");
  assert.equal(defaultStateHome({ mac: "Moguri Location", xdg: "moguri-location" }, "linux", { XDG_STATE_HOME: "/generated/xdg-state" }), "/generated/xdg-state/moguri-location");
  // The XDG specification says a relative or empty value is invalid and must be ignored.
  for (const invalid of ["", "relative/state", "./state"]) {
    assert.equal(defaultStateHome({ mac: "Moguri", xdg: "moguri" }, "linux", { XDG_STATE_HOME: invalid }), join(home, ".local", "state", "moguri"));
  }
});

test("the service and its locator resolve the same XDG base, and explicit overrides still win", { skip: process.platform === "darwin" && "XDG_STATE_HOME does not apply on macOS." }, (t) => {
  const saved = { ...process.env };
  t.after(() => { for (const key of ["XDG_STATE_HOME", "MOGURI_STATE_DIR", "MOGURI_STATE_DIR_EXPLICIT", "MOGURI_LOCATION_DIR"]) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });
  delete process.env.MOGURI_STATE_DIR; delete process.env.MOGURI_STATE_DIR_EXPLICIT; delete process.env.MOGURI_LOCATION_DIR;
  process.env.XDG_STATE_HOME = "/generated/absent-xdg-state";
  assert.equal(stateLocationDirectory(), "/generated/absent-xdg-state/moguri-location");
  assert.equal(stateDirectory(), "/generated/absent-xdg-state/moguri");
  process.env.MOGURI_LOCATION_DIR = "/generated/explicit-location"; process.env.MOGURI_STATE_DIR = "/generated/explicit-state";
  assert.equal(stateLocationDirectory(), "/generated/explicit-location");
  assert.equal(stateDirectory(), "/generated/explicit-state");
});
