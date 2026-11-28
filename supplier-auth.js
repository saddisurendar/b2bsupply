const {sharedInvoices}=require('./invoice-confirmations');
const {isAllowedOrigin}=require('./database/security');
const {decimalMultiply,decimalDivide,decimalAdd,decimalSubtract}=require('./database/decimal');
const { asyncMap, asyncFilter, asyncFind, asyncSome, asyncEvery, asyncForEach, asyncReduce } = require('./database/async-arrays');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);
function initializeSupplierAccounts(database) { }
async function accountCredentials(username, password) {
    username = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9@._+-]{2,79}$/.test(username))
        throw new Error('Use 3–80 letters, numbers, or email characters for the username.');
    if (typeof password !== 'string' || password.length < 12 || password.length > 256)
        throw new Error('Use a password between 12 and 256 characters.');
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = (await scrypt(password, salt, 64)).toString('hex');
    return { username, salt, hash };
}
async function saveSupplierAccount(database, supplierId, username, password) {
    const credentials = await accountCredentials(username, password);
    const supplier = (await database.prepare('SELECT id, supplier_name FROM supplier_master WHERE id = ?').get(supplierId));
    if (!supplier)
        throw new Error('Choose an existing business record.');
    // Orders currently reference business names. Reject ambiguous ownership.
    if ((await database.prepare('SELECT COUNT(*) AS count FROM supplier_master WHERE lower(supplier_name)=lower(?::text)').get(supplier.supplier_name)).count !== 1) {
        throw new Error('This business name is duplicated. Give each business a unique name before creating access.');
    }
    (await database.exec('BEGIN'));
    try {
        (await database.prepare(`INSERT INTO supplier_accounts (supplier_id, username, password_salt, password_hash) VALUES (?, ?, ?, ?)
      ON CONFLICT(supplier_id) DO UPDATE SET username=excluded.username, password_salt=excluded.password_salt, password_hash=excluded.password_hash`).run(supplierId, credentials.username, credentials.salt, credentials.hash));
        (await database.prepare('DELETE FROM supplier_sessions WHERE account_id = (SELECT id FROM supplier_accounts WHERE supplier_id = ?)').run(supplierId));
        (await database.exec('COMMIT'));
    }
    catch (error) {
        (await database.exec('ROLLBACK'));
        throw error;
    }
}
function createSupplierPortal(database, readJson, sendJson, persistOrderItems) {
    initializeSupplierAccounts(database);
    const tokenHash = value => crypto.createHash('sha256').update(value).digest('hex');
    const dummySalt = crypto.randomBytes(16).toString('hex');
    const dummyHash = crypto.randomBytes(64);
    return async function handleSupplierPortal(request, response, pathname) {
        if (!pathname.startsWith('/api/supplier-portal/'))
            return false;
        response.setHeader('Cache-Control', 'no-store');
        const secure = Boolean(request.socket.encrypted || process.env.APP_PUBLIC_URL?.startsWith('https://'));
        const cookie = value => `supplier_session=${value}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
        try {
            if (request.method === 'POST' && !isAllowedOrigin(request)) {
                (await sendJson(response, 403, { error: 'Open the supplier portal directly to continue.' }));
                return true;
            }
            if (pathname === '/api/supplier-portal/register' && request.method === 'POST') {
                const body = await readJson(request);
                const role = body.role || 'supplier';
                if (!['supplier', 'customer'].includes(role)) {
                    (await sendJson(response, 400, { error: 'Choose Supplier or Customer.' }));
                    return true;
                }
                const businessName = typeof body.businessName === 'string' ? body.businessName.trim() : '';
                if (!businessName || businessName.length > 160) {
                    (await sendJson(response, 400, { error: 'Enter a business name of up to 160 characters.' }));
                    return true;
                }
                if (body.password !== body.confirmPassword) {
                    (await sendJson(response, 400, { error: 'The passwords do not match.' }));
                    return true;
                }
                let credentials;
                try {
                    credentials = await accountCredentials(body.username, body.password);
                }
                catch (error) {
                    (await sendJson(response, 400, { error: error.message }));
                    return true;
                }
                if ((await database.prepare('SELECT id FROM supplier_accounts WHERE username=?').get(credentials.username))) {
                    (await sendJson(response, 409, { error: 'This username is already registered. Sign in or choose another username.' }));
                    return true;
                }
                (await database.exec('BEGIN'));
                try {
                    const business = (await database.prepare('INSERT INTO supplier_master (supplier_name) VALUES (?)').run(businessName));
                    (await database.prepare('INSERT INTO supplier_accounts (supplier_id,username,password_salt,password_hash,role) VALUES (?,?,?,?,?)').run(business.lastInsertRowid, credentials.username, credentials.salt, credentials.hash, role));
                    (await database.exec('COMMIT'));
                }
                catch (error) {
                    (await database.exec('ROLLBACK'));
                    throw error;
                }
                response.setHeader('Set-Cookie', `supplier_registered=1; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
                (await sendJson(response, 201, { registered: true, username: credentials.username, role }));
                return true;
            }
            if (pathname === '/api/supplier-portal/login' && request.method === 'POST') {
                const now = Date.now(), address = request.socket.remoteAddress;
                const attempt = await database.loginAttempt(address, now);
                if (attempt.count > 10) {
                    response.setHeader('Retry-After', String(Math.ceil(decimalDivide((attempt.expires_at - now), 1000))));
                    await sendJson(response, 429, { error: 'Too many sign-in attempts. Try again in 15 minutes.' });
                    return true;
                }
                const body = await readJson(request);
                const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
                const password = typeof body.password === 'string' ? body.password : '';
                const account = (await database.prepare(`SELECT a.id, a.role, a.password_salt AS salt, a.password_hash AS hash
          FROM supplier_accounts a JOIN supplier_master s ON s.id=a.supplier_id WHERE a.username=?`).get(username.slice(0, 80)));
                const candidate = await scrypt(password.slice(0, 256), account?.salt || dummySalt, 64);
                if (!account || password.length > 256 || !crypto.timingSafeEqual(candidate, account ? Buffer.from(account.hash, 'hex') : dummyHash)) {
                    (await sendJson(response, 401, { error: 'The username or password is incorrect.' }));
                    return true;
                }
                await database.clearLoginAttempts(address);
                (await database.prepare('DELETE FROM supplier_sessions WHERE expires_at <= ?').run(now));
                const previousToken = /(?:^|;\s*)supplier_session=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie || '')?.[1];
                if (previousToken)
                    (await database.prepare('DELETE FROM supplier_sessions WHERE token_hash=?').run(tokenHash(previousToken)));
                const token = crypto.randomBytes(32).toString('hex');
                (await database.prepare('INSERT INTO supplier_sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)').run(tokenHash(token), account.id, now + decimalMultiply(decimalMultiply(decimalMultiply(8, 60), 60), 1000)));
                response.setHeader('Set-Cookie', [cookie(token) + '; Max-Age=28800', 'supplier_session=; Path=/api/supplier-portal; HttpOnly; SameSite=Strict; Max-Age=0', `supplier_registered=1; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`]);
                (await sendJson(response, 200, { signedIn: true, role: account.role }));
                return true;
            }
            const token = /(?:^|;\s*)supplier_session=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie || '')?.[1];
            if (pathname === '/api/supplier-portal/logout' && request.method === 'POST') {
                if (token)
                    (await database.prepare('DELETE FROM supplier_sessions WHERE token_hash=?').run(tokenHash(token)));
                response.setHeader('Set-Cookie', [cookie('') + '; Max-Age=0', 'supplier_session=; Path=/api/supplier-portal; HttpOnly; SameSite=Strict; Max-Age=0']);
                (await sendJson(response, 200, { signedOut: true }));
                return true;
            }
            const account = token ? (await database.prepare(`SELECT a.id, a.username, a.role, s.id AS supplierId, s.supplier_name AS name
        FROM supplier_sessions session JOIN supplier_accounts a ON a.id=session.account_id
        JOIN supplier_master s ON s.id=a.supplier_id WHERE session.token_hash=? AND session.expires_at>?`).get(tokenHash(token), Date.now())) : null;
            if (!account) {
                (await sendJson(response, 401, { error: 'Sign in to your account.' }));
                return true;
            }
            if (pathname === '/api/supplier-portal/session' && request.method === 'GET') {
                (await sendJson(response, 200, { id: account.id, name: account.name, username: account.username, role: account.role }));
                return true;
            }
            const ownerColumn = account.role === 'supplier' ? 'supplier_account_id' : 'customer_account_id';
            if (pathname === '/api/supplier-portal/dashboard' && request.method === 'GET') {
                let orders = (await database.prepare(`SELECT o.id, o.po_no AS orderNo, o.po_date AS date, o.property, o.status,o.receipt_resolution AS receiptResolution, o.bill_amount AS amount,
          o.customer_account_id AS customerAccountId, sender.supplier_name AS supplierName, CASE WHEN o.customer_request=1 THEN o.supplier ELSE COALESCE(recipient.supplier_name,o.supplier) END AS customerName,
          (SELECT COUNT(*) FROM purchase_order_items WHERE purchase_order_id=o.id) AS itemCount
          FROM purchase_orders o JOIN supplier_accounts sa ON sa.id=o.supplier_account_id
          JOIN supplier_master sender ON sender.id=sa.supplier_id
          LEFT JOIN supplier_accounts ca ON ca.id=o.customer_account_id LEFT JOIN supplier_master recipient ON recipient.id=ca.supplier_id
          WHERE o.${ownerColumn}=? AND (o.customer_request=0 OR o.status<>'Draft' OR ?='customer') ORDER BY o.id DESC`).all(account.id, account.role));
                if (account.role === 'customer') {
                    const changes = new Map((await database.prepare('SELECT purchase_order_id AS id,snapshot,deleted FROM customer_purchase_order_changes WHERE customer_account_id=?').all(account.id)).map(row => [row.id, row]));
                    orders = orders.filter(order => !changes.get(order.id)?.deleted).map(order => {
                        const saved = changes.get(order.id)?.snapshot;
                        if(order.receiptResolution)return order;
                        if (!saved)
                            return order;
                        const copy = JSON.parse(saved);
                        return { ...order, amount: copy.billAmount, itemCount: copy.lines.length };
                    });
                }
                let invoices = account.role === 'customer' ? (await database.prepare('SELECT id,snapshot FROM customer_purchase_invoices WHERE customer_account_id=? ORDER BY id DESC').all(account.id)).map(row => { const invoice = JSON.parse(row.snapshot); return { id: row.id, invoiceNo: invoice.invoiceNo, date: invoice.invoiceDate, reference: invoice.supplierInvoiceNo, amount: invoice.billAmount,customerSaved:invoice.customerSaved??invoice.login===account.username }; }) : (await database.prepare(`SELECT i.id, i.invoice_no AS invoiceNo, i.invoice_date AS date, i.supplier_invoice_no AS reference,
          i.bill_amount AS amount,o.id AS purchaseOrderId FROM purchase_invoices i LEFT JOIN goods_received_notes g ON g.id=i.grn_id
          JOIN purchase_orders o ON o.id=COALESCE(i.purchase_order_id,g.purchase_order_id)
          WHERE o.${ownerColumn}=? ORDER BY i.id DESC`).all(account.id));
                if(account.role==='supplier'){const shared=await sharedInvoices(database,account);const covered=new Set(shared.map(i=>i.purchaseOrderId));invoices=[...invoices.filter(i=>!covered.has(i.purchaseOrderId)),...shared.map(i=>({id:i.id,invoiceNo:i.invoiceNo,date:i.invoiceDate,reference:i.supplierInvoiceNo,amount:i.billAmount,confirmationStatus:i.confirmationStatus}))];}else invoices=invoices.filter(i=>i.customerSaved);
                (await sendJson(response, 200, { supplier: { name: account.name, username: account.username, role: account.role }, orders, invoices }));
                return true;
            }
            if (pathname === '/api/supplier-portal/order-options' && request.method === 'GET') {
                if (account.role !== 'supplier') {
                    (await sendJson(response, 403, { error: 'Only suppliers can send orders.' }));
                    return true;
                }
                const customers = (await database.prepare(`SELECT a.id, a.username, s.supplier_name AS name FROM supplier_accounts a
          JOIN supplier_master s ON s.id=a.supplier_id WHERE a.role='customer' AND EXISTS(SELECT 1 FROM supplier_connections c WHERE c.customer_account_id=a.id AND c.supplier_account_id=? AND c.status='Active') ORDER BY s.supplier_name,a.username`).all(account.id));
                const items = (await database.prepare("SELECT id, item_name AS name, unit, price, tax FROM global_items WHERE status='Active' AND owner_account_id=? ORDER BY item_name").all(account.id));
                (await sendJson(response, 200, { customers, items }));
                return true;
            }
            const orderRoute = pathname.match(/^\/api\/supplier-portal\/orders\/(\d+)$/);
            if (orderRoute && request.method === 'GET') {
                const order = (await database.prepare(`SELECT o.id, o.po_no AS orderNo, o.po_date AS date, o.status, o.supplier AS customerName, o.customer_account_id AS customerAccountId,
          sender.supplier_name AS supplierName, o.item_amount AS itemAmount, o.discount_amount AS discountAmount,
          o.tax_amount AS taxAmount, o.transport, o.misc, o.bill_amount AS amount FROM purchase_orders o
          JOIN supplier_accounts a ON a.id=o.supplier_account_id JOIN supplier_master sender ON sender.id=a.supplier_id
          WHERE o.id=? AND o.${ownerColumn}=? AND (o.customer_request=0 OR o.status<>'Draft' OR ?='customer')`).get(Number(orderRoute[1]), account.id, account.role));
                if (!order) {
                    (await sendJson(response, 404, { error: 'Order not found.' }));
                    return true;
                }
                const customerChange = account.role === 'customer' ? (await database.prepare('SELECT snapshot,deleted FROM customer_purchase_order_changes WHERE customer_account_id=? AND purchase_order_id=?').get(account.id, order.id)) : null;
                if (customerChange?.deleted) {
                    (await sendJson(response, 404, { error: 'Order not found.' }));
                    return true;
                }
                order.lines = (await database.prepare(`SELECT i.item_name AS itemName, l.unit, l.quantity, l.rate, l.tax_percent AS taxPercent,
          l.tax_amount AS taxAmount, l.amount, l.remarks FROM purchase_order_items l JOIN global_items i ON i.id=l.item_id
          WHERE l.purchase_order_id=? ORDER BY l.id`).all(order.id));
                if (customerChange?.snapshot) {
                    const copy = JSON.parse(customerChange.snapshot);
                    Object.assign(order, { lines: copy.lines, itemAmount: copy.itemAmount, discountAmount: copy.discountAmount, taxAmount: copy.taxAmount, transport: copy.transport, misc: copy.misc, amount: copy.billAmount });
                }
                (await sendJson(response, 200, order));
                return true;
            }
            const sendRoute = pathname.match(/^\/api\/supplier-portal\/orders\/(\d+)\/send$/);
            if (sendRoute && request.method === 'POST') {
                if (account.role !== 'supplier') {
                    (await sendJson(response, 403, { error: 'Only suppliers can send orders.' }));
                    return true;
                }
                if ((await database.prepare('SELECT customer_request FROM purchase_orders WHERE id=?').get(Number(sendRoute[1])))?.customer_request) {
                    (await sendJson(response, 409, { error: 'Use Purchase requests to invoice and dispatch this order.' }));
                    return true;
                }
                const body = await readJson(request);
                const order = (await database.prepare('SELECT id,po_no AS orderNo,customer_account_id AS customerId FROM purchase_orders WHERE id=? AND supplier_account_id=?').get(Number(sendRoute[1]), account.id));
                if (!order) {
                    (await sendJson(response, 404, { error: 'Order not found.' }));
                    return true;
                }
                const customer = (await database.prepare(`SELECT a.id,s.supplier_name AS name FROM supplier_accounts a JOIN supplier_master s ON s.id=a.supplier_id WHERE a.id=? AND a.role='customer' AND EXISTS(SELECT 1 FROM supplier_connections c WHERE c.customer_account_id=a.id AND c.supplier_account_id=? AND c.status='Active')`).get(Number(body.customerId), account.id));
                if (!customer) {
                    (await sendJson(response, 400, { error: 'Choose a registered customer.' }));
                    return true;
                }
                if (order.customerId && order.customerId !== customer.id) {
                    (await sendJson(response, 409, { error: 'This order has already been sent to a customer.' }));
                    return true;
                }
                if (!(await database.prepare('SELECT id FROM purchase_order_items WHERE purchase_order_id=? LIMIT 1').get(order.id))) {
                    (await sendJson(response, 400, { error: 'This order needs items before it can be sent.' }));
                    return true;
                }
                (await database.prepare('UPDATE purchase_orders SET customer_account_id=?,supplier=? WHERE id=? AND supplier_account_id=?').run(customer.id, customer.name, order.id, account.id));
                (await sendJson(response, 200, { id: order.id, orderNo: order.orderNo }));
                return true;
            }
            if (pathname === '/api/supplier-portal/orders' && request.method === 'POST') {
                if (account.role !== 'supplier') {
                    (await sendJson(response, 403, { error: 'Only suppliers can send orders.' }));
                    return true;
                }
                const body = await readJson(request);
                const customerId = Number(body.customerId);
                const requestId = typeof body.requestId === 'string' ? body.requestId : '';
                if (!/^[a-f0-9]{32}$/.test(requestId)) {
                    (await sendJson(response, 400, { error: 'Open a new order form and try again.' }));
                    return true;
                }
                const previousOrder = (await database.prepare('SELECT id,po_no AS orderNo FROM purchase_orders WHERE supplier_account_id=? AND portal_request_id=?').get(account.id, requestId));
                if (previousOrder) {
                    (await sendJson(response, 200, previousOrder));
                    return true;
                }
                const customer = (await database.prepare(`SELECT a.id, s.supplier_name AS name FROM supplier_accounts a
          JOIN supplier_master s ON s.id=a.supplier_id WHERE a.id=? AND a.role='customer' AND EXISTS(SELECT 1 FROM supplier_connections c WHERE c.customer_account_id=a.id AND c.supplier_account_id=? AND c.status='Active')`).get(customerId, account.id));
                if (!customer || !Array.isArray(body.lines) || !body.lines.length || body.lines.length > 100) {
                    (await sendJson(response, 400, { error: 'Choose a registered customer and add between 1 and 100 items.' }));
                    return true;
                }
                const date = String(body.date || '');
                if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date + 'T00:00:00'))) {
                    (await sendJson(response, 400, { error: 'Enter a valid order date.' }));
                    return true;
                }
                const order = { ...body, lines: body.lines.map(line => ({ ...line, storeName: 'FOOD STORE' })) };
                if ((await asyncSome(order.lines, async (line) => !(await database.prepare('SELECT id FROM global_items WHERE id=? AND owner_account_id=?').get(Number(line.itemId),account.id))))) {
                    (await sendJson(response, 400, { error: 'Choose items from your item list.' }));
                    return true;
                }
                (await database.exec('BEGIN'));
                try {
                    const orderNo = String(await database.nextNumber('purchase_orders', 1700));
                    const result = (await database.prepare(`INSERT INTO purchase_orders (po_no,po_date,property,supplier,order_by,login,status,supplier_account_id,customer_account_id,portal_request_id)
            VALUES (?,?,?,?,?,?,?,?,?,?)`).run(orderNo, date, account.name, customer.name, account.name, account.username, 'Open', account.id, customer.id, requestId));
                    const totals = (await persistOrderItems(result.lastInsertRowid, order));
                    (await database.exec('COMMIT'));
                    (await sendJson(response, 201, { id: Number(result.lastInsertRowid), orderNo, ...totals }));
                }
                catch (error) {
                    (await database.exec('ROLLBACK'));
                    (await sendJson(response, 400, { error: error.message || 'Could not send the order.' }));
                }
                return true;
            }
            (await sendJson(response, 404, { error: 'Supplier portal page not found.' }));
        }
        catch (error) {
            (await sendJson(response, 400, { error: 'The request could not be completed. Please try again.' }));
        }
        return true;
    };
}
module.exports = { createSupplierPortal, initializeSupplierAccounts, saveSupplierAccount };
