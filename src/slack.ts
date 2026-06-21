import { config } from "./config.js";
import { log } from "./logger.js";

/**
 * Outbound Slack notifications via the Web API (chat.postMessage) using a bot
 * token. No-op when SLACK_BOT_TOKEN / SLACK_CHANNEL are unset, so the harness
 * runs fine without Slack. (A bot token is also the basis for future two-way
 * Socket Mode comms.)
 */
export async function notify(text: string): Promise<void> {
  if (!config.slackBotToken || !config.slackChannel) return;
  try {
    const res = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        authorization: `Bearer ${config.slackBotToken}`,
      },
      body: JSON.stringify({ channel: config.slackChannel, text }),
    });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!res.ok || !body.ok) {
      log.warn("slack notify failed", { status: res.status, error: body.error });
    }
  } catch (err) {
    log.warn("slack notify error", { err: String(err) });
  }
}
