// routes/customerFavourites.js
// A logged-in customer's saved restaurants and meals.
// Every query is scoped to req.customerId.

const express = require("express");
const router = express.Router();
const db = require("../db");
const requireCustomerAuth = require("../middleware/requireCustomerAuth");
const { withinHours } = require("../services/storeHours");

router.use(requireCustomerAuth);

const ID_PATTERN = /^\d+$/;

function cleanZoneId(value) {
  return typeof value === "string" && ID_PATTERN.test(value)
    ? parseInt(value, 10)
    : null;
}

async function hoursFor(vendorIds) {
  if (vendorIds.length === 0) return {};
  const result = await db.query(
    `SELECT vendor_id, day_of_week, is_open, open_time, close_time
     FROM vendor_opening_hours WHERE vendor_id = ANY($1)`,
    [vendorIds],
  );
  const byVendor = {};
  result.rows.forEach((r) => {
    (byVendor[r.vendor_id] = byVendor[r.vendor_id] || []).push(r);
  });
  return byVendor;
}

// GET /api/customer/favourites/ids  - just the ids (for the heart buttons)
router.get("/ids", async (req, res) => {
  try {
    const [v, i] = await Promise.all([
      db.query(
        "SELECT vendor_id FROM customer_favourite_vendors WHERE customer_id = $1",
        [req.customerId],
      ),
      db.query(
        "SELECT menu_item_id FROM customer_favourite_items WHERE customer_id = $1",
        [req.customerId],
      ),
    ]);
    res.json({
      vendor_ids: v.rows.map((r) => Number(r.vendor_id)),
      item_ids: i.rows.map((r) => Number(r.menu_item_id)),
    });
  } catch (err) {
    console.error(err);
    res
      .status(500)
      .json({ error: "Something went wrong loading your favourites" });
  }
});

// GET /api/customer/favourites?zone_id=2  - the saved restaurants and meals
router.get("/", async (req, res) => {
  const zoneId = cleanZoneId(req.query.zone_id);
  try {
    const vendorsResult = await db.query(
      `SELECT v.id, v.name, v.address, v.phone, v.cuisine, v.cover_image_url,
              v.delivery_time_estimate,
              COALESCE(vzf.delivery_fee, v.delivery_fee) AS delivery_fee,
              v.deal_text, v.rating, v.is_open, v.description, v.min_order_amount
       FROM customer_favourite_vendors f
       JOIN vendors v ON v.id = f.vendor_id AND v.is_active = true
       LEFT JOIN vendor_zone_fees vzf ON vzf.vendor_id = v.id AND vzf.zone_id = $2
       WHERE f.customer_id = $1
       ORDER BY f.created_at DESC`,
      [req.customerId, zoneId],
    );
    const itemsResult = await db.query(
      `SELECT mi.id, mi.name, mi.description, mi.price, mi.photo_url, mi.category,
              mi.is_available, v.id AS vendor_id, v.name AS vendor_name, v.is_open
       FROM customer_favourite_items f
       JOIN menu_items mi ON mi.id = f.menu_item_id
       JOIN vendors v ON v.id = mi.vendor_id AND v.is_active = true
       WHERE f.customer_id = $1
       ORDER BY f.created_at DESC`,
      [req.customerId],
    );

    const ids = [
      ...new Set([
        ...vendorsResult.rows.map((v) => v.id),
        ...itemsResult.rows.map((i) => i.vendor_id),
      ]),
    ];
    const hours = await hoursFor(ids);

    res.json({
      vendors: vendorsResult.rows.map((v) => ({
        ...v,
        is_open_now: v.is_open && withinHours(hours[v.id]),
      })),
      items: itemsResult.rows.map(({ is_open, ...item }) => ({
        ...item,
        is_open_now: is_open && withinHours(hours[item.vendor_id]),
      })),
    });
  } catch (err) {
    console.error(err);
    res
      .status(500)
      .json({ error: "Something went wrong loading your favourites" });
  }
});

// PUT /api/customer/favourites/vendors/:id
router.put("/vendors/:id", async (req, res) => {
  if (!ID_PATTERN.test(req.params.id))
    return res.status(400).json({ error: "Invalid restaurant" });
  const id = parseInt(req.params.id, 10);
  try {
    const exists = await db.query(
      "SELECT 1 FROM vendors WHERE id = $1 AND is_active = true",
      [id],
    );
    if (exists.rows.length === 0)
      return res.status(404).json({ error: "Restaurant not found" });
    await db.query(
      `INSERT INTO customer_favourite_vendors (customer_id, vendor_id)
       VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [req.customerId, id],
    );
    res.json({ saved: true });
  } catch (err) {
    console.error(err);
    res
      .status(500)
      .json({ error: "Something went wrong saving this restaurant" });
  }
});

// DELETE /api/customer/favourites/vendors/:id
router.delete("/vendors/:id", async (req, res) => {
  if (!ID_PATTERN.test(req.params.id))
    return res.status(400).json({ error: "Invalid restaurant" });
  try {
    await db.query(
      "DELETE FROM customer_favourite_vendors WHERE customer_id = $1 AND vendor_id = $2",
      [req.customerId, parseInt(req.params.id, 10)],
    );
    res.json({ saved: false });
  } catch (err) {
    console.error(err);
    res
      .status(500)
      .json({ error: "Something went wrong removing this restaurant" });
  }
});

// PUT /api/customer/favourites/items/:id
router.put("/items/:id", async (req, res) => {
  if (!ID_PATTERN.test(req.params.id))
    return res.status(400).json({ error: "Invalid meal" });
  const id = parseInt(req.params.id, 10);
  try {
    const exists = await db.query(
      `SELECT 1 FROM menu_items mi JOIN vendors v ON v.id = mi.vendor_id
       WHERE mi.id = $1 AND v.is_active = true`,
      [id],
    );
    if (exists.rows.length === 0)
      return res.status(404).json({ error: "Meal not found" });
    await db.query(
      `INSERT INTO customer_favourite_items (customer_id, menu_item_id)
       VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [req.customerId, id],
    );
    res.json({ saved: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Something went wrong saving this meal" });
  }
});

// DELETE /api/customer/favourites/items/:id
router.delete("/items/:id", async (req, res) => {
  if (!ID_PATTERN.test(req.params.id))
    return res.status(400).json({ error: "Invalid meal" });
  try {
    await db.query(
      "DELETE FROM customer_favourite_items WHERE customer_id = $1 AND menu_item_id = $2",
      [req.customerId, parseInt(req.params.id, 10)],
    );
    res.json({ saved: false });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Something went wrong removing this meal" });
  }
});

module.exports = router;
