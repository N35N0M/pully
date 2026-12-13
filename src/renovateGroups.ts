export const RENOVATE_LABEL = "renovate";
const MAX_REMINDERS = 5;

export type OpenPullRequest = {
  number: number;
  title: string;
  htmlUrl: string;
  labels: string[];
  createdAt: string;
  draft: boolean;
};

export type RenovateGroupState = {
  timestamp?: string;
  reminderTimestamps: string[];
  pullRequestNumbers?: number[];
};

export type RenovateGroupPlatform = {
  getRenovateGroupState: (date: string) => Promise<RenovateGroupState>;
  updateRenovateGroupState: (date: string, state: RenovateGroupState) => Promise<void>;
  getExistingMessageTimestamp: (prNumber: number) => Promise<string | undefined>;
  getReminderTimestampsForPr: (prNumber: number) => Promise<string[]>;
  clearSlackMessageForPr: (prNumber: number) => Promise<void>;
};

export type RenovateSlackMethods = {
  post: (message: string) => Promise<string | undefined>;
  update: (timestamp: string, message: string) => Promise<void>;
  reply: (message: string, threadTimestamp: string) => Promise<string | undefined>;
  delete: (timestamp: string) => Promise<void>;
};

export const getPullRequestDate = (createdAt: string): string => {
  const timestamp = Date.parse(createdAt);
  if (Number.isNaN(timestamp)) {
    throw new Error(`Invalid pull request creation date: ${createdAt}`);
  }
  return new Date(timestamp).toISOString().slice(0, 10);
};

export const isRenovatePullRequest = (pullRequest: OpenPullRequest): boolean =>
  pullRequest.labels.some((label) => label.toLowerCase() === RENOVATE_LABEL);

export const groupRenovatePullRequests = (
  pullRequests: OpenPullRequest[],
): Map<string, OpenPullRequest[]> => {
  const groups = new Map<string, OpenPullRequest[]>();
  for (const pullRequest of pullRequests) {
    if (!isRenovatePullRequest(pullRequest)) continue;
    const date = getPullRequestDate(pullRequest.createdAt);
    const group = groups.get(date) ?? [];
    group.push(pullRequest);
    groups.set(date, group);
  }
  return groups;
};

const formatDate = (date: string, includeFullYear: boolean): string =>
  `${date.slice(8, 10)}.${date.slice(5, 7)}.${includeFullYear ? date.slice(0, 4) : date.slice(2, 4)}`;

const getSearchUrl = (repository: string, date: string, openOnly: boolean): string => {
  const query = [
    "is:pr",
    ...(openOnly ? ["is:open"] : []),
    `label:${RENOVATE_LABEL}`,
    `created:${date}`,
  ].join(" ");
  return `https://github.com/${repository}/pulls?q=${encodeURIComponent(query)}`;
};

const getRepositoryLink = (repository: string, date: string, openOnly: boolean): string => {
  const repoName = repository.slice(repository.lastIndexOf("/") + 1);
  return `<${getSearchUrl(repository, date, openOnly)}|${repoName}>`;
};

const groupMessage = (
  repository: string,
  date: string,
  openPullRequestCount: number,
  completedPullRequestCount: number,
): string =>
  `:robot_face: ${getRepositoryLink(repository, date, true)} Renovate has ${openPullRequestCount} open update${openPullRequestCount === 1 ? "" : "s"} created ${formatDate(date, false)} (${completedPullRequestCount} completed PR${completedPullRequestCount === 1 ? "" : "s"})`;

const reminderMessage = (
  repository: string,
  date: string,
  openPullRequestCount: number,
  completedPullRequestCount: number,
): string =>
  `:rowboat: ${getRepositoryLink(repository, date, true)} There are still ${openPullRequestCount} Renovate update${openPullRequestCount === 1 ? "" : "s"} from ${formatDate(date, true)} waiting to be addressed (${completedPullRequestCount} completed PR${completedPullRequestCount === 1 ? "" : "s"})!`;

const completedMessage = (repository: string, date: string, pullRequestCount: number): string =>
  `:sparkles: ~${getRepositoryLink(repository, date, false)} All ${pullRequestCount} Renovate update${pullRequestCount === 1 ? "" : "s"} created ${formatDate(date, false)} have been addressed (${pullRequestCount} completed PR${pullRequestCount === 1 ? "" : "s"})~ :sparkles:`;

