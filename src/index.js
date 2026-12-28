import {
    Client, GatewayIntentBits, REST, Routes, EmbedBuilder, PermissionFlagsBits, ChannelType, escapeMarkdown,
    ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ChannelSelectMenuBuilder,
    ModalBuilder, TextInputBuilder, TextInputStyle
} from 'discord.js';
import dotenv from 'dotenv';
import { TetracubedAPIClient } from './api-client.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();

// Validate environment variables
const requiredEnvVars = ['DISCORD_TOKEN', 'API_BASE_URL', 'API_USERNAME', 'API_PASSWORD'];
for (const envVar of requiredEnvVars) {
    if (!process.env[envVar]) {
        console.error(`Missing required environment variable: ${envVar}`);
        process.exit(1);
    }
}

// Initialize API client
const apiClient = new TetracubedAPIClient(
    process.env.API_BASE_URL,
    process.env.API_USERNAME,
    process.env.API_PASSWORD
);

// Config file for runtime settings
const configPath = path.join(__dirname, '..', 'config.json');

// Load or create config
let config = {
    notificationChannelId: process.env.NOTIFICATION_CHANNEL_ID || null,
    logChannelId: process.env.LOG_CHANNEL_ID || null
};

try {
    if (fs.existsSync(configPath)) {
        const fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config = { ...config, ...fileConfig };
    }
} catch (error) {
    console.error('Error loading config file:', error.message);
}

// Save config to file
function saveConfig() {
    try {
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    } catch (error) {
        console.error('Error saving config file:', error.message);
    }
}

// Create Discord client
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages
    ]
});

// Helper function to send notifications to channel
async function sendNotification(embed) {
    const channelId = config.notificationChannelId || process.env.NOTIFICATION_CHANNEL_ID;

    if (!channelId) {
        return; // Notifications disabled if channel not configured
    }

    try {
        const channel = await client.channels.fetch(channelId);
        if (channel && channel.isTextBased()) {
            await channel.send({ embeds: [embed] });
        }
    } catch (error) {
        console.error('Failed to send notification:', error.message);
    }
}

// Edit the deferred reply, falling back to a plain channel message when the
// interaction token has expired (Discord invalidates it 15 minutes after the
// command is invoked — long server starts routinely outlive it).
async function safeReply(interaction, payload) {
    try {
        await interaction.editReply(payload);
    } catch (error) {
        console.error('editReply failed, falling back to channel message:', error.message);
        try {
            await interaction.channel.send(payload);
        } catch (sendError) {
            console.error('Channel fallback also failed:', sendError.message);
        }
    }
}

// World names in the API's worlds.json
const MAIN_WORLD = 'tetracubed';
const FRIEND_WORLD = 'terrigard';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The address players use. SERVER_HOSTNAME is the main world's fixed name.
const addressOf = (world) => (world.name === MAIN_WORLD && process.env.SERVER_HOSTNAME) || world.address;

// Every world the API knows, kept for the `world` option's suggestions (Discord
// allows 3 seconds to answer those, too short to ask the API) and the bot's status.
let worlds = [];

async function refreshWorlds() {
    worlds = await apiClient.listWorlds();
    return worlds;
}

// Whether the API can be used right now, and if not, why
async function apiHealth() {
    try {
        const found = await refreshWorlds();
        return { ok: true, text: `connected, and it has ${found.length} worlds (${found.map((world) => world.name).join(', ')})` };
    } catch (error) {
        return { ok: false, text: error.message };
    }
}

// Worlds that run on our AWS, as opposed to servers hosted elsewhere
const ownWorldNames = () => worlds.filter((world) => !world.external).map((world) => world.name);

const worldOption = {
    name: 'world',
    description: 'Which world. Leave empty for the main one',
    type: 3, // STRING type
    required: false,
    autocomplete: true
};

// Sizes a world on AWS can be. The API holds the real numbers; these describe them.
const SIZES = {
    small: '1 CPU, 4 GB, about $0.06 an hour',
    medium: '2 CPUs, 8 GB, about $0.11 an hour',
    large: '4 CPUs, 16 GB, about $0.22 an hour'
};

// A server hosted elsewhere, for the commands that only apply to those
const serverOption = {
    name: 'server',
    description: "Which server. Leave empty for our friend's",
    type: 3, // STRING type
    required: false,
    autocomplete: true
};

const POLL_MS = 15000;
const BUSY = ['starting', 'pausing', 'stopping'];

// Start, pause or stop a world and wait for it to finish. The API does the work
// in the background and several worlds can be on at once, so this checks back
// rather than holding one request open. Returns the world as it ends up.
async function changeWorld(name, action) {
    await apiClient.changeWorld(name, action);

    const deadline = Date.now() + 45 * 60 * 1000;
    while (Date.now() < deadline) {
        await sleep(POLL_MS);

        let world;
        try {
            world = await apiClient.getWorld(name);
        } catch (error) {
            continue; // the API may be restarting
        }

        if (BUSY.includes(world.state)) continue;
        if (world.state === 'failed') throw new Error(world.error || `The ${action} failed. An admin can check the API logs.`);
        return world;
    }

    throw new Error(`**${name}** is still busy after 45 minutes. Check \`/status\` later.`);
}

// Define slash commands
const commands = [
    {
        name: 'start',
        description: 'Start a Minecraft world',
        options: [worldOption]
    },
    {
        name: 'pause',
        description: 'Save and switch off a world, ready for a quick start next time',
        options: [worldOption]
    },
    {
        name: 'backup',
        description: 'Back up a server hosted elsewhere now',
        options: [serverOption]
    },
    {
        name: 'add-world',
        description: 'Add a world on our AWS, or link a server hosted elsewhere',
        options: [
            {
                name: 'name',
                description: 'A short name for it: lowercase letters, numbers and dashes',
                type: 3, // STRING type
                required: true,
                max_length: 20
            },
            {
                name: 'where',
                description: 'Where it runs',
                type: 3,
                required: true,
                choices: [
                    { name: 'On our AWS (costs money while it is on)', value: 'aws' },
                    { name: 'Self-hosted (someone else runs the server)', value: 'self' },
                    { name: 'The hub (a tiny world on AWS with a menu of the others)', value: 'hub' }
                ]
            },
            {
                name: 'size',
                description: 'For AWS: how big a server. Medium if left empty',
                type: 3,
                required: false,
                choices: Object.entries(SIZES).map(([value, about]) => ({ name: `${value}: ${about}`, value }))
            },
            { name: 'version', description: 'For AWS: Minecraft version, such as 26.2. The usual one if left empty', type: 3, required: false, max_length: 20 },
            { name: 'runs', description: "For AWS: a self-hosted server whose world this runs while that server is off", type: 3, required: false, max_length: 20 },
            { name: 'seed', description: 'For AWS: the seed to generate the new world from', type: 3, required: false, max_length: 64 },
            { name: 'mods', description: 'For AWS: Modrinth mods, separated by commas, or "none". The main world\'s if left empty', type: 3, required: false, max_length: 1000 }
        ]
    },
    {
        name: 'server-code',
        description: "Get the code for a server's mod again, such as our friend's",
        options: [serverOption]
    },
    {
        name: 'remove-world',
        description: 'Take a world or server off the list. What it saved is kept',
        options: [{ ...worldOption, description: 'Which one', required: true }]
    },
    {
        name: 'backup-every',
        description: 'Set how often a server hosted elsewhere backs up',
        options: [
            {
                name: 'hours',
                description: 'Hours between backups, from 1 to 168 (a week)',
                type: 4, // INTEGER type
                required: true,
                min_value: 1,
                max_value: 168
            },
            serverOption
        ]
    },
    {
        name: 'stop',
        description: 'Stop a Minecraft world',
        options: [worldOption]
    },
    {
        name: 'whitelist',
        description: "Change who can join a server, while it's online",
        options: [
            {
                name: 'action',
                description: 'What to do',
                type: 3, // STRING type
                required: true,
                choices: ['add', 'remove', 'list', 'on', 'off'].map((action) => ({ name: action, value: action }))
            },
            { name: 'player', description: 'Minecraft username, for add and remove', type: 3, required: false, max_length: 16 },
            worldOption
        ]
    },
    {
        name: 'ops',
        description: "Change who is an operator on a server, while it's online",
        options: [
            {
                name: 'action',
                description: 'What to do',
                type: 3, // STRING type
                required: true,
                choices: ['add', 'remove', 'list'].map((action) => ({ name: action, value: action }))
            },
            { name: 'player', description: 'Minecraft username, for add and remove', type: 3, required: false, max_length: 16 },
            worldOption
        ]
    },
    {
        name: 'dashboard',
        description: 'Manage every world, server and setting from one private menu'
    },
    {
        name: 'status',
        description: "See which worlds are on and who's playing",
        options: [{ ...worldOption, description: 'One world in detail. Leave empty for all of them' }]
    },
    {
        name: 'info',
        description: 'Get information about Tetracubed Fox bot'
    },
    {
        name: 'hello',
        description: 'Say hello to the bot'
    },
    {
        name: 'set-notification-channel',
        description: 'Set the channel for server notifications',
        default_member_permissions: PermissionFlagsBits.Administrator.toString(),
        options: [
            {
                name: 'channel',
                description: 'The channel to send notifications to',
                type: 7, // CHANNEL type
                required: true,
                channel_types: [ChannelType.GuildText]
            }
        ]
    },
    {
        name: 'ping',
        description: 'Check bot latency and response time'
    },
    {
        name: 'ping-server',
        description: 'Same as /status',
        options: [{ ...worldOption, description: 'One world in detail. Leave empty for all of them' }]
    },
    {
        name: 'friend-status',
        description: "Check if our friend's Minecraft server is online"
    }
];

