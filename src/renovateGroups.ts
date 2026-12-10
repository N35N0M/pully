export const RENOVATE_BRANCH_PREFIX = "renovate/";
const MAX_REMINDERS = 5;

export type OpenPullRequest = {
  number: number;
  title: string;
  htmlUrl: string;
  headRef: string;
  createdAt: string;
  draft: boolean;
};

export type RenovateGroupState = {
  timestamp?: string;
  reminderTimestamps: string[];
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
  pullRequest.headRef.startsWith(RENOVATE_BRANCH_PREFIX);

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

const groupMessage = (date: string, pullRequests: OpenPullRequest[]): string =>
  [
    `:package: Renovate updates opened on ${date} (UTC):`,
    ...pullRequests
      .slice()
      .sort((a, b) => a.number - b.number)
      .map(
        (pullRequest) =>
          `- <${pullRequest.htmlUrl}|${pullRequest.title.replaceAll(">", "")}> (#${pullRequest.number})`,
      ),
  ].join("\n");

const requireTimestamp = (timestamp: string | undefined, operation: string): string => {
  if (!timestamp) throw new Error(`Slack did not return a timestamp for ${operation}`);
  return timestamp;
};

export const syncRenovateGroup = async (
  date: string,
  openPullRequests: OpenPullRequest[],
  legacyPullRequests: OpenPullRequest[],
  platform: RenovateGroupPlatform,
  slack: RenovateSlackMethods,
  postReminder: boolean,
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
  if (openPullRequests.length === 0) {
    for (const timestamp of groupState.reminderTimestamps) await slack.delete(timestamp);
    if (groupState.timestamp) await slack.delete(groupState.timestamp);
    if (groupState.timestamp || groupState.reminderTimestamps.length > 0) {
      await platform.updateRenovateGroupState(date, { reminderTimestamps: [] });
    }
    return;
  }

  const text = groupMessage(date, openPullRequests);
  let timestamp = groupState.timestamp;
  if (timestamp) {
    await slack.update(timestamp, text);
  } else {
    timestamp = requireTimestamp(await slack.post(text), "Renovate group message");
    groupState.timestamp = timestamp;
    await platform.updateRenovateGroupState(date, groupState);
  }

  if (postReminder && groupState.reminderTimestamps.length < MAX_REMINDERS) {
    const reminder = `:package: ${openPullRequests.length} Renovate update${openPullRequests.length === 1 ? "" : "s"} from ${date} (UTC) ${openPullRequests.length === 1 ? "remains" : "remain"} open.`;
    const reminderTimestamp = requireTimestamp(
      await slack.reply(reminder, timestamp),
      "Renovate group reminder",
    );
    groupState.reminderTimestamps.push(reminderTimestamp);
    await platform.updateRenovateGroupState(date, groupState);
  }
};
