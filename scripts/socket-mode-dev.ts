/**
 * Development bridge for Slack's Socket Mode.
 *
 * Slack delivers slash commands and interactions over a WebSocket, and this
 * script forwards them to the locally running app (`npm run dev`) as if
 * Slack called its HTTP endpoints. So no public url or tunnel is needed.
 *
 * It needs two extra variables in `.env`:
 * - `SLACK_APP_TOKEN`: App-level token (`xapp-...`) with `connections:write`
 * - `SLACK_BOT_TOKEN`: Bot token (`xoxb-...`) of the installed app
 *
 * The OAuth flow never runs in this setup, so the team is saved into sqlite
 * from the bot token on start.
 */
import 'dotenv/config';

import { SocketModeClient } from '@slack/socket-mode';
import { WebClient } from '@slack/web-api';
import { logger } from '../src/lib/logger.ts';
import * as sqlite from '../src/lib/sqlite.ts';
import { TeamStore } from '../src/team/team-model.ts';

const PORT = process.env['PORT'] || 3000;
const BASE_PATH = process.env['BASE_PATH'] || '/';
const SLACK_SCOPE = 'commands,chat:write';

type SocketModeEvent = {
  ack: (response?: Record<string, unknown>) => Promise<void>;
  body: Record<string, unknown>;
  accepts_response_payload?: boolean;
};

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing in .env`);
  return value;
}

/**
 * Posts a form to the local app, returns its JSON response if there is one.
 */
export async function forward(
  route: string,
  form: Record<string, string>
): Promise<Record<string, unknown> | undefined> {
  const base = BASE_PATH.endsWith('/') ? BASE_PATH : `${BASE_PATH}/`;
  const response = await fetch(`http://localhost:${PORT}${base}${route}`, {
    method: 'POST',
    body: new URLSearchParams(form),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Local app responded with ${response.status}`);
  }
  return text ? JSON.parse(text) : undefined;
}

/**
 * Socket Mode payloads may come without the verification token the app
 * checks, so it's always set to the one the app expects.
 */
function withVerificationToken<T extends object>(body: T): T {
  return { ...body, token: process.env['SLACK_VERIFICATION_TOKEN'] ?? '' };
}

async function respond(
  { ack, body, accepts_response_payload }: SocketModeEvent,
  response: Record<string, unknown> | undefined
) {
  if (!response || accepts_response_payload) {
    await ack(response);
    return;
  }

  await ack();
  const responseUrl = body['response_url'];
  if (typeof responseUrl === 'string') {
    await fetch(responseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(response),
    });
  }
}

async function saveTeam() {
  const web = new WebClient(requireEnv('SLACK_BOT_TOKEN'));
  const auth = await web.auth.test();
  if (!auth.team_id || !auth.user_id) {
    throw new Error('Unexpected auth.test response');
  }
  await TeamStore.upsert({
    id: auth.team_id,
    name: auth.team ?? auth.team_id,
    access_token: requireEnv('SLACK_BOT_TOKEN'),
    scope: SLACK_SCOPE,
    user_id: auth.user_id,
  });
  logger.info({
    msg: 'Team saved',
    team: { id: auth.team_id, name: auth.team },
  });
}

async function main() {
  logger.init();
  sqlite.init();
  await saveTeam();

  const client = new SocketModeClient({
    appToken: requireEnv('SLACK_APP_TOKEN'),
  });

  client.on('slash_commands', async (event: SocketModeEvent) => {
    try {
      const form = Object.fromEntries(
        Object.entries(withVerificationToken(event.body)).map(
          ([key, value]) => [key, String(value)]
        )
      );
      logger.info({ msg: 'Forwarding slash command', text: form['text'] });
      await respond(event, await forward('slack/pp-slash-command', form));
    } catch (err) {
      logger.error({ msg: 'Could not forward slash command', err });
    }
  });

  client.on('interactive', async (event: SocketModeEvent) => {
    try {
      logger.info({ msg: 'Forwarding interaction', type: event.body['type'] });
      const payload = JSON.stringify(withVerificationToken(event.body));
      await respond(event, await forward('slack/interactivity', { payload }));
    } catch (err) {
      logger.error({ msg: 'Could not forward interaction', err });
    }
  });

  await client.start();
  logger.info({ msg: 'Socket Mode bridge is connected', port: PORT });
}

if (import.meta.main) {
  main().catch((err) => {
    logger.error({ msg: 'Could not start Socket Mode bridge', err });
    process.exit(1);
  });
}
