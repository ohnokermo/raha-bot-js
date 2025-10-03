// index.js
import "dotenv/config";
import {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  AttachmentBuilder,
  PermissionsBitField,
  MessageFlags,
  Events,
} from "discord.js";
import {
  addEntry,
  getBalanceCents,
  getRecent,
  getAll,
  getAllFromBackup,
  getLastEntry,
  deleteEntry,
  resetMain,
  restoreMainFromBackup,
} from "./db.js";

// ---------- role restrictions ----------
const FORBIDDEN_ROLE_ID = "1411487294669586572"; // role that must NOT use the bot

// ---------- helpers ----------
const toCents = (n) => Math.round(Number(n) * 100);
const fmtMoney = (cents) => {
  const sign = cents < 0 ? "-" : "";
  const v = Math.abs(cents);
  return `${sign}${Math.floor(v / 100)}.${String(v % 100).padStart(2, "0")} $`;
};
const csvEscape = (s) => String(s).replaceAll('"', '""');

// ---------- slash commands ----------
const commands = [
  new SlashCommandBuilder()
    .setName("sisse")
    .setDescription("Lisa sissekanne (raha sisse).")
    .addNumberOption((o) =>
      o.setName("summa").setDescription("Summa dollarites").setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("kirjeldus").setDescription("Kirjeldus").setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName("valja")
    .setDescription("Lisa väljaminek (raha välja).")
    .addNumberOption((o) =>
      o.setName("summa").setDescription("Summa dollarites").setRequired(true)
    )
    .addStringOption((o) =>
      o.setName("kirjeldus").setDescription("Kirjeldus").setRequired(true)
    ),

  new SlashCommandBuilder().setName("saldo").setDescription("Näita hetkesaldot."),

  new SlashCommandBuilder()
    .setName("viimased")
    .setDescription("Näita viimaseid kandeid.")
    .addIntegerOption((o) =>
      o
        .setName("arv")
        .setDescription("Mitu viimast (vaikimisi 10, max 50)")
        .setMinValue(1)
        .setMaxValue(50)
    ),

  new SlashCommandBuilder().setName("koik").setDescription("Lae alla kõik kanded CSV-failina."),

  new SlashCommandBuilder().setName("tagasi").setDescription("Kustuta viimane sisse- või väljaminek."),

  // ADMIN-ONLY: dump backup CSV
  new SlashCommandBuilder()
    .setName("backup_csv")
    .setDescription("Lae alla BACKUP andmed CSV-na.")
    .setDefaultMemberPermissions(PermissionsBitField.Flags.ManageGuild),

  // ADMIN-ONLY: restore MAIN from BACKUP
  new SlashCommandBuilder()
    .setName("taasta")
    .setDescription("Taasta MAIN andmebaas BACKUP-ist (selle serveri jaoks).")
    .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),

  // ADMIN-ONLY: wipe MAIN only (backup stays)
  new SlashCommandBuilder()
    .setName("reset_main")
    .setDescription("Tühjenda MAIN andmebaas (BACKUP jääb alles).")
    .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),
].map((c) => c.toJSON());

// ---------- client ----------
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once(Events.ClientReady, () => {
  console.log(`✅ Logged in as ${client.user.tag}`);
});

