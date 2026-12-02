// routes/customerProfile.js
// Lets a LOGGED-IN customer view/update their profile and see their orders.

const express = require("express");
const router = express.Router();
const db = require("../db");
const requireCustomerAuth = require("../middleware/requireCustomerAuth");

router.use(requireCustomerAuth); // every route below requires a valid customer login

const ID_PATTERN = /^\d+$/;

// GET /api/customer/profile
router.get("/profile", async (req, res) => {
  try {
    const result = await db.query(
      `SELECT c.id, c.name, c.email, c.phone, c.address, c.zone_id,
              z.name AS zone_name, c.created_at
       FROM customers c
       LEFT JOIN zones z ON z.id = c.zone_id
       WHERE c.id = $1`,
      [req.customerId],
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res
      .status(500)
      .json({ error: "Something went wrong fetching your profile" });
  }
});

// PATCH /api/customer/profile
router.patch("/profile", async (req, res) => {
  const { name, phone, address, zone_id } = req.body;

  try {
    const result = await db.query(
      `UPDATE customers SET
         name = COALESCE($1, name),
         phone = COALESCE($2, phone),
         address = COALESCE($3, address),
         zone_id = COALESCE($4, zone_id)
       WHERE id = $5
       RETURNING id, name, email, phone, address, zone_id, created_at`,
      [name, phone, address, zone_id, req.customerId],
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res
      .status(500)
      .json({ error: "Something went wrong updating your profile" });
  }
});

const ITEMS_SQL = `
  COALESCE((
    SELECT json_agg(
      json_build_object(
        'menu_item_id', oi.menu_item_id,
        'name', mi.name,
        'quantity', oi.quantity,
        'price', oi.price_at_purchase
      ) ORDER BY oi.id)
    FROM order_items oi
    LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
    WHERE oi.order_id = o.id
  ), '[]'::json) AS items`;

// GET /api/customer/orders
// The logged-in customer's own orders, newest first (latest 100).
router.get("/orders", async (req, res) => {
  try {
    const result = await db.query(
      `SELECT o.id, o.status, o.payment_status, o.total_amount, o.delivery_fee,
              o.created_at, o.vendor_id, v.name AS vendor_name,
              ${ITEMS_SQL}
       FROM orders o
       LEFT JOIN vendors v ON v.id = o.vendor_id
       WHERE o.customer_id = $1
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT 100`,
      [req.customerId],
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res
      .status(500)
      .json({ error: "Something went wrong fetching your orders" });
  }
});

// GET /api/customer/orders/:id
// One of this customer's orders in full, with its status timeline.
router.get("/orders/:id", async (req, res) => {
  if (!ID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ error: "Invalid order" });
  }
  const id = parseInt(req.params.id, 10);

  try {
    const orderResult = await db.query(
      `SELECT o.id, o.status, o.payment_status, o.total_amount, o.delivery_fee,
              o.created_at, o.vendor_id, o.customer_name, o.customer_phone,
              o.delivery_address, o.notes, v.name AS vendor_name,
              v.delivery_time_estimate,
              ${ITEMS_SQL}
       FROM orders o
       LEFT JOIN vendors v ON v.id = o.vendor_id
       WHERE o.id = $1 AND o.customer_id = $2`,
      [id, req.customerId],
    );
    if (orderResult.rows.length === 0) {
      return res.status(404).json({ error: "Order not found" });
    }

    const historyResult = await db.query(
      `SELECT status, created_at
       FROM order_status_history
       WHERE order_id = $1
       ORDER BY created_at, id`,
      [id],
    );

    res.json({ ...orderResult.rows[0], history: historyResult.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Something went wrong fetching this order" });
  }
});

// PATCH /api/customer/orders/:id/received
// The customer confirms the food arrived. Only an order that is "on the way"
// (picked_up) can be marked delivered. Vendors cannot do this.
router.patch("/orders/:id/received", async (req, res) => {
  if (!ID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ error: "Invalid order" });
  }
  const id = parseInt(req.params.id, 10);

  const client = await db.getClient();
  try {
    await client.query("BEGIN");
    const current = await client.query(
      "SELECT status FROM orders WHERE id = $1 AND customer_id = $2 FOR UPDATE",
      [id, req.customerId],
    );
    if (current.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Order not found" });
    }
    if (current.rows[0].status === "delivered") {
      await client.query("ROLLBACK");
      return res.json({ id, status: "delivered" });
    }
    if (current.rows[0].status !== "picked_up") {
      await client.query("ROLLBACK");
      return res
        .status(409)
        .json({
          error: "You can confirm delivery once the order is on its way",
        });
    }
    await client.query(
      "UPDATE orders SET status = 'delivered', updated_at = NOW() WHERE id = $1",
      [id],
    );
    await client.query(
      `INSERT INTO order_status_history (order_id, status, changed_by_type, changed_by_id)
       VALUES ($1, 'delivered', 'customer', $2)`,
      [id, req.customerId],
    );
    await client.query("COMMIT");
    res.json({ id, status: "delivered" });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Something went wrong confirming delivery" });
  } finally {
    client.release();
  }
});

module.exports = router;
