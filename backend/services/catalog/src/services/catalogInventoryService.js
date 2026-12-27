const mongoose = require('mongoose');
const Event = require('../models/Event');
const InventoryReservation = require('../models/InventoryReservation');
const InventoryBucket = require('../models/InventoryBucket');
const SeatLock = require('../models/SeatLock');
const Ticket = require('../models/Ticket');
const crypto = require('crypto');
const { ApiError } = require('@ticket-booking/shared');

const toTicketId = (item = {}) => {
  if (item.ticketId) {
    return item.ticketId;
  }

  if (item.ticket?._id) {
    return item.ticket._id.toString();
  }

  if (item.ticket) {
    return item.ticket.toString();
  }

  return '';
};

const toSnapshot = (ticket) => ({
  ticketName: ticket.ticketName || ticket.name || ticket.ticketType || '',
  eventName: ticket.eventName || '',
  eventType: ticket.eventType || '',
  image: ticket.image || '',
  location: ticket.location,
  date: ticket.date,
  time: ticket.time,
  currency: ticket.currency || 'VND'
});

const normalizeTicketSelection = (tickets = []) => {
  const normalized = [];

  tickets.forEach((item) => {
    const ticketId = toTicketId(item);
    const seatCodes = Array.isArray(item.seatCodes)
      ? [...new Set(item.seatCodes.map(code => String(code).trim().toUpperCase()).filter(Boolean))]
      : [];
    const quantity = seatCodes.length > 0 ? seatCodes.length : Number(item.quantity);

    if (!ticketId || Number.isNaN(quantity) || quantity < 1) {
      return;
    }

    const existingTicket = normalized.find(entry => entry.ticketId === ticketId);
    if (existingTicket) {
      existingTicket.quantity += quantity;
      if (seatCodes.length > 0) {
        existingTicket.seatCodes = [...(existingTicket.seatCodes || []), ...seatCodes];
      }
    } else {
      const normalizedItem = { ticketId, quantity };
      if (seatCodes.length > 0) {
        normalizedItem.seatCodes = seatCodes;
      }
      normalized.push(normalizedItem);
    }
  });

  return normalized;
};

const incrementEventStats = async (eventId, stats = {}) => {
  if (!eventId) {
    return;
  }

  const set = Object.fromEntries(
    Object.entries(stats).map(([path, delta]) => {
      const nextValue = {
        $add: [
          { $ifNull: [`$${path}`, 0] },
          delta
        ]
      };

      return [
        path,
        delta < 0 ? { $max: [0, nextValue] } : nextValue
      ];
    })
  );

  await Event.findByIdAndUpdate(eventId, [
    { $set: set }
  ]);
};

const buildSaleWindowFilter = (now) => ({
  $and: [
    {
      $or: [
        { 'saleWindow.startsAt': { $exists: false } },
        { 'saleWindow.startsAt': null },
        { 'saleWindow.startsAt': { $lte: now } }
      ]
    },
    {
      $or: [
        { 'saleWindow.endsAt': { $exists: false } },
        { 'saleWindow.endsAt': null },
        { 'saleWindow.endsAt': { $gte: now } }
      ]
    }
  ]
});

const usesBucketInventory = (ticket) => (
  ticket?.seatMap?.mode !== 'reserved_seating' &&
  (ticket?.inventoryMode === 'buckets' || process.env.INVENTORY_BUCKETS_ENABLED === 'true')
);

const getBucketCount = (ticket) => Math.min(
  Math.max(2, Number.parseInt(
    ticket.inventoryBucketCount || process.env.INVENTORY_BUCKET_COUNT || '32',
    10
  )),
  Math.max(2, ticket.totalSeats)
);

const bucketInitializationCache = new Map();
const BUCKET_CACHE_TTL_MS = 30000;
const BUCKET_CACHE_MAX_ENTRIES = 1000;

const ticketMetaCache = new Map();
const TICKET_META_CACHE_MAX_ENTRIES = 1000;
const RESERVE_TICKET_PROJECTION = '_id event name ticketName eventName eventType image location date time currency price totalSeats availableSeats soldSeats inventoryMode inventoryBucketCount policies saleWindow seatMap.mode isActive status visibility';

