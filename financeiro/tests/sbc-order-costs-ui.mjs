import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';

const origin = process.env.COSTS_UI_ORIGIN || 'http://127.0.0.1:3123';
assert.match(origin, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/);

const productOrders = [
  { id: 'first-batch', productName: 'Item com um nome longo do primeiro lote de teste', totalPrice: 1000, status: 'Entregue', costRecognizedAt: '2026-12-11', unit: 'SBC' },
  { id: 'second-batch', productName: 'Item do segundo lote de teste', totalPrice: 500, status: 'Pedido', costRecognizedAt: '2026-12-15', unit: 'SBC' },
];

const browser = await puppeteer.launch({ headless: true });
try {
  for (const width of [390, 430, 1440]) {
    for (const unit of ['SBC', 'Osasco']) {
      const page = await browser.newPage();
      const user = { id: 'sbc-cost-ui', name: 'Operador de teste', role: 'ADMINISTRADOR', unit, permissions: { admin: true, financeiro: true } };
      await page.setViewport({ width, height: 900, hasTouch: width < 600, isMobile: width < 600 });
      await page.evaluateOnNewDocument(user => {
        localStorage.setItem('virtuosa_user', JSON.stringify(user));
        localStorage.setItem('virtuosa_global_unit', user.unit);
      }, user);
      await page.setRequestInterception(true);
      const queries = [];
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.origin !== origin) return void request.abort();
        if (!url.pathname.startsWith('/api/')) return void request.continue();
        if (url.pathname === '/api/costs/automatic') queries.push([...url.searchParams]);
        const data = url.pathname === '/api/costs/automatic'
          ? { missingPayrollUnits: [], payroll: null, productOrders, productOrdersTotal: 1500, vacationAdvances: [] }
          : url.pathname === '/api/auth/me' ? { authenticated: true, user }
            : url.pathname === '/api/backup' ? { exists: false } : {};
        void request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
      });

      await page.goto(`${origin}/?tab=custos&month=11&year=2026`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => [...document.querySelectorAll('[aria-label="Resumo de custos do mês"] strong')]
        .some(node => node.textContent.replace(/\s/g, ' ') === 'R$ 1.500,00'));
      assert.ok(queries.some(params => new URLSearchParams(params).get('unit') === unit));
      const rows = await page.$$eval('tr.cost-main-row', rows => rows.map(row => row.textContent.replace(/\s/g, ' ')));
      if (unit === 'SBC') {
        assert.equal(rows.length, 1);
        assert.match(rows[0], /Pedidos.*R\$ 1\.500,00.*Lançado/);
        if (width < 1180) await page.click('button[aria-label="Exibir detalhes de Pedidos"]');
        await page.waitForSelector('#cost-expense-details');
        assert.match(await page.$eval('#cost-expense-details', panel => panel.textContent), /primeiro lote.*segundo lote/s);
        const fit = await page.$eval('#cost-expense-details', panel => ({
          inside: panel.getBoundingClientRect().right <= innerWidth,
          scroll: panel.scrollWidth - panel.clientWidth,
        }));
        assert.ok(fit.inside && fit.scroll <= 1, 'o detalhe de Pedidos cabe na largura');
      } else {
        assert.equal(rows.length, 0, 'outras unidades continuam com o detalhamento na aba Produtos');
      }
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log(`Soma e escopo de Pedidos validados a ${width}px.`);
  }
} finally {
  await browser.close();
}