// Register commands
async function registerCommands() {
    try {
        console.log('Registering slash commands...');
        const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

        await rest.put(
            Routes.applicationCommands(client.user.id),
            { body: commands }
        );

        console.log('Successfully registered slash commands');
    } catch (error) {
        console.error('Error registering commands:', error);
    }
}

// Check if user has permission
function hasPermission(interaction) {
    // If ALLOWED_ROLE_ID is set, check if user has that role
    if (process.env.ALLOWED_ROLE_ID) {
        return interaction.member.roles.cache.has(process.env.ALLOWED_ROLE_ID);
    }

    // If ADMIN_USER_IDS is set, check if user is in the list
    if (process.env.ADMIN_USER_IDS) {
        const adminIds = process.env.ADMIN_USER_IDS.split(',');
        return adminIds.includes(interaction.user.id);
    }

    // Default: require administrator permission
    return interaction.memberPermissions.has(PermissionFlagsBits.Administrator);
}

// Handle slash commands
client.on('interactionCreate', async (interaction) => {
    if (interaction.isAutocomplete()) {
        // Suggestions for the `world` and `server` options
        const focused = interaction.options.getFocused(true);
        const command = interaction.commandName;
        let suggested = worlds.filter((world) => !world.external); // what /start, /pause and /stop can act on
        if (focused.name === 'server') {
            suggested = worlds.filter((world) => world.external);
        } else if (command === 'remove-world') {
            suggested = worlds.filter((world) => world.removable ?? world.linked); // all but the main one
        } else if (['status', 'ping-server', 'whitelist'].includes(command)) {
            suggested = worlds;
        }
        const typed = focused.value.toLowerCase();
        const matches = suggested.map((world) => world.name).filter((name) => name.includes(typed)).slice(0, 25);
        await interaction.respond(matches.map((name) => ({ name, value: name }))).catch(() => {});
        return;
    }

    const isDashboard = (interaction.isMessageComponent() || interaction.isModalSubmit())
        && interaction.customId.startsWith('dash:');
    if (!interaction.isChatInputCommand() && !isDashboard) return;

    const commandName = isDashboard ? interaction.customId : interaction.commandName;

    try {
        if (isDashboard) {
            await handleDashboardControl(interaction);
            return;
        }

        switch (commandName) {
            case 'start':
                await handleChange(interaction, 'start');
                break;
            case 'pause':
                await handleChange(interaction, 'pause');
                break;
            case 'stop':
                await handleChange(interaction, 'stop');
                break;
            case 'backup':
                await handleBackup(interaction);
                break;
            case 'backup-every':
                await handleBackupEvery(interaction);
                break;
            case 'add-world':
                await handleAddWorld(interaction);
                break;
            case 'remove-world':
                await handleRemoveWorld(interaction);
                break;
            case 'server-code':
                await handleServerCode(interaction);
                break;
            case 'dashboard':
                await handleDashboard(interaction);
                break;
            case 'whitelist':
                await handleWhitelist(interaction);
                break;
            case 'ops':
                await handleOps(interaction);
                break;
            case 'status':
                await handleStatus(interaction);
                break;
            case 'info':
                await handleInfo(interaction);
                break;
            case 'hello':
                await handleHello(interaction);
                break;
            case 'set-notification-channel':
                await handleSetNotificationChannel(interaction);
                break;
            case 'ping':
                await handlePing(interaction);
                break;
            case 'ping-server':
                await handleStatus(interaction);
                break;
            case 'friend-status':
                await handleFriendStatus(interaction);
                break;
        }
    } catch (error) {
        console.error(`Error handling command ${commandName}:`, error);

        const errorEmbed = new EmbedBuilder()
            .setColor('#ff0000')
            .setTitle('Error')
            .setDescription(error.message || 'An unexpected error occurred')
            .setTimestamp();

        if (interaction.replied || interaction.deferred) {
            await safeReply(interaction, { embeds: [errorEmbed] });
        } else {
            await interaction.reply({ embeds: [errorEmbed], ephemeral: true });
        }
    }
});

// What to say while a world changes, and once it has
const CHANGES = {
    start: {
        doing: 'Starting', wait: '10-15 minutes, or less if it was paused. Longer if another world is changing too.',
        done: 'running', color: '#00ff00', title: '✅ World Started', by: 'Started By'
    },
    pause: {
        doing: 'Pausing', wait: 'A few minutes, while the world is saved',
        done: 'paused', color: '#ff6600', title: '⏸️ World Paused', by: 'Paused By',
        text: 'The server is off and the world is saved. Use `/start` to pick up where you left off.'
    },
    stop: {
        doing: 'Stopping', wait: '5-10 minutes, while the world is saved',
        done: 'stopped', color: '#ff6600', title: '✅ World Stopped', by: 'Stopped By',
        text: 'The server is shut down and the world is safely saved to S3.'
    }
};

// /start, /pause and /stop
async function handleChange(interaction, action, chosen) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    const name = chosen || interaction.options.getString('world') || MAIN_WORLD;
    const change = CHANGES[action];
    const user = { name: `👤 ${change.by}`, value: `<@${interaction.user.id}>`, inline: true };

    await interaction.deferReply();

    await interaction.editReply({
        embeds: [
            new EmbedBuilder()
                .setColor('#ffaa00')
                .setTitle(`⏳ ${change.doing} ${name}`)
                .addFields({ name: 'Estimated Time', value: change.wait }, user)
                .setFooter({ text: 'This message will update when complete' })
                .setTimestamp()
        ]
    });

    const world = await changeWorld(name, action);

    // It may not have ended up where we asked: already off, or something else changed it
    if (world.state !== change.done) {
        const content = action === 'start'
            ? `**${name}** didn't start, and is now ${world.state}. An admin can check the API logs.`
            : `**${name}** is ${world.state}, so there was nothing to ${action}.`;
        await safeReply(interaction, { content, embeds: [] });
        return;
    }

    const address = addressOf(world);
    const doneEmbed = new EmbedBuilder()
        .setColor(change.color)
        .setTitle(`${change.title}: ${name}`)
        .setDescription(action === 'start' ? `**It's online!** Connect using: \`${address || 'N/A'}\`` : change.text)
        .addFields(user)
        .setTimestamp();

    await safeReply(interaction, { embeds: [doneEmbed] });

    // Send notification to channel
    await sendNotification(doneEmbed);
}

