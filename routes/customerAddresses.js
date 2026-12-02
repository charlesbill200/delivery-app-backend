// routes/customerAddresses.js
// A logged-in customer's saved delivery addresses (up to 10).
// Every query is scoped to req.customerId.

const express = require("express");
const router = express.Router();
const db = require("../db");
const requireCustomerAuth = require("../middleware/requireCustomerAuth");

router.use(requireCustomerAuth);

const MAX_ADDRESSES = 10;
const ID_PATTERN = /^\d+$/;
const PHONE_PATTERN = /^(?:\+?234|0)[789][01]\d{8}$/;

const SELECT = `
  SELECT a.id, a.label, a.recipient_name, a.phone, a.address_line,
         a.zone_id, z.name AS zone_name, a.instructions, a.is_default
  FROM customer_addresses a
  LEFT JOIN zones z ON z.id = a.zone_id`;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

// Checks the fields and returns clean values. Throws a 400 if something is wrong.
async function readFields(body) {
  const b = body || {};
  const text = (v) => (typeof v === "string" ? v.trim() : "");
  const label = text(b.label);
  const recipient = text(b.recipient_name);
  const phone = text(b.phone).replace(/[\s-]/g, "");
  const line = text(b.address_line);
  const instructions = text(b.instructions);

  if (!label || label.length > 30)
    throw fail(400, "Choose a label (up to 30 characters)");
  if (!recipient || recipient.length > 120)
    throw fail(400, "Enter the name of the person receiving the order");
  if (!PHONE_PATTERN.test(phone))
    throw fail(400, "Enter a valid Nigerian phone number, like 08012345678");
  if (line.length < 5 || line.length > 300)
    throw fail(400, "Enter the street address (5 to 300 characters)");
  if (instructions.length > 200)
    throw fail(400, "Delivery instructions can be up to 200 characters");
  if (!Number.isInteger(b.zone_id) || b.zone_id < 1)
    throw fail(400, "Choose your delivery area");

  const zone = await db.query("SELECT 1 FROM zones WHERE id = $1", [b.zone_id]);
  if (zone.rows.length === 0)
    throw fail(400, "That delivery area doesn't exist");

  return {
    label,
    recipient,
    phone,
    line,
    zoneId: b.zone_id,
    instructions: instructions || null,
    makeDefault: b.is_default === true,
  };
}

// Runs fn inside a transaction that locks this customer's row, so two quick
// requests can't break the "one default address" rule.
async function inTransaction(customerId, fn) {
  const client = await db.getClient();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM customers WHERE id = $1 FOR UPDATE", [
      customerId,
    ]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

function sendError(res, err, fallback) {
  if (err.statusCode)
    return res.status(err.statusCode).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: fallback });
}

async function findOne(id, customerId) {
  const result = await db.query(
    `${SELECT} WHERE a.id = $1 AND a.customer_id = $2`,
    [id, customerId],
  );
  return result.rows[0] || null;
}

// GET /api/customer/addresses
router.get("/", async (req, res) => {
  try {
    const result = await db.query(
      `${SELECT} WHERE a.customer_id = $1 ORDER BY a.is_default DESC, a.id`,
      [req.customerId],
    );
    res.json(result.rows);
  } catch (err) {
    sendError(res, err, "Something went wrong loading your addresses");
  }
});