const getTicketMetaCacheTtlMs = () => {
  if (process.env.TICKET_META_CACHE_TTL_MS != null) {
    return Math.max(0, Number.parseInt(process.env.TICKET_META_CACHE_TTL_MS, 10) || 0);
  }
  return process.env.NODE_ENV === 'test' ? 0 : 5000;
};

const invalidateTicketMetaCache = (ticketId) => {
  if (!ticketId) {
    ticketMetaCache.clear();
    return;
  }
  ticketMetaCache.delete(`${mongoose.connection.name}:${ticketId}`);
};

const isWithinSaleWindow = (saleWindow, now) => {
  if (!saleWindow) return true;
  if (saleWindow.startsAt && new Date(saleWindow.startsAt) > now) return false;
  if (saleWindow.endsAt && new Date(saleWindow.endsAt) < now) return false;
  return true;
};

const loadTicketForReservation = async (ticketId, now) => {
  const ttlMs = getTicketMetaCacheTtlMs();
  const cacheKey = `${mongoose.connection.name}:${ticketId}`;
  if (ttlMs > 0) {
    const cached = ticketMetaCache.get(cacheKey);
    if (cached && cached.expiresAt > now.getTime()) {
      const doc = cached.doc;
      if (doc && doc.isActive && doc.status === 'published' && doc.visibility === 'public' && isWithinSaleWindow(doc.saleWindow, now)) {
        return doc;
      }
      return null;
    }
  }

  const filter = {
    _id: ticketId,
    isActive: true,
    status: 'published',
    visibility: 'public',
    ...buildSaleWindowFilter(now)
  };
  const doc = await Ticket.findOne(filter, RESERVE_TICKET_PROJECTION, { lean: true });

  if (ttlMs > 0 && doc && usesBucketInventory(doc)) {
    if (ticketMetaCache.size >= TICKET_META_CACHE_MAX_ENTRIES) {
      ticketMetaCache.delete(ticketMetaCache.keys().next().value);
    }
    ticketMetaCache.set(cacheKey, { doc, expiresAt: now.getTime() + ttlMs });
  }

  return doc;
};

const ensureInventoryBuckets = async (ticket) => {
  const bucketCount = getBucketCount(ticket);
  const totalSeats = Math.max(0, Number(ticket.totalSeats || 0));
  const availableSeats = Math.max(0, Math.min(totalSeats, Number(ticket.availableSeats || 0)));
  const baseTotal = Math.floor(totalSeats / bucketCount);
  const totalRemainder = totalSeats % bucketCount;
  const baseAvailable = Math.floor(availableSeats / bucketCount);
  const availableRemainder = availableSeats % bucketCount;

  try {
    await InventoryBucket.bulkWrite(
      Array.from({ length: bucketCount }, (_, bucketIndex) => ({
        updateOne: {
          filter: { ticket: ticket._id, bucketIndex },
          update: {
            $setOnInsert: {
              ticket: ticket._id,
              bucketIndex,
              totalSeats: baseTotal + (bucketIndex < totalRemainder ? 1 : 0),
              availableSeats: baseAvailable + (bucketIndex < availableRemainder ? 1 : 0)
            }
          },
          upsert: true
        }
      })),
      { ordered: false }
    );
  } catch (error) {
    const writeErrors = error.writeErrors || [];
    if (error.code !== 11000 && !(writeErrors.length > 0 && writeErrors.every(item => item.code === 11000))) {
      throw error;
    }
  }

  return bucketCount;
};

const ensureBucketsForReservation = async (ticket) => {
  const key = `${mongoose.connection.name}:${ticket._id}:${getBucketCount(ticket)}`;
  const now = Date.now();
  const cached = bucketInitializationCache.get(key);
  if (cached && (cached.pending || cached.expiresAt > now)) return cached.promise;

  if (bucketInitializationCache.size >= BUCKET_CACHE_MAX_ENTRIES && !cached) {
    bucketInitializationCache.delete(bucketInitializationCache.keys().next().value);
  }
  const entry = { pending: true, expiresAt: 0 };
  entry.promise = ensureInventoryBuckets(ticket).then((count) => {
    entry.pending = false;
    entry.expiresAt = Date.now() + BUCKET_CACHE_TTL_MS;
    return count;
  }).catch((error) => {
    if (bucketInitializationCache.get(key) === entry) bucketInitializationCache.delete(key);
    throw error;
  });
  bucketInitializationCache.set(key, entry);
  return entry.promise;
};