// Only servers hosted elsewhere have backups. Ours are saved to S3 by /pause and /stop.
async function handleBackup(interaction, chosen) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    await interaction.deferReply();

    // Fails with the reason if the server is off or isn't connected to the API
    const server = chosen || interaction.options.getString('server') || FRIEND_WORLD;
    await apiClient.backUp(server);

    const embed = new EmbedBuilder()
        .setColor('#0099ff')
        .setTitle('💾 Backup Started')
        .setDescription(`**${server}** is saving and uploading what has changed. Nobody needs to leave.`)
        .addFields({ name: '👤 Started By', value: `<@${interaction.user.id}>`, inline: true })
        .setTimestamp();

    if (config.logChannelId) {
        embed.setFooter({ text: 'The result will appear in the log channel' });
    }

    await interaction.editReply({ embeds: [embed] });
}

async function handleBackupEvery(interaction) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    await interaction.deferReply();

    const hours = interaction.options.getInteger('hours');
    const server = interaction.options.getString('server') || FRIEND_WORLD;
    await apiClient.setBackupHours(server, hours);

    await interaction.editReply({
        content: `💾 **${server}** now backs up every ${hours === 1 ? 'hour' : `${hours} hours`}, whenever someone has played since the last one.`
    });
}

// The API creates the server and its code. This only passes the request on and
// shows the answer, to the person who asked and nobody else: the code is a secret.
// The API creates the world. This only passes the request on and shows the answer.
// `chosen` is { name, where, size } when it comes from the dashboard.
async function handleAddWorld(interaction, chosen) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    const name = chosen?.name || interaction.options.getString('name');
    const where = chosen?.where || interaction.options.getString('where');

    if (where === 'self') {
        // A code comes back, which is that server's secret: only the person who asked sees it
        await interaction.deferReply({ ephemeral: true });
        const added = await apiClient.addWorld(name);
        refreshWorlds().catch(() => {});
        await interaction.editReply({ embeds: [codeEmbed(`🔗 Linked: ${added.name}`, added.code)] });
        return;
    }

    if (where === 'hub') {
        await interaction.deferReply();
        const added = await apiClient.addWorld(name, { hub: true });
        refreshWorlds().catch(() => {});
        await interaction.editReply({
            embeds: [new EmbedBuilder()
                .setColor('#00ff00')
                .setTitle(`🏠 Added the hub: ${added.name}`)
                .setDescription([
                    `Start it with \`/start world:${added.name}\`. Everyone who joins is shown a menu of our worlds, and is sent to the one they choose.`,
                    '',
                    "**Who can start a world from it:** the hub's operators, and players on its whitelist, because a start costs money. Add players from this world's Whitelist screen while it's on. Anyone can join a world that's already running.",
                    '',
                    `**Its address:** our usual join address now leads to the hub. Other worlds are reached through its menu, and \`/tetracubed hub\` in game comes back.`
                ].join('\n'))
                .addFields(
                    { name: 'Cost', value: `About ${money(added.an_hour)} an hour while it's on`, inline: true },
                    { name: 'Added By', value: `<@${interaction.user.id}>`, inline: true }
                )]
        });
        return;
    }

    await interaction.deferReply();
    const size = chosen?.size || interaction.options?.getString('size') || 'medium';
    // Optionally a self-hosted server whose world this runs while that server is off
    const shares = chosen?.shares || interaction.options?.getString('runs') || null;
    // Left unsaid, each of these falls back to the usual setting. Mods: a list, or [] for plain Minecraft
    const version = chosen?.version || interaction.options?.getString('version') || null;
    const seed = chosen?.seed || interaction.options?.getString('seed') || null;
    const mods = chosen ? (chosen.mods ?? null) : modList(interaction.options?.getString('mods'));
    const added = await apiClient.addWorld(name, { hosted: true, size, minecraft_version: version, shares, seed, mods });
    refreshWorlds().catch(() => {});

    await interaction.editReply({
        embeds: [new EmbedBuilder()
            .setColor('#00ff00')
            .setTitle(`➕ Added: ${added.name}`)
            .setDescription(shares
                ? `A world on our AWS that runs **${shares}**'s world while that server is off. Once its owner has switched on \`sharing\` in the mod and stopped the server, start it with \`/start world:${added.name}\`.`
                : `A new world on our AWS. It's off until someone starts it with \`/start world:${added.name}\`.`)
            .addFields(
                { name: 'Size', value: `${size}: ${SIZES[size]}`, inline: true },
                { name: 'Cost', value: `About ${money(added.an_hour)} an hour while it's on`, inline: true },
                { name: 'Added By', value: `<@${interaction.user.id}>`, inline: true },
                ...(shares ? [] : [{ name: 'Set up with', value: setupLine({ minecraft_version: version, seed, mods }) }])
            )]
    });
}

// "lithium, sodium" or one per line becomes a list. "none" is plain Minecraft, and nothing at all means the usual mods.
function modList(typed) {
    if (!typed?.trim()) return null;
    if (typed.trim().toLowerCase() === 'none') return [];
    return typed.split(/[\s,]+/).filter(Boolean);
}

// What one of our worlds was set up with. Each part is null where it uses the usual setting.
function setupLine(setup) {
    const mods = setup.mods === null || setup.mods === undefined ? "the main world's mods"
        : setup.mods.length ? `mods: ${setup.mods.map((mod) => escapeMarkdown(mod)).join(', ')}` : 'no extra mods';
    return [
        `Minecraft ${setup.minecraft_version ? escapeMarkdown(setup.minecraft_version) : '(the usual version)'}`,
        setup.seed ? `seed \`${setup.seed.replaceAll('`', "'")}\`` : 'a random seed',
        mods
    ].join(' · ').slice(0, 1000);
}

// The code for a server the API already knows, such as one from its worlds.json
async function handleServerCode(interaction, chosen) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    await interaction.deferReply({ ephemeral: true });

    const server = chosen || interaction.options.getString('server') || FRIEND_WORLD;
    const code = await apiClient.getServerCode(server);

    await interaction.editReply({ embeds: [codeEmbed(`🔑 Code for ${server}`, code)] });
}

function codeEmbed(title, code) {
    return new EmbedBuilder()
        .setColor('#00ff00')
        .setTitle(title)
        .setDescription(`Send this code **privately** to whoever runs that server. Only you can see this message.\n\`\`\`\n${code}\n\`\`\``)
        .addFields(
            {
                name: 'What they do',
                value: '1. Put the [Tetracubed Core mod](https://github.com/tetracionist/tetracubed-core/releases/latest) (0.5.1 or newer) for their Minecraft version, and Fabric API, in the `mods` folder, and start the server\n2. In the server console, type `tetracubed link` then a space and the code. An operator can type `/tetracubed link` and the code in game instead\n3. It replies "Connected to the Tetracubed API". No second restart is needed'
            },
            { name: 'Then', value: 'It appears in `/status` once its mod connects. `/backup-every` sets how often it backs up.' },
            {
                name: 'Their choice',
                value: 'Changing their whitelist or restoring a backup from here only works if they add `"commands": true` or `"restore": true` to `modules` in `config/tetracubed/config.json`. The mod keeps itself up to date unless they add `"updates": false` there.'
            }
        );
}

