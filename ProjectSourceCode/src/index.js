require('dotenv').config();
const db = require('./db');
const app = require('./app');
const port = process.env.PORT ?? 3000;

async function start() {
  await db.query(`
    ALTER TABLE public.users
      ADD COLUMN IF NOT EXISTS id SERIAL UNIQUE,
      ADD COLUMN IF NOT EXISTS email VARCHAR(100),
      ADD COLUMN IF NOT EXISTS height_in NUMERIC(5,1),
      ADD COLUMN IF NOT EXISTS weight_lbs NUMERIC(6,1),
      ADD COLUMN IF NOT EXISTS age SMALLINT,
      ADD COLUMN IF NOT EXISTS calorie_equation VARCHAR(6),
      ADD COLUMN IF NOT EXISTS gender VARCHAR(30)
  `);
  app.listen(port, () => console.log(`BuffPlate running on http://localhost:${port}`));
}

start().catch(async error => {
  console.error('[startup] Database migration failed:', error);
  try {
    await db.end();
  } catch (closeError) {
    console.error('[startup] Failed to close the database pool:', closeError);
  }
  process.exitCode = 1;
});
