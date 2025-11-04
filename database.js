const { Sequelize } = require('sequelize');
const Redis = require('ioredis');
const logger = require('./logger');

const env = process.env.NODE_ENV || 'development';
const config = {
  development: {
    username: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
    database: process.env.DB_NAME || 'node_express_dev',
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    dialect: process.env.DB_DIALECT || 'postgres',
    logging: (msg) => logger.debug(msg),
    pool: {
      max: 5,
      min: 0,
      acquire: 30000,
      idle: 10000,
    },
    dialectOptions: {
      connectTimeout: 60000,
    },
    retry: {
      max: 3,
      timeout: 3000,
    },
  },
  test: {
    username: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
    database: process.env.DB_NAME || 'node_express_test',
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    dialect: process.env.DB_DIALECT || 'postgres',
    logging: false,
    pool: {
      max: 5,
      min: 0,
      acquire: 30000,
      idle: 10000,
    },
  },
  production: {
    username: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    host: process.env.DB_HOST,
    port: parseInt(process.env.DB_PORT || '5432', 10),
    dialect: process.env.DB_DIALECT || 'postgres',
    logging: false,
    pool: {
      max: 20,
      min: 5,
      acquire: 60000,
      idle: 10000,
      evict: 1000,
    },
    dialectOptions: {
      ssl: process.env.DB_SSL === 'true' ? {
        require: true,
        rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false',
      } : false,
      connectTimeout: 60000,
      keepAlive: true,
      statement_timeout: 30000,
      idle_in_transaction_session_timeout: 60000,
    },
    retry: {
      max: 5,
      timeout: 5000,
      backoffBase: 1000,
      backoffExponent: 1.5,
    },
  },
};

const currentConfig = config[env];

const sequelize = new Sequelize(
  currentConfig.database,
  currentConfig.username,
  currentConfig.password,
  {
    host: currentConfig.host,
    port: currentConfig.port,
    dialect: currentConfig.dialect,
    logging: currentConfig.logging,
    pool: currentConfig.pool,
    dialectOptions: currentConfig.dialectOptions,
    define: {
      timestamps: true,
      underscored: true,
      paranoid: true,
      freezeTableName: true,
    },
    benchmark: env === 'development',
    logQueryParameters: env === 'development',
    timezone: '+00:00',
  }
);

const redis = new Redis({
  host: process.env.REDIS_HOST || 'localhost',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
  password: process.env.REDIS_PASSWORD || undefined,
  db: parseInt(process.env.REDIS_DB || '0', 10),
  retryStrategy: (times) => {
    const delay = Math.min(times * 50, 2000);
    return delay;
  },
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
  enableOfflineQueue: false,
  connectTimeout: 10000,
  lazyConnect: false,
  ...(env === 'production' && {
    tls: process.env.REDIS_TLS === 'true' ? {} : undefined,
    showFriendlyErrorStack: false,
  }),
});

redis.on('error', (error) => {
  logger.error('Redis connection error:', error);
});

redis.on('connect', () => {
  logger.info('Redis connected successfully');
});

redis.on('ready', () => {
  logger.info('Redis is ready to accept commands');
});

redis.on('reconnecting', () => {
  logger.warn('Redis reconnecting...');
});

const connectWithRetry = async (retries = currentConfig.retry.max) => {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await sequelize.authenticate();
      logger.info('Database connection established successfully');
      
      if (env === 'production') {
        await sequelize.query('SET statement_timeout = 30000');
        await sequelize.query('SET idle_in_transaction_session_timeout = 60000');
      }
      
      return true;
    } catch (error) {
      logger.error(`Database connection attempt ${attempt} failed:`, error.message);
      
      if (attempt === retries) {
        logger.error('Max retry attempts reached. Could not connect to database');
        throw error;
      }
      
      const backoff = currentConfig.retry.backoffBase 
        ? currentConfig.retry.backoffBase * Math.pow(currentConfig.retry.backoffExponent || 2, attempt - 1)
        : currentConfig.retry.timeout;
      
      logger.info(`Retrying in ${backoff}ms...`);
      await new Promise(resolve => setTimeout(resolve, backoff));
    }
  }
  return false;
};