async function handleRemoveWorld(interaction) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    await interaction.deferReply();

    // The API refuses the main world, and one on AWS that isn't fully stopped
    const name = interaction.options.getString('world');
    await apiClient.removeWorld(name);
    refreshWorlds().catch(() => {});

    await interaction.editReply({
        content: `🗑️ **${name}** is removed. What it saved to S3 is kept, so adding the same name again brings it back.`
    });
}

// What each state the API reports looks like. "running" with nobody answering
// means AWS is up but Minecraft is still loading.
const STATES = {
    online: { color: '#00ff00', title: '🟢 Server Online', text: 'Minecraft Server' },
    running: { color: '#ffaa00', title: '🟡 Server Starting...', text: "The server is on, but Minecraft isn't answering yet. Try again in a minute or two." },
    starting: { color: '#ffaa00', title: '🟡 Server Starting...', text: 'This can take 10-15 minutes, or less if it was paused.' },
    pausing: { color: '#ffaa00', title: '⏳ Server Pausing...', text: 'The world is being saved.' },
    stopping: { color: '#ffaa00', title: '⏳ Server Stopping...', text: 'The world is being saved.' },
    paused: { color: '#0099ff', title: '⏸️ Server Paused', text: 'The world is saved. Use `/start` to pick up where you left off.' },
    stopped: { color: '#ff0000', title: '🔴 Server Offline', text: 'Off. Use `/start` to launch it.' },
    failed: { color: '#ff0000', title: '⚠️ Something Went Wrong', text: 'The last start, pause or stop failed. An admin can check the API logs.' },
    unknown: { color: '#808080', title: '❔ Status Unknown', text: "The API couldn't check the server. An admin can check the API logs." }
};

const stateOf = (world) => STATES[world.players ? 'online' : world.state] || STATES.unknown;

function playerFields(players) {
    const fields = [{ name: 'Players', value: `${players.online}/${players.max}`, inline: true }];
    if (players.version) fields.push({ name: 'Version', value: players.version, inline: true });

    // Without the mod, servers only share some of the names, and may share none
    const names = players.names.map((name) => escapeMarkdown(name)).join(', ');
    if (names) fields.push({ name: 'Online Players', value: names.slice(0, 1024) });
    return fields;
}

const stateIcon = (world) => stateOf(world).title.split(' ')[0];

// One world as a line in a list
function worldSummary(world) {
    let summary = stateOf(world).text;
    if (world.players) summary = `${world.players.online}/${world.players.max} players`;
    else if (world.external) summary = `Not responding, ${lastConnected(world)}`;
    const lines = [summary];
    const address = addressOf(world);
    if (address && world.players) lines.push(`\`${address}\``);

    return {
        name: `${stateIcon(world)} ${world.name}${world.external ? ' (hosted elsewhere)' : ''}`,
        value: lines.join('\n')
    };
}

// Used by both /status and /ping-server. Every world, or one in detail.
async function handleStatus(interaction) {
    await interaction.deferReply();

    const name = interaction.options.getString('world');
    if (!name) {
        const embed = new EmbedBuilder().setColor('#0099ff').setTitle('Tetracubed Worlds').setTimestamp();

        for (const world of await refreshWorlds()) embed.addFields(worldSummary(world));

        await interaction.editReply({ embeds: [embed] });
        return;
    }

    const world = await apiClient.getWorld(name);
    const { color, title, text } = stateOf(world);
    const embed = new EmbedBuilder()
        .setColor(color)
        .setTitle(`${title}: ${world.name}`)
        .setDescription(world.players?.motd || text)
        .setTimestamp();

    const address = addressOf(world);
    if (address && (world.players || world.state === 'running')) {
        embed.addFields({ name: 'Address', value: `\`${address}\``, inline: true });
    }
    if (world.players) embed.addFields(playerFields(world.players));

    await interaction.editReply({ embeds: [embed] });
}

async function handleInfo(interaction) {
    const infoEmbed = new EmbedBuilder()
        .setColor('#0099ff')
        .setTitle('Tetracubed Fox Bot 🦊')
        .setDescription('A Discord bot for managing Tetracubed Minecraft servers')
        .addFields(
            {
                name: '🎮 Server Management',
                value: '`/start` - Start the server\n`/pause` - Save and switch off, for a quick start next time\n`/stop` - Shut down fully\n`/set-notification-channel` - Configure notifications',
                inline: false
            },
            {
                name: '📊 Information',
                value: '`/status` - Infrastructure status\n`/ping-server` - Minecraft server status\n`/friend-status` - Our friend\'s server\n`/ping` - Bot latency',
                inline: false
            },
            {
                name: '🎲 Other',
                value: '`/hello` - Say hello\n`/info` - Show this help',
                inline: false
            },
            { name: 'Source', value: '[GitHub](https://github.com/tetracionist/tetracubed-fox)' }
        )
        .setTimestamp();

    await interaction.reply({ embeds: [infoEmbed], ephemeral: true });
}

async function handleHello(interaction) {
    const greetings = [
        "Hey there! 👋 Ready to play some Minecraft?",
        "Hello! 🦊 What can I help you with today?",
        "Hi! 🎮 Need to start the server?",
        "Greetings! 👋 How's your day going?",
        "Hey! 🦊 The Tetracubed server awaits!",
        "Hello there! 🎮 Ready for some blocky adventures?"
    ];

    const randomGreeting = greetings[Math.floor(Math.random() * greetings.length)];

    const helloEmbed = new EmbedBuilder()
        .setColor('#00ff00')
        .setTitle('👋 Hello!')
        .setDescription(randomGreeting)
        .addFields(
            { name: 'Quick Tips', value: 'Use `/start` to launch the server\nUse `/status` to check if it\'s running\nUse `/help` for more commands' }
        )
        .setTimestamp();

    await interaction.reply({ embeds: [helloEmbed] });
}

async function handlePing(interaction) {
    const sent = await interaction.reply({ content: 'Pinging...', fetchReply: true, ephemeral: true });

    const botLatency = sent.createdTimestamp - interaction.createdTimestamp;
    const apiLatency = Math.round(client.ws.ping);

    const pingEmbed = new EmbedBuilder()
        .setColor('#00ff00')
        .setTitle('🏓 Pong!')
        .addFields(
            { name: 'Bot Latency', value: `${botLatency}ms`, inline: true },
            { name: 'Discord Latency', value: `${apiLatency}ms`, inline: true },
            { name: 'Status', value: botLatency < 200 ? '✅ Excellent' : botLatency < 500 ? '⚠️ Good' : '🔴 Slow', inline: true }
        )
        .setTimestamp();

    const health = await apiHealth();
    pingEmbed.addFields({ name: 'Tetracubed API', value: `${health.ok ? '✅' : '❌'} ${health.text}`.slice(0, 1024) });

    await interaction.editReply({ content: null, embeds: [pingEmbed] });
}

async function handleSetNotificationChannel(interaction) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    const channel = interaction.options.getChannel('channel');

    // Update config
    config.notificationChannelId = channel.id;
    saveConfig();

    const successEmbed = new EmbedBuilder()
        .setColor('#00ff00')
        .setTitle('✅ Notification Channel Set')
        .setDescription(`Server notifications will now be posted to ${channel}`)
        .addFields(
            { name: 'Channel', value: `<#${channel.id}>`, inline: true },
            { name: 'Set By', value: `<@${interaction.user.id}>`, inline: true }
        )
        .setTimestamp();

    await interaction.reply({ embeds: [successEmbed] });

    // Send a test notification
    const testEmbed = new EmbedBuilder()
        .setColor('#0099ff')
        .setTitle('🔔 Notifications Enabled')
        .setDescription('This channel will receive server start/stop notifications.')
        .setTimestamp();

    await sendNotification(testEmbed);
}

