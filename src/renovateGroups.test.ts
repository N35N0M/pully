import { deepStrictEqual as assertEquals, ok, rejects } from "node:assert";
import { test } from "node:test";
import {
  getPullRequestDate,
  groupRenovatePullRequests,
  OpenPullRequest,
  RenovateGroupPlatform,
  RenovateGroupState,
  RenovateSlackMethods,
  syncRenovateGroup,
} from "./renovateGroups.ts";

const makePullRequest = (number: number, createdAt: string, headRef: string): OpenPullRequest => ({
  number,
  title: `Update dependency ${number}`,
  htmlUrl: `https://github.com/owner/repo/pull/${number}`,
  headRef,
  createdAt,
  draft: false,
});

const makePlatform = (initialState: RenovateGroupState = { reminderTimestamps: [] }) => {
  let state = initialState;
  const updatedStates: RenovateGroupState[] = [];
  const clearedPullRequests: number[] = [];
  const platform: RenovateGroupPlatform = {
    getRenovateGroupState: async () => ({ ...state }),
    updateRenovateGroupState: async (_date, nextState) => {
      state = { ...nextState };
      updatedStates.push({ ...nextState });
    },
    getExistingMessageTimestamp: async () => undefined,
    getReminderTimestampsForPr: async () => [],
    clearSlackMessageForPr: async (prNumber) => {
      clearedPullRequests.push(prNumber);
    },
  };
  return {
    platform,
    getState: () => state,
    updatedStates,
    clearedPullRequests,
  };
};

const makeSlack = () => {
  const posted: string[] = [];
  const updated: Array<{ timestamp: string; message: string }> = [];
  const replied: Array<{ timestamp: string; message: string }> = [];
  const deleted: string[] = [];
  const slack: RenovateSlackMethods = {
    post: async (message) => {
      posted.push(message);
      return "root-ts";
    },
    update: async (timestamp, message) => {
      updated.push({ timestamp, message });
    },
    reply: async (message, timestamp) => {
      replied.push({ timestamp, message });
      return "reminder-ts";
    },
    delete: async (timestamp) => {
      deleted.push(timestamp);
    },
  };
  return { slack, posted, updated, replied, deleted };
};

test("groups Renovate pull requests by their UTC creation date", () => {
  const groups = groupRenovatePullRequests([
    makePullRequest(1, "2026-12-02T10:00:00Z", "renovate/dependency-1"),
    makePullRequest(2, "2026-12-03T00:15:00+02:00", "renovate/dependency-2"),
    makePullRequest(3, "2026-12-02T11:00:00Z", "feature/regular"),
  ]);

  assertEquals([...groups.keys()], ["2026-12-02"]);
  assertEquals(
    groups.get("2026-12-02")?.map((pr) => pr.number),
    [1, 2],
  );
});

test("uses UTC date from the creation timestamp", () => {
  assertEquals(getPullRequestDate("2026-12-02T23:30:00-03:00"), "2026-12-03");
});

test("posts one daily group and a reminder reply for its open pull requests", async () => {
  const platform = makePlatform();
  const slack = makeSlack();
  await syncRenovateGroup(
    "2026-12-02",
    [
      makePullRequest(2, "2026-12-02T10:00:00Z", "renovate/dependency-2"),
      makePullRequest(1, "2026-12-02T10:00:00Z", "renovate/dependency-1"),
    ],
    [],
    platform.platform,
    slack.slack,
    true,
  );

  assertEquals(slack.posted.length, 1);
  assertEquals(slack.posted[0].includes("#1"), true);
  assertEquals(slack.posted[0].includes("#2"), true);
  assertEquals(slack.replied.length, 1);
  assertEquals(slack.replied[0].timestamp, "root-ts");
  assertEquals(platform.getState(), {
    timestamp: "root-ts",
    reminderTimestamps: ["reminder-ts"],
  });
});

test("deletes the daily message and reminders when no updates remain open", async () => {
  const platform = makePlatform({
    timestamp: "root-ts",
    reminderTimestamps: ["reminder-1", "reminder-2"],
  });
  const slack = makeSlack();
  await syncRenovateGroup(
    "2026-12-02",
    [],
    [makePullRequest(1, "2026-12-02T10:00:00Z", "renovate/dependency-1")],
    platform.platform,
    slack.slack,
    false,
  );

  assertEquals(slack.deleted, ["reminder-1", "reminder-2", "root-ts"]);
  assertEquals(platform.getState(), { reminderTimestamps: [] });
  assertEquals(platform.clearedPullRequests, []);
});

test("cleans up an existing per-PR post when moving it into a daily group", async () => {
  const platform = makePlatform();
  platform.platform.getExistingMessageTimestamp = async () => "old-root";
  platform.platform.getReminderTimestampsForPr = async () => ["old-reminder"];
  const slack = makeSlack();
  await syncRenovateGroup(
    "2026-12-02",
    [makePullRequest(1, "2026-12-02T10:00:00Z", "renovate/dependency-1")],
    [],
    platform.platform,
    slack.slack,
    false,
  );

  assertEquals(slack.deleted, ["old-reminder", "old-root"]);
  assertEquals(platform.clearedPullRequests, [1]);
  ok(slack.posted[0].includes("Renovate updates opened on 2026-12-02"));
});

test("does not post more than five reminders for one group", async () => {
  const platform = makePlatform({
    timestamp: "root-ts",
    reminderTimestamps: ["1", "2", "3", "4", "5"],
  });
  const slack = makeSlack();
  await syncRenovateGroup(
    "2026-12-02",
    [makePullRequest(1, "2026-12-02T10:00:00Z", "renovate/dependency-1")],
    [],
    platform.platform,
    slack.slack,
    true,
  );

  assertEquals(slack.replied, []);
  assertEquals(slack.updated.length, 1);
});

test("requires a Slack timestamp before saving a group post", async () => {
  const platform = makePlatform();
  const slack = makeSlack();
  slack.slack.post = async () => undefined;
  await rejects(
    syncRenovateGroup(
      "2026-12-02",
      [makePullRequest(1, "2026-12-02T10:00:00Z", "renovate/dependency-1")],
      [],
      platform.platform,
      slack.slack,
      false,
    ),
    /Slack did not return a timestamp/,
  );
});
