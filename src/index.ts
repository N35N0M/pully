// TODO: Need cleanup support after a PR is merged to avoid having lots of dead files in state
// TODO: We need history from time to time
// TODO: Opt-in daily summary in the morning of workdays

import type {
  PullRequestClosedEvent,
  PullRequestConvertedToDraftEvent,
  PullRequestEditedEvent,
  PullRequestEvent,
  PullRequestLabeledEvent,
  PullRequestOpenedEvent,
  PullRequestReadyForReviewEvent,
  PullRequestReopenedEvent,
  PullRequestReviewRequestedEvent,
  PullRequestReviewSubmittedEvent,
  PullRequestUnlabeledEvent,
} from "@octokit/webhooks-types";
import { chatDelete, chatPostMessage, chatPostMessageInThread, chatUpdate } from "./slackClient.ts";
import assert from "node:assert";
import { Octokit, RequestError } from "octokit";
import * as core from "@actions/core";
import * as github from "@actions/github";
import { constructSlackMessage } from "./constructSlackMessage.ts";
import { GithubAdapter } from "./GithubAdapter.ts";
import { PullyOptions } from "./PullyOptions.ts";
import { PullyData } from "./PullyData.ts";
import { AuthorInfo } from "./AuthorInfo.ts";
import { PrState } from "./PrState.ts";
import { getAuthorInfoFromGithubLogin } from "./getAuthorInfoFromGithubLogin.ts";
import { bumpExistingPrsWithoutReview } from "./bumpExistingPrsWithoutReview.ts";
import { isTitleDraft } from "./isTitleDraft.ts";
import { deleteRemindersOnSignificantReview } from "./deleteRemindersOnSignificantReview.ts";
import {
  getPullRequestDate,
  groupRenovatePullRequests,
  isRenovatePullRequest,
  OpenPullRequest,
  RENOVATE_LABEL,
  RenovateGroupState,
  syncRenovateGroup,
} from "./renovateGroups.ts";

export type ReviewerState =
  | "approved"
  | "requested-changes"
  | "review_requested"
  | "commented"
  | "dismissed";

export type GithubUsername = string;
const postToSlack = async (
  slackMessageContent: string,
  prNumber: number,
  isDraft: boolean,
  githubAdapter: GithubAdapter,
  pullyOptions: PullyOptions,
) => {
  const postingInitialDraftsRequested = core.getInput("POST_INITIAL_DRAFT") !== "";

  let existingMessageTimestamp: string | undefined =
    await githubAdapter.platform_methods.getExistingMessageTimestamp(prNumber);

  // Well, initial for Pully anyway.
  const isInitialDraft = isDraft && existingMessageTimestamp === undefined;
  if (isInitialDraft && !postingInitialDraftsRequested) {
    return;
  }

  if (existingMessageTimestamp) {
    await chatUpdate(
      pullyOptions.PULLY_SLACK_TOKEN,
      pullyOptions.PULLY_SLACK_CHANNEL,
      existingMessageTimestamp,
      slackMessageContent,
    );
  } else {
    const ts = await chatPostMessage(
      pullyOptions.PULLY_SLACK_TOKEN,
      pullyOptions.PULLY_SLACK_CHANNEL,
      slackMessageContent,
    );
    if (ts) {
      await githubAdapter.platform_methods.updateSlackMessageTimestampForPr(prNumber, ts);
    }
  }
};

const toOpenPullRequest = (pullRequest: {
  number: number;
  title: string;
  html_url: string;
  labels: { name: string | null }[];
  created_at: string;
  draft: boolean;
}): OpenPullRequest => ({
  number: pullRequest.number,
  title: pullRequest.title,
  htmlUrl: pullRequest.html_url,
  labels: pullRequest.labels.flatMap((label) => (label.name ? [label.name] : [])),
  createdAt: pullRequest.created_at,
  draft: pullRequest.draft,
});

const createRenovateSlackMethods = (pullyOptions: PullyOptions) => ({
  post: (message: string) =>
    chatPostMessage(pullyOptions.PULLY_SLACK_TOKEN, pullyOptions.PULLY_SLACK_CHANNEL, message),
  update: (timestamp: string, message: string) =>
    chatUpdate(
      pullyOptions.PULLY_SLACK_TOKEN,
      pullyOptions.PULLY_SLACK_CHANNEL,
      timestamp,
      message,
    ),
  reply: (message: string, threadTimestamp: string) =>
    chatPostMessageInThread(
      pullyOptions.PULLY_SLACK_TOKEN,
      pullyOptions.PULLY_SLACK_CHANNEL,
      message,
      threadTimestamp,
    ),
  delete: (timestamp: string) =>
    chatDelete(pullyOptions.PULLY_SLACK_TOKEN, pullyOptions.PULLY_SLACK_CHANNEL, timestamp),
});

