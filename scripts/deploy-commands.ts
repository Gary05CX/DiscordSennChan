import { REST, Routes } from "discord.js";
import { discordCredentials } from "../src/config.ts";
import { commands } from "../src/discord/commands.ts";

const args = process.argv.slice(2);
const scope = args[args.indexOf("--scope") + 1];
if (!args.includes("--scope") || (scope !== "guild" && scope !== "global")) {
  throw new Error("Usage: bun run commands:deploy --scope guild|global [--dry-run]");
}
const payloads = commands.map((command) => {
  const payload = command.toJSON();
  if (scope === "guild") {
    // Context and integration types apply to global commands.
    delete payload.contexts;
    delete payload.integration_types;
  }
  return payload;
});
if (args.includes("--dry-run")) {
  console.log(JSON.stringify({ scope, commands: payloads }, null, 2));
} else {
  const { token, applicationId, testGuildId } = discordCredentials();
  if (scope === "guild" && !testGuildId) throw new Error("Set DISCORD_TEST_GUILD_ID");
  const rest = new REST().setToken(token);
  const application = await rest.get(Routes.oauth2CurrentApplication()) as { id: string };
  if (applicationId && applicationId !== application.id) {
    throw new Error("DISCORD_APPLICATION_ID does not match this bot token");
  }
  const route = scope === "guild"
    ? Routes.applicationGuildCommands(application.id, testGuildId!)
    : Routes.applicationCommands(application.id);
  // POST updates a command of the same name and type in this scope.
  for (const command of payloads) {
    await rest.post(route, { body: command });
  }
  console.log(`Registered ${payloads.map(({ name }) => `/${name}`).join(", ")} in ${scope} scope.`);
}