// A server hosted elsewhere. The API knows its address and never shares it.
async function handleFriendStatus(interaction) {
    await interaction.deferReply();

    const world = await apiClient.getWorld(FRIEND_WORLD);
    const embed = new EmbedBuilder().setTimestamp();

    if (world.players) {
        embed
            .setColor('#00ff00')
            .setTitle("🟢 Friend's Server Online")
            .setDescription(world.players.motd || 'Minecraft Server')
            .addFields(playerFields(world.players));
    } else if (world.state === 'unknown') {
        embed
            .setColor('#808080')
            .setTitle("❔ Friend's Server Not Set Up")
            .setDescription('Set `FRIEND_SERVER` to its address in the API.');
    } else {
        embed
            .setColor('#ff0000')
            .setTitle("🔴 Friend's Server Offline")
            .setDescription("The server isn't responding. It may be switched off or still starting up.");
    }

    await interaction.editReply({ embeds: [embed] });
}

// Show our worlds as the bot's own status: who's on, or else what the main world is doing
async function updateBotStatus() {
    try {
        const ours = (await refreshWorlds()).filter((world) => !world.external);
        const online = ours.filter((world) => world.players);
        const players = online.reduce((total, world) => total + world.players.online, 0);
        const busy = ours.find((world) => BUSY.includes(world.state) || world.state === 'running');
        const state = stateOf(busy || ours.find((world) => world.name === MAIN_WORLD) || {});

        let name = state.title;
        if (online.length === 1) name = `🟢 ${players}/${online[0].players.max} players`;
        if (online.length > 1) name = `🟢 ${players} players on ${online.length} worlds`;

        client.user.setPresence({
            activities: [{ name, type: 3 }], // Type 3 = Watching
            status: online.length ? 'online' : state.color === '#ffaa00' ? 'dnd' : 'idle'
        });
    } catch (error) {
        console.error('Error updating bot status:', error.message);
        client.user.setPresence({
            activities: [{ name: "⚠️ Can't reach the API", type: 3 }],
            status: 'dnd'
        });
    }
}

// --- The admin dashboard: /dashboard -------------------------------------------
// One private message that redraws itself as its buttons and menus are used. A
// control's customId is "dash:<action>:<world>:<setting>". Actions are carried out
// by the same functions as the slash commands, so both behave alike.

// Settings the API lets us change. It sends each world's current values and checks new ones.
const SETTINGS = {
    pause_minutes: { label: 'Pause when empty for', unit: 'minutes', off: 'never', max: 1440 },
    keep_paused_days: { label: 'Stop fully after being paused for', unit: 'days', off: 'never', max: 365 },
    backup_hours: { label: 'Back up every', unit: 'hours', off: 'off', max: 168 }
};

const settingValue = (key, value) => (value ? `${value} ${value === 1 ? SETTINGS[key].unit.slice(0, -1) : SETTINGS[key].unit}` : SETTINGS[key].off);

const HUB_COST = 'About $0.05 an hour while it is on, and it pauses itself when empty';

// What a self-hosted world's twin on our AWS is called. Names are 20 characters at most.
const twinName = (name) => `${name.slice(0, 16)}-ecs`;

const row = (...parts) => new ActionRowBuilder().addComponents(...parts);
const button = (id, label, style = ButtonStyle.Secondary, disabled = false) =>
    new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);

// For a server hosted elsewhere that isn't answering: has its mod ever got through?
// Discord shows <t:...:R> as "2 hours ago". An older API doesn't say, so neither do we.
function lastConnected(world) {
    if (world.connected === undefined) return 'not connected';
    return world.connected ? `last connected <t:${Math.floor(world.connected.last)}:R>` : 'never connected';
}

// A few words on what a world is doing, for lists. `plain` is for places Discord
// doesn't turn <t:...> into a time, such as titles and menus.
function shortState(world, plain = false) {
    if (world.players) return `${world.players.online}/${world.players.max} playing`;
    if (world.external) return plain ? (world.connected === null ? 'never connected' : 'not connected') : lastConnected(world);
    return {
        running: 'starting', starting: 'starting', pausing: 'pausing', stopping: 'stopping',
        paused: 'paused', stopped: 'off', failed: 'last change failed'
    }[world.state] || "can't check";
}

const money = (amount) => `$${amount.toFixed(2)}`;

async function homeView(note) {
    const found = await refreshWorlds();
    const lines = found.slice(0, 25).map((world) =>
        `${stateIcon(world)} **${world.name}** · ${shortState(world)}${world.external ? ' · hosted elsewhere' : ''}`);
    const embed = new EmbedBuilder()
        .setColor('#0099ff')
        .setTitle('Tetracubed')
        .setDescription(`${note ? `${note}\n\n` : ''}${lines.join('\n')}`);

    // What our own worlds have cost so far this month, if the API keeps count
    const used = found.filter((world) => world.usage);
    if (used.length) {
        const hours = used.reduce((total, world) => total + world.usage.hours, 0);
        const cost = used.reduce((total, world) => total + world.usage.cost, 0);
        embed.setFooter({ text: `This month: ${hours.toFixed(1)} hours on, about ${money(cost)}` });
    }

    const pick = new StringSelectMenuBuilder()
        .setCustomId('dash:pick')
        .setPlaceholder('Choose a world or server')
        .addOptions(found.slice(0, 25).map((world) => ({
            label: world.name,
            value: world.name,
            description: `${shortState(world, true)}${world.external ? ', hosted elsewhere' : ''}`,
            emoji: stateIcon(world)
        })));

    return {
        embeds: [embed],
        components: [
            row(pick),
            row(button('dash:home', '🔄 Refresh'), button('dash:add', '➕ Add a world'), button('dash:bot', '⚙️ Bot settings'))
        ]
    };
}

async function worldView(name, note) {
    const world = await apiClient.getWorld(name);
    const lines = [];
    if (note) lines.push(`**${note}**`, '');
    let about = world.players?.motd || stateOf(world).text;
    if (world.external && !world.players) {
        about = world.connected
            ? `Its mod isn't connected right now. It ${lastConnected(world)}.`
            : "Its mod has never connected. Send its owner the code from **Code** below.";
    }
    lines.push(about);
    if (world.mod) {
        const [version] = world.mod.version.split('+');
        lines.push(`Mod ${version}${world.mod.newer ? `. ${world.mod.newer} is out, and takes over at its next restart once it has downloaded` : ''}`);
    }

    const address = addressOf(world);
    if (address && world.players) lines.push(`\`${address}\``);
    if (world.players?.names.length) lines.push(`Playing: ${world.players.names.map((player) => escapeMarkdown(player)).join(', ')}`.slice(0, 900));
    // Only when something was chosen for it. A world paired with a server takes its setup from that server.
    if (world.setup && !world.shares && (world.setup.minecraft_version || world.setup.seed || world.setup.mods)) {
        lines.push(setupLine(world.setup));
    }
    if (world.hub) lines.push('', '🏠 The hub: players join here and choose a world from its menu. Its whitelist decides who may start one.');
    if (world.shares) lines.push('', `☁️ Runs **${world.shares}**'s world while that server is off. Sharing must be switched on in that server's mod.`);
    if (world.shared_by) lines.push('', `☁️ Can run on our AWS as **${world.shared_by}** while this server is off`);
    if (world.restore) lines.push('', `⏪ Will be restored to \`${world.restore}\` when its server next starts`);

    const embed = new EmbedBuilder()
        .setColor(stateOf(world).color)
        .setTitle(`${stateIcon(world)} ${world.name} · ${shortState(world, true)}`)
        .setDescription(lines.join('\n'));

    const settings = Object.entries(world.settings || {}).filter(([key]) => SETTINGS[key])
        .map(([key, value]) => `${SETTINGS[key].label}: **${settingValue(key, value)}**`);
    if (settings.length) embed.addFields({ name: 'Settings', value: settings.join('\n') });
    if (world.usage) {
        embed.addFields({
            name: 'This month',
            value: `${world.usage.hours.toFixed(1)} hours on, about ${money(world.usage.cost)} (${money(world.usage.an_hour)} an hour while on)`
        });
    }

    const busy = BUSY.includes(world.state);
    const actions = world.external
        ? [
            // A backup is the mod's job, so it has to be connected
            button(`dash:backup:${name}`, '💾 Back up', ButtonStyle.Primary, !world.live),
            button(`dash:restore:${name}`, '⏪ Restore'),
            button(`dash:code:${name}`, '🔑 Code')
        ]
        : [
            button(`dash:start:${name}`, '▶️ Start', ButtonStyle.Success, busy || world.state === 'running'),
            button(`dash:pause:${name}`, '⏸️ Pause', ButtonStyle.Primary, world.state !== 'running'),
            button(`dash:stop:${name}`, '⏹️ Stop', ButtonStyle.Danger, busy || world.state === 'stopped')
        ];
    // A self-hosted world can be given a twin on our AWS, which runs it while the server is off.
    // `shared_by` is null when it has none, and missing from an older API.
    if (world.external && world.shared_by === null) {
        actions.push(button(`dash:host:${name}`, '☁️ Host on AWS'));
    }
    // Any world but the main one can be removed, and one on AWS only once it's fully off.
    // An older API only allows it for worlds that were added from here.
    if (world.removable ?? world.linked) {
        actions.push(button(`dash:remove:${name}`, '🗑️ Remove', ButtonStyle.Danger, !world.external && world.state !== 'stopped'));
    }

    return {
        embeds: [embed],
        components: [
            row(...actions),
            row(
                // The mod changes the whitelist on the running server
                button(`dash:wl:${name}`, '👥 Whitelist', ButtonStyle.Secondary, !world.live),
                // Its mod says what's installed each time the server starts, so this works while it's off
                button(`dash:mods:${name}`, world.mods ? `🧩 Mods (${world.mods})` : '🧩 Mods', ButtonStyle.Secondary, !world.mods),
                button(`dash:settings:${name}`, '⚙️ Settings'),
                button(`dash:pick:${name}`, '🔄 Refresh'),
                button('dash:home', '⬅️ Back')
            )
        ]
    };
}

