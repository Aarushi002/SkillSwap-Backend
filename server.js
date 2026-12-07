const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');
const { createServer } = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

// Import database configuration
const DatabaseConnection = require('./config/database');

const app = express();
const isProduction = process.env.NODE_ENV === 'production';

// Create HTTP server only for local development
const server = createServer(app);

// Allowed frontend origins
const allowedOrigins = [
  'http://localhost:3000',
  'https://skill-swap-frontend-gray.vercel.app',
  'https://skill-swap-frontend-wnl30rtja-aarushi-krishnas-projects.vercel.app',
];

// Socket.io setup
const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

// Attach io to app in case routes need it
app.set('io', io);

// Middleware
app.use(helmet());
app.use(compression());
app.use(morgan('combined'));

// CORS configuration
const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin too, like Postman or server-to-server
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error(`CORS not allowed for origin: ${origin}`));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isProduction ? 100 : 1000,
  message: 'Too many requests from this IP, please try again later.',
  skipSuccessfulRequests: false,
  skip: (req) => {
    if (req.method === 'OPTIONS') return true;
    if (req.path === '/api/health') return true;
    if (req.path.startsWith('/uploads/')) return true;
    return false;
  },
});

app.use('/api/', limiter);

// Body parsing middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// API endpoint to serve images with proper CORS headers
app.get('/uploads/avatars/:filename', (req, res) => {
  const filename = req.params.filename;
  const filePath = path.join(__dirname, 'uploads', 'avatars', filename);

  console.log(`[IMAGE API] Serving ${filename} from ${filePath} - Origin: ${req.get('Origin')}`);

  if (!fs.existsSync(filePath)) {
    console.log(`[IMAGE API] File not found: ${filePath}`);
    return res.status(404).json({ error: 'File not found' });
  }

  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Credentials', 'false');
  res.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.header(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept, Authorization, Cache-Control, Pragma'
  );
  res.header('Access-Control-Max-Age', '86400');

  const ext = path.extname(filename).toLowerCase();
  const contentType =
    {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
    }[ext] || 'application/octet-stream';

  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('Accept-Ranges', 'bytes');

  console.log(`[IMAGE API] Sending file with content-type: ${contentType} and CORS headers`);

  res.sendFile(filePath);
});

// Handle OPTIONS requests for uploads
app.options('/uploads/avatars/:filename', (req, res) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Credentials', 'false');
  res.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.header(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept, Authorization, Cache-Control, Pragma'
  );
  res.header('Access-Control-Max-Age', '86400');
  res.status(204).end();
});

// App init cache so serverless doesn't reconnect on every request
let initPromise = null;
let schedulerStarted = false;

async function initializeApp() {
  if (!initPromise) {
    initPromise = (async () => {
      await DatabaseConnection.connect();
      DatabaseConnection.setupEventHandlers();

      if (!isProduction) {
        const socketHandler = require('./socket/socketHandler');
        socketHandler(io);
      }

      if (!schedulerStarted) {
        const sessionScheduler = require('./services/sessionScheduler');
        sessionScheduler.start();
        schedulerStarted = true;
      }
    })().catch((error) => {
      initPromise = null;
      throw error;
    });
  }

  return initPromise;
}

// Optional root route
app.get('/', (req, res) => {
  res.json({
    message: 'SkillSwap API is running',
    status: 'OK',
  });
});

// Ensure app is initialized before routes run
app.use(async (req, res, next) => {
  try {
    await initializeApp();
    next();
  } catch (error) {
    console.error('Failed to initialize app:', error);
    res.status(500).json({
      message: 'Failed to initialize application',
      error: isProduction ? 'Internal server error' : error.message,
    });
  }
});

// Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/skills', require('./routes/skills'));
app.use('/api/matches', require('./routes/matches'));
app.use('/api/transactions', require('./routes/transactions'));
app.use('/api/messages', require('./routes/messages'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/sessions', require('./routes/sessions'));
app.use('/api/stats', require('./routes/stats'));

// Health check endpoint
app.get('/api/health', async (req, res) => {
  try {
    await initializeApp();
    const dbStatus = DatabaseConnection.getConnectionStatus();

    res.json({
      status: 'OK',
      timestamp: new Date().toISOString(),
      database: dbStatus,
      environment: process.env.NODE_ENV || 'development',
    });
  } catch (error) {
    console.error('Health check failed:', error);
    res.status(500).json({
      status: 'ERROR',
      message: 'Health check failed',
      error: isProduction ? 'Internal server error' : error.message,
    });
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);

  if (err.message && err.message.startsWith('CORS not allowed')) {
    return res.status(403).json({
      message: err.message,
    });
  }

  res.status(500).json({
    message: 'Something went wrong!',
    error: isProduction ? 'Internal server error' : err.message,
  });
});

// 404 handler
app.use('*', (req, res) => {
  res.status(404).json({ message: 'Route not found' });
});

const PORT = process.env.PORT || 5000;

// Start local server only outside production
const DB_RETRY_MS = 30 * 1000;

// Connect in the background and keep retrying, so a database outage
// (e.g. a paused Atlas cluster) doesn't crash the whole server.
function connectWithRetry() {
  initializeApp()
    .then(() => console.log('Application initialized'))
    .catch((error) => {
      console.error(
        `Initialization failed (${error.message}). Retrying in ${DB_RETRY_MS / 1000}s...`
      );
      setTimeout(connectWithRetry, DB_RETRY_MS);
    });
}

if (!isProduction) {
  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`Allowed origins: ${allowedOrigins.join(', ')}`);
    connectWithRetry();
  });
}

// Export app for Vercel serverless
module.exports = app;