const syncRenovatePullRequest = async (
  pullRequest: OpenPullRequest,
  isOpen: boolean,
  githubAdapter: GithubAdapter,
  pullyOptions: PullyOptions,
) => {
  const date = getPullRequestDate(pullRequest.createdAt);
  const openPullRequests = (await githubAdapter.platform_methods.listOpenPrs()).filter(
    (openPullRequest) =>
      isRenovatePullRequest(openPullRequest) &&
      getPullRequestDate(openPullRequest.createdAt) === date,
  );
  if (
    isOpen &&
    !openPullRequests.some((openPullRequest) => openPullRequest.number === pullRequest.number)
  ) {
    openPullRequests.push(pullRequest);
  }

  await syncRenovateGroup(
    `${githubAdapter.GITHUB_REPOSITORY_OWNER}/${githubAdapter.GITHUB_REPOSITORY}`,
    date,
    openPullRequests,
    [pullRequest],
    githubAdapter.platform_methods,
    createRenovateSlackMethods(pullyOptions),
    false,
  );
};

const syncRenovatePullRequestLabelRemoval = async (
  pullRequest: OpenPullRequest,
  githubAdapter: GithubAdapter,
  pullyOptions: PullyOptions,
) => {
  const date = getPullRequestDate(pullRequest.createdAt);
  const groupState = await githubAdapter.platform_methods.getRenovateGroupState(date);
  const hadRenovateGroupMessage =
    groupState.pullRequestNumbers?.includes(pullRequest.number) ??
    (groupState.timestamp !== undefined &&
      (await githubAdapter.platform_methods.getExistingMessageTimestamp(pullRequest.number)) ===
        "");
  if (!hadRenovateGroupMessage) return;

  const openPullRequests = (await githubAdapter.platform_methods.listOpenPrs()).filter(
    (openPullRequest) =>
      isRenovatePullRequest(openPullRequest) &&
      getPullRequestDate(openPullRequest.createdAt) === date,
  );
  await syncRenovateGroup(
    `${githubAdapter.GITHUB_REPOSITORY_OWNER}/${githubAdapter.GITHUB_REPOSITORY}`,
    date,
    openPullRequests,
    [pullRequest],
    githubAdapter.platform_methods,
    createRenovateSlackMethods(pullyOptions),
    false,
    [pullRequest.number],
  );
};

const handlePullRequestUnlabeled = async (
  pullyUserConfig: PullyData,
  payload: PullRequestUnlabeledEvent,
  githubAdapter: GithubAdapter,
  pullyOptions: PullyOptions,
) => {
  if (
    pullyOptions.PULLY_ENABLE_RENOVATE_GROUPING &&
    payload.label.name.toLowerCase() === RENOVATE_LABEL
  ) {
    await syncRenovatePullRequestLabelRemoval(
      toOpenPullRequest(payload.pull_request),
      githubAdapter,
      pullyOptions,
    );
  }
  await handlePullRequestGeneric(pullyUserConfig, payload, githubAdapter, pullyOptions);
};

const handlePullRequestReviewSubmitted = async (
  pullyUserConfig: PullyData,
  payload: PullRequestReviewSubmittedEvent,
  github_adapter: GithubAdapter,
  pully_options: PullyOptions,
) => {
  core.info("Received a pull request review submitted event");

  const prData = payload.pull_request;
  const pullRequest = toOpenPullRequest(prData);
  if (pully_options.PULLY_ENABLE_RENOVATE_GROUPING && isRenovatePullRequest(pullRequest)) {
    await syncRenovatePullRequest(
      pullRequest,
      prData.state === "open" && !prData.merged_at,
      github_adapter,
      pully_options,
    );
    return;
  }

  const prAuthor = getAuthorInfoFromGithubLogin(
    pullyUserConfig.known_authors,
    payload.pull_request.user?.login ?? "undefined",
  );

  let prStatus: PrState = prData.state;
  // Handle special states
  if (!prData.merged_at && prData.state == "closed") {
    prStatus = "closed";
  } else if (!!prData.merged_at) {
    prStatus = "merged";
  } else if (prData.draft || isTitleDraft(prData.title)) {
    prStatus = "draft";
  }

  await deleteRemindersOnSignificantReview(
    payload.review.state,
    prData.number,
    github_adapter.platform_methods,
    (timestamps) => deleteSlackMessages(timestamps, pully_options),
  );

  const slackMessage = await constructSlackMessage(
    github_adapter,
    pully_options,
    pullyUserConfig,
    prAuthor,
    prData.title,
    prData.number,
    prStatus,
    payload.repository.owner.login,
    payload.repository.name,
    prData.html_url,
    undefined,
    undefined,
  );

  await postToSlack(
    slackMessage,
    prData.number,
    prStatus === "draft",
    github_adapter,
    pully_options,
  );
};

const handlePullRequestReviewRequested = async (
  pullyUserConfig: PullyData,
  payload: PullRequestReviewRequestedEvent,
  github_adapter: GithubAdapter,
  pully_options: PullyOptions,
) => {
  handlePullRequestGeneric(pullyUserConfig, payload, github_adapter, pully_options);
};