const reserveFromBuckets = async (ticket, quantity) => {
  const bucketCount = await ensureBucketsForReservation(ticket);
  let remaining = quantity;
  const allocations = [];
  const startIndex = Math.floor(Math.random() * bucketCount);

  const reserveChunk = async (amount, minIndex, maxIndex) => InventoryBucket.findOneAndUpdate(
    {
      ticket: ticket._id,
      bucketIndex: { $gte: minIndex, ...(maxIndex == null ? {} : { $lt: maxIndex }) },
      availableSeats: { $gte: amount }
    },
    { $inc: { availableSeats: -amount } },
    { new: true, sort: { bucketIndex: 1 } }
  );

  while (remaining > 0) {
    const firstAttempt = await reserveChunk(remaining, startIndex, bucketCount) ||
      (startIndex > 0 ? await reserveChunk(remaining, 0, startIndex) : null);
    if (firstAttempt) {
      allocations.push({ bucketIndex: firstAttempt.bucketIndex, quantity: remaining });
      remaining = 0;
      break;
    }

    // When remaining === 1, firstAttempt already searched all buckets for amount=1;
    // skipping the duplicate pass cuts sold-out MongoDB writes in half.
    const singleSeat = remaining > 1
      ? (await reserveChunk(1, startIndex, bucketCount) ||
        (startIndex > 0 ? await reserveChunk(1, 0, startIndex) : null))
      : null;
    if (!singleSeat) {
      if (allocations.length > 0) {
        await releaseFromBuckets(ticket._id, quantity - remaining, allocations);
      }
      throw new ApiError(400, `Not enough seats available for ticket ${ticket._id}`);
    }

    allocations.push({ bucketIndex: singleSeat.bucketIndex, quantity: 1 });
    remaining -= 1;
  }

  return allocations;
};

const releaseFromBuckets = async (ticketId, quantity, allocations = []) => {
  const validAllocations = (allocations || []).filter(
    (entry) => Number.isInteger(entry?.bucketIndex) && Number(entry?.quantity) > 0
  );

  if (validAllocations.length > 0) {
    const grouped = new Map();
    for (const entry of validAllocations) {
      grouped.set(entry.bucketIndex, (grouped.get(entry.bucketIndex) || 0) + Number(entry.quantity));
    }

    const ops = Array.from(grouped.entries()).map(([bucketIndex, qty]) => ({
      updateOne: {
        filter: { ticket: ticketId, bucketIndex },
        update: [{
          $set: {
            availableSeats: { $min: ['$totalSeats', { $add: ['$availableSeats', qty] }] }
          }
        }]
      }
    }));

    const result = await InventoryBucket.bulkWrite(ops, { ordered: false });
    return result?.modifiedCount || quantity;
  }

  let remaining = quantity;
  while (remaining > 0) {
    const released = await InventoryBucket.findOneAndUpdate(
      {
        ticket: ticketId,
        $expr: { $lt: ['$availableSeats', '$totalSeats'] }
      },
      [{
        $set: {
          availableSeats: { $min: ['$totalSeats', { $add: ['$availableSeats', 1] }] }
        }
      }],
      { new: true, sort: { availableSeats: 1, bucketIndex: 1 } }
    );
    if (!released) break;
    remaining -= 1;
  }

  return quantity - remaining;
};

const getInventorySummary = async (ticketId) => {
  if (!mongoose.isValidObjectId(ticketId)) {
    return null;
  }
  const normalizedTicketId = new mongoose.Types.ObjectId(ticketId);
  const [bucketSummary] = await InventoryBucket.aggregate([
    { $match: { ticket: normalizedTicketId } },
    { $group: {
      _id: '$ticket',
      totalSeats: { $sum: '$totalSeats' },
      availableSeats: { $sum: '$availableSeats' }
    } }
  ]);

  if (bucketSummary) {
    return {
      totalSeats: bucketSummary.totalSeats,
      availableSeats: bucketSummary.availableSeats,
      soldSeats: Math.max(0, bucketSummary.totalSeats - bucketSummary.availableSeats),
      source: 'buckets'
    };
  }

  const ticket = await Ticket.findById(ticketId).select('totalSeats availableSeats soldSeats').lean();
  return ticket ? { ...ticket, source: 'ticket' } : null;
};

