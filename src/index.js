import { Client, GatewayIntentBits, REST, Routes, EmbedBuilder, PermissionFlagsBits, ChannelType, escapeMarkdown } from 'discord.js';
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
    notificationChannelId: process.env.NOTIFICATION_CHANNEL_ID || null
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
const FRIEND_WORLD = 'friends-world';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Wait for the Minecraft server to come online, for when the start API call
// times out while provisioning is still finishing.
async function waitForServerUp(maxWaitMs, intervalMs = 30000) {
    const deadline = Date.now() + maxWaitMs;

    while (Date.now() < deadline) {
        try {
            const world = await apiClient.getWorld(MAIN_WORLD);
            if (world.players) return { public_ip: world.address };
        } catch (error) {
            // Not up yet — keep polling
        }

        await sleep(intervalMs);
    }

    throw new Error('The start request timed out and the server has not come online yet. It may still be provisioning — check `/ping-server` in a few minutes.');
}

// Define slash commands
const commands = [
    {
        name: 'start',
        description: 'Start the Tetracubed Minecraft server'
    },
    {
        name: 'pause',
        description: 'Save and switch off the server, ready for a quick start next time'
    },
    {
        name: 'backup',
        description: "Back up our friend's world now"
    },
    {
        name: 'backup-every',
        description: "Set how often our friend's world backs up",
        options: [
            {
                name: 'hours',
                description: 'Hours between backups, from 1 to 168 (a week)',
                type: 4, // INTEGER type
                required: true,
                min_value: 1,
                max_value: 168
            }
        ]
    },
    {
        name: 'stop',
        description: 'Stop the Tetracubed Minecraft server'
    },
    {
        name: 'status',
        description: "See if the server is on, its address and who's playing"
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
        description: 'Same as /status'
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
    if (!interaction.isChatInputCommand()) return;

    const { commandName } = interaction;

    try {
        switch (commandName) {
            case 'start':
                await handleStart(interaction);
                break;
            case 'pause':
                await handlePause(interaction);
                break;
            case 'stop':
                await handleStop(interaction);
                break;
            case 'backup':
                await handleBackup(interaction);
                break;
            case 'backup-every':
                await handleBackupEvery(interaction);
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

async function handleStart(interaction) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    await interaction.deferReply();

    const startEmbed = new EmbedBuilder()
        .setColor('#ffaa00')
        .setTitle('⏳ Starting Tetracubed Server')
        .setDescription('Please wait while the server provisions...')
        .addFields(
            { name: 'Status', value: '🔄 Provisioning AWS infrastructure', inline: false },
            { name: 'Estimated Time', value: '10-15 minutes, or less if it was paused', inline: true },
            { name: 'Started By', value: `<@${interaction.user.id}>`, inline: true }
        )
        .setFooter({ text: 'This message will update when complete' })
        .setTimestamp();

    await interaction.editReply({ embeds: [startEmbed] });

    let result;
    try {
        result = await apiClient.startServer();
    } catch (error) {
        if (!error.isTimeout) throw error;

        const stillStartingEmbed = new EmbedBuilder()
            .setColor('#ffaa00')
            .setTitle('⏳ Still Starting...')
            .setDescription('Provisioning is taking longer than usual. Waiting for the server to come online...')
            .setTimestamp();

        await safeReply(interaction, { embeds: [stillStartingEmbed] });

        result = await waitForServerUp(15 * 60 * 1000);
    }

    const serverAddress = process.env.SERVER_HOSTNAME || result.public_ip;

    const successEmbed = new EmbedBuilder()
        .setColor('#00ff00')
        .setTitle('✅ Server Started Successfully!')
        .setDescription(`**The Minecraft server is now online!**\n\nConnect using: \`${serverAddress}\``)
        .addFields(
            { name: '🌐 Server Address', value: `\`${serverAddress || 'N/A'}\``, inline: true },
            { name: '👤 Started By', value: `<@${interaction.user.id}>`, inline: true },
            { name: '📋 Next Steps', value: '• Open Minecraft\n• Go to Multiplayer\n• Add Server with the address above\n• Join and play!', inline: false }
        )
        .setTimestamp();

    await safeReply(interaction, { embeds: [successEmbed] });

    // Send notification to channel
    await sendNotification(successEmbed);
}

async function handlePause(interaction) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    await interaction.deferReply();

    await interaction.editReply({
        embeds: [
            new EmbedBuilder()
                .setColor('#ffaa00')
                .setTitle('⏳ Pausing Tetracubed Server')
                .setDescription('Saving the world and switching the server off...')
                .setFooter({ text: 'This message will update when complete' })
                .setTimestamp()
        ]
    });

    const result = await apiClient.pauseServer();

    // It may already have been off
    if (!result.message?.includes('paused successfully')) {
        await safeReply(interaction, { content: result.message, embeds: [] });
        return;
    }

    const pausedEmbed = new EmbedBuilder()
        .setColor('#ff6600')
        .setTitle('⏸️ Server Paused')
        .setDescription('**The Minecraft server is off and the world is saved.**\n\nUse `/start` to pick up where you left off.')
        .addFields({ name: '👤 Paused By', value: `<@${interaction.user.id}>`, inline: true })
        .setTimestamp();

    await safeReply(interaction, { embeds: [pausedEmbed] });

    // Send notification to channel
    await sendNotification(pausedEmbed);
}

// The friend's world is the only one with backups. Ours is saved to S3 by /pause and /stop.
async function handleBackup(interaction) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    await interaction.deferReply();

    // Fails with the reason if the server is off or isn't connected to the API
    await apiClient.backUp(FRIEND_WORLD);

    const embed = new EmbedBuilder()
        .setColor('#0099ff')
        .setTitle('💾 Backup Started')
        .setDescription("Our friend's server is saving and uploading its world. This can take a while for a big world, and nobody needs to leave.")
        .addFields({ name: '👤 Started By', value: `<@${interaction.user.id}>`, inline: true })
        .setTimestamp();

    if (process.env.LOG_CHANNEL_ID) {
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
    await apiClient.setBackupHours(FRIEND_WORLD, hours);

    await interaction.editReply({
        content: `💾 Our friend's world now backs up every ${hours === 1 ? 'hour' : `${hours} hours`}, whenever someone has played since the last one.`
    });
}

async function handleStop(interaction) {
    if (!hasPermission(interaction)) {
        await interaction.reply({
            content: 'You do not have permission to use this command.',
            ephemeral: true
        });
        return;
    }

    await interaction.deferReply();

    const stopEmbed = new EmbedBuilder()
        .setColor('#ffaa00')
        .setTitle('⏳ Stopping Tetracubed Server')
        .setDescription('Please wait while the server shuts down safely...')
        .addFields(
            { name: 'Status', value: '🔄 Saving world data and deprovisioning', inline: false },
            { name: 'Estimated Time', value: '5-10 minutes', inline: true },
            { name: 'Stopped By', value: `<@${interaction.user.id}>`, inline: true }
        )
        .setFooter({ text: 'This message will update when complete' })
        .setTimestamp();

    await interaction.editReply({ embeds: [stopEmbed] });

    const result = await apiClient.stopServer();

    const successEmbed = new EmbedBuilder()
        .setColor('#ff6600')
        .setTitle('✅ Server Stopped Successfully')
        .setDescription('**The Minecraft server has been shut down.**\n\nWorld data has been safely saved to S3.')
        .addFields(
            { name: '💾 Status', value: 'World data backed up', inline: true },
            { name: '👤 Stopped By', value: `<@${interaction.user.id}>`, inline: true },
            { name: '⏱️ Time Taken', value: '~5-10 min', inline: true },
            { name: '🔄 Restart', value: 'Use `/start` when you want to play again', inline: false }
        )
        .setTimestamp();

    await safeReply(interaction, { embeds: [successEmbed] });

    // Send notification to channel
    await sendNotification(successEmbed);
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
    stopped: { color: '#ff0000', title: '🔴 Server Offline', text: 'Use `/start` to launch the server.' },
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

// Used by both /status and /ping-server
async function handleStatus(interaction) {
    await interaction.deferReply();

    const world = await apiClient.getWorld(MAIN_WORLD);
    const { color, title, text } = stateOf(world);
    const embed = new EmbedBuilder()
        .setColor(color)
        .setTitle(title)
        .setDescription(world.players?.motd || text)
        .setTimestamp();

    const address = process.env.SERVER_HOSTNAME || world.address;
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
            { name: 'API Latency', value: `${apiLatency}ms`, inline: true },
            { name: 'Status', value: botLatency < 200 ? '✅ Excellent' : botLatency < 500 ? '⚠️ Good' : '🔴 Slow', inline: true }
        )
        .setTimestamp();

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

// Show the server's state as the bot's own status
async function updateBotStatus() {
    try {
        const world = await apiClient.getWorld(MAIN_WORLD);
        const { players } = world;
        const state = stateOf(world);

        client.user.setPresence({
            activities: [{ name: players ? `🟢 ${players.online}/${players.max} players` : state.title, type: 3 }], // Type 3 = Watching
            status: players ? 'online' : state.color === '#ffaa00' ? 'dnd' : 'idle'
        });
    } catch (error) {
        // API error - keep the last status
        console.error('Error updating bot status:', error.message);
    }
}

// Copy the API's log to a private channel. Ids are microseconds since 1970, so
// this starts from now. Without LOG_CHANNEL_ID it does nothing.
let lastLogId = Date.now() * 1000;
let copyingLogs = false;

async function copyLogs() {
    if (!process.env.LOG_CHANNEL_ID || copyingLogs) return;
    copyingLogs = true;

    try {
        const lines = await apiClient.getLogs(lastLogId);
        if (!lines.length) return;

        const channel = await client.channels.fetch(process.env.LOG_CHANNEL_ID);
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
