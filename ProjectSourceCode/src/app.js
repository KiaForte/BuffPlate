const express    = require('express');
const session    = require('express-session');
const bcrypt     = require('bcryptjs');
const path       = require('path');
const { engine } = require('express-handlebars');

const db         = require('./db');
const validateRegistration = require('./validateRegistration');
const { fetchHallMenu } = require('./api/menu');
const hallsConfig = require('./config/menus');
const { generateMeal } = require('./generate/generate');
const { calculateNutrition, getMealTargets } = require('./generate/nutrition');

const MEAL_TIMES = ['breakfast', 'lunch', 'dinner'];
const GENDERS = ['', 'male', 'female', 'nonbinary', 'self_describe'];

function readMealProfile(body) {
  const { height_in, weight_lbs, age, calorie_equation } = body;
  if (![height_in, weight_lbs, age].every(value => typeof value === 'string')) {
    return null;
  }

  const height = Number(height_in);
  const weight = Number(weight_lbs);
  const years = Number(age);
  if (!Number.isFinite(height) || height < 20 || height > 100 ||
      !Number.isFinite(weight) || weight < 20 || weight > 1100 ||
      !Number.isInteger(years) || years < 18 || years > 120 ||
      !['male', 'female'].includes(calorie_equation)) {
    return null;
  }
  return [height, weight, years, calorie_equation];
}

const app  = express();

// ── View engine ───────────────────────────────────────────────────────────────

app.engine('hbs', engine({
  extname: '.hbs',
  defaultLayout: 'main',
  layoutsDir: path.join(__dirname, 'views/layouts'),
  helpers: {
    roundVal: n => (n != null ? Math.round(n) : '—'),
    json: v => JSON.stringify(v),
    any: (...args) => args.slice(0, -1).some(a => Array.isArray(a) ? a.length > 0 : Boolean(a)),
  },
}));
app.set('view engine', 'hbs');
app.set('views', path.join(__dirname, 'views'));

// ── Middleware ────────────────────────────────────────────────────────────────

app.use(express.urlencoded({ extended: false }));
app.use(session({
  secret: process.env.SESSION_SECRET ?? 'dev_secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000 },
}));

// Expose session user to every template
app.use((req, res, next) => {
  res.locals.user = req.session.user ?? null;
  next();
});

function requireLogin(req, res, next) {
  if (req.session.user) return next();
  res.redirect('/login');
}

// ── Routes ────────────────────────────────────────────────────────────────────

app.get('/', (req, res) => {
  if (req.session.user) return res.redirect('/menu');
  res.redirect('/login');
});

// Auth
app.get('/login', (req, res) => res.render('login', { title: 'Sign in' }));

app.post('/login', async (req, res) => {
  const { username, password } = req.body;
  try {
    const { rows } = await db.query('SELECT * FROM users WHERE username = $1', [username]);
    const user = rows[0];
    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.render('login', { title: 'Sign in', error: 'Invalid username or password.' });
    }
    req.session.user = { id: user.id, username: user.username };
    res.redirect('/menu');
  } catch (err) {
    console.error(err);
    res.render('login', { title: 'Sign in', error: 'Something went wrong. Try again.' });
  }
});

app.get('/register', (req, res) => res.render('register', { title: 'Create account' }));

app.post('/register', async (req, res) => {
  const { username, email, password, gender = '' } = req.body;
  const hasProfile = ['height_in', 'weight_lbs', 'age', 'calorie_equation']
    .some(field => req.body[field] !== undefined && req.body[field] !== '');
  const profile = hasProfile ? readMealProfile(req.body) : [null, null, null, null];

  if (!validateRegistration(req.body) || !profile || !GENDERS.includes(gender)) {
    return res.status(400).render('register', {
      title: 'Create account',
      error: 'Invalid input.',
    });
  }

  try {
    const hash = await bcrypt.hash(password, 10);
    await db.query(
      'INSERT INTO users (username, email, password, height_in, weight_lbs, age, calorie_equation, gender) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [username, email, hash, ...profile, gender || null]
    );
    res.redirect('/login');
  } catch (err) {
    const duplicate = err.code === '23505';
    res.render('register', {
      title: 'Create account',
      error: duplicate ? 'Username or email already taken.' : 'Registration failed. Try again.',
    });
  }
});

app.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

app.get('/dev-login', (req, res) => {
  req.session.user = { id: 0, username: 'dev' };
  res.redirect('/menu');
});

