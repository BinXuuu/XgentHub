import test from "node:test";
import assert from "node:assert/strict";
import { isNewerCatalogVersion } from "../src/services/catalogVersion.ts";

test("equivalent labels, older releases and build metadata do not advertise updates", () => {
  for (const [remote, local] of [["v1", "1.0.0"], ["1.0", "v1"], ["1.0.0+build2", "1.0.0+build1"], ["0.9", "1"], ["1.2.0-beta.3", "1.2"], ["1.2.0-beta.2", "1.2.0-beta.10"]]) {
    assert.equal(isNewerCatalogVersion(remote, local), false, `${remote} vs ${local}`);
  }
});

test("new numeric releases, prereleases and timestamp revisions are ordered correctly", () => {
  for (const [remote, local] of [["v2", "1.0.0"], ["1.10", "1.9"], ["1.0.1", "1"], ["1.2", "1.2.0-rc.1"], ["1.2.0-beta.10", "1.2.0-beta.2"], ["2026-12-13T23:00:00Z", "2026-12-12T23:00:00Z"]]) {
    assert.equal(isNewerCatalogVersion(remote, local), true, `${remote} vs ${local}`);
  }
  assert.equal(isNewerCatalogVersion("2026-12-13T23:00:00Z", "2026-12-14T07:00:00+08:00"), false);
});

test("missing and unordered versions never invent an available update", () => {
  for (const [remote, local] of [[null, "1"], ["", "1"], ["2", null], ["hash-new", "hash-old"], ["invalid", "1"], ["2026-99-99T12:00:00Z", "2026-12-13T12:00:00Z"]]) {
    assert.equal(isNewerCatalogVersion(remote, local), false);
  }
});