const releaseSeatLocks = async (ticketId, seatCodes = [], reservationId = '') => {
  if (!ticketId || seatCodes.length === 0) {
    return;
  }

  await SeatLock.updateMany(
    {
      ticket: ticketId,
      seatCode: { $in: seatCodes.map(code => String(code).toUpperCase()) },
      status: 'locked',
      ...(reservationId ? { reservationId } : {})
    },
    {
      $set: {
        status: 'released',
        releasedAt: new Date()
      }
    }
  );
};

const convertSeatLocks = async (ticketId, seatCodes = [], reservationId = '') => {
  if (!ticketId || seatCodes.length === 0) {
    return;
  }

  await SeatLock.updateMany(
    {
      ticket: ticketId,
      seatCode: { $in: seatCodes.map(code => String(code).toUpperCase()) },
      status: 'locked',
      ...(reservationId ? { reservationId } : {})
    },
    {
      $set: {
        status: 'converted',
        convertedAt: new Date()
      }
    }
  );
};

const createSeatLocks = async ({ ticketId, seatCodes = [], userId, expiresAt, reservationId = '' }) => {
  if (!ticketId || seatCodes.length === 0) {
    return [];
  }

  if (!userId) {
    throw new ApiError(400, 'Seat reservations require a user context');
  }

  await SeatLock.updateMany(
    { ticket: ticketId, seatCode: { $in: seatCodes }, status: 'locked', expiresAt: { $lte: new Date() } },
    { $set: { status: 'expired', releasedAt: new Date() } }
  );

  try {
    return await SeatLock.insertMany(
      seatCodes.map(seatCode => ({
        ticket: ticketId,
        seatCode,
        user: userId,
        expiresAt,
        reservationId
      })),
      { ordered: true }
    );
  } catch (error) {
    if (error.code === 11000 || error.writeErrors?.some(item => item.code === 11000)) {
      throw new ApiError(409, 'Some selected seats are already reserved');
    }

    throw error;
  }
};

const markReservedSeats = async (ticket, seatCodes = [], status) => {
  if (!ticket?.seatMap || ticket.seatMap.mode !== 'reserved_seating' || seatCodes.length === 0) {
    return;
  }

  const normalizedSeatCodes = seatCodes.map(code => String(code).toUpperCase());
  ticket.seatMap.sections.forEach(sec => {
    sec.rows.forEach(row => {
      row.seats.forEach(seat => {
        if (normalizedSeatCodes.includes(seat.code)) {
          seat.status = status;
        }
      });
    });
  });

  ticket.updatedAt = new Date();
  await ticket.save();
};

const claimReservationTransition = async (reservationId, status, { allowConverted = false } = {}) => {
  if (!reservationId) {
    return { claimed: true, reservation: null };
  }

  const now = new Date();
  const transition = status === 'converted'
    ? { status, convertedAt: now }
    : { status, releasedAt: now };
  const reservation = await InventoryReservation.findOneAndUpdate(
    {
      reservationId,
      status: allowConverted ? { $in: ['active', 'converted'] } : 'active'
    },
    { $set: transition },
    { new: true, lean: true }
  );

  return { claimed: Boolean(reservation), reservation };
};

