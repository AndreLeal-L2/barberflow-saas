// Sustained-load diagnostic. All hosts, database names and accounts are fixed to E2E.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const frontendRequire = createRequire(path.join(root, 'frontend/package.json'));
const { request } = frontendRequire('@playwright/test');
const seconds = Number(process.env.COMPASSO_BENCHMARK_SECONDS || 300);
assert.ok(
  Number.isInteger(seconds) && seconds >= 60 && seconds <= 900,
  'Benchmark duration must be between 60 and 900 seconds',
);
const baseURL = 'http://127.0.0.1:18080';
const compose = ['compose', '-f', path.join(root, 'docker-compose.e2e.yml')];
const binding = execFileSync('docker', [...compose, 'port', 'database', '5432'], {
  encoding: 'utf8',
}).trim();
assert.equal(binding, '127.0.0.1:5433', 'Only the dedicated loopback E2E database is allowed');
function sql(query) {
  return execFileSync(
    'docker',
    [
      ...compose,
      'exec',
      '-T',
      'database',
      'psql',
      '-X',
      '-tA',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'barberflow_e2e',
      '-d',
      'barberflow_e2e',
    ],
    { input: query, encoding: 'utf8' },
  ).trim();
}
assert.equal(sql('select current_database();'), 'barberflow_e2e');
assert.equal(
  sql('select count(*) from app_users;'),
  '0',
  'Start with an empty disposable E2E database',
);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const contexts = [];
const measurements = new Map();
const failures = [];

function record(route, duration) {
  if (!measurements.has(route)) measurements.set(route, []);
  measurements.get(route).push(duration);
}
function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (fraction) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
  return {
    requests: sorted.length,
    p50_ms: +percentile(0.5).toFixed(2),
    p95_ms: +percentile(0.95).toFixed(2),
    p99_ms: +percentile(0.99).toFixed(2),
    max_ms: +sorted.at(-1).toFixed(2),
  };
}