const handlePullRequestGeneric = async (
  pullyUserConfig: PullyData,
  payload: PullRequestEvent,
  github_adapter: GithubAdapter,
  pully_options: PullyOptions,
) => {
  const prData = payload.pull_request;
  const pullRequest = toOpenPullRequest(prData);
  if (pully_options.PULLY_ENABLE_RENOVATE_GROUPING && isRenovatePullRequest(pullRequest)) {
    await syncRenovatePullRequest(
      pullRequest,
      prData.state === "open" && !prData.merged,
      github_adapter,
      pully_options,
    );
    return;
  }

  const author = getAuthorInfoFromGithubLogin(pullyUserConfig.known_authors, prData.user.login);

  let prStatus: PrState = prData.state;

  // Handle special states
  if (!prData.merged && prStatus == "closed") {
    prStatus = "closed";
  } else if (!!prData.merged) {
    prStatus = "merged";
  } else if (prData.draft || isTitleDraft(prData.title)) {
    prStatus = "draft";
  }

  const slackMessage = await constructSlackMessage(
    github_adapter,
    pully_options,
    pullyUserConfig,
    author,
    prData.title,
    prData.number,
    prStatus,
    payload.repository.owner.login,
    payload.repository.name,
    prData.html_url,
    prData.additions,
    prData.deletions,
  );
  await postToSlack(
    slackMessage,
    prData.number,
    prStatus === "draft",
    github_adapter,
    pully_options,
  );
};

const handlePullRequestOpened = async (
  pullyUserConfig: PullyData,
  payload: PullRequestOpenedEvent,
  github_adapter: GithubAdapter,
  pully_options: PullyOptions,
) => {
  core.info(`Received a pull request open event for #${payload.pull_request.url}`);
  await handlePullRequestGeneric(pullyUserConfig, payload, github_adapter, pully_options);
};

const handlePullRequestReopened = async (
  pullyUserConfig: PullyData,
  payload: PullRequestReopenedEvent,
  github_adapter: GithubAdapter,
  pully_options: PullyOptions,
) => {
  core.info(`Received a pull request reopened event for #${payload.pull_request.url}`);
  await handlePullRequestGeneric(pullyUserConfig, payload, github_adapter, pully_options);
};

const handlePullRequestEdited = async (
  pullyUserConfig: PullyData,
  payload: PullRequestEditedEvent,
  github_adapter: GithubAdapter,
  pully_options: PullyOptions,
) => {
  core.info(`Received a pull request edited event for #${payload.pull_request.url}`);
  await handlePullRequestGeneric(pullyUserConfig, payload, github_adapter, pully_options);
};

const handlePullRequestConvertedToDraft = async (
  pullyUserConfig: PullyData,
  payload: PullRequestConvertedToDraftEvent,
  github_adapter: GithubAdapter,
  pully_options: PullyOptions,
) => {
  core.info(`Received a pull request converted to draft event for #${payload.pull_request.url}`);
  await handlePullRequestGeneric(pullyUserConfig, payload, github_adapter, pully_options);
};

const handlePullRequestReadyForReview = async (
  pullyUserConfig: PullyData,
  payload: PullRequestReadyForReviewEvent,
  github_adapter: GithubAdapter,
  pully_options: PullyOptions,
) => {
  core.info(`Received a pull request ready for review event for #${payload.pull_request.url}`);
  await handlePullRequestGeneric(pullyUserConfig, payload, github_adapter, pully_options);
};

const deleteSlackMessages = async (timestamps: string[], pullyOptions: PullyOptions) => {
  for (const ts of timestamps) {
    await chatDelete(pullyOptions.PULLY_SLACK_TOKEN, pullyOptions.PULLY_SLACK_CHANNEL, ts);
  }
};

const handlePullRequestClosed = async (
  pullyUserConfig: PullyData,
  payload: PullRequestClosedEvent,
  github_adapter: GithubAdapter,
  pully_options: PullyOptions,
) => {
  core.info(`Received a pull request closed event for ${payload.pull_request.url}`);
  const pullRequest = toOpenPullRequest(payload.pull_request);
  if (pully_options.PULLY_ENABLE_RENOVATE_GROUPING && isRenovatePullRequest(pullRequest)) {
    await syncRenovatePullRequest(pullRequest, false, github_adapter, pully_options);
    return;
  }

  await handlePullRequestGeneric(pullyUserConfig, payload, github_adapter, pully_options);

  const reminderTimestamps = await github_adapter.platform_methods.getReminderTimestampsForPr(
    payload.pull_request.number,
  );
  await deleteSlackMessages(reminderTimestamps, pully_options);
  await github_adapter.platform_methods.clearReminderTimestampsForPr(payload.pull_request.number);
};

export interface PlatformMethods {
  /**
   * Ask the Git platform:
   * List all reviews already submitted for the PR number
   */
  getPrReviews: (
    pullyRepoCache: PullyData,
    prNumber: number,
  ) => Promise<
    {
      author: AuthorInfo;
      time: Date;
      state: ReviewerState;
    }[]
  >;

