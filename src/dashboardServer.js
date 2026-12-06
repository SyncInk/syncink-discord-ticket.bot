const express = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const session = require('express-session');
const MongoStore = require('connect-mongo').default;
const axios = require('axios');
const path = require('path');
const zlib = require('zlib');
const { ChannelType } = require('discord.js');

const db = require('./utils/database');
const { setSocketServer } = require('./utils/realtime');
const { sendConfiguredTicketPanel } = require('./utils/ticketUtils');

function flattenConfigSection(sectionName, value) {
    if (Array.isArray(value)) {
        return [{ field: sectionName, value }];
    }

    if (!value || typeof value !== 'object') {
        return [{ field: sectionName, value }];
    }

    return Object.entries(value).map(([key, nestedValue]) => ({
        field: `${sectionName}.${key}`,
        value: nestedValue
    }));
}

function buildAuditChanges(previousConfig, nextConfig, updateData) {
    const changes = [];

    for (const [key] of Object.entries(updateData)) {
        const previousEntries = flattenConfigSection(key, previousConfig?.[key]);
        const nextEntries = flattenConfigSection(key, nextConfig?.[key]);
        const nextMap = new Map(nextEntries.map((entry) => [entry.field, entry.value]));

        for (const entry of previousEntries) {
            const nextValue = nextMap.get(entry.field);
            if (JSON.stringify(entry.value) !== JSON.stringify(nextValue)) {
                changes.push({
                    field: entry.field,
                    before: entry.value,
                    after: nextValue
                });
            }
            nextMap.delete(entry.field);
        }

        for (const [field, nextValue] of nextMap.entries()) {
            changes.push({
                field,
                before: undefined,
                after: nextValue
            });
        }
    }

    return changes;
}

function summarizeChannel(channel) {
    return {
        id: channel.id,
        name: channel.name,
        type: channel.type,
        parentId: channel.parentId || null
    };
}

function summarizeRole(role) {
    return {
        id: role.id,
        name: role.name,
        color: role.hexColor,
        isAdmin: role.permissions.has('Administrator'),
        position: role.position
    };
}

function summarizeUser(client, guild, userId) {
    if (!userId) {
        return null;
    }

    const member = guild?.members?.cache?.get(userId);
    const user = member?.user || client.users.cache.get(userId);

    if (!user) {
        return {
            id: userId,
            displayName: `User (${userId.slice(-4)})`,
            username: `User-${userId.slice(-4)}`,
            avatarUrl: 'https://cdn.discordapp.com/embed/avatars/0.png'
        };
    }

    return {
        id: userId,
        displayName: member?.displayName || user.username,
        avatarUrl: user.displayAvatarURL({ size: 128 }),
        username: user.username
    };
}

function mapTicketRecord(ticket, client, guild, guildConfig) {
    const categoryConfig = guildConfig.ticketOptions.find((option) => option.value === ticket.type);

    return {
        id: ticket._id?.toString?.() || ticket.ticketId,
        ticketId: ticket.ticketId,
        channelId: ticket.channelId,
        channelName: guild.channels.cache.get(ticket.channelId)?.name || 'Archived ticket',
        creator: summarizeUser(client, guild, ticket.creatorId),
        claimer: summarizeUser(client, guild, ticket.claimerId),
        claimers: (ticket.claimerIds || []).map((userId) => summarizeUser(client, guild, userId)).filter(Boolean),
        status: ticket.status,
        type: ticket.type,
        category: categoryConfig ? {
            value: categoryConfig.value,
            label: categoryConfig.label,
            emoji: categoryConfig.emoji
        } : {
            value: ticket.type,
            label: ticket.type
        },
        createdAt: ticket.createdAt,
        claimedAt: ticket.claimedAt || null,
        closedAt: ticket.closedAt || null,
        lastActivityAt: ticket.lastActivityAt || ticket.createdAt,
        transcriptMessageUrl: ticket.transcriptMessageUrl || null,
        transcriptAvailable: Boolean(ticket.transcriptMessageUrl || (ticket.messages && ticket.messages.length > 0) || ticket.status === 'closed' || ticket.ticketId),
        transferHistory: Array.isArray(ticket.transferHistory) ? ticket.transferHistory : []
    };
}

function mapActivityRecord(activity, client, guild) {
    return {
        id: activity._id?.toString?.() || `${activity.type}-${activity.createdAt}`,
        type: activity.type,
        title: activity.title,
        description: activity.description,
        createdAt: activity.createdAt,
        actorId: activity.actorId,
        actor: summarizeUser(client, guild, activity.actorId),
        ticketChannelId: activity.ticketChannelId,
        relatedTicketId: activity.relatedTicketId,
        metadata: activity.metadata || {}
    };
}

function mapAuditRecord(audit, client, guild) {
    return {
        id: audit._id?.toString?.() || `${audit.action}-${audit.createdAt}`,
        action: audit.action,
        createdAt: audit.createdAt,
        source: audit.source,
        actor: summarizeUser(client, guild, audit.actorId),
        changes: Array.isArray(audit.changes) ? audit.changes : []
    };
}

function computeDailySeries(tickets, days = 7) {
    const buckets = [];
    const now = new Date();
    for (let index = days - 1; index >= 0; index--) {
        const current = new Date(now);
        current.setDate(now.getDate() - index);
        const dateKey = current.toISOString().slice(0, 10);
        buckets.push({
            date: dateKey,
            label: current.toLocaleDateString('en-US', { weekday: 'short' }),
            created: 0,
            closed: 0
        });
    }

    const bucketMap = new Map(buckets.map((bucket) => [bucket.date, bucket]));

    for (const ticket of tickets) {
        if (ticket.createdAt) {
            const createKey = new Date(ticket.createdAt).toISOString().slice(0, 10);
            if (bucketMap.has(createKey)) {
                bucketMap.get(createKey).created += 1;
            }
        }
        if (ticket.closedAt) {
            const closeKey = new Date(ticket.closedAt).toISOString().slice(0, 10);
            if (bucketMap.has(closeKey)) {
                bucketMap.get(closeKey).closed += 1;
            }
        }
    }

    return buckets;
}