// What a server has installed, as its mod last reported. The names come from that
// server, so they're escaped. Mods found nowhere else are the ones backups keep.
async function modsView(name) {
    const { mods } = await apiClient.listMods(name);
    const line = (mod) => `**${escapeMarkdown(mod.name)}** ${escapeMarkdown(mod.version)}`;
    const custom = mods.filter((mod) => mod.source === 'custom');
    const unknown = mods.filter((mod) => mod.source === 'unknown');
    const rest = mods.filter((mod) => mod.source !== 'custom' && mod.source !== 'unknown');
    const embed = new EmbedBuilder()
        .setColor('#0099ff')
        .setTitle(`🧩 Mods · ${name}`)
        .setFooter({ text: `${mods.length} mods, as of the last time this server started` });

    // Discord allows 4096 characters here, so a long list is cut short rather than refused
    const lines = rest.map(line);
    let shown = lines.join('\n');
    if (shown.length > 3500) {
        const fits = [];
        for (const text of lines) {
            if (fits.join('\n').length + text.length > 3400) break;
            fits.push(text);
        }
        shown = `${fits.join('\n')}\n…and ${lines.length - fits.length} more`;
    }
    embed.setDescription(shown || 'None that can be downloaded elsewhere.');
    if (custom.length) {
        embed.addFields({
            name: '📦 Found nowhere else',
            value: `${custom.map(line).join('\n')}`.slice(0, 900) + "\nThese aren't on Modrinth, so this server's backups keep a copy."
        });
    }
    if (unknown.length) {
        embed.addFields({ name: '❔ Not checked yet', value: `${unknown.length} couldn't be looked up on Modrinth yet. I'll try again within the hour.` });
    }
    return { embeds: [embed], components: [row(button(`dash:pick:${name}`, `⬅️ Back to ${name}`))] };
}

async function whitelistView(name, note) {
    // Without a note, ask the server who's on the list. After a change, show what it said.
    const said = note || (await apiClient.whitelist(name, 'list')).message;
    return {
        embeds: [new EmbedBuilder().setColor('#0099ff').setTitle(`👥 Whitelist · ${name}`).setDescription(escapeMarkdown(said).slice(0, 4000))],
        components: [
            row(
                button(`dash:wlask:${name}:add`, '➕ Add a player', ButtonStyle.Success),
                button(`dash:wlask:${name}:remove`, '➖ Remove a player', ButtonStyle.Danger),
                button(`dash:wldo:${name}:on`, 'Turn on'),
                button(`dash:wldo:${name}:off`, 'Turn off')
            ),
            row(button(`dash:wl:${name}`, '🔄 Show the list'), button(`dash:ops:${name}`, '👑 Operators'), button(`dash:pick:${name}`, `⬅️ Back to ${name}`))
        ]
    };
}

// Who can run every command on that server. Kept apart from the whitelist, and the
// server's owner has to allow it separately.
async function opsView(name, note) {
    const said = note || (await apiClient.ops(name, 'list')).message;
    return {
        embeds: [new EmbedBuilder()
            .setColor('#0099ff')
            .setTitle(`👑 Operators · ${name}`)
            .setDescription(escapeMarkdown(said).slice(0, 4000))
            .setFooter({ text: 'An operator can run every command on this server' })],
        components: [
            row(
                button(`dash:opask:${name}:add`, '➕ Make an operator', ButtonStyle.Success),
                button(`dash:opask:${name}:remove`, '➖ Remove an operator', ButtonStyle.Danger)
            ),
            row(button(`dash:ops:${name}`, '🔄 Show the list'), button(`dash:wl:${name}`, '👥 Whitelist'), button(`dash:pick:${name}`, `⬅️ Back to ${name}`))
        ]
    };
}

const backupLabel = (backup) => `${backup.kind} · ${new Date(backup.time).toUTCString().slice(5, 22)} UTC`;

async function restoreView(name) {
    const [world, backups] = await Promise.all([apiClient.getWorld(name), apiClient.listBackups(name)]);
    const embed = new EmbedBuilder()
        .setColor('#0099ff')
        .setTitle(`⏪ Restore · ${name}`)
        .setDescription(backups.length
            ? "Choose a backup. It's put in place the next time that server starts, and the world it replaces is kept beside it."
            : "This server hasn't made a backup yet.");
    if (world.restore) embed.addFields({ name: 'Waiting to be restored', value: `\`${world.restore}\`` });

    const components = [];
    if (backups.length) {
        components.push(row(new StringSelectMenuBuilder()
            .setCustomId(`dash:restorepick:${name}`)
            .setPlaceholder('Choose a backup')
            .addOptions(backups.slice(0, 25).map((backup) => ({ label: backupLabel(backup), value: backup.name })))));
    }
    const buttons = [button(`dash:pick:${name}`, `⬅️ Back to ${name}`)];
    if (world.restore) buttons.unshift(button(`dash:restoreno:${name}`, 'Cancel the restore', ButtonStyle.Danger));
    components.push(row(...buttons));
    return { embeds: [embed], components };
}

async function settingsView(name) {
    const world = await apiClient.getWorld(name);
    const keys = Object.keys(world.settings || {}).filter((key) => SETTINGS[key]);
    const embed = new EmbedBuilder()
        .setColor('#0099ff')
        .setTitle(`⚙️ Settings: ${name}`)
        .setDescription(keys.length ? 'Choose one to change it. Changes take effect straight away.' : 'This API has no settings to change here yet.');

    const components = [row(button(`dash:pick:${name}`, `⬅️ Back to ${name}`))];
    if (keys.length) {
        components.unshift(row(new StringSelectMenuBuilder()
            .setCustomId(`dash:setting:${name}`)
            .setPlaceholder('Choose a setting')
            .addOptions(keys.map((key) => ({
                label: SETTINGS[key].label,
                value: key,
                description: `Now: ${settingValue(key, world.settings[key])}`
            })))));
    }
    return { embeds: [embed], components };
}

