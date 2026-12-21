const Ticket = require('../services/catalog/src/models/Ticket');
const Event = require('../services/catalog/src/models/Event');
const Company = require('../services/catalog/src/models/Company');
const { canAccessCompany, canManageCompany } = require('../services/catalog/src/services/companyService');

describe('catalog API/data contract', () => {
  test('ticket session references the registered EventSession model', () => {
    expect(Ticket.schema.path('session').options.ref).toBe('EventSession');
  });

  test('event and ticket schemas expose indexes used by public catalog filters', () => {
    const eventIndexes = Event.schema.indexes().map(([fields]) => fields);
    const ticketIndexes = Ticket.schema.indexes().map(([fields]) => fields);

    expect(eventIndexes).toEqual(expect.arrayContaining([
      expect.objectContaining({ eventType: 1, status: 1, startsAt: 1 })
    ]));
    expect(ticketIndexes).toEqual(expect.arrayContaining([
      expect.objectContaining({ eventType: 1, status: 1, date: 1 }),
      expect.objectContaining({ 'location.city': 1, status: 1, date: 1 })
    ]));
  });

  test('companies are event organizers by default', () => {
    expect(Company.schema.path('organizationType').defaultValue).toBe('event_organizer');
    expect(Company.schema.path('organizationType').enumValues).toEqual([
      'event_organizer', 'venue_partner', 'sponsor'
    ]);
  });

  test('organizers access only their companies while admins can access all', () => {
    const company = {
      owner: 'organizer-1',
      members: [{ user: 'manager-1', role: 'manager' }]
    };

    expect(canAccessCompany(company, { id: 'organizer-1', role: 'organizer' })).toBe(true);
    expect(canAccessCompany(company, { id: 'manager-1', role: 'organizer' })).toBe(true);
    expect(canAccessCompany(company, { id: 'other-user', role: 'organizer' })).toBe(false);
    expect(canManageCompany(company, { id: 'admin-1', role: 'admin' })).toBe(true);
  });
});
