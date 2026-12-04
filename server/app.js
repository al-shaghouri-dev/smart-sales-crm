const fs = require('fs');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const multer = require('multer');
const { rateLimit } = require('express-rate-limit');
const { createDb } = require('./db');
const { createStorage } = require('./storage');
const { createMediaStorage } = require('./media/storage');
const { createMessaging } = require('./messaging');
const { loadSession, enforceSubscription } = require('./middleware/session');
const { createMailer } = require('./services/mailer');
const { createDisabledJobs } = require('./jobs');
const { createProviderRegistry } = require('./channels/registry');
const { createWebhookRouter } = require('./webhooks/ingest');
const { AppError } = require('./errors');

const WEB_DIST = path.join(__dirname, '..', 'dist', 'web');

/**
 * URLs written to logs never include query strings and replace token-like segments
 * (long base64url / hex strings) with "[redacted]". Request bodies are never logged.
 */
function redactUrl(url) {
  return String(url || '').split('?')[0].split('#')[0]
    .split('/').map(seg => (/^[A-Za-z0-9_-]{24,}$/.test(seg) && !/^[0-9a-f-]{36}$/i.test(seg) ? '[redacted]' : seg)).join('/');
}

/**
 * Builds the Express app. `options.db` lets tests inject a database; otherwise one is created from config.
 */
