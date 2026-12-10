import { deepStrictEqual as assertEquals } from "node:assert";
import { test } from "node:test";
import { constructSlackMessage } from "./constructSlackMessage.ts";
import { GithubAdapter } from "./GithubAdapter.ts";
import { PullyData } from "./PullyData.ts";
import { PullyOptions } from "./PullyOptions.ts";
import { AuthorInfo } from "./AuthorInfo.ts";
import { ReviewerState } from "./index.ts";

const pullyData: PullyData = { known_authors: [] };

const pullyOptions: PullyOptions = {
  PULLY_SLACK_TOKEN: "token",
  PULLY_SLACK_CHANNEL: "channel",
  PULLY_HIDE_REPOSITORY_OWNER_IN_SLACK_MESSAGE: false,
  PULLY_REVIEW_STATUS_ON_NEW_LINE: false,
  PULLY_HIDE_REVIEWS_WHEN_PR_CLOSED: false,
  PULLY_ENABLE_RENOVATE_GROUPING: false,
};

const makeAdapter = (): GithubAdapter => ({
  GITHUB_TOKEN: "token",
  GITHUB_REPOSITORY: "repo",
  GITHUB_REPOSITORY_OWNER: "owner",
  platform_methods: {
    getPrReviews: async () => [],
    getReviewsRequestedForPr: async () => [],
    getExistingMessageTimestamp: async () => undefined,
    updateSlackMessageTimestampForPr: async () => undefined,
    addReminderTimestampForPr: async () => {},
    getReminderTimestampsForPr: async () => [],
    clearReminderTimestampsForPr: async () => {},
    clearSlackMessageForPr: async () => {},
    getRenovateGroupState: async () => ({ reminderTimestamps: [] }),
    updateRenovateGroupState: async () => {},
    listOpenPrs: async () => [],
    loadPullyUserConfig: async () => pullyData,
  },
});

test("slackmoji is included with a space when set", async () => {
  const author: AuthorInfo = {
    githubUsername: "alice",
    firstName: "Alice",
    slackmoji: ":wave:",
  };

  const result = await constructSlackMessage(
    makeAdapter(),
    pullyOptions,
    pullyData,
    author,
    "My PR",
    1,
    "closed",
    "owner",
    "repo",
    "https://github.com/owner/repo/pull/1",
  );

  // Should contain " :wave:" (space before emoji)
  assertEquals(result.includes("Alice :wave:~"), true);
});

test("no trailing space after author name when slackmoji is undefined", async () => {
  const author: AuthorInfo = {
    githubUsername: "bob",
    firstName: "Bob",
    slackmoji: undefined,
  };

  const result = await constructSlackMessage(
    makeAdapter(),
    pullyOptions,
    pullyData,
    author,
    "My PR",
    2,
    "closed",
    "owner",
    "repo",
    "https://github.com/owner/repo/pull/2",
  );

  // "Bob" should not be followed by a trailing space before the next section separator or end
  assertEquals(result.includes("by Bob~"), true);
});

test("commenter is shown with speech bubble when reviewer only comments", async () => {
  const prAuthor: AuthorInfo = { githubUsername: "alice", firstName: "Alice" };
  const reviewer: AuthorInfo = { githubUsername: "bob", firstName: "Bob" };

  const pullyDataWithReviewer: PullyData = { known_authors: [reviewer] };

  const adapter: GithubAdapter = {
    ...makeAdapter(),
    platform_methods: {
      ...makeAdapter().platform_methods,
      getPrReviews: async () => [
        {
          author: reviewer,
          time: new Date(),
          state: "commented" as ReviewerState,
        },
      ],
    },
  };

  const result = await constructSlackMessage(
    adapter,
    pullyOptions,
    pullyDataWithReviewer,
    prAuthor,
    "My PR",
    5,
    "open",
    "owner",
    "repo",
    "https://github.com/owner/repo/pull/5",
  );

  assertEquals(
    result,
    ":github-pr: <https://github.com/owner/repo/pull/5|[owner/repo]> My PR (#5)  by Alice | :speech_balloon: Bob ",
  );
});

test("approval takes precedence over comment when reviewer comments then approves", async () => {
  const prAuthor: AuthorInfo = { githubUsername: "alice", firstName: "Alice" };
  const reviewer: AuthorInfo = { githubUsername: "bob", firstName: "Bob" };
  const pullyDataWithReviewer: PullyData = { known_authors: [reviewer] };

  const adapter: GithubAdapter = {
    ...makeAdapter(),
    platform_methods: {
      ...makeAdapter().platform_methods,
      getPrReviews: async () => [
        {
          author: reviewer,
          time: new Date("2024-01-01T10:00:00Z"),
          state: "commented" as ReviewerState,
        },
        {
          author: reviewer,
          time: new Date("2024-01-01T11:00:00Z"),
          state: "approved" as ReviewerState,
        },
      ],
    },
  };

  const result = await constructSlackMessage(
    adapter,
    pullyOptions,
    pullyDataWithReviewer,
    prAuthor,
    "My PR",
    6,
    "open",
    "owner",
    "repo",
    "https://github.com/owner/repo/pull/6",
  );

  assertEquals(
    result,
    ":github-pr: <https://github.com/owner/repo/pull/6|[owner/repo]> My PR (#6)  by Alice | :github-approve: Bob ",
  );
});