// Where she posts. Kept in config.json, which deploys leave alone.
function botView(note) {
    const shown = (id) => (id ? `<#${id}>` : 'Off');
    const embed = new EmbedBuilder()
        .setColor('#0099ff')
        .setTitle('⚙️ Bot settings')
        .setDescription(note ? `**${note}**` : 'Choose a channel to change it, or clear the choice to turn it off.')
        .addFields(
            { name: '📣 Announcements', value: `${shown(config.notificationChannelId)}\nWorlds starting, pausing and stopping` },
            { name: '🧾 API log', value: `${shown(config.logChannelId)}\nKeep this one private: it holds internal details` }
        );

    const channelMenu = (id, placeholder) => new ChannelSelectMenuBuilder()
        .setCustomId(id)
        .setPlaceholder(placeholder)
        .setChannelTypes(ChannelType.GuildText)
        .setMinValues(0)
        .setMaxValues(1);

    return {
        embeds: [embed],
        components: [
            row(channelMenu('dash:notify', '📣 Announcements channel')),
            row(channelMenu('dash:logs', '🧾 API log channel')),
            row(button('dash:home', '⬅️ All worlds'))
        ]
    };
}

function ask(id, title, label, placeholder) {
    return new ModalBuilder().setCustomId(id).setTitle(title).addComponents(row(
        new TextInputBuilder().setCustomId('value').setLabel(label).setPlaceholder(placeholder)
            .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(20)
    ));
}

async function handleWhitelist(interaction) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    await interaction.deferReply();

    const name = interaction.options.getString('world') || MAIN_WORLD;
    const { message } = await apiClient.whitelist(
        name, interaction.options.getString('action'), interaction.options.getString('player') || ''
    );

    await interaction.editReply({ content: `👥 **${name}**: ${escapeMarkdown(message).slice(0, 1800)}` });
}

// An operator can do anything on that server, so this is always the admins' alone
async function handleOps(interaction) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    await interaction.deferReply();

    const name = interaction.options.getString('world') || MAIN_WORLD;
    const { message } = await apiClient.ops(
        name, interaction.options.getString('action'), interaction.options.getString('player') || ''
    );

    await interaction.editReply({ content: `👑 **${name}**: ${escapeMarkdown(message).slice(0, 1800)}` });
}

async function handleDashboard(interaction) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    await interaction.deferReply({ ephemeral: true });
    await interaction.editReply(await homeView());
}