function createApp(config, options = {}) {
  const db = options.db || createDb(config.databaseUrl);
  const storage = createStorage(config.uploadsDir);
  const mailer = options.mailer || createMailer(config.mail);
  const subscriptionGuard = enforceSubscription(db);
  // Jobs / providers are injected by the runtime (server/runtime.js); tests may omit them.
  const jobs = options.jobs || createDisabledJobs();
  const providers = options.providers || createProviderRegistry({ ...config, channelProviders: [] });
  const media = options.media || createMediaStorage(config);
  const app = express();
  const messaging = createMessaging({ db, config, media, providers, jobs, getRealtime: () => app.locals.realtime, logger: options.logger || console });
  const deps = { db, config, storage, mailer, jobs, providers, media, messaging, onPolicyChange: subscriptionGuard.invalidate };

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy === true ? 1 : (config.trustProxy || false));
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'https:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"]
      }
    },
    crossOriginEmbedderPolicy: false
  }));

  // Liveness: the process is up. Readiness: it can serve traffic (database reachable, jobs started
  // when enabled, not shutting down). Only booleans are exposed — no versions or internals.
  app.get('/api/health', (_req, res) => res.set('Cache-Control', 'no-store').json({ ok: true, service: 'smart-sales-crm' }));
  app.get('/api/ready', async (_req, res) => {
    const state = app.locals.runtimeState || 'running';
    let database = false;
    try { await db.knex.raw('select 1'); database = true; } catch { database = false; }
    const jobsReady = options.jobs ? await options.jobs.health() : true;
    const ok = database && jobsReady && state === 'running';
    res.set('Cache-Control', 'no-store').status(ok ? 200 : 503).json({ ok, checks: { database, jobs: jobsReady, accepting: state === 'running' } });
  });

  // Provider webhooks: raw bodies, mounted BEFORE the JSON parser (signatures need exact bytes).
  app.use('/webhooks', createWebhookRouter({ db, config, providers, jobs, messaging }));

  app.use(express.json({ limit: '1mb' }));
  // API responses (some carry one-time links) must never be stored by browsers or proxies.
  app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use('/api', rateLimit({ windowMs: 60 * 1000, limit: options.apiRateLimit || config.apiRateLimit || 600, standardHeaders: 'draft-7', legacyHeaders: false }));
  // Short-lived signed media links for providers that fetch attachments by URL (Instagram, WhatsApp).
  app.get('/media/:token', async (req, res) => {
    const data = messaging.verifyMediaToken(req.params.token);
    if (!data) return res.status(404).end();
    try {
      const bytes = await media.get(data.k);
      res.set({ 'Content-Type': data.t, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=60', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      res.send(bytes);
    } catch { res.status(404).end(); }
  });
  app.use('/uploads', express.static(config.uploadsDir, { dotfiles: 'deny', index: false, fallthrough: false }));
  app.use(loadSession(db));
  // Expired/suspended subscriptions: read-only or billing-only access to workspace APIs (never data deletion).
  app.use(['/api/company', '/api/team', '/api/roles', '/api/audit', '/api/billing', '/api/notifications', '/api/conversations', '/api/channels', '/api/customers', '/api/deals', '/api/orders', '/api/tasks', '/api/reports', '/api/dashboard'], subscriptionGuard);

  app.use('/api/public/meta', require('./routes/meta-callbacks')(deps));
  app.use('/api/public', require('./routes/platform').publicRoutes(deps));
  app.use('/api/public', require('./routes/platform-registrations').publicRegistrationRoutes(deps));
  app.use('/api/auth', require('./routes/auth')(deps));
  app.use('/api/me', require('./routes/me')(deps));
  app.use('/api/company', require('./routes/company')(deps));
  app.use('/api/team', require('./routes/team')(deps));
  app.use('/api/roles', require('./routes/roles')(deps));
  app.use('/api/audit', require('./routes/audit')(deps));
  app.use('/api/billing', require('./routes/billing').billingRoutes(deps));
  app.use('/api/notifications', require('./routes/billing').notificationRoutes(deps));
  app.use('/api/conversations', require('./routes/conversations')(deps));
  app.use('/api/channels', require('./routes/channels')(deps));
  app.use('/api/customers', require('./routes/customers')(deps));
  app.use('/api/deals', require('./routes/deals')(deps));
  app.use('/api/orders', require('./routes/orders')(deps));
  app.use('/api/tasks', require('./routes/tasks')(deps));
  app.use('/api/reports', require('./routes/reports')(deps));
  app.use('/api/dashboard', require('./routes/dashboard')(deps));
  app.use('/api/platform', require('./routes/platform').platformRoutes(deps));
  app.use('/api', (_req, _res, next) => next(new AppError(404, 'common.not_found', 'Not found')));

  // Home-screen icon and web-app manifest. The uploaded platform logo (PNG/JPEG) becomes the app icon;
  // otherwise the built-in Smart Sales CRM icon is used. Always revalidated so a new logo shows up.
  const platformLook = () => db.withContext({}, trx => trx('platform_settings').where({ id: 1 }).first('app_name', 'logo_url')).catch(() => null);
  const uploadedLogo = s => {
    const m = /^\/uploads\/(platform\/[A-Za-z0-9._-]+\.(png|jpe?g))$/i.exec(s?.logo_url || '');
    if (!m) return null;
    const file = path.join(config.uploadsDir, m[1]);
    return fs.existsSync(file) ? file : null;
  };
  const sendIcon = async (res, size) => {
    res.set('Cache-Control', 'no-cache');
    const logo = uploadedLogo(await platformLook());
    if (logo) return res.sendFile(logo);
    const builtIn = path.join(WEB_DIST, `app-icon-${size}.png`);
    if (fs.existsSync(builtIn)) return res.sendFile(builtIn);
    return res.status(404).end();
  };
  app.get(['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png'], (_req, res) => sendIcon(res, 180));
  app.get('/app-icon.png', (_req, res) => sendIcon(res, 192));
  app.get('/app-icon-large.png', (_req, res) => sendIcon(res, 512));
  /** Version tag for icon URLs: changes when the logo changes, so phones and Cloudflare fetch the new one. */
  const iconVersion = async () => {
    const logo = uploadedLogo(await platformLook());
    if (!logo) return 'b2';
    try { return `l${Math.floor(fs.statSync(logo).mtimeMs).toString(36)}`; } catch { return 'b2'; }
  };
  app.get('/manifest.webmanifest', async (_req, res) => {
    const s = await platformLook();
    const name = s?.app_name || 'Smart Sales CRM';
    const logo = uploadedLogo(s);
    const v = await iconVersion();
    // Declared type/size must match the real file, otherwise some phones ignore the icon.
    const icons = logo
      ? [{ src: `/app-icon-large.png?v=${v}`, sizes: 'any', type: /\.png$/i.test(logo) ? 'image/png' : 'image/jpeg', purpose: 'any' }]
      : [
        { src: `/app-icon.png?v=${v}`, sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: `/app-icon-large.png?v=${v}`, sizes: '512x512', type: 'image/png', purpose: 'any' }
      ];
    res.set('Cache-Control', 'no-cache').type('application/manifest+json').send(JSON.stringify({
      name, short_name: name, start_url: '/', scope: '/', display: 'standalone', background_color: '#071026', theme_color: '#071026', icons
    }));
  });

  // Built React app (production). In development Vite serves the frontend and proxies /api.
  if (fs.existsSync(WEB_DIST)) {
    // Hashed assets can be cached for a long time; index.html must always be revalidated so a new
    // release shows up immediately (no stale page after a deploy).
    app.use(express.static(WEB_DIST, {
      index: false,
      setHeaders: (res, file) => res.set('Cache-Control', /[\\/]assets[\\/]/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache')
    }));
    // index.html with versioned icon/manifest links (see iconVersion).
    let indexHtml = null;
    app.get('/{*splat}', async (_req, res, next) => {
      try {
        if (indexHtml === null) indexHtml = fs.readFileSync(path.join(WEB_DIST, 'index.html'), 'utf8');
        const v = await iconVersion();
        const html = indexHtml.replace(/href="\/(apple-touch-icon\.png|app-icon\.png|manifest\.webmanifest)"/g, `href="/$1?v=${v}"`);
        res.set('Cache-Control', 'no-cache').type('html').send(html);
      } catch (error) { next(error); }
    });
  }

  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, _next) => {
    if (error instanceof AppError) {
      return res.status(error.status).json({ ok: false, code: error.code, error: error.message, details: error.details });
    }
    if (error.type === 'entity.parse.failed') return res.status(400).json({ ok: false, code: 'common.bad_request', error: 'Malformed JSON' });
    if (error instanceof multer.MulterError) {
      const code = error.field === 'file' ? (error.code === 'LIMIT_FILE_SIZE' ? 'media.too_large' : 'media.invalid') : 'upload.invalid_image';
      return res.status(400).json({ ok: false, code, error: 'Invalid or too large file' });
    }
    if (error.status === 404 || error.statusCode === 404) return res.status(404).json({ ok: false, code: 'common.not_found', error: 'Not found' });
    if (error.code === '42501') { // RLS / privilege violation — treat as forbidden, never leak details
      return res.status(403).json({ ok: false, code: 'auth.forbidden', error: 'Forbidden' });
    }
    if (error.code === '23505') return res.status(409).json({ ok: false, code: 'common.conflict', error: 'Already exists' });
    console.error('[error]', req.method, redactUrl(req.originalUrl), error?.stack || error?.message);
    res.status(500).json({ ok: false, code: 'common.server_error', error: 'Internal server error' });
  });

  app.locals.db = db;
  app.locals.messaging = messaging;
  app.locals.media = media;
  app.locals.mailer = mailer;
  return app;
}

module.exports = { createApp, redactUrl };
