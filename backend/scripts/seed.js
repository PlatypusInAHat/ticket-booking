const dotenv = require('dotenv');
const mongoose = require('mongoose');
const authServicePackage = require('../services/auth/src');
const bookingServicePackage = require('../services/booking/src');
const catalogServicePackage = require('../services/catalog/src');
const checkinServicePackage = require('../services/checkin/src');

const { User } = authServicePackage.models;
const { Booking, Payment } = bookingServicePackage.models;
const { Ticket, Company, Event, SeatLock } = catalogServicePackage.models;
const { CheckInLog, CheckInDevice } = checkinServicePackage.models;

dotenv.config();

const sampleUsers = [
  {
    name: 'Admin TicketBooking',
    email: process.env.ADMIN_EMAIL || 'admin@ticketbooking.com',
    password: 'admin12345',
    role: 'admin',
    phone: '0900000001'
  },
  {
    name: 'Demo User',
    email: 'user@ticketbooking.com',
    password: 'user12345',
    role: 'user',
    phone: '0900000002'
  },
  {
    name: 'Check-in Staff',
    email: 'staff@ticketbooking.com',
    password: 'staff12345',
    role: 'staff',
    phone: '0900000003'
  }
];

const sampleTickets = [
  {
    eventName: 'Summer Echoes Live',
    eventType: 'concert',
    description: 'Dem nhac ngoai troi voi san khau LED, am thanh lon va khu VIP.',
    image: 'https://images.unsplash.com/photo-1501386761578-eac5c94b800a?auto=format&fit=crop&w=1200&q=80',
    location: { venue: 'My Dinh Arena', city: 'Ha Noi', state: 'Ha Noi', country: 'Viet Nam' },
    date: new Date('2027-03-20T20:00:00+07:00'),
    time: '20:00',
    price: 1800000,
    availableSeats: 120,
    totalSeats: 120,
    category: 'vip'
  },
  {
    eventName: 'Da Nang Indie Weekend',
    eventType: 'festival',
    description: 'Le hoi am nhac doc lap voi nghe si tre va khu am thuc ven bien.',
    image: 'https://images.unsplash.com/photo-1459749411175-04bf5292ceea?auto=format&fit=crop&w=1200&q=80',
    location: { venue: 'Da Nang Convention Hall', city: 'Da Nang', state: 'Da Nang', country: 'Viet Nam' },
    date: new Date('2027-04-10T18:30:00+07:00'),
    time: '18:30',
    price: 650000,
    availableSeats: 600,
    totalSeats: 600,
    category: 'standard'
  },
  {
    eventName: 'Neon City Festival',
    eventType: 'festival',
    description: 'Ba san khau, hai ngay nhac va nghe thuat thi giac giua long thanh pho.',
    image: 'https://images.unsplash.com/photo-1470229722913-7c0e2dbbafd3?auto=format&fit=crop&w=1200&q=80',
    location: { venue: 'Thu Thiem Riverside Park', city: 'TP HCM', state: 'TP HCM', country: 'Viet Nam' },
    date: new Date('2027-05-01T16:00:00+07:00'),
    time: '16:00',
    price: 1200000,
    availableSeats: 80,
    totalSeats: 80,
    category: 'vip'
  },
  {
    eventName: 'Thu Bay Khong Lo',
    eventType: 'movie',
    description: 'Suat chieu dac biet voi ghe doi va combo popcorn.',
    image: 'https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?auto=format&fit=crop&w=1200&q=80',
    location: { venue: 'CGV Landmark 81', city: 'TP HCM', state: 'TP HCM', country: 'Viet Nam' },
    date: new Date('2027-03-28T19:45:00+07:00'),
    time: '19:45',
    price: 180000,
    availableSeats: 150,
    totalSeats: 150,
    category: 'standard'
  },
  {
    eventName: 'V.League Night Match',
    eventType: 'sports',
    description: 'Tran dau bong da buoi toi voi khu khan dai gia dinh va khu VIP.',
    image: 'https://images.unsplash.com/photo-1579952363873-27f3bade9f55?auto=format&fit=crop&w=1200&q=80',
    location: { venue: 'Thong Nhat Stadium', city: 'TP HCM', state: 'TP HCM', country: 'Viet Nam' },
    date: new Date('2027-04-18T19:00:00+07:00'),
    time: '19:00',
    price: 350000,
    availableSeats: 900,
    totalSeats: 900,
    category: 'standard'
  },
  {
    eventName: 'Laugh Lab: Stand-up Night',
    eventType: 'theater',
    description: 'Dem hai doc thoai gan gui, vui nhon va gioi han 500 cho ngoi.',
    image: 'https://images.unsplash.com/photo-1503095396549-807759245b35?auto=format&fit=crop&w=1200&q=80',
    location: { venue: 'The Factory Contemporary Arts Centre', city: 'TP HCM', state: 'TP HCM', country: 'Viet Nam' },
    date: new Date('2027-03-27T20:00:00+07:00'),
    time: '20:00',
    price: 280000,
    availableSeats: 240,
    totalSeats: 240,
    category: 'premium'
  },
  {
    eventName: 'Product Makers Conference',
    eventType: 'conference',
    description: 'Su kien ket noi nguoi lam san pham, startup va cong nghe tai Viet Nam.',
    image: 'https://images.unsplash.com/photo-1540575467063-178a50c2df87?auto=format&fit=crop&w=1200&q=80',
    location: { venue: 'Thiskyhall Sala', city: 'TP HCM', state: 'TP HCM', country: 'Viet Nam' },
    date: new Date('2027-05-15T08:30:00+07:00'),
    time: '08:30',
    price: 900000,
    availableSeats: 400,
    totalSeats: 400,
    category: 'early_bird'
  },
  {
    eventName: 'Ha Noi Chamber Evening',
    eventType: 'concert',
    description: 'Chuong trinh hoa tau thinh phong trong khong gian am cung va tinh te.',
    image: 'https://images.unsplash.com/photo-1465847899084-d164df4dedc6?auto=format&fit=crop&w=1200&q=80',
    location: { venue: 'Vietnam National Academy of Music', city: 'Ha Noi', state: 'Ha Noi', country: 'Viet Nam' },
    date: new Date('2027-04-03T19:30:00+07:00'),
    time: '19:30',
    price: 500000,
    availableSeats: 180,
    totalSeats: 180,
    category: 'premium'
  },
  {
    eventName: 'Green Steps Workshop',
    eventType: 'workshop',
    description: 'Buoi hoc thuc hanh ve song xanh, tai che va thiet ke ben vung.',
    image: 'https://images.unsplash.com/photo-1516321318423-f06f85e504b3?auto=format&fit=crop&w=1200&q=80',
    location: { venue: 'The Hive Thao Dien', city: 'TP HCM', state: 'TP HCM', country: 'Viet Nam' },
    date: new Date('2027-03-21T09:00:00+07:00'),
    time: '09:00',
    price: 150000,
    availableSeats: 60,
    totalSeats: 60,
    category: 'student'
  },
  {
    eventName: 'Hue Heritage Open Air',
    eventType: 'theater',
    description: 'Dem bieu dien ngoai troi ket hop am nhac, vu dao va cau chuyen di san Hue.',
    image: 'https://images.unsplash.com/photo-1503095396549-807759245b35?auto=format&fit=crop&w=1200&q=80',
    location: { venue: 'Kien Trung Palace', city: 'Hue', state: 'Thua Thien Hue', country: 'Viet Nam' },
    date: new Date('2027-05-22T18:00:00+07:00'),
    time: '18:00',
    price: 450000,
    availableSeats: 320,
    totalSeats: 320,
    category: 'standard'
  }
];

