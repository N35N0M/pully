import { deepStrictEqual as assertEquals } from "node:assert";
import { test } from "node:test";
import { isTitleDraft } from "./isTitleDraft.ts";

test("isTitleDraft - WIP prefix variants", () => {
  assertEquals(isTitleDraft("WIP my feature"), true);
  assertEquals(isTitleDraft("WIP - my feature"), true);
  assertEquals(isTitleDraft("WIP: my feature"), true);
  assertEquals(isTitleDraft("wip my feature"), true);
  assertEquals(isTitleDraft("wip: my feature"), true);
  assertEquals(isTitleDraft("[WIP] my feature"), true);
  assertEquals(isTitleDraft("[WIP]: my feature"), true);
});

test("isTitleDraft - DRAFT prefix variants", () => {
  assertEquals(isTitleDraft("DRAFT my feature"), true);
  assertEquals(isTitleDraft("DRAFT - my feature"), true);
  assertEquals(isTitleDraft("DRAFT: my feature"), true);
  assertEquals(isTitleDraft("draft my feature"), true);
  assertEquals(isTitleDraft("[DRAFT] my feature"), true);
});

test("isTitleDraft - non-draft titles", () => {
  assertEquals(isTitleDraft("Add new feature"), false);
  assertEquals(isTitleDraft("Fix bug in parser"), false);
  assertEquals(isTitleDraft("Update dependencies"), false);
  // WIP/DRAFT not at start
  assertEquals(isTitleDraft("My WIP feature"), false);
  assertEquals(isTitleDraft("Feature is DRAFT"), false);
});