  /**
   * Ask the Git platform:
   * Which users has the author requested a review from (if any), and not gotten a review from yet?
   *
   * Meaning: if the author requested a review from a user, and a user SINCE has provided a review,
   * they shall not be listed here
   */
  getReviewsRequestedForPr: (pullyRepoCache: PullyData, prNumber: number) => Promise<AuthorInfo[]>;

  /**
   * Gets the existing slack message timestamp for a given PR. This is slack's mechanism for updating existing messages.
   *
   * If undefined, we havent posted to slack about this PR yet.
   * If defined, we have posted to slack regarding this PR and this is the message timestamp related to it.
   */
  getExistingMessageTimestamp: (prNumber: number) => Promise<string | undefined>;

  updateSlackMessageTimestampForPr: (prNumber: number, timestamp: string) => Promise<undefined>;

  addReminderTimestampForPr: (prNumber: number, timestamp: string) => Promise<void>;

  getReminderTimestampsForPr: (prNumber: number) => Promise<string[]>;

  clearReminderTimestampsForPr: (prNumber: number) => Promise<void>;

  clearSlackMessageForPr: (prNumber: number) => Promise<void>;

  getRenovateGroupState: (date: string) => Promise<RenovateGroupState>;

  updateRenovateGroupState: (date: string, state: RenovateGroupState) => Promise<void>;

  loadPullyUserConfig: () => Promise<PullyData>;

  listOpenPrs: () => Promise<OpenPullRequest[]>;
}