test("approval takes precedence over comment when reviewer approves then comments", async () => {
  const prAuthor: AuthorInfo = { githubUsername: "alice", firstName: "Alice" };
  const reviewer: AuthorInfo = { githubUsername: "bob", firstName: "Bob" };
  const pullyDataWithReviewer: PullyData = { known_authors: [reviewer] };

  const adapter: GithubAdapter = {
    ...makeAdapter(),
    platform_methods: {
      ...makeAdapter().platform_methods,
      getPrReviews: async () => [
        {
          author: reviewer,
          time: new Date("2024-01-01T10:00:00Z"),
          state: "approved" as ReviewerState,
        },
        {
          author: reviewer,
          time: new Date("2024-01-01T11:00:00Z"),
          state: "commented" as ReviewerState,
        },
      ],
    },
  };

  const result = await constructSlackMessage(
    adapter,
    pullyOptions,
    pullyDataWithReviewer,
    prAuthor,
    "My PR",
    7,
    "open",
    "owner",
    "repo",
    "https://github.com/owner/repo/pull/7",
  );

  assertEquals(
    result,
    ":github-pr: <https://github.com/owner/repo/pull/7|[owner/repo]> My PR (#7)  by Alice | :github-approve: Bob ",
  );
});

test("hides review line on closed PR when PULLY_HIDE_REVIEWS_WHEN_PR_CLOSED is set", async () => {
  const prAuthor: AuthorInfo = { githubUsername: "alice", firstName: "Alice" };
  const reviewer: AuthorInfo = { githubUsername: "bob", firstName: "Bob" };
  const pullyDataWithReviewer: PullyData = { known_authors: [reviewer] };

  const adapter: GithubAdapter = {
    ...makeAdapter(),
    platform_methods: {
      ...makeAdapter().platform_methods,
      getPrReviews: async () => [
        {
          author: reviewer,
          time: new Date(),
          state: "approved" as ReviewerState,
        },
      ],
    },
  };

  const result = await constructSlackMessage(
    adapter,
    { ...pullyOptions, PULLY_HIDE_REVIEWS_WHEN_PR_CLOSED: true },
    pullyDataWithReviewer,
    prAuthor,
    "My PR",
    9,
    "closed",
    "owner",
    "repo",
    "https://github.com/owner/repo/pull/9",
  );

  assertEquals(
    result,
    ":github-closed: ~<https://github.com/owner/repo/pull/9|[owner/repo]> My PR (#9)  by Alice~",
  );
});

test("hides review line on merged PR when PULLY_HIDE_REVIEWS_WHEN_PR_CLOSED is set", async () => {
  const prAuthor: AuthorInfo = { githubUsername: "alice", firstName: "Alice" };
  const reviewer: AuthorInfo = { githubUsername: "bob", firstName: "Bob" };
  const pullyDataWithReviewer: PullyData = { known_authors: [reviewer] };

  const adapter: GithubAdapter = {
    ...makeAdapter(),
    platform_methods: {
      ...makeAdapter().platform_methods,
      getPrReviews: async () => [
        {
          author: reviewer,
          time: new Date(),
          state: "approved" as ReviewerState,
        },
      ],
    },
  };

  const result = await constructSlackMessage(
    adapter,
    { ...pullyOptions, PULLY_HIDE_REVIEWS_WHEN_PR_CLOSED: true },
    pullyDataWithReviewer,
    prAuthor,
    "My PR",
    10,
    "merged",
    "owner",
    "repo",
    "https://github.com/owner/repo/pull/10",
  );

  assertEquals(
    result,
    ":github-merged: ~<https://github.com/owner/repo/pull/10|[owner/repo]> My PR (#10)  by Alice~",
  );
});

test("still shows review line on open PR when PULLY_HIDE_REVIEWS_WHEN_PR_CLOSED is set", async () => {
  const prAuthor: AuthorInfo = { githubUsername: "alice", firstName: "Alice" };
  const reviewer: AuthorInfo = { githubUsername: "bob", firstName: "Bob" };
  const pullyDataWithReviewer: PullyData = { known_authors: [reviewer] };

  const adapter: GithubAdapter = {
    ...makeAdapter(),
    platform_methods: {
      ...makeAdapter().platform_methods,
      getPrReviews: async () => [
        {
          author: reviewer,
          time: new Date(),
          state: "approved" as ReviewerState,
        },
      ],
    },
  };

  const result = await constructSlackMessage(
    adapter,
    { ...pullyOptions, PULLY_HIDE_REVIEWS_WHEN_PR_CLOSED: true },
    pullyDataWithReviewer,
    prAuthor,
    "My PR",
    11,
    "open",
    "owner",
    "repo",
    "https://github.com/owner/repo/pull/11",
  );

  assertEquals(
    result,
    ":github-pr: <https://github.com/owner/repo/pull/11|[owner/repo]> My PR (#11)  by Alice | :github-approve: Bob ",
  );
});

test("review status is on a second line when PULLY_REVIEW_STATUS_ON_NEW_LINE is set", async () => {
  const prAuthor: AuthorInfo = { githubUsername: "alice", firstName: "Alice" };
  const reviewer: AuthorInfo = { githubUsername: "bob", firstName: "Bob" };
  const pullyDataWithReviewer: PullyData = { known_authors: [reviewer] };

  const adapter: GithubAdapter = {
    ...makeAdapter(),
    platform_methods: {
      ...makeAdapter().platform_methods,
      getPrReviews: async () => [
        {
          author: reviewer,
          time: new Date(),
          state: "approved" as ReviewerState,
        },
      ],
    },
  };

  const result = await constructSlackMessage(
    adapter,
    { ...pullyOptions, PULLY_REVIEW_STATUS_ON_NEW_LINE: true },
    pullyDataWithReviewer,
    prAuthor,
    "My PR",
    8,
    "open",
    "owner",
    "repo",
    "https://github.com/owner/repo/pull/8",
  );

  assertEquals(
    result,
    ":github-pr: <https://github.com/owner/repo/pull/8|[owner/repo]> My PR (#8)  by Alice\n:github-approve: Bob ",
  );
});
