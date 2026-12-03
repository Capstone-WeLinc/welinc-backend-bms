import { assertSeedAllowed } from './seed-guard.mjs';
assertSeedAllowed();
import { readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
const { people } = JSON.parse(
  await readFile(
    new URL("../prisma/seeds/people.json", import.meta.url),
    "utf8",
  ),
);
const drivers = people.filter((p) => p.group === "driver");
const helpers = people.filter((p) => p.group === "helper");
const weekdays = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];
const weeklyPatterns = [
  ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"],
  ["TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"],
  ["MONDAY", "TUESDAY", "THURSDAY", "SATURDAY", "SUNDAY"],
  ["MONDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SUNDAY"],
  ["TUESDAY", "WEDNESDAY", "FRIDAY", "SATURDAY", "SUNDAY"],
];
// The crew size follows the suite manifest; only an empty crew is an error.
if (!drivers.length || !helpers.length)
  throw new Error("Crew manifest must contain at least one driver and one helper");
// The same LTO style number VRMS works out from the person's fixed id (VRMS spec 0032, AC-10:
// welinc-backend-vrms/prisma/seeds/drivers.seed.ts), so both systems agree on every reseed.
function licenceFor(personId) {
  const h = createHash("sha256").update(`welinc-driver:${personId}`).digest();
  const letters = "ABCDEFGHJKLMNPRSTUVWZ";
  const digits = (from, count) =>
    Array.from({ length: count }, (_, i) => h[from + i] % 10).join("");
  return `${letters[h[0] % letters.length]}${digits(1, 2)}-${digits(3, 2)}-${digits(5, 6)}`;
}
async function seedAvailability(db, crewType, crewId, index) {
  const availableDays = new Set(weeklyPatterns[index % weeklyPatterns.length]);
  const values = weekdays.flatMap((weekday) => [
    randomUUID(),
    crewType,
    crewId,
    weekday,
    availableDays.has(weekday),
  ]);
  const rows = weekdays.map((_, dayIndex) => {
    const offset = dayIndex * 5;
    return `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, now())`;
  });
  await db.query(
    `INSERT INTO crew_weekly_availability (id, crew_type, crew_id, weekday, is_available, updated_at)
     VALUES ${rows.join(", ")}
     ON CONFLICT (crew_type, crew_id, weekday) DO NOTHING`,
    values,
  );
}
const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  await db.query("BEGIN");
  // Spec bms/0012: a crew row is only the BMS details of an account; name, email and contact
  // number stay in Auth. Each row is found by its account, so a rerun changes nothing it set before.
  // Spec bms/0029: the licence matches the one VRMS shows on its tickets. A licence someone
  // typed in is kept; only an empty one or an old DEMO- placeholder is filled in.
  for (const [index, p] of drivers.entries()) {
    await db.query(
      `INSERT INTO drivers(id,user_id,license_number,updated_at) VALUES($1,$2,$3,now())
       ON CONFLICT(user_id) DO UPDATE SET license_number=EXCLUDED.license_number, updated_at=now()
       WHERE drivers.license_number IS NULL OR drivers.license_number LIKE 'DEMO-%'`,
      [randomUUID(), p.id, licenceFor(p.id)],
    );
    const { rows } = await db.query("SELECT id FROM drivers WHERE user_id = $1", [p.id]);
    if (!rows[0]) throw new Error(`Missing driver record for seed account ${p.id}`);
    await seedAvailability(db, "DRIVER", rows[0].id, index);
  }
  for (const [index, p] of helpers.entries()) {
    await db.query(
      `INSERT INTO helpers(id,user_id,updated_at) VALUES($1,$2,now()) ON CONFLICT(user_id) DO NOTHING`,
      [randomUUID(), p.id],
    );
    const { rows } = await db.query("SELECT id FROM helpers WHERE user_id = $1", [p.id]);
    if (!rows[0]) throw new Error(`Missing helper record for seed account ${p.id}`);
    await seedAvailability(db, "HELPER", rows[0].id, index + 2);
  }
  await db.query("COMMIT");
  console.log(
    `Crew seed complete (${drivers.length} drivers, ${helpers.length} helpers); demo availability initialized where unset, existing profiles and schedules preserved.`,
  );
} catch {
  await db.query("ROLLBACK");
  throw new Error("Crew seed failed");
} finally {
  await db.end();
}