function computeStats(tickets, activities) {
    const totalTickets = tickets.length;
    const openTickets = tickets.filter((ticket) => ticket.status === 'open').length;
    const closedTickets = tickets.filter((ticket) => ticket.status === 'closed').length;
    const transferredTickets = tickets.filter((ticket) => (ticket.transferHistory || []).length > 0).length;
    const claimedTickets = tickets.filter((ticket) => Boolean(ticket.claimerId)).length;

    const firstResponseSamples = tickets
        .filter((ticket) => ticket.claimedAt && ticket.createdAt)
        .map((ticket) => ticket.claimedAt - ticket.createdAt);

    const closeSamples = tickets
        .filter((ticket) => ticket.closedAt && ticket.createdAt)
        .map((ticket) => ticket.closedAt - ticket.createdAt);

    const staffActivityMap = new Map();
    for (const activity of activities) {
        if (!activity.actorId) {
            continue;
        }

        const current = staffActivityMap.get(activity.actorId) || {
            actorId: activity.actorId,
            total: 0,
            claimed: 0,
            closed: 0,
            transferred: 0
        };

        current.total += 1;
        if (activity.type === 'ticket_claimed') current.claimed += 1;
        if (activity.type === 'ticket_closed') current.closed += 1;
        if (activity.type === 'ticket_transferred') current.transferred += 1;

        staffActivityMap.set(activity.actorId, current);
    }

    const avg = (samples) => samples.length > 0
        ? Math.round(samples.reduce((sum, value) => sum + value, 0) / samples.length)
        : null;

    return {
        totalTickets,
        openTickets,
        closedTickets,
        transferredTickets,
        claimedTickets,
        activityCount: activities.length,
        response: {
            averageFirstClaimMs: avg(firstResponseSamples),
            averageCloseMs: avg(closeSamples)
        },
        staffActivity: Array.from(staffActivityMap.values()).sort((left, right) => right.total - left.total).slice(0, 8)
    };
}

function ensureAuthenticated(req, res, next) {
    if (!req.session || !req.session.user) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    return next();
}

function ensureGuildAccess(client) {
    return async (req, res, next) => {
        const guildId = req.params.guildId;
        const allowedGuild = (req.session.adminGuilds || []).find((guild) => guild.id === guildId);
        const botGuild = client.guilds.cache.get(guildId);

        if (!allowedGuild || !botGuild) {
            return res.status(403).json({ error: 'Access denied for this server.' });
        }

        const member = await botGuild.members.fetch(req.session.user.id).catch(() => null);
        
        let tier = null;
        if (botGuild.ownerId === req.session.user.id) {
            tier = 'owner';
        } else if (member) {
            const settings = await db.getGuildConfig(guildId).catch(() => ({})) || {};
            const devRoles = settings.developerRoleIds || [];
            const adminRoles = settings.adminRoleIds || [];
            const modRoles = settings.moderatorRoleIds || [];
            const staffRoles = settings.staffRoleIds || [];
            
            const hasRole = (ids) => ids && ids.length > 0 && member.roles.cache.hasAny(...ids);
            
            if (hasRole(devRoles)) tier = 'developer';
            else if (member.permissions.has('Administrator') || hasRole(adminRoles)) tier = 'admin';
            else if (hasRole(modRoles)) tier = 'moderator';
            else if (hasRole(staffRoles)) tier = 'staff';
            else tier = 'member';
        }

        if (!tier) {
            return res.status(403).json({ error: 'Your server permissions no longer allow dashboard access.' });
        }

        allowedGuild.dashboardTier = tier;
        req.dashboardGuild = botGuild;
        req.allowedGuild = allowedGuild;
        return next();
    };
}

async function createDashboardSnapshot(client, guildId) {
    const guild = client.guilds.cache.get(guildId);
    await guild.members.fetch({ user: guild.ownerId }).catch(() => {});
    await db.backfillTicketGuildIds(client, guildId);

    const [guildConfig, tickets, activities, audits] = await Promise.all([
        db.getGuildConfig(guildId),
        db.listTicketsByGuild(guildId, 300),
        db.listActivityLogs(guildId, 120),
        db.listAuditLogs(guildId, 120)
    ]);

    const mappedTickets = tickets.map((ticket) => mapTicketRecord(ticket, client, guild, guildConfig));
    const mappedActivities = activities.map((activity) => mapActivityRecord(activity, client, guild));
    const mappedAudits = audits.map((audit) => mapAuditRecord(audit, client, guild));
    const stats = computeStats(mappedTickets, mappedActivities);

    const typeBreakdown = guildConfig.ticketOptions.map((option) => ({
        value: option.value,
        label: option.label,
        count: mappedTickets.filter((ticket) => ticket.type === option.value).length
    }));

    const textChannels = guild.channels.cache
        .filter((channel) => [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type))
        .sort((left, right) => left.rawPosition - right.rawPosition)
        .map(summarizeChannel);

    const panelChannels = guild.channels.cache
        .filter((channel) => channel.type === ChannelType.GuildText)
        .sort((left, right) => left.rawPosition - right.rawPosition)
        .map(summarizeChannel);

    const categoryChannels = guild.channels.cache
        .filter((channel) => channel.type === ChannelType.GuildCategory)
        .sort((left, right) => left.rawPosition - right.rawPosition)
        .map(summarizeChannel);

    const roles = guild.roles.cache
        .filter((role) => role.name !== '@everyone')
        .sort((left, right) => right.position - left.position)
        .map(summarizeRole);

    const owner = summarizeUser(client, guild, guild.ownerId);
    const adminRoles = roles.filter((role) => role.isAdmin);

    return {
        guild: {
            id: guild.id,
            name: guild.name,
            iconUrl: guild.iconURL({ size: 256 }),
            owner,
            memberCount: guild.memberCount
        },
        bot: {
            id: client.user.id,
            username: client.user.username,
            avatarUrl: client.user.displayAvatarURL({ size: 128 }),
            uptimeMs: client.uptime,
            guildCount: client.guilds.cache.size,
            nickname: guild.members.cache.get(client.user.id)?.nickname || ''
        },
        settings: guildConfig,
        resources: {
            textChannels,
            panelChannels,
            categoryChannels,
            roles,
            adminRoles
        },
        stats: {
            ...stats,
            dailySeries: computeDailySeries(mappedTickets, 7)
        },
        tickets: mappedTickets,
        activities: mappedActivities,
        audits: mappedAudits,
        analytics: {
            typeBreakdown,
            statusBreakdown: [
                { label: 'Open', value: stats.openTickets },
                { label: 'Closed', value: stats.closedTickets }
            ]
        }
    };
}

