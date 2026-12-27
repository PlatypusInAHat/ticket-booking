const crypto = require('crypto');
const { getRedisClient } = require('../../../shared/redisClient');
const {
  campaignIdFor,
  normalizeEventIds,
  signAccessToken
} = require('../../../shared/waitingRoomToken');

const ENTRY_TTL_SECONDS = Number(process.env.WAITING_ROOM_ENTRY_TTL_SECONDS || 3600);
const ACCESS_TTL_SECONDS = Number(process.env.WAITING_ROOM_ACCESS_TTL_SECONDS || 600);
const CAPACITY = Number(process.env.WAITING_ROOM_ACTIVE_CAPACITY || 200);
const ADMISSION_RATE = Number(process.env.WAITING_ROOM_ADMISSION_RATE_PER_MINUTE || 120);
const ENTRY_META_CACHE_TTL_MS = Number(process.env.WAITING_ROOM_META_CACHE_TTL_MS || 60000);
const ENTRY_META_CACHE_MAX = 10000;

const ENTRY_KEY_PREFIX = 'waiting-room:entry:';
const entryKey = (id) => `${ENTRY_KEY_PREFIX}${id}`;
const queueKey = (campaign) => `waiting-room:queue:${campaign}`;
const activeKey = (campaign) => `waiting-room:active:${campaign}`;
const recentKey = (campaign) => `waiting-room:recent:${campaign}`;
const cleanupKey = (campaign) => `waiting-room:cleanup:${campaign}`;

const entryMetaCache = new Map();
const scriptShaCache = new Map();

const setEntryMetaCache = (entryId, meta) => {
  if (ENTRY_META_CACHE_TTL_MS <= 0) return;
  if (entryMetaCache.size >= ENTRY_META_CACHE_MAX && !entryMetaCache.has(entryId)) {
    entryMetaCache.delete(entryMetaCache.keys().next().value);
  }
  entryMetaCache.set(entryId, {
    meta,
    expiresAt: Date.now() + ENTRY_META_CACHE_TTL_MS
  });
};

const getEntryMetaCache = (entryId) => {
  if (ENTRY_META_CACHE_TTL_MS <= 0) return null;
  const cached = entryMetaCache.get(entryId);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    entryMetaCache.delete(entryId);
    return null;
  }
  return cached.meta;
};

const evalCached = async (redis, name, script, { keys, arguments: args }) => {
  let sha = scriptShaCache.get(name);
  if (!sha && typeof redis.scriptLoad === 'function') {
    sha = await redis.scriptLoad(script);
    scriptShaCache.set(name, sha);
  }
  if (sha && typeof redis.evalSha === 'function') {
    try {
      return await redis.evalSha(sha, { keys, arguments: args });
    } catch (error) {
      if (String(error?.message || '').includes('NOSCRIPT')) {
        sha = await redis.scriptLoad(script);
        scriptShaCache.set(name, sha);
        return redis.evalSha(sha, { keys, arguments: args });
      }
      throw error;
    }
  }
  return redis.eval(script, { keys, arguments: args });
};

const identityHash = (userId, fingerprint) => crypto
  .createHash('sha256')
  .update(`${userId}:${fingerprint}`)
  .digest('hex');

// Single-RTT atomic join: reuses active/waiting identity or creates entry + queue member + identity pointer.
const joinScript = `
local existing = redis.call('GET', KEYS[1])
if existing then
  local existingKey = ARGV[8] .. existing
  local existingState = redis.call('HGET', existingKey, 'state')
  if existingState == 'waiting' then
    return existing
  end
  if existingState == 'admitted' then
    local activeUntil = redis.call('ZSCORE', KEYS[3], existing)
    if activeUntil and tonumber(activeUntil) > tonumber(ARGV[5]) then
      return existing
    end
  end
  redis.call('DEL', KEYS[1])
end
redis.call('HSET', KEYS[4],
  'state', 'waiting',
  'campaignId', ARGV[2],
  'eventIds', ARGV[3],
  'userId', ARGV[4],
  'fingerprintHash', ARGV[6],
  'joinedAt', ARGV[5]
)
redis.call('EXPIRE', KEYS[4], tonumber(ARGV[7]))
redis.call('ZADD', KEYS[2], 'NX', tonumber(ARGV[9]), ARGV[1])
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[7]))
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[7]))
return ARGV[1]
`;

const join = async ({ eventIds, userId, fingerprint }) => {
  const normalizedEventIds = normalizeEventIds(eventIds);
  if (normalizedEventIds.length === 0 || normalizedEventIds.length > 10) {
    const error = new Error('eventIds must contain between 1 and 10 events');
    error.statusCode = 400;
    throw error;
  }

  const redis = await getRedisClient();
  const campaignId = campaignIdFor(normalizedEventIds);
  const identity = identityHash(userId, fingerprint);
  const identityKey = `waiting-room:identity:${campaignId}:${identity}`;
  const entryId = crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  const score = (now * 1000) + Math.floor(Math.random() * 1000);
  const serializedEventIds = JSON.stringify(normalizedEventIds);

  const canonicalEntryId = await evalCached(redis, 'join', joinScript, {
    keys: [identityKey, queueKey(campaignId), activeKey(campaignId), entryKey(entryId)],
    arguments: [
      entryId,
      campaignId,
      serializedEventIds,
      String(userId),
      String(now),
      identity,
      String(ENTRY_TTL_SECONDS),
      ENTRY_KEY_PREFIX,
      String(score)
    ]
  });

  const resolvedId = String(canonicalEntryId || entryId);
  setEntryMetaCache(resolvedId, {
    campaignId,
    eventIds: normalizedEventIds,
    userId: String(userId),
    fingerprintHash: identity
  });

  return { entryToken: resolvedId, campaignId };
};