const releaseTickets = async (bookingTickets = [], { restoreRevenue = false, reservationId = '', force = false, bucketAllocations = [] } = {}) => {
  let storedAllocations = bucketAllocations;
  if (!force) {
    const claim = await claimReservationTransition(reservationId, 'released', {
      allowConverted: restoreRevenue
    });
    if (!claim.claimed) {
      return { released: [], skipped: true };
    }
    if (storedAllocations.length === 0 && Array.isArray(claim.reservation?.bucketAllocations)) {
      storedAllocations = claim.reservation.bucketAllocations;
    }
  }

  const released = [];

  for (const item of bookingTickets) {
    const ticketId = toTicketId(item);
    const quantity = Number(item.quantity || 0);

    if (!ticketId || quantity < 1) {
      continue;
    }

    const itemAllocations = storedAllocations.filter((entry) => String(entry.ticket) === String(ticketId));
    const ttlMs = getTicketMetaCacheTtlMs();
    const cachedMeta = ttlMs > 0 ? ticketMetaCache.get(`${mongoose.connection.name}:${ticketId}`) : null;
    let ticket = (cachedMeta && cachedMeta.expiresAt > Date.now() && usesBucketInventory(cachedMeta.doc))
      ? cachedMeta.doc
      : await Ticket.findById(ticketId, 'event seatMap.mode inventoryMode availableSeats totalSeats soldSeats status', { lean: true });
    if (!ticket) continue;

    if (ticket.seatMap?.mode === 'reserved_seating' && Array.isArray(item.seatCodes)) {
      const fullTicket = await Ticket.findById(ticketId);
      if (!fullTicket) continue;
      await releaseSeatLocks(ticketId, item.seatCodes, reservationId);
      await markReservedSeats(fullTicket, item.seatCodes, 'available');
      fullTicket.availableSeats = Math.min(fullTicket.totalSeats, fullTicket.availableSeats + quantity);
      fullTicket.soldSeats = Math.max(0, fullTicket.soldSeats - quantity);
      fullTicket.updatedAt = new Date();
      await fullTicket.save();
      ticket = fullTicket;
    } else if (usesBucketInventory(ticket)) {
      await releaseFromBuckets(ticketId, quantity, itemAllocations);
    } else {
      ticket = await Ticket.findOneAndUpdate(
        { _id: ticketId },
        [
          {
            $set: {
              availableSeats: {
                $min: ['$totalSeats', { $add: ['$availableSeats', quantity] }]
              },
              soldSeats: {
                $max: [0, { $subtract: ['$soldSeats', quantity] }]
              },
              updatedAt: new Date()
            }
          }
        ],
        { new: true, lean: true }
      );
    }

    if (!ticket) continue;

    if (!usesBucketInventory(ticket) && ticket.availableSeats > 0 && ticket.status === 'sold_out') {
      await Ticket.findByIdAndUpdate(ticket._id, { $set: { status: 'published' } });
    }

    const eventStats = usesBucketInventory(ticket) ? {} : { 'stats.soldTickets': -quantity };
    if (restoreRevenue) {
      eventStats['stats.revenue'] = -Number(item.subtotal || 0);
    }

    if (Object.keys(eventStats).length > 0) await incrementEventStats(ticket.event, eventStats);
    released.push({ ticketId, quantity, seatCodes: item.seatCodes });
  }

  return { released };
};

