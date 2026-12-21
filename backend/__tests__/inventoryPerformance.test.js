const mongoose = require('mongoose');
const Ticket = require('../services/catalog/src/models/Ticket');
const InventoryBucket = require('../services/catalog/src/models/InventoryBucket');
const InventoryReservation = require('../services/catalog/src/models/InventoryReservation');
const { reserveTickets } = require('../services/catalog/src/services/catalogInventoryService');

describe('bucket inventory reservation', () => {
  afterEach(() => jest.restoreAllMocks());

  const setupTicket = (seats) => {
    const ticket = {
      _id: new mongoose.Types.ObjectId(),
      event: new mongoose.Types.ObjectId(),
      inventoryMode: 'buckets',
      inventoryBucketCount: 2,
      totalSeats: seats,
      availableSeats: seats,
      policies: { maxTicketsPerUser: 10 },
      price: 100,
      seatMap: { mode: 'general_admission' }
    };
    jest.spyOn(Ticket, 'findOne').mockResolvedValue(ticket);
    jest.spyOn(InventoryReservation, 'create').mockResolvedValue({});
    return ticket;
  };

  test('shares initialization across concurrent requests and does not oversell', async () => {
    const ticket = setupTicket(2);
    let remaining = 2;
    const initialize = jest.spyOn(InventoryBucket, 'bulkWrite').mockResolvedValue({});
    jest.spyOn(InventoryBucket, 'findOneAndUpdate').mockImplementation(async () => {
      if (remaining === 0) return null;
      remaining -= 1;
      return { bucketIndex: remaining };
    });

    const results = await Promise.allSettled(Array.from({ length: 3 }, () =>
      reserveTickets([{ ticketId: ticket._id.toString(), quantity: 1 }])
    ));

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(2);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(remaining).toBe(0);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(Ticket.findOne).toHaveBeenCalledTimes(3);
  });

  test('propagates initialization failures and retries on the next request', async () => {
    const ticket = setupTicket(2);
    const initialize = jest.spyOn(InventoryBucket, 'bulkWrite')
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValueOnce({});
    jest.spyOn(InventoryBucket, 'findOneAndUpdate').mockResolvedValue({ bucketIndex: 0 });
    const selection = [{ ticketId: ticket._id.toString(), quantity: 1 }];

    await expect(reserveTickets(selection)).rejects.toThrow('database unavailable');
    await expect(reserveTickets(selection)).resolves.toHaveProperty('reservationId');
    expect(initialize).toHaveBeenCalledTimes(2);
  });
});
