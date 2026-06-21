/**
 * One-time interactive login for subscription (ChatGPT / Codex) auth.
 *
 * Run it once — locally or inside the container — and the OAuth credential is
 * written to AGENT_DIR/auth.json on the mounted volume; the harness then runs
 * fully headless and Pi auto-refreshes the token.
 *
 *   npm run login
 *   # or in Docker (interactive):
 *   docker run -it --rm -v "$PWD/data:/data" --env-file .env gh-agent-harness npm run login
 *
 * The device-code flow prints a URL + code you approve on any device — no
 * browser or callback server needed in the container.
 */
import { mkdir } from "node:fs/promises";
import readline from "node:readline/promises";
import { AuthStorage } from "@earendil-works/pi-coding-agent";
import { config } from "./config.js";

async function main(): Promise<void> {
  await mkdir(config.agentDir, { recursive: true });
  const authStorage = AuthStorage.create(config.authPath);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  console.log(`Logging in to "${config.oauthProvider}" → ${config.authPath}\n`);

  try {
    await authStorage.login(config.oauthProvider, {
      onAuth: (info) => {
        if (info?.url) console.log(`\n  Open this URL to authorize:\n  ${info.url}\n`);
        if (info?.instructions) console.log(`  ${info.instructions}\n`);
      },
      onDeviceCode: (info) => {
        console.log(`\n  1. Open: ${info.verificationUri}`);
        console.log(`  2. Enter code: ${info.userCode}\n`);
        if (info.expiresInSeconds) console.log(`  (expires in ${Math.round(info.expiresInSeconds / 60)} min)\n`);
      },
      onProgress: (msg) => console.log(`  … ${msg}`),
      onPrompt: async (prompt) => rl.question(`${prompt.message ?? "Paste code"}: `),
      onSelect: async (prompt) => {
        // Prefer the device-code method so this works headless in a container.
        const device = prompt.options.find((o) => /device/i.test(`${o.id} ${o.label}`));
        if (device) {
          console.log(`  Selecting: ${device.label}`);
          return device.id;
        }
        console.log(prompt.message);
        prompt.options.forEach((o, i) => console.log(`  ${i + 1}. ${o.label}`));
        const ans = await rl.question("  Select #: ");
        return prompt.options[Number(ans) - 1]?.id;
      },
    });
    console.log(`\n✅ Logged in. Credential saved to ${config.authPath}`);
  } catch (err) {
    console.error(`\n❌ Login failed: ${String(err)}`);
    process.exitCode = 1;
  } finally {
    rl.close();
  }
}

void main();