(async () => {
  const { registerViaApi, mutation } = await import(
    pathToFileURL(path.join(root, 'frontend/e2e/helpers.ts')).href
  );
  const tenants = [];
  const publicContext = await request.newContext({ baseURL });
  contexts.push(publicContext);
  async function mutate(context, url, method, data, status) {
    const response = await mutation(context, url, method, data);
    assert.equal(response.status(), status, `${method} ${url}: ${await response.text()}`);
    return response.json();
  }
  for (let index = 0; index < 3; index++) {
    const context = await request.newContext({ baseURL });
    contexts.push(context);
    const { owner, user } = await registerViaApi(context);
    assert.ok(owner.email.endsWith('@example.test'));
    const customerName = `Carga ${index}`;
    const shop = user.barbershop;
    assert.match(shop.id, /^[0-9a-f-]{36}$/i);
    const service = await mutate(
      context,
      '/api/dashboard/services',
      'POST',
      {
        name: `Servico ${index}`,
        description: '',
        durationMinutes: 30,
        priceAmount: 20,
      },
      201,
    );
    await mutate(
      context,
      '/api/dashboard/availability',
      'PUT',
      {
        days: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'].map(
          (dayOfWeek) => ({ dayOfWeek, startTime: '08:00', endTime: '18:00' }),
        ),
      },
      200,
    );
    await mutate(
      context,
      '/api/dashboard/barbershop/profile',
      'PUT',
      {
        publicDescription: 'Diagnostico local com dados sinteticos',
        publicAddress: 'Rua de Teste, Lisboa',
      },
      200,
    );
    await mutate(
      context,
      '/api/dashboard/barbershop/publication',
      'PATCH',
      { published: true },
      200,
    );
    const publicPath = `/api/public/barbershops/${encodeURIComponent(shop.slug)}`;
    const publicShopResponse = await publicContext.get(publicPath);
    assert.equal(publicShopResponse.status(), 200);
    const publicShop = await publicShopResponse.json();
    const day = new Date(`${publicShop.bookingStartDate}T12:00:00Z`);
    day.setUTCDate(day.getUTCDate() + 2);
    const date = day.toISOString().slice(0, 10);
    const slotsPath = `${publicPath}/available-slots?serviceId=${service.id}&date=${date}`;
    const slotsResponse = await publicContext.get(slotsPath);
    assert.equal(slotsResponse.status(), 200);
    const slots = await slotsResponse.json();
    assert.ok(slots.length > 0);
    await mutate(
      publicContext,
      `${publicPath}/bookings`,
      'POST',
      {
        serviceId: service.id,
        customerName,
        customerPhone: `+351 910 000 00${index}`,
        customerEmail: `load-${index}@example.test`,
        startAt: slots[0].startAt,
      },
      201,
    );
    sql(`insert into bookings (id, barbershop_id, barber_id, service_id, customer_name,
      customer_phone, start_at, end_at, service_name_snapshot, service_duration_snapshot,
      service_price_snapshot, price_currency, status, created_at, updated_at, version)
      select gen_random_uuid(), s.barbershop_id, b.id, s.id, '${customerName}', '+351 910 000 000',
        current_date - interval '625 days' + ((g.i-1)/8)*interval '1 day'
          + interval '9 hours' + ((g.i-1)%8)*interval '1 hour',
        current_date - interval '625 days' + ((g.i-1)/8)*interval '1 day'
          + interval '9 hours 30 minutes' + ((g.i-1)%8)*interval '1 hour',
        s.name, 30, 20, 'EUR', 'COMPLETED', now(), now(), 0
      from barbershop_services s join barbers b on b.barbershop_id=s.barbershop_id
      cross join generate_series(1,5000) as g(i) where s.barbershop_id='${shop.id}'::uuid;`);
    assert.equal(
      sql(`select count(*) from bookings where barbershop_id='${shop.id}'::uuid;`),
      '5001',
    );
    tenants.push({ context, shop, service, date, slotsPath, customerName });
  }
  console.log(
    JSON.stringify({
      event: 'fixtures-ready',
      tenants: 3,
      bookings: 15003,
      owner_clients: 5,
      public_clients: 1,
      duration_seconds: seconds,
    }),
  );
  const start = performance.now();
  const deadline = start + seconds * 1000;
  const progress = setInterval(
    () =>
      console.log(
        JSON.stringify({
          event: 'progress',
          elapsed_seconds: Math.round((performance.now() - start) / 1000),
          requests: [...measurements.values()].reduce((sum, values) => sum + values.length, 0),
          failures: failures.length,
        }),
      ),
    60000,
  );
  async function ownerClient(index) {
    const tenant = tenants[index % tenants.length];
    const routes = [
      ['/api/dashboard/barbershop', (data) => assert.equal(data.id, tenant.shop.id)],
      [
        '/api/dashboard/bookings?view=history&page=0&size=20',
        (data) => {
          assert.ok(Array.isArray(data) && data.length === 21);
          assert.ok(data.every((booking) => booking.customerName === tenant.customerName));
        },
      ],
      [
        '/api/dashboard/bookings?view=upcoming&page=0&size=5',
        (data) => {
          assert.ok(Array.isArray(data) && data.length === 1);
          assert.equal(data[0].customerName, tenant.customerName);
        },
      ],
      [
        '/api/dashboard/services',
        (data) => {
          assert.equal(data.length, 1);
          assert.equal(data[0].id, tenant.service.id);
        },
      ],
      ['/api/dashboard/availability', (data) => assert.equal(data.length, 7)],
      ['/api/dashboard/analytics', (data) => assert.ok(data && typeof data === 'object')],
    ];
    let turn = index;
    while (performance.now() < deadline) {
      const [route, check] = routes[turn++ % routes.length];
      const begun = performance.now();
      try {
        const response = await tenant.context.get(route);
        record(route, performance.now() - begun);
        assert.equal(response.status(), 200);
        check(await response.json());
      } catch (error) {
        failures.push({ route, message: error.message.slice(0, 200) });
      }
      await delay(200);
    }
  }
  async function publicClient() {
    let turn = 0;
    while (performance.now() < deadline) {
      const tenant = tenants[turn++ % tenants.length];
      const begun = performance.now();
      try {
        const response = await publicContext.get(tenant.slotsPath);
        record('public-available-slots', performance.now() - begun);
        assert.equal(response.status(), 200);
        const slots = await response.json();
        assert.ok(Array.isArray(slots));
        assert.ok(slots.every((slot) => slot.startAt.startsWith(tenant.date)));
        assert.equal(new Set(slots.map((slot) => slot.startAt)).size, slots.length);
      } catch (error) {
        failures.push({ route: 'public-available-slots', message: error.message.slice(0, 200) });
      }
      await delay(1000);
    }
  }
  try {
    await Promise.all([
      ...Array.from({ length: 5 }, (_, index) => ownerClient(index)),
      publicClient(),
    ]);
  } finally {
    clearInterval(progress);
  }
  const elapsed = (performance.now() - start) / 1000;
  const all = [...measurements.values()].flat();
  assert.ok(all.length > 0);
  const result = {
    event: 'result',
    elapsed_seconds: +elapsed.toFixed(2),
    ...stats(all),
    requests_per_second: +(all.length / elapsed).toFixed(2),
    failures: failures.length,
    routes: Object.fromEntries([...measurements].map(([route, values]) => [route, stats(values)])),
    failure_examples: failures.slice(0, 5),
  };
  console.log(JSON.stringify(result));
  assert.equal(failures.length, 0, 'Sustained load returned HTTP errors or crossed tenant data');
})()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.all(contexts.map((context) => context.dispose()));
  });