const healthCheck = async () => {
  const health = {
    database: false,
    redis: false,
    timestamp: new Date().toISOString(),
  };

  try {
    await sequelize.query('SELECT 1+1 AS result', {
      type: Sequelize.QueryTypes.SELECT,
      timeout: 5000,
    });
    health.database = true;
  } catch (error) {
    logger.error('Database health check failed:', error.message);
    health.databaseError = error.message;
  }

  try {
    await redis.ping();
    health.redis = true;
  } catch (error) {
    logger.error('Redis health check failed:', error.message);
    health.redisError = error.message;
  }

  return health;
};

const getPoolStatus = () => {
  const pool = sequelize.connectionManager.pool;
  return {
    size: pool.size,
    available: pool.available,
    using: pool.using,
    waiting: pool.waiting,
  };
};

const gracefulShutdown = async () => {
  logger.info('Closing database connections...');
  
  const shutdownPromises = [];

  shutdownPromises.push(
    sequelize.close()
      .then(() => logger.info('Sequelize connections closed'))
      .catch((error) => logger.error('Error closing Sequelize:', error))
  );

  shutdownPromises.push(
    redis.quit()
      .then(() => logger.info('Redis connection closed'))
      .catch((error) => logger.error('Error closing Redis:', error))
  );

  await Promise.allSettled(shutdownPromises);
};

process.on('SIGTERM', async () => {
  logger.info('SIGTERM received');
  await gracefulShutdown();
  process.exit(0);
});

process.on('SIGINT', async () => {
  logger.info('SIGINT received');
  await gracefulShutdown();
  process.exit(0);
});

const transaction = async (callback, options = {}) => {
  const t = await sequelize.transaction({
    isolationLevel: Sequelize.Transaction.ISOLATION_LEVELS.READ_COMMITTED,
    ...options,
  });

  try {
    const result = await callback(t);
    await t.commit();
    return result;
  } catch (error) {
    await t.rollback();
    throw error;
  }
};

const withRetry = async (fn, maxRetries = 3) => {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (
        attempt === maxRetries ||
        !error.parent ||
        (error.parent.code !== 'ECONNRESET' &&
         error.parent.code !== 'ETIMEDOUT' &&
         error.parent.code !== 'ENOTFOUND' &&
         error.name !== 'SequelizeConnectionError')
      ) {
        throw error;
      }
      
      const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
      logger.warn(`Query failed (attempt ${attempt}/${maxRetries}), retrying in ${delay}ms...`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
};

const cache = {
  get: async (key) => {
    try {
      const value = await redis.get(key);
      return value ? JSON.parse(value) : null;
    } catch (error) {
      logger.error('Cache get error:', error);
      return null;
    }
  },
  
  set: async (key, value, ttl = 3600) => {
    try {
      await redis.setex(key, ttl, JSON.stringify(value));
      return true;
    } catch (error) {
      logger.error('Cache set error:', error);
      return false;
    }
  },
  
  del: async (key) => {
    try {
      await redis.del(key);
      return true;
    } catch (error) {
      logger.error('Cache delete error:', error);
      return false;
    }
  },
  
  flush: async () => {
    try {
      await redis.flushdb();
      return true;
    } catch (error) {
      logger.error('Cache flush error:', error);
      return false;
    }
  },
  
  keys: async (pattern) => {
    try {
      return await redis.keys(pattern);
    } catch (error) {
      logger.error('Cache keys error:', error);
      return [];
    }
  },
};

module.exports = {
  sequelize,
  Sequelize,
  redis,
  connectWithRetry,
  healthCheck,
  getPoolStatus,
  gracefulShutdown,
  transaction,
  withRetry,
  cache,
  config: currentConfig,
};