const requireTimestamp = (timestamp: string | undefined, operation: string): string => {
  if (!timestamp) throw new Error(`Slack did not return a timestamp for ${operation}`);
  return timestamp;
};

export const syncRenovateGroup = async (
  repository: string,
  date: string,
  openPullRequests: OpenPullRequest[],
  legacyPullRequests: OpenPullRequest[],
  platform: RenovateGroupPlatform,
  slack: RenovateSlackMethods,
  postReminder: boolean,
  removedPullRequestNumbers: number[] = [],
): Promise<void> => {
  const uniqueLegacyPullRequests = new Map<number, OpenPullRequest>();
  for (const pullRequest of [...openPullRequests, ...legacyPullRequests]) {
    uniqueLegacyPullRequests.set(pullRequest.number, pullRequest);
  }

  for (const pullRequest of uniqueLegacyPullRequests.values()) {
    const [messageTimestamp, reminderTimestamps] = await Promise.all([
      platform.getExistingMessageTimestamp(pullRequest.number),
      platform.getReminderTimestampsForPr(pullRequest.number),
    ]);
    for (const timestamp of reminderTimestamps) await slack.delete(timestamp);
    if (messageTimestamp) await slack.delete(messageTimestamp);
    if (messageTimestamp || reminderTimestamps.length > 0) {
      await platform.clearSlackMessageForPr(pullRequest.number);
    }
  }

  const groupState = await platform.getRenovateGroupState(date);
  const previousPullRequestNumbers = groupState.pullRequestNumbers ?? [];
  const removedNumbers = new Set(removedPullRequestNumbers);
  const pullRequestNumbers = [
    ...new Set([
      ...previousPullRequestNumbers.filter((number) => !removedNumbers.has(number)),
      ...openPullRequests
        .map((pullRequest) => pullRequest.number)
        .filter((number) => !removedNumbers.has(number)),
      ...legacyPullRequests
        .map((pullRequest) => pullRequest.number)
        .filter((number) => !removedNumbers.has(number)),
    ]),
  ].sort((a, b) => a - b);
  const pullRequestNumbersChanged =
    pullRequestNumbers.length !== previousPullRequestNumbers.length ||
    pullRequestNumbers.some((number, index) => number !== previousPullRequestNumbers[index]);
  const completedPullRequestCount = pullRequestNumbers.length - openPullRequests.length;
  groupState.pullRequestNumbers = pullRequestNumbers;

  if (openPullRequests.length === 0) {
    for (const timestamp of groupState.reminderTimestamps) await slack.delete(timestamp);
    if (groupState.timestamp) {
      if (removedNumbers.size > 0) {
        await slack.delete(groupState.timestamp);
      } else {
        await slack.update(
          groupState.timestamp,
          completedMessage(repository, date, pullRequestNumbers.length),
        );
      }
    }
    if (
      groupState.timestamp ||
      groupState.reminderTimestamps.length > 0 ||
      pullRequestNumbersChanged
    ) {
      await platform.updateRenovateGroupState(
        date,
        removedNumbers.size > 0
          ? { reminderTimestamps: [], pullRequestNumbers: [] }
          : { ...groupState, reminderTimestamps: [] },
      );
    }
    return;
  }

  const text = groupMessage(repository, date, openPullRequests.length, completedPullRequestCount);
  let timestamp = groupState.timestamp;
  const newMessage = !timestamp;
  if (timestamp) {
    await slack.update(timestamp, text);
  } else {
    timestamp = requireTimestamp(await slack.post(text), "Renovate group message");
    groupState.timestamp = timestamp;
    await platform.updateRenovateGroupState(date, groupState);
  }

  if (!newMessage && pullRequestNumbersChanged) {
    await platform.updateRenovateGroupState(date, groupState);
  }

  if (postReminder && groupState.reminderTimestamps.length < MAX_REMINDERS) {
    const reminderTimestamp = requireTimestamp(
      await slack.reply(
        reminderMessage(repository, date, openPullRequests.length, completedPullRequestCount),
        timestamp,
      ),
      "Renovate group reminder",
    );
    groupState.reminderTimestamps.push(reminderTimestamp);
    await platform.updateRenovateGroupState(date, groupState);
  }
};