// ---------- interactions ----------
client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  // --- deny-list check ---
  if (interaction.member?.roles?.cache?.has(FORBIDDEN_ROLE_ID)) {
    return interaction.reply({
      content: "❌ Sul pole luba seda boti kasutada.",
      flags: MessageFlags.Ephemeral,
    });
  }

  const gid = interaction.guildId;
  const uid = interaction.user.id;

  try {
    if (interaction.commandName === "sisse") {
      const summa = interaction.options.getNumber("summa", true);
      const kirjeldus = interaction.options.getString("kirjeldus", true);
      const cents = toCents(summa);
      addEntry({ guildId: gid, userId: uid, amountCents: cents, description: kirjeldus });
      const bal = getBalanceCents(gid);
      return interaction.reply({
        content: `✅ +${summa.toFixed(2)} $ lisatud (*${kirjeldus}*).\n**Uus saldo:** ${fmtMoney(bal)}`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (interaction.commandName === "valja") {
      const summa = interaction.options.getNumber("summa", true);
      const kirjeldus = interaction.options.getString("kirjeldus", true);
      const cents = toCents(summa);
      addEntry({ guildId: gid, userId: uid, amountCents: -cents, description: kirjeldus });
      const bal = getBalanceCents(gid);
      return interaction.reply({
        content: `❌ -${summa.toFixed(2)} $ eemaldatud (*${kirjeldus}*).\n**Uus saldo:** ${fmtMoney(bal)}`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (interaction.commandName === "saldo") {
      const bal = getBalanceCents(gid);
      return interaction.reply({
        content: `**Saldo:** ${fmtMoney(bal)}`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (interaction.commandName === "viimased") {
      const limit = interaction.options.getInteger("arv") ?? 10;
      const rows = getRecent(gid, Math.min(Math.max(limit, 1), 50));
      if (!rows.length)
        return interaction.reply({ content: "Kandeid pole.", flags: MessageFlags.Ephemeral });

      const lines = rows.map(
        (r) => `${r.id} | ${fmtMoney(r.amount_cents)} | ${r.description} | <@${r.user_id}> | ${r.created_at}`
      );
      return interaction.reply({
        content: "```ID | Summa | Kirjeldus | Kasutaja | Aeg\n" + lines.join("\n") + "```",
        flags: MessageFlags.Ephemeral,
      });
    }

    if (interaction.commandName === "koik") {
      const rows = getAll(gid);
      if (!rows.length)
        return interaction.reply({ content: "Kandeid pole.", flags: MessageFlags.Ephemeral });

      const header = "id,user_id,amount_usd,description,created_at\n";
      const csv =
        header +
        rows
          .map(
            (r) =>
              `${r.id},${r.user_id},${(r.amount_cents / 100).toFixed(2)},"${csvEscape(
                r.description
              )}",${r.created_at}`
          )
          .join("\n");
      const file = new AttachmentBuilder(Buffer.from(csv, "utf8"), { name: "kanded.csv" });
      return interaction.reply({
        content: "Kõik kanded CSV-failina:",
        files: [file],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (interaction.commandName === "tagasi") {
      const last = getLastEntry(gid);
      if (!last)
        return interaction.reply({
          content: "Kandeid pole, mida kustutada.",
          flags: MessageFlags.Ephemeral,
        });

      deleteEntry(last.id);
      const bal = getBalanceCents(gid);
      return interaction.reply({
        content:
          `❌ Viimane kanne eemaldatud:\n` +
          `ID ${last.id} | ${fmtMoney(last.amount_cents)} | *${last.description}* | <@${last.user_id}> | ${last.created_at}\n` +
          `**Uus saldo:** ${fmtMoney(bal)}`,
        flags: MessageFlags.Ephemeral,
      });
    }

    // ---- Admin tools ----

    if (interaction.commandName === "backup_csv") {
      if (!interaction.memberPermissions?.has(PermissionsBitField.Flags.ManageGuild)) {
        return interaction.reply({ content: "Sul puudub luba.", flags: MessageFlags.Ephemeral });
      }
      const rows = getAllFromBackup(gid);
      if (!rows.length)
        return interaction.reply({ content: "BACKUP on tühi.", flags: MessageFlags.Ephemeral });

      const header = "backup_row,guild_id,user_id,amount_usd,description,created_at\n";
      const csv =
        header +
        rows
          .map(
            (r) =>
              `${r.backup_row},${r.guild_id},${r.user_id},${(r.amount_cents / 100).toFixed(2)},"${csvEscape(
                r.description
              )}",${r.created_at}`
          )
          .join("\n");
      const file = new AttachmentBuilder(Buffer.from(csv, "utf8"), { name: "backup_kanded.csv" });
      return interaction.reply({ content: "BACKUP CSV:", files: [file], flags: MessageFlags.Ephemeral });
    }

    if (interaction.commandName === "taasta") {
      if (!interaction.memberPermissions?.has(PermissionsBitField.Flags.Administrator)) {
        return interaction.reply({ content: "Sul puudub luba.", flags: MessageFlags.Ephemeral });
      }
      restoreMainFromBackup(gid);
      const bal = getBalanceCents(gid);
      return interaction.reply({
        content: `🔁 MAIN taastatud BACKUP-ist selle serveri jaoks.\n**Praegune saldo:** ${fmtMoney(bal)}`,
        flags: MessageFlags.Ephemeral,
      });
    }

    if (interaction.commandName === "reset_main") {
      if (!interaction.memberPermissions?.has(PermissionsBitField.Flags.Administrator)) {
        return interaction.reply({ content: "Sul puudub luba.", flags: MessageFlags.Ephemeral });
      }
      resetMain();
      return interaction.reply({
        content:
          "⚠️ MAIN andmebaas tühjendatud (ainult hetkeandmed kustutati). BACKUP jäi alles — vajadusel kasuta `/taasta`.",
        flags: MessageFlags.Ephemeral,
      });
    }
  } catch (err) {
    console.error(err);
    if (interaction.deferred || interaction.replied) {
      return interaction.followUp({
        content: "Tekkis viga. Proovi uuesti.",
        flags: MessageFlags.Ephemeral,
      });
    }
    return interaction.reply({
      content: "Tekkis viga. Proovi uuesti.",
      flags: MessageFlags.Ephemeral,
    });
  }
});

// ---------- register commands + login ----------
const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);
(async () => {
  try {
    const app = await rest.get(Routes.oauth2CurrentApplication());
    await rest.put(Routes.applicationCommands(app.id), { body: commands });
    console.log("🌍 Global commands registered");
    await client.login(process.env.DISCORD_TOKEN);
  } catch (err) {
    console.error(err);
  }
})();