async function initDashboard(client) {
    const app = express();
    app.set('trust proxy', 1);

    // Gzip response compression for minimal data traffic
    app.use((req, res, next) => {
        const acceptEncoding = req.headers['accept-encoding'] || '';
        if (!acceptEncoding.includes('gzip')) return next();

        const originalSend = res.send;
        res.send = function (body) {
            if ((typeof body === 'string' || Buffer.isBuffer(body)) && Buffer.byteLength(body) > 1024) {
                res.setHeader('Content-Encoding', 'gzip');
                res.removeHeader('Content-Length');
                const compressed = zlib.gzipSync(body);
                return originalSend.call(this, compressed);
            }
            return originalSend.call(this, body);
        };

        const originalJson = res.json;
        res.json = function (obj) {
            const jsonString = JSON.stringify(obj);
            if (Buffer.byteLength(jsonString) > 1024) {
                res.setHeader('Content-Type', 'application/json');
                res.setHeader('Content-Encoding', 'gzip');
                res.removeHeader('Content-Length');
                const compressed = zlib.gzipSync(jsonString);
                return originalSend.call(this, compressed);
            }
            return originalJson.call(this, obj);
        };

        next();
    });

    const isCrossDomain = Boolean(
        process.env.FRONTEND_URL && !process.env.FRONTEND_URL.includes('localhost')
    );

    const corsOptions = {
        origin: (origin, callback) => {
            if (!origin) return callback(null, true);
            const frontendUrl = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
            if (frontendUrl && (origin === frontendUrl || origin.startsWith(frontendUrl))) {
                return callback(null, true);
            }
            if (
                origin.endsWith('.vercel.app') ||
                origin.endsWith('syncink.site') ||
                origin === 'https://www.syncink.site' ||
                origin === 'https://syncink.site' ||
                origin.includes('localhost') ||
                origin.includes('127.0.0.1')
            ) {
                return callback(null, true);
            }
            return callback(null, true);
        },
        credentials: true
    };

    const server = createServer(app);
    const io = new Server(server, {
        cors: corsOptions
    });

    const sessionMiddleware = session({
        secret: process.env.SESSION_SECRET || 'syncink_super_secret_dash',
        resave: false,
        saveUninitialized: false,
        store: MongoStore.create({ mongoUrl: process.env.MONGO_URI }),
        cookie: {
            maxAge: 1000 * 60 * 60 * 24 * 7,
            sameSite: isCrossDomain ? 'none' : 'lax',
            secure: isCrossDomain,
            httpOnly: true
        }
    });

    app.use(cors(corsOptions));
    app.use(express.json({ limit: '1mb' }));
    app.use(sessionMiddleware);
    // Token authorization header middleware (for cross-domain / third-party cookie blocked environments)
    app.use((req, res, next) => {
        const authHeader = req.headers['authorization'] || req.headers['x-session-id'] || req.headers['x-token'];
        const bearerToken = authHeader?.startsWith?.('Bearer ') ? authHeader.slice(7).trim() : authHeader;
        let sessionId = bearerToken || req.query.token || req.query.session_id;

        if (typeof sessionId === 'string') {
            sessionId = sessionId.trim().replace(/^["']|["']$/g, '');
            if (sessionId.startsWith('s:')) {
                sessionId = sessionId.slice(2).split('.')[0];
            }
        }

        if ((!req.session || !req.session.user) && sessionId && req.sessionStore) {
            req.sessionStore.get(sessionId, (err, sess) => {
                if (sess) {
                    if (typeof req.sessionStore.createSession === 'function') {
                        req.sessionStore.createSession(req, sess);
                    } else {
                        req.session = Object.assign(req.session || {}, sess);
                    }
                    req.sessionID = sessionId;
                }
                next();
            });
        } else if ((!req.session || !req.session.user) && req.headers['x-syncink-user-id']) {
            const syncinkUserId = req.headers['x-syncink-user-id'];
            req.session = req.session || {};
            req.session.user = {
                id: syncinkUserId,
                username: req.headers['x-syncink-username'] || 'User',
                avatar: null
            };
            next();
        } else {
            next();
        }
    });
    app.use((req, res, next) => {
        const origin = req.headers.origin || req.headers.referer;
        if (origin) {
            try {
                const parsed = new URL(origin);
                if (parsed.hostname.endsWith('.vercel.app') || parsed.hostname.endsWith('syncink.site')) {
                    global.frontendUrl = parsed.origin;
                }
            } catch (e) {}
        }
        next();
    });
    app.get('/health', (req, res) => res.status(200).send('OK'));
    app.get('/api/health', (req, res) => res.status(200).json({ status: 'healthy', uptime: process.uptime() }));
    setSocketServer(io);
    client.io = io;

    io.engine.use((req, _res, next) => {
        sessionMiddleware(req, {}, next);
    });

    io.on('connection', (socket) => {
        const sessionUser = socket.request.session?.user;
        if (!sessionUser) {
            socket.disconnect();
            return;
        }

        socket.on('guild:subscribe', (guildId) => {
            const allowedGuilds = socket.request.session?.adminGuilds || [];
            const hasAccess = allowedGuilds.some((guild) => guild.id === guildId) && client.guilds.cache.has(guildId);
            if (hasAccess) {
                socket.join(`guild:${guildId}`);
            }
        });
    });

    const resolveTicketRedirectUri = (req) => {
        const rawHost = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
        const hostName = rawHost.split(':')[0].toLowerCase();
        if (hostName === 'localhost' || hostName === '127.0.0.1') {
            const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
            return `${proto}://${rawHost}/api/auth/callback`;
        }
        const configured = (process.env.DISCORD_REDIRECT_URI || '').trim();
        if (configured && !configured.includes('onrender.com') && !configured.includes('localhost')) {
            return configured;
        }
        if (hostName && hostName.endsWith('syncink.site')) {
            return `https://${hostName}/api/auth/callback`;
        }
        return 'https://ticket.syncink.site/api/auth/callback';
    };

    const normalizeFrontendBase = (rawUrl) => {
        let base = (rawUrl || 'https://syncink.site/dashboard/tickets').toString().trim().replace(/\/+$/, '');
        if (!base || base.includes('railway.app') || base.includes('syncink-discord-ticket-bot.vercel.app') || base.includes('onrender.com')) {
            return 'https://syncink.site/dashboard/tickets';
        }
        return base.replace('://www.syncink.site', '://syncink.site');
    };

    app.get('/api/auth/login', (req, res) => {
        if (req.query.redirect) {
            req.session.returnTo = req.query.redirect;
            req.session.save((err) => {
                if (err) console.error('[DASHBOARD] Session save error on login:', err);
            });
        }
        const clientId = process.env.DISCORD_CLIENT_ID || client.user.id;
        const redirectUri = encodeURIComponent(resolveTicketRedirectUri(req));
        const url = `https://discord.com/api/oauth2/authorize?client_id=${clientId}&redirect_uri=${redirectUri}&response_type=code&scope=identify%20guilds`;
        res.redirect(url);
    });

    app.get('/api/auth/callback', async (req, res) => {
        const frontendBase = normalizeFrontendBase(
            process.env.FRONTEND_URL || global.frontendUrl || 'https://syncink.site/dashboard/tickets'
        );
        if (!req.query.code) {
            return res.redirect(frontendBase ? `${frontendBase}` : '/dashboard/tickets');
        }

        try {
            const tokenResponse = await axios.post(
                'https://discord.com/api/oauth2/token',
                new URLSearchParams({
                    client_id: process.env.DISCORD_CLIENT_ID || client.user.id,
                    client_secret: process.env.DISCORD_CLIENT_SECRET,
                    grant_type: 'authorization_code',
                    code: req.query.code,
                    redirect_uri: resolveTicketRedirectUri(req)
                }),
                {
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
                }
            );

            const accessToken = tokenResponse.data.access_token;
            const [userResponse, guildsResponse] = await Promise.all([
                axios.get('https://discord.com/api/users/@me', {
                    headers: { Authorization: `Bearer ${accessToken}` }
                }),
                axios.get('https://discord.com/api/users/@me/guilds', {
                    headers: { Authorization: `Bearer ${accessToken}` }
                })
            ]);

            const allSharedGuilds = guildsResponse.data.filter((guild) => client.guilds.cache.has(guild.id));
            const adminGuilds = [];

            for (const guild of allSharedGuilds) {
                try {
                    const clientGuild = client.guilds.cache.get(guild.id);
                    if (!clientGuild) continue;

                    let tier = null;
                    if (guild.owner) {
                        tier = 'owner';
                    } else {
                        const member = await clientGuild.members.fetch(userResponse.data.id).catch(() => null);
                        if (member) {
                            const settings = await db.getGuildConfig(guild.id).catch(() => ({})) || {};
                            
                            const devRoles = settings.developerRoleIds || [];
                            const adminRoles = settings.adminRoleIds || [];
                            const modRoles = settings.moderatorRoleIds || [];
                            const staffRoles = settings.staffRoleIds || [];
                            
                            const hasRole = (ids) => ids && ids.length > 0 && member.roles.cache.hasAny(...ids);
                            
                            if (hasRole(devRoles)) tier = 'developer';
                            else if ((BigInt(guild.permissions) & BigInt(0x8)) === BigInt(0x8) || hasRole(adminRoles)) tier = 'admin';
                            else if (hasRole(modRoles)) tier = 'moderator';
                            else if (hasRole(staffRoles)) tier = 'staff';
                            else tier = 'member';
                        }
                    }

                    if (tier) {
                        adminGuilds.push({
                            id: guild.id,
                            name: guild.name,
                            icon: guild.icon,
                            owner: guild.owner,
                            permissions: guild.permissions,
                            dashboardTier: tier
                        });
                    }
                } catch (err) {
                    console.error('Error evaluating guild tier:', err);
                }
            }

            req.session.user = userResponse.data;
            req.session.adminGuilds = adminGuilds;
            req.session.accessToken = accessToken;

            req.session.save((saveErr) => {
                if (saveErr) console.error('[DASHBOARD] Session save error:', saveErr);
                let target = normalizeFrontendBase(
                    req.session?.returnTo || frontendBase || 'https://syncink.site/dashboard/tickets'
                );
                delete req.session.returnTo;

                // Strictly strip /servers, /login, and trailing slashes so users never hit 404/blank routes
                target = target.replace(/\/+$/, '');
                target = target.replace(/\/dashboard\/tickets\/servers\/?$/, '/dashboard/tickets');
                target = target.replace(/\/servers\/?$/, '');
                target = target.replace(/\/login\/?$/, '');

                if (target === 'https://syncink.site' || target === 'http://syncink.site') {
                    target = 'https://syncink.site/dashboard/tickets';
                }

                if (!target || !target.startsWith('http')) {
                    target = 'https://syncink.site/dashboard/tickets';
                }

                // If redirecting to an external frontend (like syncink.site or vercel.app), pass session token so client can store it
                try {
                    const parsedUrl = new URL(target, 'https://syncink.site');
                    if (req.sessionID) {
                        parsedUrl.searchParams.set('token', req.sessionID);
                    }
                    target = parsedUrl.toString();
                } catch (e) {
                    if (req.sessionID) {
                        target += (target.includes('?') ? '&' : '?') + 'token=' + req.sessionID;
                    }
                }
                return res.redirect(target);
            });
        } catch (error) {
            console.error('[DASHBOARD AUTH ERROR]', error.response?.data || error.message);
            return res.redirect(frontendBase ? `${frontendBase}?error=auth_failed` : 'https://syncink.site/dashboard/tickets?error=auth_failed');
        }
    });

    app.get('/api/auth/me', ensureAuthenticated, async (req, res) => {
        let guilds = (req.session.adminGuilds || []).filter(g => client.guilds.cache.has(g.id));
        
        // Dynamic fallback: If session guilds is empty or missed cached servers, scan client guilds directly
        if (guilds.length === 0 && req.session.user?.id) {
            for (const [, botGuild] of client.guilds.cache.entries()) {
                if (botGuild.ownerId === req.session.user.id) {
                    guilds.push({
                        id: botGuild.id,
                        name: botGuild.name,
                        icon: botGuild.icon,
                        owner: true,
                        permissions: '8',
                        dashboardTier: 'owner'
                    });
                } else {
                    const member = await botGuild.members.fetch(req.session.user.id).catch(() => null);
                    if (member && (member.permissions.has('Administrator') || member.permissions.has('ManageGuild'))) {
                        guilds.push({
                            id: botGuild.id,
                            name: botGuild.name,
                            icon: botGuild.icon,
                            owner: false,
                            permissions: '8',
                            dashboardTier: 'admin'
                        });
                    }
                }
            }
            req.session.adminGuilds = guilds;
        }

        for (const guild of guilds) {
            if (!guild.dashboardTier) {
                const botGuild = client.guilds.cache.get(guild.id);
                if (botGuild && botGuild.ownerId === req.session.user.id) {
                    guild.dashboardTier = 'owner';
                } else if (botGuild) {
                    const member = await botGuild.members.fetch(req.session.user.id).catch(() => null);
                    if (member && member.permissions.has('Administrator')) {
                        guild.dashboardTier = 'admin';
                    } else {
                        guild.dashboardTier = 'member';
                    }
                }
            }
        }
        const isOwner = await isBotOwner(req.session.user.id);
        
        res.json({
            user: {
                ...req.session.user,
                isBotOwner: isOwner
            },
            guilds
        });
    });

    app.get('/api/auth/logout', (req, res) => {
        let frontendBase = normalizeFrontendBase(
            req.query.redirect || req.session?.returnTo || process.env.FRONTEND_URL || global.frontendUrl || 'https://syncink.site/dashboard/tickets'
        );
        frontendBase = frontendBase.replace(/\/dashboard\/tickets\/servers\/?$/, '/dashboard/tickets').replace(/\/servers\/?$/, '');
        req.session.destroy(() => {
            const redirectUrl = frontendBase ? frontendBase : 'https://syncink.site/dashboard/tickets';
            res.redirect(redirectUrl);
        });
    });

    app.get('/api/reviews', async (req, res) => {
        try {
            const reviews = await db.listReviews(50);
            res.json(reviews);
        } catch (error) {
            console.error('[REVIEWS] Failed to fetch reviews:', error);
            res.status(500).json({ error: 'Failed to load reviews.' });
        }
    });

    app.post('/api/reviews', ensureAuthenticated, async (req, res) => {
        try {
            const { rating, content } = req.body;
            if (!rating || !content) return res.status(400).json({ error: 'Rating and content are required.' });

            let highestTier = null;
            let highestTierGuildName = null;
            let maxScore = -1;

            const TIER_LEVELS = {
                owner: 5,
                developer: 4,
                admin: 3,
                moderator: 2,
                staff: 1,
                member: 0
            };

            const userGuilds = req.session.adminGuilds || [];
            for (const sessionGuild of userGuilds) {
                const botGuild = client.guilds.cache.get(sessionGuild.id);
                if (!botGuild) continue;

                const member = await botGuild.members.fetch(req.session.user.id).catch(() => null);
                if (!member) continue;

                const settings = await db.getGuildConfig(botGuild.id).catch(() => ({})) || {};
                let currentTier = 'member';

                if (botGuild.ownerId === req.session.user.id) {
                    currentTier = 'owner';
                } else {
                    const devRoles = settings.developerRoleIds || [];
                    const adminRoles = settings.adminRoleIds || [];
                    const modRoles = settings.moderatorRoleIds || [];
                    const staffRoles = settings.staffRoleIds || [];

                    const hasRole = (roleIds) => roleIds.some(id => member.roles.cache.has(id));

                    if (hasRole(devRoles)) currentTier = 'developer';
                    else if (member.permissions.has('Administrator') || hasRole(adminRoles)) currentTier = 'admin';
                    else if (hasRole(modRoles)) currentTier = 'moderator';
                    else if (hasRole(staffRoles)) currentTier = 'staff';
                }

                const score = TIER_LEVELS[currentTier] || 0;
                if (score > maxScore) {
                    maxScore = score;
                    highestTier = currentTier;
                    highestTierGuildName = botGuild.name;
                }
            }

            const review = await db.createReview({
                userId: req.session.user.id,
                username: req.session.user.username,
                globalName: req.session.user.global_name,
                avatar: req.session.user.avatar,
                highestTier,
                highestTierGuildName,
                rating,
                content
            });

            res.json(review);
        } catch (error) {
            console.error('[REVIEWS] Failed to post review:', error);
            res.status(500).json({ error: 'Failed to submit review.' });
        }
    });

    app.get('/api/fix-reviews', async (req, res) => {
        try {
            const Review = db.getReviewModel();
            await Review.updateMany(
                { highestTier: 'member', highestTierGuildName: 'FU3CKER PLACE' },
                { $set: { highestTier: 'developer' } }
            );
            res.send('Fixed successfully! You can go back to the dashboard now.');
        } catch (error) {
            res.status(500).send(error.message);
        }
    });

    const isBotOwner = async (userId) => {
        if (process.env.OWNER_ID && process.env.OWNER_ID === userId) return true;
        try {
            await client.application.fetch().catch(() => {});
            const owner = client.application?.owner;
            if (owner) {
                if (owner.members) return owner.members.has(userId);
                return owner.id === userId;
            }
        } catch (e) {}
        return false;
    };

    app.post('/api/reviews/:reviewId/reply', ensureAuthenticated, async (req, res) => {
        try {
            if (!(await isBotOwner(req.session.user.id))) {
                return res.status(403).json({ error: 'Only the Bot Owner can reply to reviews.' });
            }

            const { content } = req.body;
            if (!content) return res.status(400).json({ error: 'Content is required.' });

            const replyData = {
                userId: req.session.user.id,
                username: req.session.user.username,
                globalName: req.session.user.global_name,
                avatar: req.session.user.avatar,
                content
            };

            const reply = await db.addReviewReply(req.params.reviewId, replyData);
            res.json(reply);
        } catch (error) {
            console.error('[REVIEWS] Failed to post reply:', error);
            res.status(500).json({ error: 'Failed to submit reply.' });
        }
    });

    app.patch('/api/reviews/:reviewId/reply/:replyId', ensureAuthenticated, async (req, res) => {
        try {
            if (!(await isBotOwner(req.session.user.id))) {
                return res.status(403).json({ error: 'Only the Bot Owner can reply to reviews.' });
            }

            const { content } = req.body;
            if (!content) return res.status(400).json({ error: 'Content is required.' });

            const result = await db.editReviewReply(req.params.reviewId, req.params.replyId, content);
            res.json(result);
        } catch (error) {
            console.error('[REVIEWS] Failed to edit reply:', error);
            res.status(500).json({ error: 'Failed to edit reply.' });
        }
    });

    app.delete('/api/reviews/:reviewId/reply/:replyId', ensureAuthenticated, async (req, res) => {
        try {
            if (!(await isBotOwner(req.session.user.id))) {
                return res.status(403).json({ error: 'Only the Bot Owner can reply to reviews.' });
            }

            const result = await db.deleteReviewReply(req.params.reviewId, req.params.replyId);
            res.json(result);
        } catch (error) {
            console.error('[REVIEWS] Failed to delete reply:', error);
            res.status(500).json({ error: 'Failed to delete reply.' });
        }
    });

    app.patch('/api/reviews/:reviewId/pin', ensureAuthenticated, async (req, res) => {
        try {
            if (!(await isBotOwner(req.session.user.id))) {
                return res.status(403).json({ error: 'Only the Bot Owner can pin reviews.' });
            }

            const { pinned } = req.body;
            if (typeof pinned !== 'boolean') {
                return res.status(400).json({ error: 'Pinned boolean is required.' });
            }

            const result = await db.toggleReviewPin(req.params.reviewId, pinned);
            res.json(result);
        } catch (error) {
            console.error('[REVIEWS] Failed to pin review:', error);
            res.status(500).json({ error: 'Failed to pin review.' });
        }
    });

    app.post('/api/guilds/:guildId/tickets/:ticketId/close', ensureAuthenticated, ensureGuildAccess(client), async (req, res) => {
        try {
            const { guildId, ticketId } = req.params;
            const Ticket = db.getMongoModel('Ticket');
            const ticket = await Ticket.findOne({ guildId, ticketId, status: 'open' });

            if (!ticket) {
                return res.status(404).json({ error: 'Open ticket not found' });
            }

            ticket.status = 'closed';
            ticket.closedAt = Date.now();
            ticket.closedById = req.session.user.id;
            await ticket.save();

            const guild = client.guilds.cache.get(guildId);
            if (guild) {
                const channel = guild.channels.cache.get(ticket.channelId);
                if (channel) {
                    await channel.delete().catch(() => {});
                }
            }
            
            await db.createActivityLog({
                guildId,
                type: 'ticket_closed',
                title: 'Ticket force-closed from dashboard',
                description: `Ticket ${ticketId} was force-closed from the web panel.`,
                actorId: req.session.user.id,
                actorTag: req.session.user.username,
                ticketChannelId: ticket.channelId,
                relatedTicketId: ticketId
            });

            res.json({ success: true });
        } catch (error) {
            console.error('[API ERROR] Failed to force close ticket:', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    app.get('/api/guilds/:guildId/bootstrap', ensureAuthenticated, ensureGuildAccess(client), async (req, res) => {
        try {
            const snapshot = await createDashboardSnapshot(client, req.params.guildId);
            snapshot.userTier = req.allowedGuild.dashboardTier;
            res.json(snapshot);
        } catch (error) {
            console.error('[DASHBOARD] Failed to build snapshot:', error);
            res.status(500).json({ error: 'Failed to load dashboard data.' });
        }
    });

    const TIER_LEVELS = {
        owner: 5,
        developer: 4,
        admin: 3,
        moderator: 2,
        staff: 1,
        member: 0
    };

    function hasPermission(userTier, requiredTier) {
        return (TIER_LEVELS[userTier] || 0) >= TIER_LEVELS[requiredTier];
    }

    const handleUpdateSettings = async (req, res) => {
        try {
            const userTier = req.allowedGuild.dashboardTier;
            
            if (!hasPermission(userTier, 'admin')) {
                return res.status(403).json({ error: 'You do not have permission to modify settings.' });
            }

            let allowedKeys = [
                'ticketCategoryId',
                'logChannelId',
                'transcriptChannelId',
                'panelChannelId',
                'inactivityReminderMinutes',
                'panelConfig',
                'defaultTicketMessages',
                'dashboardPreferences',
                'categoryOverrides',
                'transferOptions'
            ];

            // Only owners and developers can modify role mappings
            if (hasPermission(userTier, 'developer')) {
                allowedKeys.push(
                    'staffRoleIds',
                    'adminRoleIds',
                    'ownerRoleIds',
                    'developerRoleIds',
                    'moderatorRoleIds'
                );
            }

            const updateData = Object.fromEntries(
                Object.entries(req.body || {}).filter(([key]) => allowedKeys.includes(key))
            );

            if (Object.keys(updateData).length === 0) {
                // If they tried to update restricted fields, do nothing but return 200 (graceful fail)
                const snapshot = await createDashboardSnapshot(client, req.params.guildId);
                return res.json(snapshot);
            }

            const previousConfig = await db.getGuildConfig(req.params.guildId);
            const nextConfig = await db.updateGuildConfig(req.params.guildId, updateData);
            const changes = buildAuditChanges(previousConfig, nextConfig, updateData);

            if (changes.length > 0) {
                await db.createAuditLog({
                    guildId: req.params.guildId,
                    actorId: req.session.user.id,
                    actorTag: req.session.user.username,
                    source: 'dashboard',
                    action: 'Updated dashboard settings',
                    changes
                });
            }

            const snapshot = await createDashboardSnapshot(client, req.params.guildId);
            res.json(snapshot);
        } catch (error) {
            console.error('[DASHBOARD] Failed to update settings:', error);
            res.status(500).json({ error: 'Failed to save settings.' });
        }
    };
    app.patch('/api/guilds/:guildId/settings', ensureAuthenticated, ensureGuildAccess(client), handleUpdateSettings);
    app.post('/api/guilds/:guildId/settings', ensureAuthenticated, ensureGuildAccess(client), handleUpdateSettings);

    const handleDeployPanel = async (req, res) => {
        try {
            const userTier = req.allowedGuild.dashboardTier;
            if (!hasPermission(userTier, 'admin')) {
                return res.status(403).json({ error: 'You do not have permission to deploy panels.' });
            }

            const guild = req.dashboardGuild;
            const targetChannelId = req.body?.channelId;
            const targetChannel = guild.channels.cache.get(targetChannelId);

            if (!targetChannel || targetChannel.type !== ChannelType.GuildText) {
                return res.status(400).json({ error: 'Choose a standard text channel for the ticket panel.' });
            }

            if (req.body?.panelConfig) {
                await db.updateGuildConfig(req.params.guildId, {
                    panelConfig: req.body.panelConfig
                });
            }

            const previousConfig = await db.getGuildConfig(req.params.guildId);
            await sendConfiguredTicketPanel(targetChannel);
            await db.updateGuildConfig(req.params.guildId, {
                panelChannelId: targetChannel.id
            });

            await db.createAuditLog({
                guildId: req.params.guildId,
                actorId: req.session.user.id,
                actorTag: req.session.user.username,
                source: 'dashboard',
                action: 'Deployed ticket panel',
                changes: [{
                    field: 'panelChannelId',
                    before: previousConfig.panelChannelId,
                    after: targetChannel.id
                }]
            });

            await db.createActivityLog({
                guildId: req.params.guildId,
                type: 'panel_deployed',
                title: 'Ticket panel deployed',
                description: `${req.session.user.username} deployed the panel in #${targetChannel.name}.`,
                actorId: req.session.user.id,
                actorTag: req.session.user.username,
                metadata: {
                    channelId: targetChannel.id
                }
            });

            const snapshot = await createDashboardSnapshot(client, req.params.guildId);
            res.json(snapshot);
        } catch (error) {
            console.error('[DASHBOARD] Failed to deploy panel:', error);
            res.status(500).json({ error: 'Failed to deploy the ticket panel.' });
        }
    };
    app.post('/api/guilds/:guildId/panel/deploy', ensureAuthenticated, ensureGuildAccess(client), handleDeployPanel);
    app.post('/api/guilds/:guildId/deploy-panel', ensureAuthenticated, ensureGuildAccess(client), handleDeployPanel);

    const fetchTranscriptHandler = async (req, res) => {
        try {
            const Ticket = db.getMongoModel();
            let ticket = null;
            if (req.params.guildId) {
                ticket = await Ticket.findOne({
                    ticketId: req.params.ticketId,
                    $or: [{ guildId: req.params.guildId }, { guildId: null }]
                });
            }
            if (!ticket) {
                ticket = await Ticket.findOne({ ticketId: req.params.ticketId });
            }
            if (!ticket) {
                return res.status(404).json({ error: 'Ticket not found' });
            }

            const ticketObj = typeof ticket.toObject === 'function' ? ticket.toObject() : JSON.parse(JSON.stringify(ticket));
            const guildId = ticketObj.guildId || req.params.guildId;
            const guild = guildId ? client.guilds.cache.get(guildId) : null;
            let guildConfig = null;
            if (guildId) {
                guildConfig = await db.getGuildConfig(guildId).catch(() => null);
            }

            ticketObj.creator = summarizeUser(client, guild, ticketObj.creatorId);
            ticketObj.claimer = summarizeUser(client, guild, ticketObj.claimerId);
            if (guildConfig && ticketObj.type) {
                const cat = guildConfig.ticketOptions?.find((option) => option.value === ticketObj.type);
                if (cat) {
                    ticketObj.category = {
                        value: cat.value,
                        label: cat.label,
                        emoji: cat.emoji
                    };
                }
            }
            if (!ticketObj.category) {
                ticketObj.category = {
                    value: ticketObj.type || 'support',
                    label: (ticketObj.type || 'Support').replace(/_/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase())
                };
            }

            // 1. If ticket channel is still active in Discord, fetch recent live messages directly
            if (ticketObj.channelId) {
                try {
                    let liveChannel = client.channels.cache.get(ticketObj.channelId);
                    if (!liveChannel && client.channels.fetch) {
                        liveChannel = await client.channels.fetch(ticketObj.channelId).catch(() => null);
                    }
                    if (liveChannel && typeof liveChannel.messages?.fetch === 'function') {
                        const fetched = await liveChannel.messages.fetch({ limit: 100 });
                        const liveMessages = fetched
                            .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
                            .map((msg) => ({
                                authorId: msg.author.id,
                                authorTag: msg.author.tag || msg.author.username,
                                authorAvatar: msg.author.displayAvatarURL ? msg.author.displayAvatarURL({ size: 128 }) : 'https://cdn.discordapp.com/embed/avatars/0.png',
                                content: msg.cleanContent || msg.content || (msg.attachments.size ? '[Attachment]' : ''),
                                timestamp: msg.createdTimestamp,
                                attachments: msg.attachments.map((att) => att.url),
                                isBot: msg.author.bot
                            }));

                        if (liveMessages.length > 0) {
                            ticketObj.messages = liveMessages;
                            // Persist latest live messages to MongoDB asynchronously
                            Ticket.updateOne({ ticketId: ticketObj.ticketId }, { $set: { messages: liveMessages } }).catch(() => {});
                            return res.json(ticketObj);
                        }
                    }
                } catch (err) {
                    console.error('[DASHBOARD] Failed to fetch live channel messages:', err.message);
                }
            }

            // 2. If ticket has stored messages, ensure user avatars are present
            if (Array.isArray(ticketObj.messages) && ticketObj.messages.length > 0) {
                for (const msg of ticketObj.messages) {
                    if (!msg.authorAvatar && msg.authorId) {
                        const user = client.users.cache.get(msg.authorId);
                        if (user) {
                            msg.authorAvatar = user.displayAvatarURL({ size: 128 });
                        } else {
                            msg.authorAvatar = 'https://cdn.discordapp.com/embed/avatars/0.png';
                        }
                    } else if (!msg.authorAvatar) {
                        msg.authorAvatar = 'https://cdn.discordapp.com/embed/avatars/0.png';
                    }
                }
                return res.json(ticketObj);
            }

            // 3. Check if discord transcript attachment is available
            if (ticketObj.transcriptMessageUrl) {
                const parts = ticketObj.transcriptMessageUrl.split('/');
                const messageId = parts.pop();
                const channelId = parts.pop();

                try {
                    let channel = client.channels.cache.get(channelId);
                    if (!channel && client.channels.fetch) {
                        channel = await client.channels.fetch(channelId).catch(() => null);
                    }
                    if (channel) {
                        const msg = await channel.messages.fetch(messageId);
                        const attachment = msg.attachments.first();
                        if (attachment && attachment.url.endsWith('.txt')) {
                            const response = await axios.get(attachment.url);
                            const text = response.data;

                            const parsedMessages = [];
                            const lines = text.split('\n');
                            for (const line of lines) {
                                const match = line.match(/^\[(.*?)\] (.*?): ([\s\S]*)$/);
                                if (match) {
                                    parsedMessages.push({
                                        authorTag: match[2],
                                        content: match[3],
                                        timestamp: new Date(match[1]).getTime() || Date.now(),
                                        attachments: [],
                                        authorAvatar: 'https://cdn.discordapp.com/embed/avatars/0.png'
                                    });
                                } else if (parsedMessages.length > 0) {
                                    parsedMessages[parsedMessages.length - 1].content += '\n' + line;
                                }
                            }

                            ticketObj.messages = parsedMessages;
                            return res.json(ticketObj);
                        }
                    }
                } catch (err) {
                    console.error('[DASHBOARD] Failed to parse legacy transcript attachment:', err.message);
                }
            }

            // Fallback default system transcript message
            ticketObj.messages = [
                {
                    authorId: client.user.id,
                    authorTag: client.user.username,
                    authorAvatar: client.user.displayAvatarURL({ size: 128 }),
                    content: `Ticket #${ticketObj.ticketId} created by ${ticketObj.creator?.displayName || 'User'}.\nCategory: ${ticketObj.category?.label || ticketObj.type}\nStatus: ${ticketObj.status || 'closed'}`,
                    timestamp: ticketObj.createdAt || Date.now(),
                    attachments: []
                }
            ];

            return res.json(ticketObj);
        } catch (error) {
            console.error('[DASHBOARD] Failed to fetch transcript:', error);
            res.status(500).json({ error: 'Failed to fetch transcript.' });
        }
    };

    app.get('/api/guilds/:guildId/tickets/:ticketId/transcript', fetchTranscriptHandler);
    app.get('/api/tickets/:ticketId/transcript', fetchTranscriptHandler);
    app.get('/api/transcripts/:ticketId', fetchTranscriptHandler);

    app.post('/api/guilds/:guildId/nickname', ensureAuthenticated, ensureGuildAccess(client), async (req, res) => {
        try {
            const userTier = req.allowedGuild.dashboardTier;
            if (!hasPermission(userTier, 'developer')) {
                return res.status(403).json({ error: 'Only Owners and Developers can change the bot nickname.' });
            }

            const nickname = req.body?.nickname || '';
            const guild = req.dashboardGuild;
            const botMember = guild.members.cache.get(client.user.id);
            if (!botMember) {
                return res.status(400).json({ error: 'Bot is not in this server.' });
            }
            await botMember.setNickname(nickname || null);

            await db.createAuditLog({
                guildId: req.params.guildId,
                actorId: req.session.user.id,
                actorTag: req.session.user.username,
                action: 'Changed bot nickname',
                changes: [{ field: 'botNickname', before: botMember.nickname, after: nickname || null }]
            });

            const snapshot = await createDashboardSnapshot(client, req.params.guildId);
            res.json(snapshot);
        } catch (error) {
            console.error('[DASHBOARD] Failed to change nickname:', error);
            res.status(500).json({ error: 'Failed to change the bot nickname.' });
        }
    });

    // For unmatched API routes, return 404 JSON, NEVER redirect to HTML website!
    app.all('/api/*', (req, res) => {
        res.status(404).json({ error: 'API endpoint not found' });
    });

    // Redirect all non-API web traffic directly to the main website
    app.use((req, res) => {
        res.redirect(302, 'https://syncink.site/dashboard/tickets');
    });

    const PORT = process.env.PORT || 3000;
    server.listen(PORT, '0.0.0.0', () => {
        console.log(`[DASHBOARD] Web server & WebSockets running on port ${PORT}`);
    });
}

module.exports = { initDashboard };
