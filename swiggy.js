// server/index.js
const express = require('express');
const http = require('http');
const mongoose = require('mongoose');
const bodyParser = require('body-parser');
const cors = require('cors');
const { Server } = require('socket.io');

const User = require('./models/User');
const MenuItem = require('./models/MenuItem');
const Restaurant = require('./models/Restaurant');
const Order = require('./models/Order');
const DeliveryLocation = require('./models/DeliveryLocation');

const MONGO = process.env.MONGO || 'mongodb://localhost:27017/swiggy_proto';
mongoose.connect(MONGO, { useNewUrlParser: true, useUnifiedTopology: true }).then(()=>console.log('mongo ok'));

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' }});

app.use(cors());
app.use(bodyParser.json());

/* ---------- REST API ---------- */

// create user (customer/merchant/delivery)
app.post('/api/users', async (req, res) => {
  const u = new User(req.body);
  await u.save();
  res.json(u);
});

// list restaurants (search)
app.get('/api/restaurants', async (req, res) => {
  const q = req.query.q || '';
  const list = await Restaurant.find({ name: { $regex: q, $options: 'i' } }).populate('menu');
  res.json(list);
});

// get restaurant
app.get('/api/restaurants/:id', async (req, res) => {
  const r = await Restaurant.findById(req.params.id).populate('menu');
  if (!r) return res.status(404).json({error: 'not found'});
  res.json(r);
});

// place order
app.post('/api/orders', async (req, res) => {
  // body: { customerId, restaurantId, items: [{ menuItemId, qty }] }
  const { customerId, restaurantId, items } = req.body;
  const customer = await User.findById(customerId);
  if (!customer) return res.status(400).json({error: 'invalid customer'});
  const rest = await Restaurant.findById(restaurantId);
  if (!rest) return res.status(400).json({error: 'invalid restaurant'});

  let total = 0;
  const orderItems = [];
  for (const it of items) {
    const m = await MenuItem.findById(it.menuItemId);
    if (!m) return res.status(400).json({error: 'invalid menu item'});
    orderItems.push({ menuItem: m._id, qty: it.qty || 1, priceAtOrder: m.price });
    total += m.price * (it.qty || 1);
  }

  const order = new Order({ customer: customer._id, restaurant: rest._id, items: orderItems, total, status: 'placed' });
  await order.save();

  // notify merchants and delivery fleet
  io.emit('order_placed', order);
  res.json(order);
});

// merchant accepts an order (simple)
app.post('/api/orders/:id/accept', async (req, res) => {
  const order = await Order.findByIdAndUpdate(req.params.id, { status: 'accepted' }, { new: true });
  if (!order) return res.status(404).json({error: 'not found'});
  io.emit('order_updated', order);
  res.json(order);
});

// mark prepared -> ready for delivery
app.post('/api/orders/:id/ready', async (req, res) => {
  // find best available delivery partner (naive: first free partner)
  const order = await Order.findByIdAndUpdate(req.params.id, { status: 'prepared' }, { new: true });
  io.emit('order_updated', order);
  res.json(order);
});

// assign delivery partner
app.post('/api/orders/:id/assign', async (req, res) => {
  const { partnerId } = req.body;
  const order = await Order.findByIdAndUpdate(req.params.id, { deliveryPartner: partnerId, status: 'out_for_delivery' }, { new: true });
  if (!order) return res.status(404).json({error: 'not found'});
  io.to(`user-${order.customer}`).emit('order_assigned', order); // optional targeted emit
  io.emit('order_updated', order);
  res.json(order);
});

// update order status
app.post('/api/orders/:id/status', async (req, res) => {
  const { status } = req.body;
  const order = await Order.findByIdAndUpdate(req.params.id, { status }, { new: true }).populate('items.menuItem');
  if (!order) return res.status(404).json({error: 'not found'});
  io.emit('order_updated', order);
  res.json(order);
});

// list user orders
app.get('/api/users/:id/orders', async (req, res) => {
  const orders = await Order.find({ customer: req.params.id }).populate('restaurant').populate('items.menuItem').populate('deliveryPartner');
  res.json(orders);
});

// list unassigned orders (merchant/delivery fleet view)
app.get('/api/orders/unassigned', async (req, res) => {
  const list = await Order.find({ status: 'prepared', deliveryPartner: null }).populate('restaurant').populate('items.menuItem');
  res.json(list);
});

/* ---------- Socket.IO realtime ---------- */

io.on('connection', socket => {
  console.log('socket connected', socket.id);

  // join a room (client can join `user-<id>` to receive targeted events)
  socket.on('join', (room) => {
    socket.join(room);
  });

  // delivery partner location updates
  socket.on('delivery_location', async (payload) => {
    // payload: { partnerId, lat, lng }
    const { partnerId, lat, lng } = payload;
    await DeliveryLocation.findOneAndUpdate(
      { partner: partnerId },
      { lat, lng, updatedAt: new Date() },
      { upsert: true, new: true }
    );
    io.emit('delivery_location_updated', { partnerId, lat, lng });
  });

  socket.on('disconnect', () => {
    console.log('socket disconnected', socket.id);
  });
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`Server running on ${PORT}`));