// A button, menu or pop-up form on the dashboard was used
async function handleDashboardControl(interaction) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this.',
            ephemeral: true
        });
        return;
    }

    const [, action, name, key] = interaction.customId.split(':');
    // Redraw the dashboard. Asking the API can take longer than the 3 seconds Discord allows.
    const redraw = async (view) => {
        await interaction.deferUpdate();
        await interaction.editReply(await view());
    };

    switch (action) {
        case 'home':
            await redraw(() => homeView());
            break;
        case 'pick':
            await redraw(() => worldView(name || interaction.values[0]));
            break;
        case 'settings':
            await redraw(() => settingsView(name));
            break;
        case 'mods':
            await redraw(() => modsView(name));
            break;

        // These answer with a message of their own, as the slash commands do
        case 'start':
        case 'pause':
        case 'stop':
            await handleChange(interaction, action, name);
            break;
        case 'backup':
            await handleBackup(interaction, name);
            break;
        case 'code':
            await handleServerCode(interaction, name);
            break;

        case 'wl':
            await redraw(() => whitelistView(name));
            break;
        case 'wlask':
            await interaction.showModal(ask(
                `dash:wldo:${name}:${key}`, key === 'add' ? 'Add to the whitelist' : 'Remove from the whitelist',
                'Minecraft username', 'Letters, numbers and underscores'
            ));
            break;
        case 'wldo': {
            // From the form for add and remove, or straight from the on and off buttons
            const player = interaction.isModalSubmit() ? interaction.fields.getTextInputValue('value').trim() : '';
            await interaction.deferUpdate();
            const { message } = await apiClient.whitelist(name, key, player);
            await interaction.editReply(await whitelistView(name, message));
            break;
        }

        case 'ops':
            await redraw(() => opsView(name));
            break;
        case 'opask':
            await interaction.showModal(ask(
                `dash:opdo:${name}:${key}`, key === 'add' ? 'Make an operator' : 'Remove an operator',
                'Minecraft username', 'Letters, numbers and underscores'
            ));
            break;
        case 'opdo': {
            const player = interaction.fields.getTextInputValue('value').trim();
            await interaction.deferUpdate();
            const { message } = await apiClient.ops(name, key, player);
            await interaction.editReply(await opsView(name, message));
            break;
        }

        case 'restore':
            await redraw(() => restoreView(name));
            break;
        case 'restorepick': {
            const backup = interaction.values[0];
            await interaction.update({
                embeds: [new EmbedBuilder()
                    .setColor('#ff6600')
                    .setTitle(`Restore ${name}?`)
                    .setDescription(`To \`${backup}\`. It happens the next time that server starts. The world it replaces is kept beside it, not deleted.`)],
                components: [row(
                    button(`dash:restoreyes:${name}:${backup}`, 'Yes, restore it', ButtonStyle.Danger),
                    button(`dash:restore:${name}`, 'Cancel')
                )]
            });
            break;
        }
        case 'restoreyes':
            await interaction.deferUpdate();
            await apiClient.requestRestore(name, key);
            await interaction.editReply(await worldView(name, 'Restore requested'));
            break;
        case 'restoreno':
            await interaction.deferUpdate();
            await apiClient.requestRestore(name, null);
            await interaction.editReply(await worldView(name, 'The restore is cancelled'));
            break;

        case 'remove': {
            const hosted = worlds.find((world) => world.name === name)?.external === false;
            await interaction.update({
                embeds: [new EmbedBuilder()
                    .setColor('#ff0000')
                    .setTitle(`Remove ${name}?`)
                    .setDescription(hosted
                        ? "It's taken off the list. Its saved world stays in S3, so adding a world with the same name brings it back."
                        : 'Its code stops working at once, so its mod can no longer connect. Its backups are kept, and adding the same name again links it afresh.')],
                components: [row(button(`dash:removed:${name}`, 'Yes, remove it', ButtonStyle.Danger), button(`dash:pick:${name}`, 'Cancel'))]
            });
            break;
        }
        case 'removed':
            await interaction.deferUpdate();
            await apiClient.removeWorld(name);
            await interaction.editReply(await homeView(`**${name}** is removed.`));
            break;

        case 'setting': {
            const chosen = interaction.values[0];
            const { label, unit, off, max } = SETTINGS[chosen];
            await interaction.showModal(ask(
                `dash:set:${name}:${chosen}`, label,
                `${unit[0].toUpperCase()}${unit.slice(1)}, 0 to ${max} (0 = ${off})`, 'A whole number'
            ));
            break;
        }
        case 'set': {
            const typed = interaction.fields.getTextInputValue('value').trim();
            if (!/^\d{1,6}$/.test(typed)) throw new Error(`"${typed}" isn't a whole number.`);
            await interaction.deferUpdate();
            await apiClient.changeSetting(name, key, Number(typed));
            await interaction.editReply(await worldView(name, `${SETTINGS[key].label}: ${settingValue(key, Number(typed))}`));
            break;
        }

        case 'add':
            await interaction.update({
                embeds: [new EmbedBuilder()
                    .setColor('#0099ff')
                    .setTitle('➕ Add a world')
                    .setDescription('Where will it run?')
                    .addFields(
                        {
                            name: 'On our AWS',
                            value: `We host it, and it costs money while it's on.\n${Object.entries(SIZES).map(([size, about]) => `**${size}**: ${about}`).join('\n')}`
                        },
                        { name: 'Self-hosted', value: 'Someone else runs the server, and links it with a code you send them. Free for us.' },
                        {
                            name: 'The hub',
                            value: worlds.some((world) => world.hub)
                                ? 'There is one already.'
                                : `A tiny world players join first, with a menu that sends them to the others and starts one if it's off. ${HUB_COST}.`
                        }
                    )],
                components: [
                    row(
                        ...Object.keys(SIZES).map((size) => button(`dash:addask:aws:${size}`, `AWS · ${size}`, ButtonStyle.Primary)),
                        button('dash:addask:self', 'Self-hosted', ButtonStyle.Success)
                    ),
                    row(
                        button('dash:addhub', '🏠 Add the hub', ButtonStyle.Secondary, worlds.some((world) => world.hub)),
                        button('dash:home', '⬅️ Back')
                    )
                ]
            });
            break;
        case 'host':
            await interaction.update({
                embeds: [new EmbedBuilder()
                    .setColor('#0099ff')
                    .setTitle(`☁️ Host ${name} on AWS`)
                    .setDescription([
                        `This adds **${twinName(name)}**, a world on our AWS that runs **${name}**'s world whenever that server is off. Only one of them has the world open at a time, and the server always has priority.`,
                        '',
                        `Before it can start, **${name}**'s owner must switch on \`sharing\` in the mod's settings and restart, then stop the server so the world is handed over.`,
                        '',
                        'It costs money only while it is on. Choose a size:',
                        Object.entries(SIZES).map(([size, about]) => `**${size}**: ${about}`).join('\n')
                    ].join('\n'))],
                components: [
                    row(...Object.keys(SIZES).map((size) => button(`dash:hosted:${name}:${size}`, `AWS · ${size}`, ButtonStyle.Primary))),
                    row(button(`dash:pick:${name}`, `⬅️ Back to ${name}`))
                ]
            });
            break;
        case 'hosted':
            await handleAddWorld(interaction, { name: twinName(name), where: 'aws', size: key, shares: name });
            break;
        case 'addhub':
            await handleAddWorld(interaction, { name: 'hub', where: 'hub' });
            break;
        case 'addask':
            // `name` here is where it runs, and `key` its size
            if (name === 'aws') {
                // One more choice before the form, because a form can't hold buttons
                await interaction.update({
                    embeds: [new EmbedBuilder()
                        .setColor('#0099ff')
                        .setTitle(`➕ New world on AWS · ${key}`)
                        .setDescription('Which mods should it have? Every world gets Fabric API and Tetracubed Core as well.')
                        .addFields(
                            { name: 'Plain Minecraft', value: 'No other mods. Best for trying out a seed or a version.' },
                            { name: 'Same as the main world', value: "The main world's mods and starting game rules." },
                            { name: 'Choose mods', value: 'Type the Modrinth names of the mods you want.' }
                        )],
                    components: [
                        row(
                            button(`dash:addform:aws:${key}.plain`, 'Plain Minecraft', ButtonStyle.Primary),
                            button(`dash:addform:aws:${key}.main`, 'Same as the main world'),
                            button(`dash:addform:aws:${key}.pick`, 'Choose mods')
                        ),
                        row(button('dash:add', '⬅️ Back'))
                    ]
                });
                break;
            }
            await interaction.showModal(ask(
                `dash:added:${name}:${key || ''}`, 'Link a self-hosted server',
                'A short name for it', 'lowercase letters, numbers and dashes'
            ));
            break;
        case 'addform': {
            // `key` is the size and the choice of mods, such as small.plain
            const [size, how] = key.split('.');
            const input = (id, label, placeholder, required, long = false) => row(
                new TextInputBuilder().setCustomId(id).setLabel(label).setPlaceholder(placeholder).setRequired(required)
                    .setStyle(long ? TextInputStyle.Paragraph : TextInputStyle.Short).setMaxLength(long ? 1000 : 64)
            );
            const form = new ModalBuilder().setCustomId(`dash:added:aws:${key}`).setTitle(`New world on AWS (${size})`).addComponents(
                input('value', 'A short name for it', 'lowercase letters, numbers and dashes', true),
                input('version', 'Minecraft version (optional)', 'such as 26.4.1. Empty for the usual one', false),
                input('seed', 'Seed (optional)', 'Empty for a random world', false)
            );
            if (how === 'pick') {
                form.addComponents(input('mods', 'Mods, by their Modrinth names', 'lithium, sodium, ferrite-core', true, true));
            }
            await interaction.showModal(form);
            break;
        }
        case 'added': {
            const typed = (id) => {
                try {
                    return interaction.fields.getTextInputValue(id).trim();
                } catch {
                    return ''; // that form didn't ask for it
                }
            };
            const [size, how] = (key || '').split('.');
            await handleAddWorld(interaction, {
                name: typed('value'), where: name, size, version: typed('version'), seed: typed('seed'),
                mods: how === 'plain' ? [] : how === 'pick' ? (modList(typed('mods')) || []) : null
            });
            break;
        }

        case 'bot':
            await interaction.update(botView());
            break;
        case 'notify':
        case 'logs': {
            const channel = interaction.values[0] || null;
            config[action === 'notify' ? 'notificationChannelId' : 'logChannelId'] = channel;
            saveConfig();
            const [goes, off] = action === 'notify'
                ? ['Announcements now go to', 'Announcements are off']
                : ['The API log now goes to', 'The API log is off'];
            await interaction.update(botView(channel ? `${goes} <#${channel}>` : off));
            break;
        }
    }
}

// Copy the API's log to a private channel. Ids are microseconds since 1970, so
// this starts from now. Without a log channel it does nothing.
let lastLogId = Date.now() * 1000;
let copyingLogs = false;

async function copyLogs() {
    if (!config.logChannelId || copyingLogs) return;
    copyingLogs = true;

    try {
        const lines = await apiClient.getLogs(lastLogId);
        if (!lines.length) return;

        const channel = await client.channels.fetch(config.logChannelId);
        const icons = { WARNING: '⚠️ ', ERROR: '❌ ', CRITICAL: '❌ ' };

        // As few messages as possible: Discord allows 2000 characters in each
        let message = '';
        let newest = lastLogId;
        const send = async () => {
            if (message) await channel.send({ content: message, allowedMentions: { parse: [] } });
            lastLogId = newest;
            message = '';
        };
        for (const { id, level, text } of lines) {
            const line = `<t:${Math.floor(id / 1e6)}:T> ${icons[level] || ''}${escapeMarkdown(text).slice(0, 1800)}\n`;
            if (message.length + line.length > 2000) await send();
            message += line;
            newest = id;
        }
        await send();
    } catch (error) {
        // Tried again next time, from the last line that was sent
        console.error('Could not copy the API logs:', error.message);
    } finally {
        copyingLogs = false;
    }
}

// Bot ready event
client.once('ready', async () => {
    console.log(`Logged in as ${client.user.tag}`);
    console.log(`Bot is ready and serving ${client.guilds.cache.size} guilds`);

    // Register slash commands
    await registerCommands();

    // Say plainly whether the API can be used: the deploy log shows these lines
    const health = await apiHealth();
    console.log(health.ok ? `Tetracubed API: ${health.text}` : `TETRACUBED API PROBLEM: ${health.text}`);

    // Set initial bot status
    await updateBotStatus();

    // Update status every 2 minutes
    setInterval(updateBotStatus, 120000); // 2 minutes in milliseconds

    setInterval(copyLogs, 15000);
});

// Error handling
client.on('error', (error) => {
    console.error('Discord client error:', error);
});

process.on('unhandledRejection', (error) => {
    console.error('Unhandled promise rejection:', error);
});

// Login to Discord
client.login(process.env.DISCORD_TOKEN);