const upsertUser = async (userData) => {
  let user = await User.findOne({ email: userData.email });

  if (!user) {
    user = new User(userData);
  } else {
    user.name = userData.name;
    user.role = userData.role;
    user.phone = userData.phone;
    user.password = userData.password;
  }

  user.bookings = [];
  await user.save();
  return user;
};

const seed = async () => {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('Connected to MongoDB');

    await Payment.deleteMany({});
    await CheckInLog.deleteMany({});
    await CheckInDevice.deleteMany({});
    await SeatLock.deleteMany({});
    await Booking.deleteMany({});
    await Ticket.deleteMany({});
    await Event.deleteMany({});
    await Company.deleteMany({});

    const users = await Promise.all(sampleUsers.map(upsertUser));
    const adminUser = users.find(user => user.role === 'admin');
    const demoCompany = await Company.create({
      name: 'TicketBooking Demo Company',
      slug: 'ticketbooking-demo-company',
      legalName: 'TicketBooking Demo Company Ltd.',
      taxCode: 'DEMO-TB-001',
      owner: adminUser._id,
      contact: {
        email: adminUser.email,
        phone: adminUser.phone,
        website: 'https://ticketbooking.local'
      },
      address: {
        city: 'TP HCM',
        country: 'Viet Nam'
      },
      status: 'active',
      verification: {
        status: 'verified',
        verifiedAt: new Date(),
        verifiedBy: adminUser._id
      }
    });

    const events = await Event.insertMany(sampleTickets.map(ticket => ({
      company: demoCompany._id,
      organizer: adminUser._id,
      title: ticket.eventName,
      eventType: ticket.eventType,
      description: ticket.description,
      coverImage: ticket.image,
      location: ticket.location,
      startsAt: ticket.date,
      timezone: 'Asia/Ho_Chi_Minh',
      status: 'published',
      saleWindow: {
        startsAt: new Date(),
        endsAt: ticket.date
      },
      policies: {
        ageRestriction: ticket.ageRestriction || 0,
        transferAllowed: false
      },
      stats: {
        totalTickets: ticket.totalSeats,
        soldTickets: 0,
        revenue: 0
      }
    })));

    const ticketsToCreate = sampleTickets.map((ticket, index) => ({
      ...ticket,
      event: events[index]._id,
      company: demoCompany._id,
      ticketName: `${ticket.category || 'standard'} ticket`,
      ticketType: ticket.category === 'vip' ? 'vip' : 'general_admission',
      currency: 'VND',
      organizer: adminUser._id
    }));

    await Ticket.insertMany(ticketsToCreate);

    console.log('Seed completed successfully');
    console.log(`Admin: ${sampleUsers[0].email} / ${sampleUsers[0].password}`);
    console.log(`User: ${sampleUsers[1].email} / ${sampleUsers[1].password}`);
    console.log(`Staff: ${sampleUsers[2].email} / ${sampleUsers[2].password}`);
  } catch (error) {
    console.error('Seed failed:', error);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
};

if (require.main === module) {
  seed();
}

module.exports = {
  sampleTickets,
  sampleUsers,
  seed,
  upsertUser
};