// POST /api/customer/addresses
router.post("/", async (req, res) => {
  try {
    const f = await readFields(req.body);
    const newId = await inTransaction(req.customerId, async (client) => {
      const count = await client.query(
        "SELECT COUNT(*) FROM customer_addresses WHERE customer_id = $1",
        [req.customerId],
      );
      const existing = parseInt(count.rows[0].count, 10);
      if (existing >= MAX_ADDRESSES) {
        throw fail(409, `You can save up to ${MAX_ADDRESSES} addresses`);
      }
      const makeDefault = f.makeDefault || existing === 0;
      if (makeDefault) {
        await client.query(
          "UPDATE customer_addresses SET is_default = false WHERE customer_id = $1",
          [req.customerId],
        );
      }
      const inserted = await client.query(
        `INSERT INTO customer_addresses
           (customer_id, label, recipient_name, phone, address_line, zone_id, instructions, is_default)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [
          req.customerId,
          f.label,
          f.recipient,
          f.phone,
          f.line,
          f.zoneId,
          f.instructions,
          makeDefault,
        ],
      );
      return inserted.rows[0].id;
    });
    res.status(201).json(await findOne(newId, req.customerId));
  } catch (err) {
    sendError(res, err, "Something went wrong saving the address");
  }
});

// PATCH /api/customer/addresses/:id/default
router.patch("/:id/default", async (req, res) => {
  if (!ID_PATTERN.test(req.params.id))
    return res.status(400).json({ error: "Invalid address" });
  const id = parseInt(req.params.id, 10);
  try {
    await inTransaction(req.customerId, async (client) => {
      const owned = await client.query(
        "SELECT id FROM customer_addresses WHERE id = $1 AND customer_id = $2",
        [id, req.customerId],
      );
      if (owned.rows.length === 0) throw fail(404, "Address not found");
      await client.query(
        "UPDATE customer_addresses SET is_default = false WHERE customer_id = $1",
        [req.customerId],
      );
      await client.query(
        "UPDATE customer_addresses SET is_default = true WHERE id = $1",
        [id],
      );
    });
    res.json(await findOne(id, req.customerId));
  } catch (err) {
    sendError(res, err, "Something went wrong updating the address");
  }
});

// PATCH /api/customer/addresses/:id  (send all the fields)
router.patch("/:id", async (req, res) => {
  if (!ID_PATTERN.test(req.params.id))
    return res.status(400).json({ error: "Invalid address" });
  const id = parseInt(req.params.id, 10);
  try {
    const f = await readFields(req.body);
    await inTransaction(req.customerId, async (client) => {
      const owned = await client.query(
        "SELECT id FROM customer_addresses WHERE id = $1 AND customer_id = $2",
        [id, req.customerId],
      );
      if (owned.rows.length === 0) throw fail(404, "Address not found");
      if (f.makeDefault) {
        await client.query(
          "UPDATE customer_addresses SET is_default = false WHERE customer_id = $1",
          [req.customerId],
        );
      }
      await client.query(
        `UPDATE customer_addresses SET
           label = $1, recipient_name = $2, phone = $3, address_line = $4,
           zone_id = $5, instructions = $6, is_default = (is_default OR $7)
         WHERE id = $8 AND customer_id = $9`,
        [
          f.label,
          f.recipient,
          f.phone,
          f.line,
          f.zoneId,
          f.instructions,
          f.makeDefault,
          id,
          req.customerId,
        ],
      );
    });
    res.json(await findOne(id, req.customerId));
  } catch (err) {
    sendError(res, err, "Something went wrong updating the address");
  }
});

// DELETE /api/customer/addresses/:id
router.delete("/:id", async (req, res) => {
  if (!ID_PATTERN.test(req.params.id))
    return res.status(400).json({ error: "Invalid address" });
  const id = parseInt(req.params.id, 10);
  try {
    await inTransaction(req.customerId, async (client) => {
      const removed = await client.query(
        "DELETE FROM customer_addresses WHERE id = $1 AND customer_id = $2 RETURNING is_default",
        [id, req.customerId],
      );
      if (removed.rows.length === 0) throw fail(404, "Address not found");
      if (removed.rows[0].is_default) {
        // Give the default to the newest address that's left.
        await client.query(
          `UPDATE customer_addresses SET is_default = true
           WHERE id = (SELECT id FROM customer_addresses
                       WHERE customer_id = $1 ORDER BY id DESC LIMIT 1)`,
          [req.customerId],
        );
      }
    });
    res.json({ deleted: true });
  } catch (err) {
    sendError(res, err, "Something went wrong removing the address");
  }
});

module.exports = router;