// Menu (login required)
app.get('/menu', requireLogin, async (req, res) => {
  const hallId   = req.query.hall ?? 'c5';
  const hallCfg  = hallsConfig.find(h => h.id === hallId && h.live);
  const activeId = hallCfg ? hallId : 'c5';

  const halls = hallsConfig.map(h => ({
    id: h.id, displayName: h.displayName, live: h.live, active: h.id === activeId,
  }));

  const dateStr = req.query.date;
  const today   = dateStr ? new Date(dateStr) : new Date();
  if (isNaN(today.getTime())) {
    return res.render('menu', { title: 'Menu', halls, error: 'Invalid date.' });
  }

  const ALLERGENS   = new Set(['Peanuts', 'Tree Nuts', 'Shellfish', 'Fish', 'Dairy', 'Eggs', 'Soy', 'Wheat', 'Sesame', 'Pork']);
  const PREFERENCES = new Set(['Vegan', 'Vegetarian', 'Smart Pick', 'Gluten Free']);

  try {
    const items = await fetchHallMenu(activeId, today);

    const activeCfg   = hallsConfig.find(h => h.id === activeId);
    const stationMeta = new Map(activeCfg.stations.map(s => [s.label, s]));

    // Group by station → section
    const stationMap = new Map();
    for (const item of items) {
      if (!stationMap.has(item.station)) stationMap.set(item.station, new Map());
      const key = item.section ?? '';
      const sec = stationMap.get(item.station);
      if (!sec.has(key)) sec.set(key, []);
      sec.get(key).push(item);
    }
    const stations = [...stationMap.entries()].map(([station, secMap]) => {
      const sections  = [...secMap.entries()].map(([section, items]) => ({ section: section || null, items }));
      const itemCount = sections.reduce((n, s) => n + s.items.length, 0);
      return { station, mealTimes: stationMeta.get(station)?.mealTimes ?? ['lunch', 'dinner'], sections, itemCount };
    });

    const allTags      = [...new Set(items.flatMap(i => i.tags))];
    const inclusionTags = allTags.filter(t => PREFERENCES.has(t)).sort();
    const exclusionTags = allTags.filter(t => ALLERGENS.has(t)).sort();
    const dateLabel     = today.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
    const mealLink = '/generate-meal?' + new URLSearchParams({
      hall: activeId,
      ...(dateStr ? { date: dateStr } : {}),
    });
    res.render('menu', {
      title: 'Menu', date: dateLabel, halls, stations, inclusionTags, exclusionTags,
      noItems: stations.length === 0, mealLink,
    });
  } catch (err) {
    console.error('[menu route]', err.message);
    res.render('menu', { title: 'Menu', halls, error: 'Could not load today\'s menu. Try again in a few minutes.' });
  }
});

async function showMealGenerator(req, res) {
  const { hall = 'c5', date = '' } = req.query;
  const requestDate = date ? new Date(date) : new Date();
  if (typeof date !== 'string' || Number.isNaN(requestDate.getTime()) ||
      !hallsConfig.some(config => config.id === hall && config.live)) {
    return res.status(400).send('Choose a valid dining hall and date from the menu.');
  }

  const query = new URLSearchParams({ hall, ...(date ? { date } : {}) });
  const page = {
    title: 'Generate a meal',
    menuLink: '/menu?' + query,
    generateLink: '/generate-meal?' + query,
    selectedLunch: true,
  };

  try {
    const userId = req.session.user.id;
    const { rows: [saved] } = await db.query(
      'SELECT height_in, weight_lbs, age, calorie_equation FROM users WHERE id = $1',
      [userId]
    );
    if (!saved) {
      return res.status(403).render('generate-meal', {
        ...page, error: 'Sign in with a registered account to generate a meal.',
      });
    }
    page.canGenerate = true;
    page.profile = saved;
    page.maleEquation = saved.calorie_equation === 'male';
    page.femaleEquation = saved.calorie_equation === 'female';

    if (req.method === 'POST') {
      const { meal, height_in, weight_lbs, age, calorie_equation } = req.body;
      const profile = readMealProfile(req.body);
      page.profile = { height_in, weight_lbs, age };
      page.maleEquation = calorie_equation === 'male';
      page.femaleEquation = calorie_equation === 'female';
      page.selectedBreakfast = meal === 'breakfast';
      page.selectedLunch = meal === 'lunch';
      page.selectedDinner = meal === 'dinner';

      if (!profile || !MEAL_TIMES.includes(meal)) {
        return res.status(400).render('generate-meal', {
          ...page, error: 'Enter valid profile details and choose a meal.',
        });
      }

      let targets;
      try {
        targets = getMealTargets(calculateNutrition({
          height_in: profile[0],
          weight_lbs: profile[1],
          age: profile[2],
          calorie_equation: profile[3],
        }), meal);
      } catch (error) {
        return res.status(400).render('generate-meal', {
          ...page, error: error.message,
        });
      }

      await db.query(
        'UPDATE users SET height_in = $1, weight_lbs = $2, age = $3, calorie_equation = $4 WHERE id = $5',
        [...profile, userId]
      );
      const items = await fetchHallMenu(hall, requestDate);
      page.recommendation = generateMeal(items, { meal, targets });
      if (!page.recommendation) page.error = 'No suitable meal was found for that dining hall and meal time.';
    }
    return res.render('generate-meal', page);
  } catch (error) {
    console.error('[generate-meal]', error);
    return res.status(500).render('generate-meal', {
      ...page, error: 'Could not generate a meal. Try again in a few minutes.',
    });
  }
}

app.get('/generate-meal', requireLogin, showMealGenerator);
app.post('/generate-meal', requireLogin, showMealGenerator);

app.get('/welcome', (req, res) => {
  res.json({ status: 'success', message: 'Welcome!' });
});

module.exports = app;