const reserveTickets = async (tickets = [], options = {}) => {
  const normalizedTickets = normalizeTicketSelection(tickets);
  const now = new Date();
  const expiresAt = options.expiresAt ? new Date(options.expiresAt) : new Date(now.getTime() + 15 * 60 * 1000);
  const reservationId = options.reservationId || crypto.randomUUID();

  if (normalizedTickets.length === 0) {
    throw new ApiError(400, 'Selected tickets are invalid');
  }

  const reservedItems = [];
  const allBucketAllocations = [];

  try {
    for (const item of normalizedTickets) {
      let ticket;

      const ticketDoc = await loadTicketForReservation(item.ticketId, now);

      if (!ticketDoc) {
        throw new ApiError(400, `Ticket ${item.ticketId} is not available`);
      }

      const maxTicketsPerUser = ticketDoc.policies?.maxTicketsPerUser || 10;
      if (item.quantity > maxTicketsPerUser) {
        throw new ApiError(400, `Ticket ${item.ticketId} allows maximum ${maxTicketsPerUser} tickets per order`);
      }

      if (!usesBucketInventory(ticketDoc) && ticketDoc.availableSeats < item.quantity) {
        throw new ApiError(400, `Not enough seats available for ticket ${item.ticketId}`);
      }

      if (ticketDoc.seatMap?.mode === 'reserved_seating') {
        if (!item.seatCodes || item.seatCodes.length !== item.quantity) {
          throw new ApiError(400, `Must provide exactly ${item.quantity} seat codes for reserved seating`);
        }

        const fullTicketDoc = await Ticket.findOne({
          _id: item.ticketId,
          isActive: true,
          status: 'published',
          visibility: 'public',
          ...buildSaleWindowFilter(now)
        });
        if (!fullTicketDoc) {
          throw new ApiError(400, `Ticket ${item.ticketId} is not available`);
        }

        await createSeatLocks({
          ticketId: item.ticketId,
          seatCodes: item.seatCodes,
          userId: options.userId,
          expiresAt,
          reservationId
        });

        let availableCount = 0;
        fullTicketDoc.seatMap.sections.forEach(sec => {
          sec.rows.forEach(row => {
            row.seats.forEach(seat => {
              if (item.seatCodes.includes(seat.code) && seat.status === 'available') {
                availableCount++;
                seat.status = 'held';
              }
            });
          });
        });

        if (availableCount !== item.quantity) {
          await releaseSeatLocks(item.ticketId, item.seatCodes, reservationId);
          throw new ApiError(400, 'Some selected seats are no longer available');
        }

        fullTicketDoc.availableSeats -= item.quantity;
        fullTicketDoc.soldSeats += item.quantity;
        if (fullTicketDoc.availableSeats === 0) fullTicketDoc.status = 'sold_out';
        fullTicketDoc.updatedAt = new Date();
        
        try {
          ticket = await fullTicketDoc.save();
        } catch (error) {
          await releaseSeatLocks(item.ticketId, item.seatCodes, reservationId);
          throw error.name === 'VersionError'
            ? new ApiError(409, 'Some selected seats are no longer available')
            : error;
        }
      } else if (usesBucketInventory(ticketDoc)) {
        const allocations = await reserveFromBuckets(ticketDoc, item.quantity);
        allocations.forEach((alloc) => {
          allBucketAllocations.push({
            ticket: ticketDoc._id,
            bucketIndex: alloc.bucketIndex,
            quantity: alloc.quantity
          });
        });
        ticket = ticketDoc;
      } else {
        ticket = await Ticket.findOneAndUpdate(
          {
            _id: item.ticketId,
            isActive: true,
            status: 'published',
            visibility: 'public',
            ...buildSaleWindowFilter(now),
            availableSeats: { $gte: item.quantity }
          },
          {
            $inc: {
              availableSeats: -item.quantity,
              soldSeats: item.quantity
            },
            $set: { updatedAt: new Date() }
          },
          { new: true, lean: true }
        );
      }

      if (!ticket) {
        throw new ApiError(400, `Not enough seats available for ticket ${item.ticketId}`);
      }

      if (!usesBucketInventory(ticket) && ticket.availableSeats === 0) {
        await Ticket.findByIdAndUpdate(ticket._id, { $set: { status: 'sold_out' } });
      }

      const subtotal = ticket.price * item.quantity;
      const reservedItem = {
        ticket: ticket._id,
        event: ticket.event,
        quantity: item.quantity,
        pricePerUnit: ticket.price,
        subtotal,
        snapshot: toSnapshot(ticket)
      };

      if (item.seatCodes?.length > 0) {
        reservedItem.seatCodes = item.seatCodes;
      }

      reservedItems.push(reservedItem);
      if (!usesBucketInventory(ticket)) {
        await incrementEventStats(ticket.event, { 'stats.soldTickets': item.quantity });
      }
    }
  } catch (error) {
    await releaseTickets(reservedItems, { force: true, reservationId, bucketAllocations: allBucketAllocations });
    throw error;
  }

  try {
    await InventoryReservation.create({
      reservationId,
      expiresAt,
      ...(allBucketAllocations.length > 0 ? { bucketAllocations: allBucketAllocations } : {})
    });
  } catch (error) {
    await releaseTickets(reservedItems, { force: true, reservationId, bucketAllocations: allBucketAllocations });
    throw error;
  }

  return {
    reservationId,
    items: reservedItems,
    totalAmount: reservedItems.reduce((sum, item) => sum + item.subtotal, 0)
  };
};

const applyRevenue = async (bookingTickets = [], { reservationId = '' } = {}) => {
  const claim = await claimReservationTransition(reservationId, 'converted');
  if (!claim.claimed) {
    return { applied: [], skipped: true };
  }

  const applied = [];

  for (const item of bookingTickets) {
    const ticketId = toTicketId(item);
    const subtotal = Number(item.subtotal || 0);

    if (!ticketId || subtotal <= 0) {
      continue;
    }

    const ticket = await Ticket.findById(ticketId);
    if (!ticket?.event) {
      continue;
    }

    await markReservedSeats(ticket, item.seatCodes || [], 'sold');
    await convertSeatLocks(ticketId, item.seatCodes || [], reservationId);
    await incrementEventStats(ticket.event, { 'stats.revenue': subtotal });
    applied.push({ ticketId, subtotal });
  }

  return { applied };
};

module.exports = {
  applyRevenue,
  ensureInventoryBuckets,
  getInventorySummary,
  invalidateTicketMetaCache,
  normalizeTicketSelection,
  releaseTickets,
  reserveTickets
};
