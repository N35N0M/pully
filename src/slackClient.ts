const SLACK_API = "https://slack.com/api";

const slackPost = async (token: string, endpoint: string, body: Record<string, string>) => {
  const res = await fetch(`${SLACK_API}/${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as { ok?: boolean; error?: string; ts?: string };
  if (!res.ok || data.ok === false) {
    throw new Error(`Slack ${endpoint} failed: ${data.error ?? res.statusText}`);
  }
  return data;
};

export const chatPostMessage = async (
  token: string,
  channel: string,
  text: string,
): Promise<string | undefined> => {
  const data = await slackPost(token, "chat.postMessage", { channel, text });
  return data.ts;
};

export const chatPostMessageInThread = async (
  token: string,
  channel: string,
  text: string,
  threadTs: string,
): Promise<string | undefined> => {
  const data = await slackPost(token, "chat.postMessage", {
    channel,
    text,
    thread_ts: threadTs,
    reply_broadcast: "true",
  });
  return data.ts;
};

export const chatUpdate = async (
  token: string,
  channel: string,
  ts: string,
  text: string,
): Promise<void> => {
  await slackPost(token, "chat.update", { channel, ts, text });
};

export const chatDelete = async (token: string, channel: string, ts: string): Promise<void> => {
  await slackPost(token, "chat.delete", { channel, ts });
};