// Optimized status/admission script:
// - Already-admitted entries perform pure reads (0 ZREMRANGEBYSCORE writes).
// - Waiting entries prune expired leases at most once/sec, or immediately when
//   active/recent reaches capacity/rate so admission is never delayed.
const admissionScript = `
local now = tonumber(ARGV[2])
local capacity = tonumber(ARGV[3])
local admissionWindow = tonumber(ARGV[4])
local accessTtlMs = tonumber(ARGV[5])
local entryTtlSec = tonumber(ARGV[6])
local admissionRate = tonumber(ARGV[7])

local state = redis.call('HGET', KEYS[3], 'state')
if not state then return {-1, -1, redis.call('ZCARD', KEYS[2])} end

if state == 'admitted' then
  local activeUntil = redis.call('ZSCORE', KEYS[2], ARGV[1])
  if activeUntil and tonumber(activeUntil) > now then
    return {1, 0, redis.call('ZCARD', KEYS[2]), tonumber(activeUntil)}
  end
  redis.call('HSET', KEYS[3], 'state', 'expired')
  return {-1, -1, redis.call('ZCARD', KEYS[2])}
end

local rank = redis.call('ZRANK', KEYS[1], ARGV[1])
if not rank then return {-1, -1, redis.call('ZCARD', KEYS[2])} end

local pruned = false
if redis.call('SET', KEYS[5], '1', 'PX', 1000, 'NX') then
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
  redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', now - 60000)
  pruned = true
end

local active = redis.call('ZCARD', KEYS[2])
local recent = redis.call('ZCARD', KEYS[4])

if (not pruned) and (active >= capacity or recent >= admissionRate) then
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
  redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', now - 60000)
  active = redis.call('ZCARD', KEYS[2])
  recent = redis.call('ZCARD', KEYS[4])
end

if active < capacity and recent < admissionRate and rank < admissionWindow then
  redis.call('ZREM', KEYS[1], ARGV[1])
  redis.call('ZADD', KEYS[2], now + accessTtlMs, ARGV[1])
  redis.call('EXPIRE', KEYS[2], entryTtlSec)
  redis.call('ZADD', KEYS[4], now, ARGV[1])
  redis.call('EXPIRE', KEYS[4], 120)
  redis.call('HSET', KEYS[3], 'state', 'admitted', 'admittedAt', ARGV[2])
  return {1, 0, active + 1, now + accessTtlMs}
end

return {0, rank + 1, active}
`;

const getStatus = async (entryId) => {
  const redis = await getRedisClient();
  let meta = getEntryMetaCache(entryId);
  if (!meta) {
    const entry = await redis.hGetAll(entryKey(entryId));
    if (!entry?.campaignId) {
      const error = new Error('Waiting-room entry not found or expired');
      error.statusCode = 404;
      throw error;
    }
    meta = {
      campaignId: entry.campaignId,
      eventIds: JSON.parse(entry.eventIds),
      userId: entry.userId,
      fingerprintHash: entry.fingerprintHash
    };
    setEntryMetaCache(entryId, meta);
  }

  const admissionWindow = Math.max(1, Math.ceil(ADMISSION_RATE / 60));
  const result = await evalCached(redis, 'admission', admissionScript, {
    keys: [
      queueKey(meta.campaignId),
      activeKey(meta.campaignId),
      entryKey(entryId),
      recentKey(meta.campaignId),
      cleanupKey(meta.campaignId)
    ],
    arguments: [
      entryId,
      String(Date.now()),
      String(CAPACITY),
      String(admissionWindow),
      String(ACCESS_TTL_SECONDS * 1000),
      String(ENTRY_TTL_SECONDS),
      String(ADMISSION_RATE)
    ]
  });

  const [admitted, position, active, activeUntil] = result.map(Number);
  if (admitted < 0) {
    entryMetaCache.delete(entryId);
    const error = new Error('Waiting-room entry not found or expired');
    error.statusCode = 404;
    throw error;
  }

  if (admitted === 1) {
    const expiresIn = Math.max(1, Math.ceil((activeUntil - Date.now()) / 1000));
    const accessToken = signAccessToken({
      entryId,
      eventIds: meta.eventIds,
      userId: meta.userId,
      fingerprintHash: meta.fingerprintHash,
      expiresIn
    });
    return { state: 'admitted', position: 0, active, accessToken, expiresIn, expiresAt: activeUntil };
  }

  return {
    state: 'waiting',
    position,
    active,
    estimatedWaitSeconds: Math.max(5, Math.ceil(position / Math.max(1, ADMISSION_RATE)) * 60),
    retryAfterSeconds: 5
  };
};

module.exports = { getStatus, join };