const main = () => {
  const eventName = github.context.eventName;
  core.info(`The eventName: ${eventName}`);
  core.info(`${github.context}`);

  // Environment variables
  // TODO: Make sure not to require github if we are actually making this vendor-agnostic at some point..
  const GITHUB_REPOSITORY_OWNER = github.context.payload.repository?.owner.login;
  const GITHUB_REPOSITORY = github.context.payload.repository?.name;
  const GITHUB_TOKEN = core.getInput("GITHUB_TOKEN");

  assert(
    !!GITHUB_TOKEN,
    "GITHUB_TOKEN was undefined in the environment! This must be set to a token with read and write access to the repo's pully-persistent-state-do-not-use-for-coding branch",
  );
  assert(
    !!GITHUB_REPOSITORY_OWNER,
    "GITHUB_REPOSITORY_OWNER, i.e. the owner of the repo this is running for, was unexpectedly undefined in the runtime environment!",
  );
  assert(
    !!GITHUB_REPOSITORY,
    "GITHUB_REPOSITORY, i.e. <owner/reponame> from github, was unexpectedly undefined in the runtime environment.",
  );

  const PULLY_SLACK_TOKEN = core.getInput("PULLY_SLACK_TOKEN");
  const PULLY_SLACK_CHANNEL = core.getInput("PULLY_SLACK_CHANNEL");
  assert(!!PULLY_SLACK_TOKEN, "PULLY_SLACK_TOKEN was not defined in the environment");
  assert(
    !!PULLY_SLACK_CHANNEL,
    "PULLY_SLACK_CHANNEL (the slack channel id) was not defined in the environment",
  );

  const pullyOptions: PullyOptions = {
    PULLY_SLACK_CHANNEL: PULLY_SLACK_CHANNEL,
    PULLY_SLACK_TOKEN: PULLY_SLACK_TOKEN,
    PULLY_HIDE_REPOSITORY_OWNER_IN_SLACK_MESSAGE:
      core.getInput("PULLY_HIDE_REPOSITORY_OWNER_IN_SLACK_MESSAGE") !== "",
    PULLY_REVIEW_STATUS_ON_NEW_LINE: core.getInput("PULLY_REVIEW_STATUS_ON_NEW_LINE") !== "",
    PULLY_HIDE_REVIEWS_WHEN_PR_CLOSED: core.getInput("PULLY_HIDE_REVIEWS_WHEN_PR_CLOSED") !== "",
    PULLY_ENABLE_RENOVATE_GROUPING: core.getBooleanInput("PULLY_ENABLE_RENOVATE_GROUPING"),
  };

  const ensurePullyStateBranch = async (octokit: Octokit) => {
    try {
      await octokit.request("GET /repos/{owner}/{repo}/commits/{branch}", {
        owner: GITHUB_REPOSITORY_OWNER,
        repo: GITHUB_REPOSITORY,
        branch: "refs/heads/pullystate",
      });
    } catch (error: unknown) {
      if (!(error instanceof RequestError) || error.status !== 422) throw error;

      const emptyTreeSha = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
      const commit = await octokit.request("POST /repos/{owner}/{repo}/git/commits", {
        owner: GITHUB_REPOSITORY_OWNER,
        repo: GITHUB_REPOSITORY,
        message: "Initialize Pully state",
        tree: emptyTreeSha,
        parents: [],
      });
      await octokit.request("POST /repos/{owner}/{repo}/git/refs", {
        owner: GITHUB_REPOSITORY_OWNER,
        repo: GITHUB_REPOSITORY,
        ref: "refs/heads/pullystate",
        sha: commit.data.sha,
      });
    }
  };

  const githubAdapter: GithubAdapter = {
    GITHUB_TOKEN: GITHUB_TOKEN,
    GITHUB_REPOSITORY: GITHUB_REPOSITORY,
    GITHUB_REPOSITORY_OWNER: GITHUB_REPOSITORY_OWNER,
    platform_methods: {
      getReviewsRequestedForPr: async (pullyData, prNumber) => {
        const octokit = new Octokit({ auth: GITHUB_TOKEN });

        const reviewRequests = await octokit.request(
          "GET /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers",
          {
            owner: GITHUB_REPOSITORY_OWNER,
            repo: GITHUB_REPOSITORY,
            pull_number: prNumber,
            headers: {
              "X-GitHub-Api-Version": "2022-11-28",
            },
          },
        );

        return reviewRequests.data.users.map((value) => {
          return getAuthorInfoFromGithubLogin(pullyData.known_authors, value.login);
        });
      },
      getPrReviews: async (pullyData, prNumber) => {
        const octokit = new Octokit({ auth: GITHUB_TOKEN });
        const prReviews = await octokit.request(
          "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
          {
            owner: GITHUB_REPOSITORY_OWNER,
            repo: GITHUB_REPOSITORY,
            pull_number: prNumber,
            headers: {
              "X-GitHub-Api-Version": "2022-11-28",
            },
          },
        );

        return prReviews.data.map((value) => {
          let reviewType: ReviewerState = "dismissed";

          if (value.state === "APPROVED") {
            reviewType = "approved";
          } else if (value.state === "CHANGES_REQUESTED") {
            reviewType = "requested-changes";
          } else if (value.state === "COMMENTED") {
            reviewType = "commented";
          }

          if (value.submitted_at === undefined) {
            throw Error("Review submitted at was unexpectedly undefined!");
          }

          return {
            author: getAuthorInfoFromGithubLogin(pullyData.known_authors, value.user!.login),
            time: new Date(value.submitted_at ?? 0),
            state: reviewType,
          };
        });
      },
      getExistingMessageTimestamp: async (prNumber) => {
        const octokit = new Octokit({ auth: GITHUB_TOKEN });
        const pullybranch = "pullystate";

        const messagePath = `messages/${githubAdapter.GITHUB_REPOSITORY_OWNER}_${githubAdapter.GITHUB_REPOSITORY}_${prNumber}.timestamp`;
        try {
          const pullyStateRaw = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
            repo: githubAdapter.GITHUB_REPOSITORY,
            owner: githubAdapter.GITHUB_REPOSITORY_OWNER,
            path: messagePath,
            ref: `refs/heads/${pullybranch}`,
          });

          const timestampFile: { timestamp: string } = JSON.parse(
            // @ts-expect-error need to assert that this is file somehow
            atob(pullyStateRaw.data.content),
          );
          return timestampFile.timestamp;
        } catch (error: unknown) {
          if (error instanceof RequestError && error.status === 404) return undefined;
          throw error;
        }
      },
      updateSlackMessageTimestampForPr: async (prNumber, timestamp) => {
        const octokit = new Octokit({ auth: GITHUB_TOKEN });
        const pullybranch = "pullystate";

        core.info("Check that orphan branch .pullystate exists first...");
        try {
          const response = await octokit.request("GET /repos/{owner}/{repo}/commits/{branch}", {
            owner: githubAdapter.GITHUB_REPOSITORY_OWNER,
            repo: githubAdapter.GITHUB_REPOSITORY,
            branch: `refs/heads/${pullybranch}`,
          });
          core.info("Assuming that pullystate exists...");
          core.info(`${response}`);
        } catch (e: unknown) {
          core.info(`${e}`);
          core.info("Threw error when listing commits in .pullystate....");
          if (e instanceof RequestError && e.status == 422) {
            core.info("Determined error was RequestError");
            core.info(
              "Determined that .pullystate branch doesnt exist with error code 422. Will try to create  it now...",
            );

            // Solution from https://github.com/orgs/community/discussions/24699#discussioncomment-3245102
            const SHA1_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
            const res = await octokit.request("POST /repos/{owner}/{repo}/git/commits", {
              owner: githubAdapter.GITHUB_REPOSITORY_OWNER,
              repo: githubAdapter.GITHUB_REPOSITORY,
              message: "orp branch initial commit",
              tree: SHA1_EMPTY_TREE,
              parents: [],
            });
            await octokit.request("POST /repos/{owner}/{repo}/git/refs", {
              owner: githubAdapter.GITHUB_REPOSITORY_OWNER,
              repo: githubAdapter.GITHUB_REPOSITORY,
              // If it doesn't start with 'refs' and have at least two slashes, it will be rejected.
              ref: `refs/heads/${pullybranch}`,
              sha: res.data.sha,
            });
          } else {
            core.info(
              "Got error when checking existance of .pullystate but not sure what went wrong...",
            );
            core.info(`${e}`);
          }
        }

        // Todo consolidate message path in the github interface
        const messagePath = `messages/${githubAdapter.GITHUB_REPOSITORY_OWNER}_${githubAdapter.GITHUB_REPOSITORY}_${prNumber}.timestamp`;
        let sha: string | undefined;
        try {
          const fileResponse = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
            owner: githubAdapter.GITHUB_REPOSITORY_OWNER,
            repo: githubAdapter.GITHUB_REPOSITORY,
            path: messagePath,
            ref: `refs/heads/${pullybranch}`,
          });
          if (!("sha" in fileResponse.data) || typeof fileResponse.data.sha !== "string") {
            throw new Error(`Pully message state for PR ${prNumber} has no file SHA`);
          }
          sha = fileResponse.data.sha;
        } catch (error: unknown) {
          if (!(error instanceof RequestError) || error.status !== 404) throw error;
        }

        await octokit.request("PUT /repos/{owner}/{repo}/contents/{path}", {
          owner: githubAdapter.GITHUB_REPOSITORY_OWNER,
          repo: githubAdapter.GITHUB_REPOSITORY,
          path: messagePath,
          branch: `refs/heads/${pullybranch}`,

          message: "Pully state update",
          committer: {
            name: "Pully",
            email: "kris@bitheim.no",
          },
          content: btoa(JSON.stringify({ timestamp: timestamp })),
          ...(sha ? { sha } : {}),
          headers: {
            "X-GitHub-Api-Version": "2022-11-28",
          },
        });
      },
      addReminderTimestampForPr: async (prNumber, timestamp) => {
        const octokit = new Octokit({ auth: GITHUB_TOKEN });
        const pullybranch = "pullystate";
        const messagePath = `messages/${githubAdapter.GITHUB_REPOSITORY_OWNER}_${githubAdapter.GITHUB_REPOSITORY}_${prNumber}.timestamp`;

        const fileResponse = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
          repo: githubAdapter.GITHUB_REPOSITORY,
          owner: githubAdapter.GITHUB_REPOSITORY_OWNER,
          path: messagePath,
          ref: `refs/heads/${pullybranch}`,
        });

        // @ts-expect-error need to assert that this is a file somehow
        const uncheckedContent = fileResponse.data.content;
        const currentContent: {
          timestamp: string;
          reminderTimestamps?: string[];
        } = JSON.parse(atob(uncheckedContent));
        // @ts-expect-error
        const sha: string = fileResponse.data.sha;

        await octokit.request("PUT /repos/{owner}/{repo}/contents/{path}", {
          owner: githubAdapter.GITHUB_REPOSITORY_OWNER,
          repo: githubAdapter.GITHUB_REPOSITORY,
          path: messagePath,
          branch: `refs/heads/${pullybranch}`,
          message: "Pully state update - reminder timestamp",
          committer: { name: "Pully", email: "kris@bitheim.no" },
          content: btoa(
            JSON.stringify({
              ...currentContent,
              reminderTimestamps: [...(currentContent.reminderTimestamps ?? []), timestamp],
            }),
          ),
          sha,
          headers: { "X-GitHub-Api-Version": "2022-11-28" },
        });
      },
      getReminderTimestampsForPr: async (prNumber) => {
        const octokit = new Octokit({ auth: GITHUB_TOKEN });
        const pullybranch = "pullystate";
        const messagePath = `messages/${githubAdapter.GITHUB_REPOSITORY_OWNER}_${githubAdapter.GITHUB_REPOSITORY}_${prNumber}.timestamp`;
        try {
          const fileResponse = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
            repo: githubAdapter.GITHUB_REPOSITORY,
            owner: githubAdapter.GITHUB_REPOSITORY_OWNER,
            path: messagePath,
            ref: `refs/heads/${pullybranch}`,
          });
          // @ts-expect-error need to assert that this is a file somehow
          const uncheckedContent = fileResponse.data.content;
          const content: { reminderTimestamps?: string[] } = JSON.parse(atob(uncheckedContent));
          return content.reminderTimestamps ?? [];
        } catch (error: unknown) {
          if (error instanceof RequestError && error.status === 404) return [];
          throw error;
        }
      },
      clearReminderTimestampsForPr: async (prNumber) => {
        const octokit = new Octokit({ auth: GITHUB_TOKEN });
        const pullybranch = "pullystate";
        const messagePath = `messages/${githubAdapter.GITHUB_REPOSITORY_OWNER}_${githubAdapter.GITHUB_REPOSITORY}_${prNumber}.timestamp`;
        const fileResponse = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
          repo: githubAdapter.GITHUB_REPOSITORY,
          owner: githubAdapter.GITHUB_REPOSITORY_OWNER,
          path: messagePath,
          ref: `refs/heads/${pullybranch}`,
        });
        // @ts-expect-error need to assert that this is a file somehow
        const uncheckedContent = fileResponse.data.content;

        const currentContent: {
          timestamp: string;
          reminderTimestamps?: string[];
        } = JSON.parse(atob(uncheckedContent));
        // @ts-expect-error
        const sha: string = fileResponse.data.sha;
        await octokit.request("PUT /repos/{owner}/{repo}/contents/{path}", {
          owner: githubAdapter.GITHUB_REPOSITORY_OWNER,
          repo: githubAdapter.GITHUB_REPOSITORY,
          path: messagePath,
          branch: `refs/heads/${pullybranch}`,
          message: "Pully state update - clear reminders",
          committer: { name: "Pully", email: "kris@bitheim.no" },
          content: btoa(JSON.stringify({ ...currentContent, reminderTimestamps: [] })),
          sha,
          headers: { "X-GitHub-Api-Version": "2022-11-28" },
        });
      },
      clearSlackMessageForPr: async (prNumber) => {
        const octokit = new Octokit({ auth: GITHUB_TOKEN });
        const messagePath = `messages/${GITHUB_REPOSITORY_OWNER}_${GITHUB_REPOSITORY}_${prNumber}.timestamp`;
        let fileResponse;
        try {
          fileResponse = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
            owner: GITHUB_REPOSITORY_OWNER,
            repo: GITHUB_REPOSITORY,
            path: messagePath,
            ref: "refs/heads/pullystate",
          });
        } catch (error: unknown) {
          if (error instanceof RequestError && error.status === 404) return;
          throw error;
        }

        if (!("content" in fileResponse.data) || typeof fileResponse.data.content !== "string") {
          throw new Error(`Pully message state for PR ${prNumber} is not a file`);
        }
        const currentContent: { timestamp: string; reminderTimestamps?: string[] } = JSON.parse(
          atob(fileResponse.data.content),
        );
        if (!("sha" in fileResponse.data) || typeof fileResponse.data.sha !== "string") {
          throw new Error(`Pully message state for PR ${prNumber} has no file SHA`);
        }
        const sha: string = fileResponse.data.sha;
        await octokit.request("PUT /repos/{owner}/{repo}/contents/{path}", {
          owner: GITHUB_REPOSITORY_OWNER,
          repo: GITHUB_REPOSITORY,
          path: messagePath,
          branch: "refs/heads/pullystate",
          message: "Pully state update - clear PR message",
          committer: { name: "Pully", email: "kris@bitheim.no" },
          content: btoa(
            JSON.stringify({ ...currentContent, timestamp: "", reminderTimestamps: [] }),
          ),
          sha,
          headers: { "X-GitHub-Api-Version": "2022-11-28" },
        });
      },
      getRenovateGroupState: async (date) => {
        const octokit = new Octokit({ auth: GITHUB_TOKEN });
        const groupPath = `messages/${GITHUB_REPOSITORY_OWNER}_${GITHUB_REPOSITORY}_renovate_${date}.timestamp`;
        try {
          const fileResponse = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
            owner: GITHUB_REPOSITORY_OWNER,
            repo: GITHUB_REPOSITORY,
            path: groupPath,
            ref: "refs/heads/pullystate",
          });
          if (!("content" in fileResponse.data) || typeof fileResponse.data.content !== "string") {
            throw new Error(`Renovate group state for ${date} is not a file`);
          }
          const state = JSON.parse(atob(fileResponse.data.content)) as RenovateGroupState;
          return {
            timestamp: state.timestamp,
            reminderTimestamps: state.reminderTimestamps ?? [],
            pullRequestNumbers: state.pullRequestNumbers ?? [],
          };
        } catch (error: unknown) {
          if (error instanceof RequestError && error.status === 404) {
            return { reminderTimestamps: [] };
          }
          throw error;
        }
      },
      updateRenovateGroupState: async (date, state) => {
        const octokit = new Octokit({ auth: GITHUB_TOKEN });
        const groupPath = `messages/${GITHUB_REPOSITORY_OWNER}_${GITHUB_REPOSITORY}_renovate_${date}.timestamp`;
        await ensurePullyStateBranch(octokit);

        let sha: string | undefined;
        try {
          const fileResponse = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
            owner: GITHUB_REPOSITORY_OWNER,
            repo: GITHUB_REPOSITORY,
            path: groupPath,
            ref: "refs/heads/pullystate",
          });
          if (!("sha" in fileResponse.data) || typeof fileResponse.data.sha !== "string") {
            throw new Error(`Renovate group state for ${date} has no file SHA`);
          }
          sha = fileResponse.data.sha;
        } catch (error: unknown) {
          if (!(error instanceof RequestError) || error.status !== 404) throw error;
        }

        await octokit.request("PUT /repos/{owner}/{repo}/contents/{path}", {
          owner: GITHUB_REPOSITORY_OWNER,
          repo: GITHUB_REPOSITORY,
          path: groupPath,
          branch: "refs/heads/pullystate",
          message: "Pully state update - Renovate group",
          committer: { name: "Pully", email: "kris@bitheim.no" },
          content: btoa(JSON.stringify(state)),
          ...(sha ? { sha } : {}),
          headers: { "X-GitHub-Api-Version": "2022-11-28" },
        });
      },
      listOpenPrs: async () => {
        const octokit = new Octokit({ auth: GITHUB_TOKEN });
        const pullRequests = await octokit.paginate("GET /repos/{owner}/{repo}/pulls", {
          owner: GITHUB_REPOSITORY_OWNER,
          repo: GITHUB_REPOSITORY,
          state: "open",
          per_page: 100,
        });
        return pullRequests.map((pullRequest) => ({
          number: pullRequest.number,
          title: pullRequest.title,
          htmlUrl: pullRequest.html_url,
          labels: pullRequest.labels.flatMap((label) => (label.name ? [label.name] : [])),
          createdAt: pullRequest.created_at,
          draft: pullRequest.draft ?? false,
        }));
      },
      loadPullyUserConfig: async () => {
        let repoData: PullyData;
        const octokit = new Octokit({ auth: GITHUB_TOKEN });
        try {
          // TODO: Should sanitize json data with a schema
          const pullyStateRaw = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
            repo: GITHUB_REPOSITORY,
            owner: GITHUB_REPOSITORY_OWNER,
            path: ".pully/userconfig.json",
            // By omitting the ref, the call should default to the default branch.
          });
          // @ts-expect-error need to assert that this is file somehow
          repoData = JSON.parse(atob(pullyStateRaw.data.content));
          return repoData;
        } catch (e) {
          core.info(`${e}`);
          return {
            known_authors: [],
          };
        }
      },
    },
  };

  githubAdapter.platform_methods.loadPullyUserConfig().then(async (repoData) => {
    if (eventName === "schedule") {
      const openPullRequests = await githubAdapter.platform_methods.listOpenPrs();
      await bumpExistingPrsWithoutReview(
        repoData,
        githubAdapter,
        pullyOptions,
        async (message, threadTs) => {
          return chatPostMessageInThread(
            pullyOptions.PULLY_SLACK_TOKEN,
            pullyOptions.PULLY_SLACK_CHANNEL,
            message,
            threadTs,
          );
        },
        openPullRequests,
      );
      if (pullyOptions.PULLY_ENABLE_RENOVATE_GROUPING) {
        for (const [date, pullRequests] of groupRenovatePullRequests(openPullRequests)) {
          await syncRenovateGroup(
            `${githubAdapter.GITHUB_REPOSITORY_OWNER}/${githubAdapter.GITHUB_REPOSITORY}`,
            date,
            pullRequests,
            [],
            githubAdapter.platform_methods,
            createRenovateSlackMethods(pullyOptions),
            true,
          );
        }
      }
      return;
    }

    const getEventData = ():
      | PullRequestReviewSubmittedEvent
      | PullRequestLabeledEvent
      | PullRequestUnlabeledEvent
      | PullRequestOpenedEvent
      | PullRequestReviewRequestedEvent
      | PullRequestClosedEvent
      | PullRequestReopenedEvent
      | PullRequestEditedEvent
      | PullRequestConvertedToDraftEvent
      | PullRequestReadyForReviewEvent => {
      let eventData:
        | PullRequestReviewSubmittedEvent
        | PullRequestLabeledEvent
        | PullRequestUnlabeledEvent
        | PullRequestOpenedEvent
        | PullRequestReviewRequestedEvent
        | PullRequestClosedEvent
        | PullRequestReopenedEvent
        | PullRequestEditedEvent
        | PullRequestConvertedToDraftEvent
        | PullRequestReadyForReviewEvent;

      // @ts-ignore TODO can we type narrow this to the correct type...?
      eventData = github.context.payload;

      return eventData;
    };

    const data = getEventData();

    // Then handle provided event payload (TODO to make this not strictly github based...)
    switch (data.action) {
      case "submitted":
        handlePullRequestReviewSubmitted(repoData, data, githubAdapter, pullyOptions);
        break;
      case "closed":
        handlePullRequestClosed(repoData, data, githubAdapter, pullyOptions);
        break;
      case "opened":
        handlePullRequestOpened(repoData, data, githubAdapter, pullyOptions);
        break;
      case "reopened":
        handlePullRequestReopened(repoData, data, githubAdapter, pullyOptions);
        break;
      case "review_requested":
        handlePullRequestReviewRequested(repoData, data, githubAdapter, pullyOptions);
        break;
      case "labeled":
        handlePullRequestGeneric(repoData, data, githubAdapter, pullyOptions);
        break;
      case "unlabeled":
        handlePullRequestUnlabeled(repoData, data, githubAdapter, pullyOptions);
        break;
      case "converted_to_draft":
        handlePullRequestConvertedToDraft(repoData, data, githubAdapter, pullyOptions);
        break;
      case "ready_for_review":
        handlePullRequestReadyForReview(repoData, data, githubAdapter, pullyOptions);
        break;
      case "edited":
        handlePullRequestEdited(repoData, data, githubAdapter, pullyOptions);
        break;
      default:
        core.info(`Got unknown event to handle: ${data}`);
    }
  });
};

main();
