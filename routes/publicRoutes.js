// routes/publicRoutes.js
// These routes are for CUSTOMERS - no login required.
// They only ever return safe, public information (never password_hash, etc.)

const express = require("express");
const router = express.Router();
const db = require("../db");
const { withinHours } = require("../services/storeHours");

const ID_PATTERN = /^\d+$/;

// Only a whole-number zone id is accepted; anything else is ignored.
function cleanZoneId(value) {
  return typeof value === "string" && ID_PATTERN.test(value)
    ? parseInt(value, 10)
    : null;
}

const VENDOR_SELECT = `
  SELECT v.id, v.name, v.address, v.phone, v.cuisine, v.cover_image_url,
         v.delivery_time_estimate,
         COALESCE(vzf.delivery_fee, v.delivery_fee) AS delivery_fee,
         v.deal_text, v.rating, v.is_open, v.description, v.min_order_amount
  FROM vendors v
  LEFT JOIN vendor_zone_fees vzf
    ON vzf.vendor_id = v.id AND vzf.zone_id = $1`;

// Opening-hours rows for the given vendors, grouped by vendor id.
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

// GET /api/public/zones
router.get("/zones", async (req, res) => {
  try {
    const result = await db.query("SELECT id, name FROM zones ORDER BY name");
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Something went wrong fetching zones" });
  }
});

// GET /api/public/vendors?zone_id=2
// Lists all active vendors. delivery_fee reflects the fee for that zone,
// falling back to the vendor's flat fee. is_open is the vendor's own switch;
// is_open_now also takes their opening hours into account.
router.get("/vendors", async (req, res) => {
  const zoneId = cleanZoneId(req.query.zone_id);

  try {
    const result = await db.query(
      `${VENDOR_SELECT} WHERE v.is_active = true ORDER BY v.name`,
      [zoneId],
    );
    const hours = await hoursFor(result.rows.map((v) => v.id));

    res.json(
      result.rows.map((v) => ({
        ...v,
        is_open_now: v.is_open && withinHours(hours[v.id]),
      })),
    );
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Something went wrong fetching vendors" });
  }
});

// GET /api/public/vendors/:id?zone_id=2  - one store
router.get("/vendors/:id", async (req, res) => {
  if (!ID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ error: "Invalid store" });
  }
  const zoneId = cleanZoneId(req.query.zone_id);

  try {
    const result = await db.query(
      `${VENDOR_SELECT} WHERE v.id = $2 AND v.is_active = true`,
      [zoneId, parseInt(req.params.id, 10)],
    );
    const vendor = result.rows[0];
    if (!vendor) return res.status(404).json({ error: "Store not found" });

    const hours = await hoursFor([vendor.id]);
    res.json({
      ...vendor,
      is_open_now: vendor.is_open && withinHours(hours[vendor.id]),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Something went wrong fetching this store" });
  }
});

// GET /api/public/vendors/:id/menu
// One vendor's available menu items. A suspended or unknown store has no menu.
router.get("/vendors/:id/menu", async (req, res) => {
  if (!ID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ error: "Invalid store" });
  }

  try {
    const result = await db.query(
      `SELECT mi.id, mi.name, mi.description, mi.price, mi.photo_url,
              mi.category, mi.tag, mi.prep_time_minutes
       FROM menu_items mi
       JOIN vendors v ON v.id = mi.vendor_id
       WHERE mi.vendor_id = $1 AND v.is_active = true AND mi.is_available = true
       ORDER BY mi.category, mi.name`,
      [parseInt(req.params.id, 10)],
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Something went wrong fetching the menu" });
  }
});

// GET /api/public/search?q=rice
// Dishes (name, description or category) from active stores, up to 30.
router.get("/search", async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (q.length < 2 || q.length > 60) {
    return res.json([]);
  }
  // Treat %, _ and \ as plain characters, not search wildcards.
  const pattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;

  try {
    const result = await db.query(
      `SELECT mi.id, mi.name, mi.description, mi.price, mi.photo_url,
              mi.category, v.id AS vendor_id, v.name AS vendor_name, v.is_open
       FROM menu_items mi
       JOIN vendors v ON v.id = mi.vendor_id
       WHERE v.is_active = true AND mi.is_available = true
         AND (mi.name ILIKE $1 OR mi.description ILIKE $1 OR mi.category ILIKE $1)
       ORDER BY mi.name
       LIMIT 30`,
      [pattern],
    );
    const hours = await hoursFor([
      ...new Set(result.rows.map((r) => r.vendor_id)),
    ]);

    res.json(
      result.rows.map(({ is_open, ...dish }) => ({
        ...dish,
        is_open_now: is_open && withinHours(hours[dish.vendor_id]),
      })),
    );
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Something went wrong searching" });
  }
});

module.exports = router;
