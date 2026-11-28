const {createConfirmationHandler,sharedInvoices}=require('./invoice-confirmations');
const {isAllowedOrigin}=require('./database/security');
const {decimalMultiply,decimalDivide,decimalAdd,decimalSubtract}=require('./database/decimal');
async function createApplication(database) {
    const { asyncMap, asyncFilter, asyncFind, asyncSome, asyncEvery, asyncForEach, asyncReduce } = require('./database/async-arrays');
    const { createSupplierConnections } = require('./supplier-connections');
    const http = require("node:http");
    const fs = require("node:fs");
    const path = require("node:path");
    const { createSupplierPortal } = require("./supplier-auth");
    const { accountForRequest, createWorkspaceAccess } = require("./workspace-access");
    const { createCustomerInvoiceHandler } = require("./customer-invoices");
    const { createOrderRequestHandler } = require("./order-requests");
    const { createStoreMasterHandler } = require("./store-master");
    const host = process.env.HOST || "127.0.0.1";
    const port = Number(process.env.PORT || 3100);
    const root = __dirname;
    async function sendJson(response, statusCode, payload) {
        payload = (await workspaceAccess.filter(response, payload));
        response.pendingJson = { status: statusCode, payload };
    }
    function readJson(request) {
        return new Promise((resolve, reject) => {
            let body = "";
            request.on("data", chunk => {
                body += chunk;
                if (body.length > 1000000) {
                    reject(new Error("Request body is too large"));
                    request.destroy();
                }
            });
            request.on("end", async () => {
                try {
                    resolve((await workspaceAccess.validate(request, JSON.parse(body || "{}"))));
                }
                catch (error) {
                    reject(error instanceof SyntaxError ? new Error("Request body must be valid JSON") : error);
                }
            });
            request.on("error", reject);
        });
    }
    async function persistPurchaseOrderItems(orderId, order) {
        const lines = Array.isArray(order.lines) ? order.lines : [];
        const insert = database.prepare("INSERT INTO purchase_order_items (purchase_order_id, store_name, item_id, history, unit, remarks, current_stock, rate, quantity, net_amount, tax_name, tax_percent, tax_amount, amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        let itemAmount = 0, taxAmount = 0;
        for (const line of lines) {
            const itemId = Number(line.itemId), storeName = String(line.storeName || "").trim(), rate = Number(line.rate), quantity = Number(line.quantity), taxPercent = Number(line.taxPercent);
            const item = (await database.prepare("SELECT id, unit FROM global_items WHERE id = ?").get(itemId));
            if (!item || !storeName || !Number.isFinite(rate) || rate < 0 || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(taxPercent) || taxPercent < 0 || taxPercent > 100)
                throw new Error("Each item row needs a valid store, item, rate, quantity, and tax.");
            const net = decimalMultiply(rate, quantity), tax = decimalDivide(decimalMultiply(net, taxPercent), 100), amount = decimalAdd(net, tax);
            if (![net, tax, amount, decimalAdd(itemAmount, net), decimalAdd(taxAmount, tax)].every(Number.isFinite))
                throw new Error("The item amounts are too large.");
            itemAmount = decimalAdd(itemAmount, net);
            taxAmount = decimalAdd(taxAmount, tax);
            (await insert.run(orderId, storeName, itemId, String(line.history || ""), item.unit, String(line.remarks || ""), Number(line.currentStock || 0), rate, quantity, net, String(line.taxName || "GST @ " + taxPercent + "%"), taxPercent, tax, amount));
        }
        const discountPercent = Number(order.discountPercent || 0), discountAmount = decimalDivide(decimalMultiply(itemAmount, discountPercent), 100), netAmount = decimalSubtract(itemAmount, discountAmount), transport = Number(order.transport || 0), misc = Number(order.misc || 0), totalAmount = decimalAdd(netAmount, taxAmount), billAmount = decimalAdd(decimalAdd(totalAmount, transport), misc);
        if (![discountPercent, transport, misc].every(Number.isFinite) || discountPercent < 0 || discountPercent > 100 || transport < 0 || misc < 0)
            throw new Error("Enter valid discount, transport, and miscellaneous amounts.");
        if (![netAmount, totalAmount, billAmount].every(Number.isFinite))
            throw new Error("The order total is too large.");
        (await database.prepare("UPDATE purchase_orders SET item_amount = ?, discount_percent = ?, discount_amount = ?, net_amount = ?, tax_amount = ?, total_amount = ?, transport = ?, misc = ?, bill_amount = ? WHERE id = ?").run(itemAmount, discountPercent, discountAmount, netAmount, taxAmount, totalAmount, transport, misc, billAmount, orderId));
        return { itemAmount, discountPercent, discountAmount, netAmount, taxAmount, totalAmount, transport, misc, billAmount };
    }
    async function orderHasInvoice(orderId) {
        return Boolean((await database.prepare('SELECT id FROM purchase_invoices WHERE purchase_order_id = ? OR grn_id IN (SELECT id FROM goods_received_notes WHERE purchase_order_id = ?)').get(orderId, orderId)));
    }
    async function receiptHasIssuedItems(receiptId) {
        return Boolean((await database.prepare(`
    SELECT 1 FROM goods_received_note_items AS received
    JOIN direct_issue_items AS issued ON issued.purchase_order_item_id = received.purchase_order_item_id
    WHERE received.grn_id = ? AND received.received_quantity > 0 AND issued.issue_quantity > 0
    LIMIT 1
  `).get(receiptId)));
    }
    const customerInvoiceSaved = `COALESCE((invoice.snapshot::jsonb ->> 'customerSaved')::boolean, (invoice.snapshot::jsonb ->> 'login') = customer.username)`;
    const savedCustomerInvoiceForOrder = `SELECT 1 FROM customer_purchase_invoices AS invoice
  JOIN supplier_accounts AS customer ON customer.id=invoice.customer_account_id
  WHERE invoice.purchase_order_id = orders.id AND invoice.customer_account_id = orders.customer_account_id
    AND ${customerInvoiceSaved}`;
    async function withPurchaseInvoiceTracking(account, records) {
        if (!records.length)
            return records;
        const invoices = account.role === "customer"
            ? (await database.prepare(`SELECT invoice.purchase_order_id AS orderId, invoice.invoice_no AS purchaseInvoiceNo,
        (invoice.snapshot::jsonb ->> 'invoiceDate') AS purchaseInvoiceDate,
        (invoice.snapshot::jsonb ->> 'sourceType') AS sourceType,((invoice.snapshot::jsonb ->> 'sourceId')::integer) AS sourceId
        FROM customer_purchase_invoices AS invoice JOIN supplier_accounts AS customer ON customer.id=invoice.customer_account_id
        WHERE invoice.customer_account_id=? AND ${customerInvoiceSaved}`).all(account.id)) : (await database.prepare(`SELECT orders.id AS orderId, invoice.invoice_no AS purchaseInvoiceNo, invoice.invoice_date AS purchaseInvoiceDate
        FROM purchase_invoices AS invoice LEFT JOIN goods_received_notes AS receipt ON receipt.id=invoice.grn_id
        JOIN purchase_orders AS orders ON orders.id=COALESCE(invoice.purchase_order_id,receipt.purchase_order_id)
        WHERE orders.supplier_account_id=? ORDER BY invoice.id`).all(account.id));
        return records.map(record => {
            const kind = record.grnNo ? 'GRN' : 'Direct Issue';
            const invoice = invoices.find(invoice => invoice.orderId === record.purchaseOrderId && (!invoice.sourceId || (invoice.sourceType === kind && invoice.sourceId === record.id)));
            return { ...record, ...(invoice ? { purchaseInvoiceNo: invoice.purchaseInvoiceNo, purchaseInvoiceDate: invoice.purchaseInvoiceDate } : {}) };
        });
    }
    async function hasSavedCustomerInvoice(orderId, sourceType, sourceId) {
        return Boolean((await database.prepare(`SELECT 1 FROM purchase_orders AS orders WHERE orders.id=? AND EXISTS(${savedCustomerInvoiceForOrder}
    AND (((invoice.snapshot::jsonb ->> 'sourceId')::integer) IS NULL OR ((invoice.snapshot::jsonb ->> 'sourceType')=? AND ((invoice.snapshot::jsonb ->> 'sourceId')::integer)=?)))`).get(orderId, sourceType, sourceId)));
    }
    async function invoiceSource(orderId, grnId) {
        if (orderId) {
            const order = (await database.prepare('SELECT id, po_no AS poNo, property, supplier, order_by AS receivedBy FROM purchase_orders WHERE id = ?').get(orderId));
            if (!order)
                return null;
            order.lines = (await database.prepare('SELECT id, store_name AS storeName, item_id AS itemId, unit, rate, quantity AS receivedQuantity, net_amount AS netAmount, tax_name AS taxName, tax_percent AS taxPercent, tax_amount AS taxAmount, amount FROM purchase_order_items WHERE purchase_order_id = ? ORDER BY id').all(orderId));
            return order;
        }
        const grn = (await database.prepare('SELECT id, grn_no AS grnNo, property, supplier, received_by AS receivedBy FROM goods_received_notes WHERE id = ?').get(grnId));
        if (!grn)
            return null;
        grn.lines = (await database.prepare('SELECT id, store_name AS storeName, item_id AS itemId, unit, rate, received_quantity AS receivedQuantity, net_amount AS netAmount, tax_name AS taxName, tax_percent AS taxPercent, tax_amount AS taxAmount, amount FROM goods_received_note_items WHERE grn_id = ? AND received_quantity > 0 ORDER BY id').all(grnId));
        return grn;
    }
    const handleSupplierPortal = createSupplierPortal(database, readJson, sendJson, persistPurchaseOrderItems);
    const workspaceAccess = createWorkspaceAccess(database);
    const handleInvoiceConfirmations=createConfirmationHandler(database,readJson,sendJson);
    const handleCustomerInvoices = createCustomerInvoiceHandler(database, readJson, sendJson);
    const handleSupplierConnections = createSupplierConnections(database, readJson, sendJson);
    const handleOrderRequests = createOrderRequestHandler(database, readJson, sendJson, persistPurchaseOrderItems);
    const handleStoreMaster = createStoreMasterHandler(database, readJson, sendJson);
    async function indentItems(account) {
        return (await database.prepare(`
      WITH received_stock AS (
        SELECT line.item_id, SUM(CASE WHEN EXISTS (${savedCustomerInvoiceForOrder} AND (((invoice.snapshot::jsonb ->> 'sourceId')::integer) IS NULL OR ((invoice.snapshot::jsonb ->> 'sourceType')='GRN' AND ((invoice.snapshot::jsonb ->> 'sourceId')::integer)=grn.id))) THEN line.received_quantity ELSE 0 END) AS quantity
        FROM purchase_orders AS orders
        JOIN goods_received_notes AS grn ON grn.purchase_order_id = orders.id
        JOIN goods_received_note_items AS line ON line.grn_id = grn.id
        WHERE orders.customer_account_id = ? AND line.received_quantity > 0
        GROUP BY line.item_id
      ), issued_stock AS (
        SELECT line.item_id, SUM(issued.quantity) AS quantity
        FROM store_indents AS indent
        JOIN store_issues AS issue ON issue.indent_id = indent.id
        JOIN store_indent_items AS line ON line.indent_id = indent.id
        JOIN store_issue_items AS issued ON issued.indent_item_id = line.id
        WHERE indent.account_id = ? AND line.item_id IS NOT NULL AND issued.quantity > 0
        GROUP BY line.item_id
      )
      SELECT item.id, item.item_name AS name, item.unit, item.price, item.category,
        ROUND(COALESCE(received_stock.quantity, 0) - COALESCE(issued_stock.quantity, 0), 9) AS currentStock
      FROM global_items AS item
      LEFT JOIN received_stock ON received_stock.item_id = item.id
      LEFT JOIN issued_stock ON issued_stock.item_id = item.id
      WHERE received_stock.item_id IS NOT NULL
        OR issued_stock.item_id IS NOT NULL
        OR (item.status = 'Active' AND item.owner_account_id=?)
      ORDER BY item.id DESC
    `).all(account.role === "customer" ? account.id : null, account.id,account.id));
    }
    const handleRequest = async (request, response) => {
        const pathname = new URL(request.url, "http://" + host + ":" + port).pathname;
        if (await handleSupplierPortal(request, response, pathname))
            return;
        request.account = (await accountForRequest(database, request));
        if(await handleInvoiceConfirmations(request,response,pathname))return;
        if (await handleSupplierConnections(request, response, pathname))
            return;
        if (await handleOrderRequests(request, response, pathname))
            return;
        if (await handleStoreMaster(request, response, pathname))
            return;
        if (pathname.startsWith('/api/')) {
            if (!(await workspaceAccess.authorize(request, pathname))) {
                (await sendJson(response, request.account ? 403 : 401, { error: request.account ? 'This record is not available in your account.' : 'Sign in to access your workspace.' }));
                return;
            }
            request.workspaceResource = pathname.split('/')[2];
            response.workspaceResource = request.workspaceResource;
            response.workspaceAccount = request.account;
            if (request.method !== 'GET' && !isAllowedOrigin(request)) {
                (await sendJson(response, 403, { error: 'Open the app directly to continue.' }));
                return;
            }
        }
        if (await handleCustomerInvoices(request, response, pathname))
            return;
        if (await workspaceAccess.handleCustomerOrder(request, response, pathname, readJson, sendJson))
            return;
        if (pathname === "/api/indent-items" && request.method === "GET") {
            (await sendJson(response, 200, { items: (await indentItems(request.account)) }));
            return;
        }
        const indentRoute = pathname.match(/^\/api\/store-indents(?:\/(\d+)(\/issue)?)?$/);
        if (indentRoute) {
            const account = request.account;
            const head = `SELECT indent.id, indent_date AS indentDate, reference_no AS referenceNo, department,
      ordered_by AS orderedBy, template_name AS templateName, total,
      issue.id AS issueId, issue.issue_date AS issueDate, issue.login AS issueLogin
      FROM store_indents AS indent LEFT JOIN store_issues AS issue ON issue.indent_id = indent.id
      WHERE indent.account_id = ?`;
            if (request.method === "GET") {
                if (indentRoute[1]) {
                    const indent = (await database.prepare(head + " AND indent.id = ?").get(account.id, Number(indentRoute[1])));
                    if (!indent) {
                        (await sendJson(response, 404, { error: "Store indent not found." }));
                        return;
                    }
                    indent.lines = (await database.prepare(`SELECT line.id, line.item_id AS itemId, store_name AS storeName, item_name AS itemName, unit,
          current_stock AS currentStock, line.quantity, rate, amount, remarks, issued.quantity AS issueQuantity
          FROM store_indent_items AS line LEFT JOIN store_issue_items AS issued ON issued.indent_item_id = line.id
          WHERE indent_id = ? ORDER BY line.id`).all(indent.id));
                    if (!indent.issueId) {
                        const stock = new Map((await indentItems(account)).map(item => [item.id, item.currentStock]));
                        for (const line of indent.lines)
                            line.availableStock = stock.get(line.itemId) ?? null;
                    }
                    (await sendJson(response, 200, indent));
                }
                else {
                    const indents = (await database.prepare(head + " ORDER BY indent.id DESC").all(account.id));
                    (await sendJson(response, 200, { indents }));
                }
                return;
            }
            if (request.method === 'DELETE') {
                (await database.exec('BEGIN IMMEDIATE'));
                try {
                    const indent = (await database.prepare(head + ' AND indent.id=?').get(account.id, Number(indentRoute[1])));
                    if (!indent || (indentRoute[2] && !indent.issueId)) {
                        (await database.exec('ROLLBACK'));
                        (await sendJson(response, 404, { error: indentRoute[2] ? 'Store issue not found.' : 'Store indent not found.' }));
                        return;
                    }
                    (await database.prepare('DELETE FROM store_issue_items WHERE indent_item_id IN (SELECT id FROM store_indent_items WHERE indent_id=?)').run(indent.id));
                    (await database.prepare('DELETE FROM store_issues WHERE indent_id=?').run(indent.id));
                    if (!indentRoute[2]) {
                        (await database.prepare('DELETE FROM store_indent_items WHERE indent_id=?').run(indent.id));
                        (await database.prepare('DELETE FROM store_indents WHERE id=? AND account_id=?').run(indent.id, account.id));
                    }
                    (await database.exec('COMMIT'));
                    (await sendJson(response, 200, { id: indent.id, deleted: true }));
                }
                catch (error) {
                    (await database.exec('ROLLBACK'));
                    (await sendJson(response, 500, { error: 'Could not delete the store record.' }));
                }
                return;
            }
            let input;
            try {
                input = await readJson(request);
            }
            catch {
                (await sendJson(response, 400, { error: "Invalid indent details." }));
                return;
            }
            if (indentRoute[2]) {
                const indent = (await database.prepare(head + " AND indent.id = ?").get(account.id, Number(indentRoute[1])));
                if (!indent) {
                    (await sendJson(response, 404, { error: "Store indent not found." }));
                    return;
                }
                if (indent.issueId) {
                    (await sendJson(response, 409, { error: "An issue has already been saved for this indent." }));
                    return;
                }
                const issueDate = String(input?.issueDate || "");
                const lines = (await database.prepare("SELECT id, item_id AS itemId, item_name AS itemName, quantity FROM store_indent_items WHERE indent_id = ?").all(indent.id));
                const quantities = new Map(Array.isArray(input?.lines) ? input.lines.map(line => [Number(line?.id), Number(line?.quantity)]) : []);
                if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(issueDate) || !Number.isFinite(Date.parse(issueDate)) ||
                    quantities.size !== lines.length || lines.some(line => {
                    const quantity = quantities.get(line.id);
                    return !Number.isFinite(quantity) || quantity < 0 || quantity > line.quantity;
                }) || !lines.some(line => quantities.get(line.id) > 0)) {
                    (await sendJson(response, 400, { error: "Enter a date and issue quantities up to the requested quantities. At least one quantity must be positive." }));
                    return;
                }
                (await database.exec("BEGIN IMMEDIATE"));
                try {
                    const available = new Map((await indentItems(account)).map(item => [item.id, item.currentStock]));
                    const requested = new Map();
                    for (const line of lines) {
                        const quantity = quantities.get(line.id);
                        if (quantity <= 0)
                            continue;
                        const total = (requested.get(line.itemId) ?? 0) + quantity;
                        const stock = available.get(line.itemId) ?? 0;
                        if (stock <= 0 || decimalSubtract(total, stock) > 1e-9) {
                            (await database.exec("ROLLBACK"));
                            (await sendJson(response, 409, {
                                error: stock <= 0
                                    ? `No stock available for ${line.itemName}. Remove the item before saving the issue.`
                                    : `Only ${stock} in stock for ${line.itemName}. Reduce the issue quantity or remove the item.`
                            }));
                            return;
                        }
                        requested.set(line.itemId, total);
                    }
                    const issue = (await database.prepare("INSERT INTO store_issues (indent_id, issue_date, login) VALUES (?, ?, ?)").run(indent.id, issueDate, account.username));
                    const insert = database.prepare("INSERT INTO store_issue_items (indent_item_id, quantity) VALUES (?, ?)");
                    for (const line of lines) {
                        const quantity = quantities.get(line.id);
                        if (quantity > 0)
                            (await insert.run(line.id, quantity));
                    }
                    (await database.exec("COMMIT"));
                    (await sendJson(response, 201, { id: Number(issue.lastInsertRowid) }));
                }
                catch {
                    (await database.exec("ROLLBACK"));
                    (await sendJson(response, 500, { error: "Could not save the store issue." }));
                }
                return;
            }
            const indentDate = String(input?.indentDate || "");
            const department = String(input?.department || "").trim();
            const orderedBy = String(input?.orderedBy || "").trim();
            if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(indentDate) || !Number.isFinite(Date.parse(indentDate)) ||
                !department || !orderedBy || !Array.isArray(input.lines) || !input.lines.length) {
                (await sendJson(response, 400, { error: "Enter the date, time, department, order by, and at least one item." }));
                return;
            }
            const stores = new Map((await database.prepare("SELECT id, name FROM stores WHERE owner_account_id = ? AND deleted = 0").all(account.id)).map(store => [store.id, store.name]));
            const items = new Map((await indentItems(account)).map(item => [item.id, item]));
            const lines = [];
            const itemIds = new Set();
            for (const line of input.lines) {
                const store = stores.get(Number(line?.storeId)), item = items.get(Number(line?.itemId));
                const quantity = Number(line?.quantity), rate = Number(line?.rate), amount = decimalMultiply(quantity, rate);
                if (!store || !item || !(quantity > 0) || !Number.isFinite(rate) || rate < 0 || !Number.isFinite(amount)) {
                    (await sendJson(response, 400, { error: "Select a store and item, and enter a positive quantity and valid rate for each line." }));
                    return;
                }
                if (itemIds.has(item.id)) {
                    (await sendJson(response, 400, { error: "Each item can appear only once per indent." }));
                    return;
                }
                itemIds.add(item.id);
                lines.push({ store, item, quantity, rate, amount, remarks: String(line.remarks || "").trim() });
            }
            const total = lines.reduce((sum, line) => decimalAdd(sum, line.amount), 0);
            if (!Number.isFinite(total)) {
                (await sendJson(response, 400, { error: "The indent total is too large." }));
                return;
            }
            (await database.exec("BEGIN IMMEDIATE"));
            try {
                const fields = [indentDate, String(input.referenceNo || "").trim(), department, orderedBy, String(input.templateName || "").trim(), total];
                let id;
                if (request.method === "PUT") {
                    id = Number(indentRoute[1]);
                    const existing = (await database.prepare(head + " AND indent.id = ?").get(account.id, id));
                    if (!existing || existing.issueId) {
                        (await database.exec("ROLLBACK"));
                        (await sendJson(response, existing ? 409 : 404, { error: existing ? "An issued indent cannot be edited." : "Store indent not found." }));
                        return;
                    }
                    (await database.prepare("UPDATE store_indents SET indent_date=?, reference_no=?, department=?, ordered_by=?, template_name=?, total=? WHERE id=?").run(...fields, id));
                    (await database.prepare("DELETE FROM store_indent_items WHERE indent_id=?").run(id));
                }
                else {
                    id = Number((await database.prepare("INSERT INTO store_indents (account_id, indent_date, reference_no, department, ordered_by, template_name, total) VALUES (?, ?, ?, ?, ?, ?, ?)").run(account.id, ...fields)).lastInsertRowid);
                }
                const insert = database.prepare("INSERT INTO store_indent_items (indent_id, item_id, store_name, item_name, unit, current_stock, quantity, rate, amount, remarks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
                for (const line of lines) {
                    (await insert.run(id, line.item.id, line.store, line.item.name, line.item.unit, line.item.currentStock, line.quantity, line.rate, line.amount, line.remarks));
                }
                (await database.exec("COMMIT"));
                (await sendJson(response, request.method === "PUT" ? 200 : 201, { id }));
            }
            catch {
                (await database.exec("ROLLBACK"));
                (await sendJson(response, 500, { error: "Could not save the store indent." }));
            }
            return;
        }
        if (pathname === "/api/global-items" && request.method === "GET") {
            const items = (await asyncMap((await database.prepare("SELECT id, item_code AS itemCode, item_name AS name, " +
                "classification, group_name AS groupName, category, unit, price, tax, status " +
                "FROM global_items WHERE owner_account_id=? ORDER BY id DESC").all(request.account.id)), async (item) => ({
                ...item,
                storeLinks: (await database.prepare("SELECT store_name AS storeName FROM global_item_store_links WHERE item_id = ? ORDER BY store_name").all(item.id)).map(link => link.storeName)
            })));
            (await sendJson(response, 200, items));
            return;
        }
        if (pathname === "/api/global-items" && request.method === "POST") {
            (await readJson(request).then(async (item) => {
                const name = String(item.name || "").trim();
                const price = Number(item.price ?? 0), tax = Number(item.tax ?? 0);
                if (!name) {
                    (await sendJson(response, 400, { error: "Item name is required." }));
                    return;
                }
                if (!Number.isFinite(price) || price < 0 || !Number.isFinite(tax) || tax < 0 || tax > 100) {
                    (await sendJson(response, 400, { error: "Enter a valid price and tax percentage (0–100)." }));
                    return;
                }
                try {
                    const nextNumber = (await database.nextNumber('global_items', 1000));
                    const itemCode = "ITM-" + String(nextNumber).padStart(4, "0");
                    const links = Array.isArray(item.storeLinks) ? [...new Set(item.storeLinks.map(String))] : [];
                    (await database.exec("BEGIN"));
                    const result = (await database.prepare("INSERT INTO global_items " +
                        "(item_code, item_name, classification, group_name, category, unit, status, price, tax, owner_account_id) " +
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(itemCode, name, String(item.classification || "").trim(), String(item.groupName || "").trim(), String(item.category || "").trim(), String(item.unit || "Nos").trim(), String(item.status || "Active").trim(), price, tax, request.account.id));
                    const insertLink = database.prepare("INSERT INTO global_item_store_links (item_id, store_name) VALUES (?, ?) ON CONFLICT DO NOTHING");
                    for (const storeName of links)
                        (await insertLink.run(result.lastInsertRowid, storeName));
                    (await database.exec("COMMIT"));
                    (await sendJson(response, 201, { itemCode, name }));
                }
                catch (error) {
                    try {
                        (await database.exec("ROLLBACK"));
                    }
                    catch { }
                    if (String(error.message).includes("UNIQUE")) {
                        (await sendJson(response, 409, { error: "That item code already exists." }));
                        return;
                    }
                    (await sendJson(response, 500, { error: "The item could not be saved." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        const itemRoute = pathname.match(/^\/api\/global-items\/([^/]+)$/);
        if (itemRoute && request.method === "PUT") {
            const itemCode = decodeURIComponent(itemRoute[1]);
            (await readJson(request).then(async (item) => {
                const name = String(item.name || "").trim();
                const unit = String(item.unit || "").trim();
                const price = Number(item.price ?? 0), tax = Number(item.tax ?? 0);
                if (!name || !unit) {
                    (await sendJson(response, 400, { error: "Item name and unit of measure are required." }));
                    return;
                }
                if (!Number.isFinite(price) || price < 0 || !Number.isFinite(tax) || tax < 0 || tax > 100) {
                    (await sendJson(response, 400, { error: "Enter a valid price and tax percentage (0–100)." }));
                    return;
                }
                const current = (await database.prepare("SELECT id FROM global_items WHERE item_code = ? AND owner_account_id = ?").get(itemCode, request.account.id));
                if (!current) {
                    (await sendJson(response, 404, { error: "Item not found." }));
                    return;
                }
                try {
                    (await database.exec("BEGIN"));
                    (await database.prepare("UPDATE global_items SET item_name = ?, classification = ?, " +
                        "group_name = ?, category = ?, unit = ?, status = ?, price = ?, tax = ? WHERE id = ?").run(name, String(item.classification || "").trim(), String(item.groupName || "").trim(), String(item.category || "").trim(), unit, String(item.status || "Active").trim(), price, tax, current.id));
                    (await database.prepare("DELETE FROM global_item_store_links WHERE item_id = ?").run(current.id));
                    const insertLink = database.prepare("INSERT INTO global_item_store_links (item_id, store_name) VALUES (?, ?) ON CONFLICT DO NOTHING");
                    const links = Array.isArray(item.storeLinks) ? [...new Set(item.storeLinks.map(String))] : [];
                    for (const storeName of links)
                        (await insertLink.run(current.id, storeName));
                    (await database.exec("COMMIT"));
                    (await sendJson(response, 200, { itemCode, name }));
                }
                catch {
                    try {
                        (await database.exec("ROLLBACK"));
                    }
                    catch { }
                    (await sendJson(response, 500, { error: "The item could not be updated." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        if (itemRoute && request.method === "DELETE") {
            const itemCode = decodeURIComponent(itemRoute[1]);
            const current = (await database.prepare("SELECT id FROM global_items WHERE item_code = ? AND owner_account_id = ?").get(itemCode, request.account.id));
            if (!current) {
                (await sendJson(response, 404, { error: "Item not found." }));
                return;
            }
            try {
                (await database.exec("BEGIN"));
                (await database.prepare("DELETE FROM global_item_store_links WHERE item_id = ?").run(current.id));
                (await database.prepare("DELETE FROM global_items WHERE id = ?").run(current.id));
                (await database.exec("COMMIT"));
                (await sendJson(response, 200, { itemCode, deleted: true }));
            }
            catch {
                try {
                    (await database.exec("ROLLBACK"));
                }
                catch { }
                (await sendJson(response, 500, { error: "The item could not be deleted." }));
            }
            return;
        }
        if (pathname === "/api/categories" && request.method === "GET") {
            (await sendJson(response, 200, (await database.prepare("SELECT id, category_name AS name, classification, property FROM store_categories ORDER BY id").all())));
            return;
        }
        if (pathname === "/api/categories" && request.method === "POST") {
            (await readJson(request).then(async (category) => {
                const name = String(category.name || "").trim();
                if (!name) {
                    (await sendJson(response, 400, { error: "Category name is required." }));
                    return;
                }
                try {
                    const result = (await database.prepare("INSERT INTO store_categories (category_name, classification, property, owner_account_id) VALUES (?, ?, ?, ?)").run(name, String(category.classification || "OTHERS").trim(), String(category.property || "B2BSupply").trim(), request.account.id));
                    (await sendJson(response, 201, { id: Number(result.lastInsertRowid), name }));
                }
                catch (error) {
                    (await sendJson(response, String(error.message).includes("UNIQUE") ? 409 : 500, { error: String(error.message).includes("UNIQUE") ? "That category already exists." : "The category could not be saved." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        const categoryRoute = pathname.match(/^\/api\/categories\/(\d+)$/);
        if (categoryRoute && request.method === "PUT") {
            const id = Number(categoryRoute[1]);
            (await readJson(request).then(async (category) => {
                const name = String(category.name || "").trim();
                if (!name) {
                    (await sendJson(response, 400, { error: "Category name is required." }));
                    return;
                }
                try {
                    const result = (await database.prepare("UPDATE store_categories SET category_name = ?, classification = ?, property = ? WHERE id = ?").run(name, String(category.classification || "OTHERS").trim(), String(category.property || "B2BSupply").trim(), id));
                    if (!result.changes) {
                        (await sendJson(response, 404, { error: "Category not found." }));
                        return;
                    }
                    (await sendJson(response, 200, { id, name }));
                }
                catch (error) {
                    (await sendJson(response, String(error.message).includes("UNIQUE") ? 409 : 500, { error: String(error.message).includes("UNIQUE") ? "That category already exists." : "The category could not be updated." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        if (categoryRoute && request.method === "DELETE") {
            const result = (await database.prepare("DELETE FROM store_categories WHERE id = ?").run(Number(categoryRoute[1])));
            if (!result.changes) {
                (await sendJson(response, 404, { error: "Category not found." }));
                return;
            }
            (await sendJson(response, 200, { deleted: true }));
            return;
        }
        if (pathname === "/api/suppliers" && request.method === "GET") {
            (await sendJson(response, 200, (await database.prepare("SELECT s.id,s.supplier_name AS name,s.phone_number AS phone,s.gst_number AS gstNumber,s.address,s.payment_mode AS paymentMode,a.id AS accountId,a.username,COALESCE(c.status,ci.status) AS connectionStatus FROM supplier_master s LEFT JOIN supplier_accounts a ON a.supplier_id=s.id AND a.role='customer' LEFT JOIN supplier_connections c ON c.supplier_master_id=s.id AND c.customer_account_id=? LEFT JOIN customer_invitations ci ON ci.customer_master_id=s.id AND ci.supplier_account_id=? ORDER BY s.id DESC").all(request.account.id, request.account.id))));
            return;
        }
        if (pathname === "/api/suppliers" && request.method === "POST") {
            (await readJson(request).then(async (supplier) => {
                const name = String(supplier.name || "").trim();
                const phone = String(supplier.phone || "").trim();
                const gstNumber = String(supplier.gstNumber || "").trim();
                const address = String(supplier.address || "").trim(), paymentMode = String(supplier.paymentMode || "").trim();
                if (!name || !phone || !gstNumber || !address || !["Credit", "Cash"].includes(paymentMode)) {
                    (await sendJson(response, 400, { error: "Complete all supplier fields and select Credit or Cash payment mode." }));
                    return;
                }
                try {
                    const result = (await database.prepare("INSERT INTO supplier_master (supplier_name, phone_number, gst_number, address, payment_mode, owner_account_id) VALUES (?, ?, ?, ?, ?, ?)").run(name, phone, gstNumber, address, paymentMode, request.account.id));
                    (await sendJson(response, 201, { id: Number(result.lastInsertRowid), name, phone, gstNumber, address, paymentMode }));
                }
                catch {
                    (await sendJson(response, 500, { error: "The supplier could not be saved." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        const supplierRoute = pathname.match(/^\/api\/suppliers\/(\d+)$/);
        if (supplierRoute && request.method === "PUT") {
            const id = Number(supplierRoute[1]);
            (await readJson(request).then(async (supplier) => {
                const name = String(supplier.name || "").trim(), phone = String(supplier.phone || "").trim(), gstNumber = String(supplier.gstNumber || "").trim(), address = String(supplier.address || "").trim(), paymentMode = String(supplier.paymentMode || "").trim();
                if (!name || !phone || !gstNumber || !address || !["Credit", "Cash"].includes(paymentMode)) {
                    (await sendJson(response, 400, { error: "Complete all supplier fields and select Credit or Cash payment mode." }));
                    return;
                }
                const result = (await database.prepare("UPDATE supplier_master SET supplier_name = ?, phone_number = ?, gst_number = ?, address = ?, payment_mode = ? WHERE id = ?").run(name, phone, gstNumber, address, paymentMode, id));
                if (!result.changes) {
                    (await sendJson(response, 404, { error: "Supplier not found." }));
                    return;
                }
                (await sendJson(response, 200, { id, name, phone, gstNumber, address, paymentMode }));
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        if (supplierRoute && request.method === "DELETE") {
            const result = (await database.prepare("DELETE FROM supplier_master WHERE id = ?").run(Number(supplierRoute[1])));
            if (!result.changes) {
                (await sendJson(response, 404, { error: "Supplier not found." }));
                return;
            }
            (await sendJson(response, 200, { deleted: true }));
            return;
        }
        if (pathname === "/api/supplier-item-mappings" && request.method === "GET") {
            const mappings = (await database.prepare("SELECT o.id, o.supplier_id AS supplierId, s.supplier_name AS supplierName, o.item_id AS itemId, i.item_code AS itemCode, i.item_name AS itemName, i.unit, i.category, o.store_name AS storeName, o.amount, o.tax_structure AS taxStructure FROM supplier_item_offers o JOIN supplier_master s ON s.id = o.supplier_id JOIN global_items i ON i.id = o.item_id WHERE o.owner_account_id=? AND i.owner_account_id=? ORDER BY s.supplier_name, i.item_name, o.store_name").all(request.account.id,request.account.id));
            (await sendJson(response, 200, mappings));
            return;
        }
        if (pathname === "/api/supplier-item-offers" && request.method === "GET") {
            const supplierId = Number(new URL(request.url, "http://" + host + ":" + port).searchParams.get("supplierId"));
            const offers = (await database.prepare("SELECT o.id, o.supplier_id AS supplierId, o.item_id AS itemId, i.item_code AS itemCode, i.item_name AS itemName, i.unit, o.store_name AS storeName, o.amount, o.tax_structure AS taxStructure FROM supplier_item_offers o JOIN global_items i ON i.id = o.item_id WHERE o.supplier_id = ? AND o.owner_account_id=? AND i.owner_account_id=? ORDER BY o.id").all(supplierId,request.account.id,request.account.id));
            (await sendJson(response, 200, offers));
            return;
        }
        if (pathname === "/api/supplier-item-offers" && request.method === "POST") {
            (await readJson(request).then(async (offer) => {
                const supplierId = Number(offer.supplierId), itemId = Number(offer.itemId), storeName = String(offer.storeName || "").trim(), amount = Number(offer.amount), taxStructure = String(offer.taxStructure || "").trim();
                if (!(await database.prepare("SELECT id FROM supplier_master WHERE id = ?").get(supplierId)) || !(await database.prepare("SELECT id FROM global_items WHERE id = ?").get(itemId)) || !storeName || !Number.isFinite(amount) || amount < 0 || !taxStructure) {
                    (await sendJson(response, 400, { error: "Enter a valid store, item, amount, and tax structure." }));
                    return;
                }
                if(await database.prepare('SELECT id FROM supplier_item_offers WHERE supplier_id=? AND item_id=? AND owner_account_id=? LIMIT 1').get(supplierId,itemId,request.account.id)){await sendJson(response,409,{error:'This item is already added. Edit the existing row.'});return;}
                try {
                    const result = (await database.prepare("INSERT INTO supplier_item_offers (supplier_id, item_id, store_name, amount, tax_structure, owner_account_id) VALUES (?, ?, ?, ?, ?, ?)").run(supplierId, itemId, storeName, amount, taxStructure, request.account.id));
                    (await sendJson(response, 201, { id: Number(result.lastInsertRowid) }));
                }
                catch (error) {
                    (await sendJson(response, String(error.message).includes("UNIQUE") ? 409 : 500, { error: String(error.message).includes("UNIQUE") ? "That item is already linked to this supplier and store." : "The supplier item could not be saved." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        const supplierOfferRoute = pathname.match(/^\/api\/supplier-item-offers\/(\d+)$/);
        if (supplierOfferRoute && request.method === "PUT") {
            const id = Number(supplierOfferRoute[1]);
            (await readJson(request).then(async (offer) => {
                const itemId = Number(offer.itemId), storeName = String(offer.storeName || "").trim(), amount = Number(offer.amount), taxStructure = String(offer.taxStructure || "").trim();
                if (!(await database.prepare("SELECT id FROM global_items WHERE id = ?").get(itemId)) || !storeName || !Number.isFinite(amount) || amount < 0 || !taxStructure) {
                    (await sendJson(response, 400, { error: "Enter a valid store, item, amount, and tax structure." }));
                    return;
                }
                const current=await database.prepare('SELECT supplier_id FROM supplier_item_offers WHERE id=? AND owner_account_id=?').get(id,request.account.id);
                if(current&&await database.prepare('SELECT id FROM supplier_item_offers WHERE supplier_id=? AND item_id=? AND owner_account_id=? AND id<>? LIMIT 1').get(current.supplier_id,itemId,request.account.id,id)){await sendJson(response,409,{error:'This item is already added. Edit the existing row.'});return;}
                try {
                    const result = (await database.prepare("UPDATE supplier_item_offers SET item_id = ?, store_name = ?, amount = ?, tax_structure = ? WHERE id = ?").run(itemId, storeName, amount, taxStructure, id));
                    if (!result.changes) {
                        (await sendJson(response, 404, { error: "Supplier item not found." }));
                        return;
                    }
                    (await sendJson(response, 200, { id }));
                }
                catch (error) {
                    (await sendJson(response, String(error.message).includes("UNIQUE") ? 409 : 500, { error: String(error.message).includes("UNIQUE") ? "That item is already linked to this supplier and store." : "The supplier item could not be updated." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        if (supplierOfferRoute && request.method === "DELETE") {
            const result = (await database.prepare("DELETE FROM supplier_item_offers WHERE id = ?").run(Number(supplierOfferRoute[1])));
            if (!result.changes) {
                (await sendJson(response, 404, { error: "Supplier item not found." }));
                return;
            }
            (await sendJson(response, 200, { deleted: true }));
            return;
        }
        const supplierGroupRoute = pathname.match(/^\/api\/supplier-item-groups\/(\d+)$/);
        if (supplierGroupRoute && request.method === "PUT") {
            const supplierId = Number(supplierGroupRoute[1]);
            (await readJson(request).then(async (payload) => {
                const itemIds = Array.isArray(payload.itemIds) ? [...new Set(payload.itemIds.map(Number))] : [];
                if (!(await database.prepare("SELECT id FROM supplier_master WHERE id = ?").get(supplierId))) {
                    (await sendJson(response, 404, { error: "Supplier not found." }));
                    return;
                }
                if (!itemIds.length || (await asyncSome(itemIds, async (id) => !Number.isInteger(id) || !(await database.prepare("SELECT id FROM global_items WHERE id = ?").get(id))))) {
                    (await sendJson(response, 400, { error: "Select at least one valid global item." }));
                    return;
                }
                try {
                    (await database.exec("BEGIN"));
                    const existingIds = new Set((await database.prepare("SELECT DISTINCT item_id AS itemId FROM supplier_item_offers WHERE supplier_id = ? AND owner_account_id = ?").all(supplierId, request.account.id)).map(row => row.itemId));
                    const keep = new Set(itemIds);
                    const existing = (await database.prepare("SELECT DISTINCT item_id AS itemId FROM supplier_item_offers WHERE supplier_id = ?").all(supplierId));
                    const remove = database.prepare("DELETE FROM supplier_item_offers WHERE supplier_id = ? AND item_id = ? AND owner_account_id = ?");
                    for (const row of existing)
                        if (!keep.has(row.itemId))
                            (await remove.run(supplierId, row.itemId, request.account.id));
                    const insert = database.prepare("INSERT INTO supplier_item_offers (supplier_id, item_id, store_name, amount, tax_structure, owner_account_id) SELECT ?, id, 'FOOD STORE', price, 'GST @ 5%', ? FROM global_items WHERE id = ?");
                    for (const itemId of itemIds)
                        if (!existingIds.has(itemId))
                            (await insert.run(supplierId, request.account.id, itemId));
                    (await database.exec("COMMIT"));
                    (await sendJson(response, 200, { supplierId, itemCount: itemIds.length }));
                }
                catch {
                    try {
                        (await database.exec("ROLLBACK"));
                    }
                    catch { }
                    (await sendJson(response, 500, { error: "Supplier items could not be saved." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        if (supplierGroupRoute && request.method === "DELETE") {
            const result = (await database.prepare("DELETE FROM supplier_item_offers WHERE supplier_id = ? AND owner_account_id = ?").run(Number(supplierGroupRoute[1]), request.account.id));
            if (!result.changes) {
                (await sendJson(response, 404, { error: "Supplier has no linked items." }));
                return;
            }
            (await sendJson(response, 200, { deleted: true }));
            return;
        }
        if (pathname === "/api/purchase-history" && request.method === "GET") {
            const itemId = Number(new URL(request.url, "http://" + host + ":" + port).searchParams.get("itemId"));
            if (!Number.isInteger(itemId) || itemId < 1) {
                (await sendJson(response, 400, { error: "A valid item is required." }));
                return;
            }
            const history = (await database.prepare("SELECT purchase_orders.po_date AS date, purchase_orders.po_no AS invoiceNo, purchase_orders.supplier AS supplierName, purchase_order_items.rate, purchase_order_items.quantity FROM purchase_order_items JOIN purchase_orders ON purchase_orders.id = purchase_order_items.purchase_order_id WHERE purchase_order_items.item_id = ? AND purchase_orders.supplier_account_id = ? ORDER BY purchase_orders.po_date DESC, purchase_orders.id DESC LIMIT 50").all(itemId, request.account.id));
            (await sendJson(response, 200, history));
            return;
        }
        if (pathname === "/api/goods-received-notes" && request.method === "GET") {
            const records = (await database.prepare(`SELECT goods_received_notes.id, goods_received_notes.grn_no AS grnNo, goods_received_notes.grn_date AS grnDate, goods_received_notes.property, goods_received_notes.purchase_order_id AS purchaseOrderId, goods_received_notes.supplier, goods_received_notes.received_by AS receivedBy, goods_received_notes.dc_no AS dcNo, goods_received_notes.login, (SELECT payment_terms FROM purchase_orders WHERE id = goods_received_notes.purchase_order_id) AS paymentMode, goods_received_notes.item_amount AS itemAmount, goods_received_notes.discount, goods_received_notes.net_amount AS netAmount, goods_received_notes.tax_amount AS taxAmount, goods_received_notes.total_amount AS totalAmount, goods_received_notes.transport, goods_received_notes.misc, goods_received_notes.bill_amount AS billAmount, EXISTS(SELECT 1 FROM purchase_invoices WHERE purchase_invoices.grn_id = goods_received_notes.id) AS hasPurchaseInvoice, EXISTS(${savedCustomerInvoiceForOrder} AND (((invoice.snapshot::jsonb ->> 'sourceId')::integer) IS NULL OR ((invoice.snapshot::jsonb ->> 'sourceType')='GRN' AND ((invoice.snapshot::jsonb ->> 'sourceId')::integer)=goods_received_notes.id))) AS hasCustomerInvoice, COALESCE((SELECT string_agg((goods_received_note_items.purchase_order_item_id)::text, ',') FROM goods_received_note_items WHERE goods_received_note_items.grn_id = goods_received_notes.id AND goods_received_note_items.received_quantity > 0), '') AS purchaseOrderItemIds FROM goods_received_notes JOIN purchase_orders AS orders ON orders.id=goods_received_notes.purchase_order_id ORDER BY goods_received_notes.id DESC`).all());
            (await sendJson(response, 200, (await withPurchaseInvoiceTracking(request.account, records))));
            return;
        }
        const pendingGrnRoute = pathname.match(/^\/api\/goods-received-notes\/pending\/(\d+)$/);
        if (pendingGrnRoute && request.method === "DELETE") {
            const orderId = Number(pendingGrnRoute[1]);
            if ((await database.prepare("SELECT id FROM goods_received_notes WHERE purchase_order_id=?").get(orderId))) {
                (await sendJson(response, 409, { error: "This order now has a saved Goods Received Note. Refresh the list." }));
                return;
            }
            (await database.prepare("INSERT INTO grn_pending_dismissals (account_id, purchase_order_id) VALUES (?, ?) ON CONFLICT DO NOTHING")
                .run(request.account.id, orderId));
            (await sendJson(response, 200, { dismissed: true }));
            return;
        }
        const grnRoute = pathname.match(/^\/api\/goods-received-notes\/(\d+)$/);
        if (grnRoute && request.method === "GET") {
            const id = Number(grnRoute[1]), grn = (await database.prepare("SELECT id, grn_no AS grnNo, grn_date AS grnDate, property, purchase_order_id AS purchaseOrderId, supplier, received_by AS receivedBy, dc_no AS dcNo, login, item_amount AS itemAmount, discount, net_amount AS netAmount, tax_amount AS taxAmount, total_amount AS totalAmount, transport, misc, bill_amount AS billAmount FROM goods_received_notes WHERE id = ?").get(id));
            if (!grn) {
                (await sendJson(response, 404, { error: "Goods received note not found." }));
                return;
            }
            grn.poNo = (await database.prepare("SELECT po_no AS poNo FROM purchase_orders WHERE id = ?").get(grn.purchaseOrderId))?.poNo || "";
            grn.lines = (await database.prepare("SELECT goods_received_note_items.id, goods_received_note_items.purchase_order_item_id AS purchaseOrderItemId, goods_received_note_items.store_name AS storeName, goods_received_note_items.item_id AS itemId, global_items.item_name AS itemName, goods_received_note_items.unit, goods_received_note_items.rate, goods_received_note_items.order_quantity AS orderQuantity, goods_received_note_items.received_quantity AS receivedQuantity, goods_received_note_items.net_amount AS netAmount, goods_received_note_items.tax_name AS taxName, goods_received_note_items.tax_percent AS taxPercent, goods_received_note_items.tax_amount AS taxAmount, goods_received_note_items.amount FROM goods_received_note_items JOIN global_items ON global_items.id = goods_received_note_items.item_id WHERE goods_received_note_items.grn_id = ? ORDER BY goods_received_note_items.id").all(id));
            (await sendJson(response, 200, (await withPurchaseInvoiceTracking(request.account, [grn]))[0]));
            return;
        }
        if (grnRoute && request.method === "PUT") {
            const id = Number(grnRoute[1]);
            (await readJson(request).then(async (payload) => {
                const grn = (await database.prepare("SELECT id, grn_no AS grnNo, purchase_order_id AS purchaseOrderId FROM goods_received_notes WHERE id = ?").get(id));
                if (!grn) {
                    (await sendJson(response, 404, { error: "Goods received note not found." }));
                    return;
                }
                if ((await receiptHasIssuedItems(id))) {
                    (await sendJson(response, 409, { error: "This goods received note has items recorded in Direct Issue." }));
                    return;
                }
                if ((await hasSavedCustomerInvoice(grn.purchaseOrderId, 'GRN', id)) || (await database.prepare("SELECT id FROM purchase_invoices WHERE grn_id = ?").get(id))) {
                    (await sendJson(response, 409, { error: "This goods received note is locked because a purchase invoice has been saved." }));
                    return;
                }
                const grnDate = String(payload.grnDate || "").trim(), property = String(payload.property || "").trim(), supplier = String(payload.supplier || "").trim(), receivedBy = String(payload.receivedBy || "").trim(), inputs = Array.isArray(payload.lines) ? payload.lines : [];
                if (!grnDate || !property || !supplier || !receivedBy || Number(payload.purchaseOrderId) !== grn.purchaseOrderId || !inputs.length) {
                    (await sendJson(response, 400, { error: "Complete the required GRN details. The linked purchase order cannot be changed." }));
                    return;
                }
                const poLines = (await database.prepare("SELECT id, store_name AS storeName, item_id AS itemId, unit, rate, quantity AS orderQuantity, tax_name AS taxName, tax_percent AS taxPercent FROM purchase_order_items WHERE purchase_order_id = ? ORDER BY id").all(grn.purchaseOrderId)), sources = new Map(poLines.map(line => [line.id, line])), issued = new Set((await database.prepare("SELECT DISTINCT purchase_order_item_id AS id FROM direct_issue_items WHERE issue_quantity > 0").all()).map(line => line.id)), normalized = [];
                let itemAmount = 0, taxAmount = 0;
                for (const input of inputs) {
                    const source = sources.get(Number(input.purchaseOrderItemId)), receivedQuantity = Number(input.receivedQuantity);
                    if (source && issued.has(source.id)) {
                        (await sendJson(response, 409, { error: "An item already saved in Direct Issue cannot be received." }));
                        return;
                    }
                    if (!source || !Number.isFinite(receivedQuantity) || receivedQuantity < 0 || receivedQuantity > source.orderQuantity || normalized.some(line => line.id === source.id)) {
                        (await sendJson(response, 400, { error: "Enter valid received quantities for the purchase order items." }));
                        return;
                    }
                    const netAmount = decimalMultiply(source.rate, receivedQuantity), lineTax = decimalDivide(decimalMultiply(netAmount, source.taxPercent), 100);
                    itemAmount = decimalAdd(itemAmount, netAmount);
                    taxAmount = decimalAdd(taxAmount, lineTax);
                    normalized.push({ ...source, receivedQuantity, netAmount, taxAmount: lineTax, amount: decimalAdd(netAmount, lineTax) });
                }
                if (!normalized.some(line => line.receivedQuantity > 0)) {
                    (await sendJson(response, 400, { error: "Enter a received quantity greater than zero." }));
                    return;
                }
                const discount = Number(payload.discount || 0), transport = Number(payload.transport || 0), misc = Number(payload.misc || 0);
                if (![discount, transport, misc].every(Number.isFinite) || discount < 0 || discount > itemAmount || transport < 0 || misc < 0) {
                    (await sendJson(response, 400, { error: "Enter valid discount, transport, and miscellaneous amounts." }));
                    return;
                }
                const netAmount = decimalSubtract(itemAmount, discount), totalAmount = decimalAdd(netAmount, taxAmount), billAmount = decimalAdd(decimalAdd(totalAmount, transport), misc);
                try {
                    (await database.exec("BEGIN"));
                    (await database.prepare("UPDATE goods_received_notes SET grn_date = ?, property = ?, supplier = ?, received_by = ?, dc_no = ?, login = ?, item_amount = ?, discount = ?, net_amount = ?, tax_amount = ?, total_amount = ?, transport = ?, misc = ?, bill_amount = ? WHERE id = ?").run(grnDate, property, supplier, receivedBy, String(payload.dcNo || "").trim(), String(payload.login || "B2BSupply").trim(), itemAmount, discount, netAmount, taxAmount, totalAmount, transport, misc, billAmount, id));
                    (await database.prepare("DELETE FROM goods_received_note_items WHERE grn_id = ?").run(id));
                    const insert = database.prepare("INSERT INTO goods_received_note_items (grn_id, purchase_order_item_id, store_name, item_id, unit, rate, order_quantity, received_quantity, net_amount, tax_name, tax_percent, tax_amount, amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
                    for (const line of normalized)
                        (await insert.run(id, line.id, line.storeName, line.itemId, line.unit, line.rate, line.orderQuantity, line.receivedQuantity, line.netAmount, line.taxName, line.taxPercent, line.taxAmount, line.amount));
                    (await database.exec("COMMIT"));
                    (await sendJson(response, 200, { id, grnNo: grn.grnNo, updated: true, itemAmount, discount, netAmount, taxAmount, totalAmount, billAmount }));
                }
                catch (error) {
                    try {
                        (await database.exec("ROLLBACK"));
                    }
                    catch { }
                    (await sendJson(response, 500, { error: error.message || "The GRN could not be updated." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        if (grnRoute && request.method === "DELETE") {
            const id = Number(grnRoute[1]), grn = (await database.prepare("SELECT purchase_order_id AS purchaseOrderId FROM goods_received_notes WHERE id = ?").get(id));
            if (!grn) {
                (await sendJson(response, 404, { error: "Goods received note not found." }));
                return;
            }
            if ((await receiptHasIssuedItems(id))) {
                (await sendJson(response, 409, { error: "This goods received note has items recorded in Direct Issue." }));
                return;
            }
            if ((await hasSavedCustomerInvoice(grn.purchaseOrderId, 'GRN', id)) || (await database.prepare("SELECT id FROM purchase_invoices WHERE grn_id = ?").get(id))) {
                (await sendJson(response, 409, { error: "This goods received note is locked because a purchase invoice has been saved." }));
                return;
            }
            try {
                (await database.exec("BEGIN"));
                (await database.prepare("DELETE FROM goods_received_note_items WHERE grn_id = ?").run(id));
                (await database.prepare("DELETE FROM goods_received_notes WHERE id = ?").run(id));
                (await database.exec("COMMIT"));
                (await sendJson(response, 200, { deleted: true }));
            }
            catch (error) {
                try {
                    (await database.exec("ROLLBACK"));
                }
                catch { }
                (await sendJson(response, 500, { error: error.message || "The GRN could not be deleted." }));
            }
            return;
        }
        if (pathname === "/api/goods-received-notes" && request.method === "POST") {
            (await readJson(request).then(async (payload) => {
                const purchaseOrderId = Number(payload.purchaseOrderId), po = (await database.prepare("SELECT id, po_no FROM purchase_orders WHERE id = ?").get(purchaseOrderId)), grnDate = String(payload.grnDate || "").trim(), property = String(payload.property || "").trim(), supplier = String(payload.supplier || "").trim(), receivedBy = String(payload.receivedBy || "").trim(), lines = Array.isArray(payload.lines) ? payload.lines : [];
                if (!po || !grnDate || !property || !supplier || !receivedBy || !lines.length) {
                    (await sendJson(response, 400, { error: "Select a purchase order and complete the GRN details." }));
                    return;
                }
                if ((await database.prepare("SELECT id FROM goods_received_notes WHERE purchase_order_id = ?").get(purchaseOrderId))) {
                    (await sendJson(response, 409, { error: "A goods received note already exists for this purchase order." }));
                    return;
                }
                const poLines = (await database.prepare("SELECT id, store_name AS storeName, item_id AS itemId, unit, rate, quantity AS orderQuantity, tax_name AS taxName, tax_percent AS taxPercent FROM purchase_order_items WHERE purchase_order_id = ? ORDER BY id").all(purchaseOrderId)), poLineMap = new Map(poLines.map(line => [line.id, line])), issuedItemIds = new Set((await database.prepare("SELECT DISTINCT purchase_order_item_id AS id FROM direct_issue_items WHERE issue_quantity > 0").all()).map(line => line.id));
                let itemAmount = 0, taxAmount = 0;
                const normalized = [];
                for (const input of lines) {
                    const source = poLineMap.get(Number(input.purchaseOrderItemId)), receivedQuantity = Number(input.receivedQuantity);
                    if (source && issuedItemIds.has(source.id)) {
                        (await sendJson(response, 409, { error: "An item already saved in Direct Issue cannot be received again." }));
                        return;
                    }
                    if (!source || !Number.isFinite(receivedQuantity) || receivedQuantity < 0 || receivedQuantity > source.orderQuantity || normalized.some(line => line.id === source.id)) {
                        (await sendJson(response, 400, { error: "Enter valid received quantities for the selected purchase order items." }));
                        return;
                    }
                    const net = decimalMultiply(source.rate, receivedQuantity), tax = decimalDivide(decimalMultiply(net, source.taxPercent), 100);
                    itemAmount = decimalAdd(itemAmount, net);
                    taxAmount = decimalAdd(taxAmount, tax);
                    normalized.push({ ...source, receivedQuantity, netAmount: net, taxAmount: tax, amount: decimalAdd(net, tax) });
                }
                if (!normalized.some(line => line.receivedQuantity > 0)) {
                    (await sendJson(response, 400, { error: "Enter a received quantity greater than zero." }));
                    return;
                }
                const discount = Number(payload.discount || 0), transport = Number(payload.transport || 0), misc = Number(payload.misc || 0);
                if (![discount, transport, misc].every(Number.isFinite) || discount < 0 || discount > itemAmount || transport < 0 || misc < 0) {
                    (await sendJson(response, 400, { error: "Enter valid discount, transport, and miscellaneous amounts." }));
                    return;
                }
                const netAmount = decimalSubtract(itemAmount, discount), totalAmount = decimalAdd(netAmount, taxAmount), billAmount = decimalAdd(decimalAdd(totalAmount, transport), misc);
                try {
                    (await database.exec("BEGIN"));
                    const next = (await database.nextNumber('goods_received_notes', 758)), grnNo = String(next);
                    const result = (await database.prepare("INSERT INTO goods_received_notes (grn_no, grn_date, property, purchase_order_id, supplier, received_by, dc_no, login, item_amount, discount, net_amount, tax_amount, total_amount, transport, misc, bill_amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(grnNo, grnDate, property, purchaseOrderId, supplier, receivedBy, String(payload.dcNo || "").trim(), String(payload.login || "B2BSupply").trim(), itemAmount, discount, netAmount, taxAmount, totalAmount, transport, misc, billAmount));
                    const insert = database.prepare("INSERT INTO goods_received_note_items (grn_id, purchase_order_item_id, store_name, item_id, unit, rate, order_quantity, received_quantity, net_amount, tax_name, tax_percent, tax_amount, amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
                    for (const line of normalized)
                        (await insert.run(result.lastInsertRowid, line.id, line.storeName, line.itemId, line.unit, line.rate, line.orderQuantity, line.receivedQuantity, line.netAmount, line.taxName, line.taxPercent, line.taxAmount, line.amount));
                    (await database.exec("COMMIT"));
                    (await sendJson(response, 201, { id: Number(result.lastInsertRowid), grnNo, grnDate, purchaseOrderId, poNo: po.po_no, itemAmount, discount, netAmount, taxAmount, totalAmount, billAmount }));
                }
                catch (error) {
                    try {
                        (await database.exec("ROLLBACK"));
                    }
                    catch { }
                    (await sendJson(response, 500, { error: error.message || "The goods received note could not be saved." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        if (pathname === "/api/purchase-invoices" && request.method === "GET") {
            const records = (await database.prepare("SELECT purchase_invoices.id, purchase_invoices.invoice_no AS invoiceNo, purchase_invoices.supplier_invoice_no AS supplierInvoiceNo, purchase_invoices.invoice_date AS invoiceDate, purchase_invoices.property, purchase_invoices.grn_id AS grnId, goods_received_notes.grn_no AS grnNo, COALESCE(purchase_invoices.purchase_order_id, goods_received_notes.purchase_order_id) AS purchaseOrderId, purchase_orders.po_no AS poNo, purchase_invoices.supplier, purchase_invoices.received_by AS receivedBy, purchase_invoices.login, purchase_orders.payment_terms AS paymentMode,purchase_orders.customer_request AS customerRequest,purchase_orders.status AS orderStatus,EXISTS(SELECT 1 FROM invoice_confirmations c WHERE c.purchase_order_id=purchase_orders.id) AS hasReceiptConfirmation, purchase_invoices.item_amount AS itemAmount, purchase_invoices.discount, purchase_invoices.net_amount AS netAmount, purchase_invoices.tax_amount AS taxAmount, purchase_invoices.total_amount AS totalAmount, purchase_invoices.transport, purchase_invoices.misc, purchase_invoices.bill_amount AS billAmount, EXISTS(SELECT 1 FROM goods_received_notes received WHERE received.purchase_order_id=purchase_orders.id OR received.id=purchase_invoices.grn_id) AS hasGrn FROM purchase_invoices LEFT JOIN goods_received_notes ON goods_received_notes.id = purchase_invoices.grn_id LEFT JOIN purchase_orders ON purchase_orders.id = COALESCE(purchase_invoices.purchase_order_id, goods_received_notes.purchase_order_id) ORDER BY purchase_invoices.id DESC").all());
            const shared=await sharedInvoices(database,request.account);
            const covered=new Set(shared.map(invoice=>invoice.purchaseOrderId));
            await sendJson(response,200,[...records.filter(record=>!covered.has(record.purchaseOrderId)).map(record=>({...record,invoiceStatus:record.orderStatus==='Closed'?'Closed':record.customerRequest?'Provisional':'Issued'})),...shared]);
            return;
        }
        const purchaseInvoiceRoute = pathname.match(/^\/api\/purchase-invoices\/(\d+)$/);
        if (purchaseInvoiceRoute && request.method === "GET") {
            const id = Number(purchaseInvoiceRoute[1]), invoice = (await database.prepare("SELECT purchase_invoices.id, purchase_invoices.invoice_no AS invoiceNo, purchase_invoices.supplier_invoice_no AS supplierInvoiceNo, purchase_invoices.invoice_date AS invoiceDate, purchase_invoices.property, purchase_invoices.grn_id AS grnId, goods_received_notes.grn_no AS grnNo, COALESCE(purchase_invoices.purchase_order_id, goods_received_notes.purchase_order_id) AS purchaseOrderId, purchase_orders.po_no AS poNo, purchase_invoices.supplier, purchase_invoices.received_by AS receivedBy, purchase_invoices.login, purchase_orders.payment_terms AS paymentMode,purchase_orders.customer_request AS customerRequest,purchase_orders.status AS orderStatus,EXISTS(SELECT 1 FROM invoice_confirmations c WHERE c.purchase_order_id=purchase_orders.id) AS hasReceiptConfirmation, purchase_invoices.item_amount AS itemAmount, purchase_invoices.discount, purchase_invoices.net_amount AS netAmount, purchase_invoices.tax_amount AS taxAmount, purchase_invoices.total_amount AS totalAmount, purchase_invoices.transport, purchase_invoices.misc, purchase_invoices.bill_amount AS billAmount, EXISTS(SELECT 1 FROM goods_received_notes received WHERE received.purchase_order_id=purchase_orders.id OR received.id=purchase_invoices.grn_id) AS hasGrn FROM purchase_invoices LEFT JOIN goods_received_notes ON goods_received_notes.id = purchase_invoices.grn_id LEFT JOIN purchase_orders ON purchase_orders.id = COALESCE(purchase_invoices.purchase_order_id, goods_received_notes.purchase_order_id) WHERE purchase_invoices.id = ?").get(id));
            if (!invoice) {
                (await sendJson(response, 404, { error: "Purchase invoice not found." }));
                return;
            }
            invoice.invoiceStatus=invoice.hasReceiptConfirmation?'Archived provisional':invoice.orderStatus==='Closed'?'Closed':invoice.customerRequest?'Provisional':'Issued';
            invoice.lines = (await database.prepare("SELECT purchase_invoice_items.id, purchase_invoice_items.grn_item_id AS grnItemId, purchase_invoice_items.store_name AS storeName, global_items.item_name AS itemName, purchase_invoice_items.item_id AS itemId, purchase_invoice_items.unit, purchase_invoice_items.rate, purchase_invoice_items.received_quantity AS receivedQuantity, purchase_invoice_items.net_amount AS netAmount, purchase_invoice_items.tax_name AS taxName, purchase_invoice_items.tax_percent AS taxPercent, purchase_invoice_items.tax_amount AS taxAmount, purchase_invoice_items.amount FROM purchase_invoice_items JOIN global_items ON global_items.id = purchase_invoice_items.item_id WHERE purchase_invoice_items.invoice_id = ? ORDER BY purchase_invoice_items.id").all(id));
            (await sendJson(response, 200, invoice));
            return;
        }
        if(purchaseInvoiceRoute && request.account.role==='supplier' && ['PUT','DELETE'].includes(request.method)){
            const received=await database.prepare('SELECT i.id FROM purchase_invoices i WHERE i.id=? AND (EXISTS(SELECT 1 FROM goods_received_notes g WHERE g.id=i.grn_id OR g.purchase_order_id=i.purchase_order_id) OR EXISTS(SELECT 1 FROM invoice_confirmations c WHERE c.purchase_order_id=i.purchase_order_id))').get(Number(purchaseInvoiceRoute[1]));
            if(received){await sendJson(response,409,{error:'This invoice is view-only because a GRN has been saved.'});return;}
        }
        if (purchaseInvoiceRoute && request.method === "PUT") {
            const id = Number(purchaseInvoiceRoute[1]);
            (await readJson(request).then(async (payload) => {
                const invoice = (await database.prepare("SELECT id, grn_id AS grnId, purchase_order_id AS purchaseOrderId FROM purchase_invoices WHERE id = ?").get(id));
                if (!invoice) {
                    (await sendJson(response, 404, { error: "Purchase invoice not found." }));
                    return;
                }
                const invoiceDate = String(payload.invoiceDate || "").trim(), supplierInvoiceNo = String(payload.supplierInvoiceNo || "").trim();
                if (!invoiceDate || !supplierInvoiceNo || (invoice.purchaseOrderId ? Number(payload.purchaseOrderId) !== invoice.purchaseOrderId : Number(payload.grnId) !== invoice.grnId)) {
                    (await sendJson(response, 400, { error: "Enter a date and supplier invoice number. The linked source cannot be changed." }));
                    return;
                }
                const lines = (await database.prepare("SELECT net_amount AS netAmount, tax_amount AS taxAmount FROM purchase_invoice_items WHERE invoice_id = ?").all(id)), itemAmount = lines.reduce((sum, line) => decimalAdd(sum, Number(line.netAmount)), 0), taxAmount = lines.reduce((sum, line) => decimalAdd(sum, Number(line.taxAmount)), 0), discount = Number(payload.discount || 0), transport = Number(payload.transport || 0), misc = Number(payload.misc || 0);
                if (![discount, transport, misc].every(Number.isFinite) || discount < 0 || discount > itemAmount || transport < 0 || misc < 0) {
                    (await sendJson(response, 400, { error: "Enter valid discount, transport, and miscellaneous amounts." }));
                    return;
                }
                const netAmount = decimalSubtract(itemAmount, discount), totalAmount = decimalAdd(netAmount, taxAmount), billAmount = decimalAdd(decimalAdd(totalAmount, transport), misc);
                (await database.prepare("UPDATE purchase_invoices SET invoice_date = ?, supplier_invoice_no = ?, login = ?, item_amount = ?, discount = ?, net_amount = ?, tax_amount = ?, total_amount = ?, transport = ?, misc = ?, bill_amount = ? WHERE id = ?").run(invoiceDate, supplierInvoiceNo, String(payload.login || "B2BSupply").trim(), itemAmount, discount, netAmount, taxAmount, totalAmount, transport, misc, billAmount, id));
                (await sendJson(response, 200, { id, updated: true, itemAmount, discount, netAmount, taxAmount, totalAmount, billAmount }));
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        if (purchaseInvoiceRoute && request.method === "DELETE") {
            const id = Number(purchaseInvoiceRoute[1]);
            if (!(await database.prepare("SELECT id FROM purchase_invoices WHERE id = ?").get(id))) {
                (await sendJson(response, 404, { error: "Purchase invoice not found." }));
                return;
            }
            try {
                (await database.exec("BEGIN"));
                (await database.prepare("DELETE FROM purchase_invoice_items WHERE invoice_id = ?").run(id));
                (await database.prepare("DELETE FROM purchase_invoices WHERE id = ?").run(id));
                (await database.exec("COMMIT"));
                (await sendJson(response, 200, { deleted: true }));
            }
            catch (error) {
                try {
                    (await database.exec("ROLLBACK"));
                }
                catch { }
                (await sendJson(response, 500, { error: error.message || "The purchase invoice could not be deleted." }));
            }
            return;
        }
        if (pathname === "/api/purchase-invoices" && request.method === "POST") {
            (await readJson(request).then(async (payload) => {
                const orderId = Number(payload.purchaseOrderId) || null;
                const grnId = orderId ? null : Number(payload.grnId);
                const source = (await invoiceSource(orderId, grnId));
                const invoiceDate = String(payload.invoiceDate || '').trim();
                const supplierInvoiceNo = String(payload.supplierInvoiceNo || '').trim();
                if (!source || !invoiceDate || !supplierInvoiceNo || !source.lines.length) {
                    (await sendJson(response, 400, { error: 'Select a customer order with items and enter the invoice date and customer invoice number.' }));
                    return;
                }
                const linkedOrderId = orderId || (await database.prepare('SELECT purchase_order_id AS id FROM goods_received_notes WHERE id = ?').get(grnId)).id;
                if ((await orderHasInvoice(linkedOrderId))) {
                    (await sendJson(response, 409, { error: 'A customer invoice already exists for this customer order.' }));
                    return;
                }
                const lines = source.lines;
                const discount = Number(payload.discount || 0), transport = Number(payload.transport || 0), misc = Number(payload.misc || 0);
                const itemAmount = lines.reduce((sum, line) => decimalAdd(sum, Number(line.netAmount)), 0), taxAmount = lines.reduce((sum, line) => decimalAdd(sum, Number(line.taxAmount)), 0);
                if (![discount, transport, misc].every(Number.isFinite) || discount < 0 || discount > itemAmount || transport < 0 || misc < 0) {
                    (await sendJson(response, 400, { error: 'Enter valid discount, transport, and miscellaneous amounts.' }));
                    return;
                }
                const netAmount = decimalSubtract(itemAmount, discount), totalAmount = decimalAdd(netAmount, taxAmount), billAmount = decimalAdd(decimalAdd(totalAmount, transport), misc);
                try {
                    (await database.exec('BEGIN'));
                    const next = (await database.nextNumber('purchase_invoices', 0));
                    const invoiceNo = String(next);
                    const result = (await database.prepare('INSERT INTO purchase_invoices (invoice_no, supplier_invoice_no, invoice_date, property, grn_id, purchase_order_id, supplier, received_by, login, item_amount, discount, net_amount, tax_amount, total_amount, transport, misc, bill_amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(invoiceNo, supplierInvoiceNo, invoiceDate, source.property, grnId, orderId, source.supplier, source.receivedBy, String(payload.login || 'B2BSupply').trim(), itemAmount, discount, netAmount, taxAmount, totalAmount, transport, misc, billAmount));
                    const insert = database.prepare('INSERT INTO purchase_invoice_items (invoice_id, grn_item_id, purchase_order_item_id, store_name, item_id, unit, rate, received_quantity, net_amount, tax_name, tax_percent, tax_amount, amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
                    for (const line of lines)
                        (await insert.run(result.lastInsertRowid, orderId ? null : line.id, orderId ? line.id : null, line.storeName, line.itemId, line.unit, line.rate, line.receivedQuantity, line.netAmount, line.taxName, line.taxPercent, line.taxAmount, line.amount));
                    (await database.exec('COMMIT'));
                    (await sendJson(response, 201, { id: Number(result.lastInsertRowid), invoiceNo, purchaseOrderId: linkedOrderId, poNo: source.poNo, grnId, itemAmount, discount, netAmount, taxAmount, totalAmount, billAmount }));
                }
                catch (error) {
                    try {
                        (await database.exec('ROLLBACK'));
                    }
                    catch { }
                    (await sendJson(response, 400, { error: error.message || 'The customer invoice could not be saved.' }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        if (pathname === "/api/direct-issues" && request.method === "GET") {
            const issues = (await database.prepare("SELECT direct_issues.id, direct_issues.di_no AS diNo, direct_issues.di_date AS diDate, direct_issues.property, direct_issues.purchase_order_id AS purchaseOrderId, purchase_orders.po_no AS poNo, direct_issues.supplier, direct_issues.received_by AS receivedBy, direct_issues.department, direct_issues.dc_no AS dcNo, direct_issues.login, purchase_orders.payment_terms AS paymentMode, direct_issues.item_amount AS itemAmount, direct_issues.tax_amount AS taxAmount, direct_issues.total_amount AS totalAmount, EXISTS(SELECT 1 FROM purchase_invoices LEFT JOIN goods_received_notes ON goods_received_notes.id = purchase_invoices.grn_id WHERE COALESCE(purchase_invoices.purchase_order_id, goods_received_notes.purchase_order_id) = direct_issues.purchase_order_id) AS hasPurchaseInvoice, (SELECT COUNT(*) FROM direct_issue_items WHERE direct_issue_id = direct_issues.id) AS itemCount, COALESCE((SELECT string_agg((direct_issue_items.purchase_order_item_id)::text, ',') FROM direct_issue_items WHERE direct_issue_items.direct_issue_id = direct_issues.id AND direct_issue_items.issue_quantity > 0), '') AS purchaseOrderItemIds FROM direct_issues JOIN purchase_orders ON purchase_orders.id = direct_issues.purchase_order_id ORDER BY direct_issues.id DESC").all());
            (await sendJson(response, 200, (await withPurchaseInvoiceTracking(request.account, issues))));
            return;
        }
        const directIssueRoute = pathname.match(/^\/api\/direct-issues\/(\d+)$/);
        if (directIssueRoute && request.method === "GET") {
            const id = Number(directIssueRoute[1]), issue = (await database.prepare("SELECT direct_issues.id, direct_issues.di_no AS diNo, direct_issues.di_date AS diDate, direct_issues.property, direct_issues.purchase_order_id AS purchaseOrderId, purchase_orders.po_no AS poNo, direct_issues.supplier, direct_issues.received_by AS receivedBy, direct_issues.department, direct_issues.dc_no AS dcNo, direct_issues.login, purchase_orders.payment_terms AS paymentMode, direct_issues.item_amount AS itemAmount, direct_issues.tax_amount AS taxAmount, direct_issues.total_amount AS totalAmount FROM direct_issues JOIN purchase_orders ON purchase_orders.id = direct_issues.purchase_order_id WHERE direct_issues.id = ?").get(id));
            if (!issue) {
                (await sendJson(response, 404, { error: "Direct issue not found." }));
                return;
            }
            issue.lines = (await database.prepare("SELECT direct_issue_items.id, direct_issue_items.purchase_order_item_id AS purchaseOrderItemId, direct_issue_items.store_name AS storeName, direct_issue_items.item_id AS itemId, global_items.item_name AS itemName, direct_issue_items.unit, direct_issue_items.rate, direct_issue_items.order_quantity AS orderQuantity, direct_issue_items.issue_quantity AS issueQuantity, direct_issue_items.net_amount AS netAmount, direct_issue_items.tax_name AS taxName, direct_issue_items.tax_percent AS taxPercent, direct_issue_items.tax_amount AS taxAmount, direct_issue_items.amount FROM direct_issue_items JOIN global_items ON global_items.id = direct_issue_items.item_id WHERE direct_issue_items.direct_issue_id = ? ORDER BY direct_issue_items.id").all(id));
            (await sendJson(response, 200, (await withPurchaseInvoiceTracking(request.account, [issue]))[0]));
            return;
        }
        if (directIssueRoute && request.method === "PUT") {
            const id = Number(directIssueRoute[1]);
            (await readJson(request).then(async (payload) => {
                const current = (await database.prepare("SELECT id, purchase_order_id AS purchaseOrderId FROM direct_issues WHERE id = ?").get(id));
                if (!current) {
                    (await sendJson(response, 404, { error: "Direct issue not found." }));
                    return;
                }
                if ((await database.prepare("SELECT purchase_invoices.id FROM purchase_invoices LEFT JOIN goods_received_notes ON goods_received_notes.id = purchase_invoices.grn_id WHERE COALESCE(purchase_invoices.purchase_order_id, goods_received_notes.purchase_order_id) = ?").get(current.purchaseOrderId))) {
                    (await sendJson(response, 409, { error: "This direct issue is locked because a purchase invoice has been saved for its purchase order." }));
                    return;
                }
                const diDate = String(payload.diDate || "").trim(), property = String(payload.property || "").trim(), supplier = String(payload.supplier || "").trim(), receivedBy = String(payload.receivedBy || "").trim(), department = String(payload.department || "").trim(), inputs = Array.isArray(payload.lines) ? payload.lines : [];
                if (!diDate || !property || !supplier || !receivedBy || !department || Number(payload.purchaseOrderId) !== current.purchaseOrderId || !inputs.length) {
                    (await sendJson(response, 400, { error: "Complete the required Direct Issue details. The linked purchase order cannot be changed." }));
                    return;
                }
                const poLines = (await database.prepare("SELECT id, store_name AS storeName, item_id AS itemId, unit, rate, quantity AS orderQuantity, tax_name AS taxName, tax_percent AS taxPercent FROM purchase_order_items WHERE purchase_order_id = ? ORDER BY id").all(current.purchaseOrderId)), sources = new Map(poLines.map(line => [line.id, line])), received = new Set((await database.prepare("SELECT goods_received_note_items.purchase_order_item_id AS id FROM goods_received_note_items JOIN goods_received_notes ON goods_received_notes.id = goods_received_note_items.grn_id WHERE goods_received_notes.purchase_order_id = ? AND goods_received_note_items.received_quantity > 0").all(current.purchaseOrderId)).map(line => line.id)), issuedElsewhere = new Set((await database.prepare("SELECT direct_issue_items.purchase_order_item_id AS id FROM direct_issue_items JOIN direct_issues ON direct_issues.id = direct_issue_items.direct_issue_id WHERE direct_issues.purchase_order_id = ? AND direct_issues.id != ? AND direct_issue_items.issue_quantity > 0").all(current.purchaseOrderId, id)).map(line => line.id)), lines = [];
                let itemAmount = 0, taxAmount = 0;
                for (const input of inputs) {
                    const source = sources.get(Number(input.purchaseOrderItemId)), issueQuantity = Number(input.issueQuantity);
                    if (source && received.has(source.id)) {
                        (await sendJson(response, 409, { error: "An item already saved in Goods Received Note cannot be issued again." }));
                        return;
                    }
                    if (source && issuedElsewhere.has(source.id)) {
                        (await sendJson(response, 409, { error: "This item is already included in another Direct Issue." }));
                        return;
                    }
                    if (!source || !Number.isFinite(issueQuantity) || issueQuantity < 0 || issueQuantity > source.orderQuantity || lines.some(line => line.id === source.id)) {
                        (await sendJson(response, 400, { error: "Enter valid issue quantities no greater than the ordered quantity." }));
                        return;
                    }
                    const netAmount = decimalMultiply(source.rate, issueQuantity), lineTax = decimalDivide(decimalMultiply(netAmount, source.taxPercent), 100);
                    itemAmount = decimalAdd(itemAmount, netAmount);
                    taxAmount = decimalAdd(taxAmount, lineTax);
                    lines.push({ ...source, issueQuantity, netAmount, taxAmount: lineTax, amount: decimalAdd(netAmount, lineTax) });
                }
                if (!lines.some(line => line.issueQuantity > 0)) {
                    (await sendJson(response, 400, { error: "Enter an issue quantity greater than zero." }));
                    return;
                }
                try {
                    (await database.exec("BEGIN"));
                    (await database.prepare("UPDATE direct_issues SET di_date = ?, property = ?, supplier = ?, received_by = ?, department = ?, dc_no = ?, login = ?, item_amount = ?, tax_amount = ?, total_amount = ? WHERE id = ?").run(diDate, property, supplier, receivedBy, department, String(payload.dcNo || "").trim(), String(payload.login || "B2BSupply").trim(), itemAmount, taxAmount, decimalAdd(itemAmount, taxAmount), id));
                    (await database.prepare("DELETE FROM direct_issue_items WHERE direct_issue_id = ?").run(id));
                    const insert = database.prepare("INSERT INTO direct_issue_items (direct_issue_id, purchase_order_item_id, store_name, item_id, unit, rate, order_quantity, issue_quantity, net_amount, tax_name, tax_percent, tax_amount, amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
                    for (const line of lines)
                        (await insert.run(id, line.id, line.storeName, line.itemId, line.unit, line.rate, line.orderQuantity, line.issueQuantity, line.netAmount, line.taxName, line.taxPercent, line.taxAmount, line.amount));
                    (await database.exec("COMMIT"));
                    (await sendJson(response, 200, { id, updated: true, itemAmount, taxAmount, totalAmount: decimalAdd(itemAmount, taxAmount) }));
                }
                catch (error) {
                    try {
                        (await database.exec("ROLLBACK"));
                    }
                    catch { }
                    (await sendJson(response, 500, { error: error.message || "The Direct Issue could not be updated." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        if (directIssueRoute && request.method === "DELETE") {
            const id = Number(directIssueRoute[1]), current = (await database.prepare("SELECT id, purchase_order_id AS purchaseOrderId FROM direct_issues WHERE id = ?").get(id));
            if (!current) {
                (await sendJson(response, 404, { error: "Direct issue not found." }));
                return;
            }
            const invoiced = request.account.role === "customer"
                ? (await hasSavedCustomerInvoice(current.purchaseOrderId, 'Direct Issue', id)) : (await database.prepare("SELECT purchase_invoices.id FROM purchase_invoices LEFT JOIN goods_received_notes ON goods_received_notes.id = purchase_invoices.grn_id WHERE COALESCE(purchase_invoices.purchase_order_id, goods_received_notes.purchase_order_id) = ?").get(current.purchaseOrderId));
            if (invoiced) {
                (await sendJson(response, 409, { error: "This direct issue is locked because a purchase invoice has been saved for its purchase order." }));
                return;
            }
            try {
                (await database.exec("BEGIN"));
                (await database.prepare("DELETE FROM direct_issue_items WHERE direct_issue_id = ?").run(id));
                (await database.prepare("DELETE FROM direct_issues WHERE id = ?").run(id));
                (await database.exec("COMMIT"));
                (await sendJson(response, 200, { deleted: true }));
            }
            catch (error) {
                try {
                    (await database.exec("ROLLBACK"));
                }
                catch { }
                (await sendJson(response, 500, { error: error.message || "The Direct Issue could not be deleted." }));
            }
            return;
        }
        if (pathname === "/api/direct-issues" && request.method === "POST") {
            (await readJson(request).then(async (payload) => {
                const purchaseOrderId = Number(payload.purchaseOrderId), po = (await database.prepare("SELECT id, po_no FROM purchase_orders WHERE id = ?").get(purchaseOrderId)), diDate = String(payload.diDate || "").trim(), property = String(payload.property || "").trim(), supplier = String(payload.supplier || "").trim(), receivedBy = String(payload.receivedBy || "").trim(), department = String(payload.department || "").trim(), inputs = Array.isArray(payload.lines) ? payload.lines : [];
                if (!po || !diDate || !property || !supplier || !receivedBy || !department || !inputs.length) {
                    (await sendJson(response, 400, { error: "Select an order and complete the required direct issue details." }));
                    return;
                }
                const poLines = (await database.prepare("SELECT id, store_name AS storeName, item_id AS itemId, unit, rate, quantity AS orderQuantity, tax_name AS taxName, tax_percent AS taxPercent FROM purchase_order_items WHERE purchase_order_id = ? ORDER BY id").all(purchaseOrderId)), sourceById = new Map(poLines.map(line => [line.id, line])), lines = [];
                let itemAmount = 0, taxAmount = 0;
                for (const input of inputs) {
                    const source = sourceById.get(Number(input.purchaseOrderItemId)), issueQuantity = Number(input.issueQuantity);
                    if (!source || !Number.isFinite(issueQuantity) || issueQuantity < 0 || issueQuantity > source.orderQuantity || lines.some(line => line.id === source.id)) {
                        (await sendJson(response, 400, { error: "Enter valid issue quantities no greater than the ordered quantity." }));
                        return;
                    }
                    const netAmount = decimalMultiply(source.rate, issueQuantity), lineTax = decimalDivide(decimalMultiply(netAmount, source.taxPercent), 100);
                    itemAmount = decimalAdd(itemAmount, netAmount);
                    taxAmount = decimalAdd(taxAmount, lineTax);
                    lines.push({ ...source, issueQuantity, netAmount, taxAmount: lineTax, amount: decimalAdd(netAmount, lineTax) });
                }
                const processed = (await database.prepare(`
        SELECT line.purchase_order_item_id AS id
        FROM goods_received_note_items AS line
        JOIN goods_received_notes AS note ON note.id = line.grn_id
        WHERE note.purchase_order_id = ? AND line.received_quantity > 0
        UNION
        SELECT line.purchase_order_item_id AS id
        FROM direct_issue_items AS line
        JOIN direct_issues AS issue ON issue.id = line.direct_issue_id
        WHERE issue.purchase_order_id = ? AND line.issue_quantity > 0
      `).all(purchaseOrderId, purchaseOrderId));
                const processedIds = new Set(processed.map(line => line.id));
                if (lines.some(line => line.issueQuantity > 0 && processedIds.has(line.id))) {
                    (await sendJson(response, 409, { error: "An item has already been received or issued for this purchase order." }));
                    return;
                }
                if (!lines.some(line => line.issueQuantity > 0)) {
                    (await sendJson(response, 400, { error: "Enter an issue quantity greater than zero." }));
                    return;
                }
                const totalAmount = decimalAdd(itemAmount, taxAmount);
                try {
                    (await database.exec("BEGIN"));
                    const next = (await database.nextNumber('direct_issues', 1000)), diNo = String(next);
                    const result = (await database.prepare("INSERT INTO direct_issues (di_no, di_date, property, purchase_order_id, supplier, received_by, department, dc_no, login, item_amount, tax_amount, total_amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(diNo, diDate, property, purchaseOrderId, supplier, receivedBy, department, String(payload.dcNo || "").trim(), String(payload.login || "B2BSupply").trim(), itemAmount, taxAmount, totalAmount));
                    const insert = database.prepare("INSERT INTO direct_issue_items (direct_issue_id, purchase_order_item_id, store_name, item_id, unit, rate, order_quantity, issue_quantity, net_amount, tax_name, tax_percent, tax_amount, amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
                    for (const line of lines)
                        (await insert.run(result.lastInsertRowid, line.id, line.storeName, line.itemId, line.unit, line.rate, line.orderQuantity, line.issueQuantity, line.netAmount, line.taxName, line.taxPercent, line.taxAmount, line.amount));
                    (await database.exec("COMMIT"));
                    (await sendJson(response, 201, { id: Number(result.lastInsertRowid), diNo, diDate, purchaseOrderId, poNo: po.po_no, itemAmount, taxAmount, totalAmount }));
                }
                catch (error) {
                    try {
                        (await database.exec("ROLLBACK"));
                    }
                    catch { }
                    (await sendJson(response, 500, { error: error.message || "The direct issue could not be saved." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        const purchaseOrderRoute = pathname.match(/^\/api\/purchase-orders\/(\d+)$/);
        if (purchaseOrderRoute && request.method === "GET") {
            const id = Number(purchaseOrderRoute[1]);
            const order = (await database.prepare("SELECT id, customer_account_id AS customerAccountId, customer_master_id AS customerMasterId, po_no AS poNo, po_date AS poDate, property, supplier, order_by AS orderBy, pr_no AS prNo, login, status, receipt_resolution AS receiptResolution, delivery_period AS deliveryPeriod, payment_terms AS paymentTerms, template_name AS templateName, item_amount AS itemAmount, discount_percent AS discountPercent, discount_amount AS discountAmount, net_amount AS netAmount, tax_amount AS taxAmount, total_amount AS totalAmount, transport, misc, bill_amount AS billAmount FROM purchase_orders WHERE id = ?").get(id));
            if (!order) {
                (await sendJson(response, 404, { error: "Purchase order not found." }));
                return;
            }
            if(order.receiptResolution)order.receiptResolution=JSON.parse(order.receiptResolution);
            order.lines = (await database.prepare("SELECT purchase_order_items.id, purchase_order_items.store_name AS storeName, purchase_order_items.item_id AS itemId, global_items.item_code AS itemCode, global_items.item_name AS itemName, purchase_order_items.history, purchase_order_items.unit, purchase_order_items.remarks, purchase_order_items.current_stock AS currentStock, purchase_order_items.rate, purchase_order_items.quantity, purchase_order_items.net_amount AS netAmount, purchase_order_items.tax_name AS taxName, purchase_order_items.tax_percent AS taxPercent, purchase_order_items.tax_amount AS taxAmount, purchase_order_items.amount FROM purchase_order_items JOIN global_items ON global_items.id = purchase_order_items.item_id WHERE purchase_order_items.purchase_order_id = ? ORDER BY purchase_order_items.id").all(id));
            (await sendJson(response, 200, order));
            return;
        }
        if (pathname === "/api/purchase-orders" && request.method === "GET") {
            const orders = (await database.prepare("SELECT purchase_orders.id, purchase_orders.customer_account_id AS customerAccountId, purchase_orders.po_no AS poNo, purchase_orders.po_date AS poDate, purchase_orders.property, purchase_orders.supplier, purchase_orders.order_by AS orderBy, purchase_orders.pr_no AS prNo, purchase_orders.login, purchase_orders.payment_terms AS paymentMode, purchase_orders.status,purchase_orders.receipt_resolution AS receiptResolution, EXISTS(SELECT 1 FROM grn_pending_dismissals WHERE account_id = ? AND purchase_order_id = purchase_orders.id) AS pendingGrnDismissed, EXISTS(SELECT 1 FROM goods_received_notes WHERE goods_received_notes.purchase_order_id = purchase_orders.id) AS hasGrn, EXISTS(SELECT 1 FROM direct_issues WHERE direct_issues.purchase_order_id = purchase_orders.id) AS hasDirectIssue, EXISTS(SELECT 1 FROM purchase_invoices WHERE purchase_invoices.purchase_order_id = purchase_orders.id OR purchase_invoices.grn_id IN (SELECT id FROM goods_received_notes WHERE purchase_order_id = purchase_orders.id)) AS hasCustomerInvoice, (SELECT COUNT(*) FROM purchase_order_items WHERE purchase_order_items.purchase_order_id = purchase_orders.id) AS itemCount, COALESCE((SELECT string_agg((purchase_order_items.id)::text, ',') FROM purchase_order_items WHERE purchase_order_items.purchase_order_id = purchase_orders.id), '') AS purchaseOrderItemIds, COALESCE((SELECT string_agg(global_items.item_name, ', ' ) FROM purchase_order_items JOIN global_items ON global_items.id = purchase_order_items.item_id WHERE purchase_order_items.purchase_order_id = purchase_orders.id), '') AS itemNames FROM purchase_orders ORDER BY (CASE WHEN purchase_orders.po_no ~ '^[0-9]+$' THEN purchase_orders.po_no::bigint ELSE 0 END) DESC").all(request.account.id));
            (await sendJson(response, 200, orders));
            return;
        }
        if (pathname === "/api/purchase-orders" && request.method === "POST") {
            (await readJson(request).then(async (order) => {
                const poDate = String(order.poDate || "").trim(), property = String(order.property || "").trim(), supplier = String(order.supplier || "").trim(), orderBy = String(order.orderBy || "").trim();
                if (!poDate || !property || !supplier || !orderBy) {
                    (await sendJson(response, 400, { error: "Enter the date, property, supplier, and order by fields." }));
                    return;
                }
                try {
                    const next = (await database.nextNumber('purchase_orders', 1700)), poNo = String(next);
                    (await database.exec("BEGIN"));
                    const result = (await database.prepare("INSERT INTO purchase_orders (po_no,po_date,property,supplier,order_by,pr_no,login,status,delivery_period,payment_terms,template_name,supplier_account_id,customer_account_id,customer_master_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(poNo, poDate, property, supplier, orderBy, String(order.prNo || "").trim(), String(order.login || "B2BSupply").trim(), String(order.status || "Open").trim(), String(order.deliveryPeriod || "").trim(), String(order.paymentTerms || "").trim(), String(order.templateName || "").trim(), request.account.id, order.customerAccountId, order.customerMasterId));
                    const totals = (await persistPurchaseOrderItems(result.lastInsertRowid, order));
                    (await database.exec("COMMIT"));
                    (await sendJson(response, 201, { id: Number(result.lastInsertRowid), poNo, ...totals }));
                }
                catch (error) {
                    try {
                        (await database.exec("ROLLBACK"));
                    }
                    catch { }
                    (await sendJson(response, 400, { error: error.message || "The purchase order could not be saved." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        if (purchaseOrderRoute && request.method === "PUT") {
            const id = Number(purchaseOrderRoute[1]);
            if ((await orderHasInvoice(id))) {
                (await sendJson(response, 409, { error: 'This customer order is locked because a customer invoice has been saved.' }));
                return;
            }
            (await readJson(request).then(async (order) => {
                const poDate = String(order.poDate || "").trim(), property = String(order.property || "").trim(), supplier = String(order.supplier || "").trim(), orderBy = String(order.orderBy || "").trim();
                if (!poDate || !property || !supplier || !orderBy) {
                    (await sendJson(response, 400, { error: "Enter the date, property, supplier, and order by fields." }));
                    return;
                }
                if (!(await database.prepare("SELECT id FROM purchase_orders WHERE id = ?").get(id))) {
                    (await sendJson(response, 404, { error: "Purchase order not found." }));
                    return;
                }
                const linked = (await database.prepare("SELECT EXISTS(SELECT 1 FROM goods_received_notes WHERE purchase_order_id = ?) OR EXISTS(SELECT 1 FROM direct_issues WHERE purchase_order_id = ?) AS locked").get(id, id));
                if (linked.locked) {
                    (await sendJson(response, 409, { error: "This purchase order is locked because it has a Goods Received Note or Direct Issue." }));
                    return;
                }
                try {
                    (await database.exec("BEGIN"));
                    (await database.prepare("UPDATE purchase_orders SET po_date=?,property=?,supplier=?,order_by=?,pr_no=?,login=?,status=?,delivery_period=?,payment_terms=?,template_name=?,customer_account_id=?,customer_master_id=? WHERE id=?").run(poDate, property, supplier, orderBy, String(order.prNo || "").trim(), String(order.login || "B2BSupply").trim(), String(order.status || "Open").trim(), String(order.deliveryPeriod || "").trim(), String(order.paymentTerms || "").trim(), String(order.templateName || "").trim(), order.customerAccountId, order.customerMasterId, id));
                    (await database.prepare("DELETE FROM purchase_order_items WHERE purchase_order_id = ?").run(id));
                    const totals = (await persistPurchaseOrderItems(id, order));
                    (await database.exec("COMMIT"));
                    (await sendJson(response, 200, { id, updated: true, ...totals }));
                }
                catch (error) {
                    try {
                        (await database.exec("ROLLBACK"));
                    }
                    catch { }
                    (await sendJson(response, 400, { error: error.message || "The purchase order could not be updated." }));
                }
            }).catch(async (error) => (await sendJson(response, 400, { error: error.message }))));
            return;
        }
        if (purchaseOrderRoute && request.method === "DELETE") {
            const id = Number(purchaseOrderRoute[1]);
            if ((await orderHasInvoice(id))) {
                (await sendJson(response, 409, { error: 'This customer order is locked because a customer invoice has been saved.' }));
                return;
            }
            const linked = (await database.prepare("SELECT EXISTS(SELECT 1 FROM goods_received_notes WHERE purchase_order_id = ?) OR EXISTS(SELECT 1 FROM direct_issues WHERE purchase_order_id = ?) AS locked").get(id, id));
            if (linked.locked) {
                (await sendJson(response, 409, { error: "This purchase order is locked because it has a Goods Received Note or Direct Issue." }));
                return;
            }
            (await database.exec("BEGIN"));
            (await database.prepare("DELETE FROM purchase_order_items WHERE purchase_order_id = ?").run(id));
            const result = (await database.prepare("DELETE FROM purchase_orders WHERE id = ?").run(id));
            (await database.exec("COMMIT"));
            if (!result.changes) {
                (await sendJson(response, 404, { error: "Purchase order not found." }));
                return;
            }
            (await sendJson(response, 200, { deleted: true }));
            return;
        }
        if (pathname.startsWith("/api/")) {
            (await sendJson(response, 404, { error: "API route not found." }));
            return;
        }
        if (pathname === '/') {
            const registered = /(?:^|;\s*)supplier_registered=1(?:;|$)/.test(request.headers.cookie || '');
            response.writeHead(302, { Location: registered ? '/login' : '/register', 'Cache-Control': 'no-store' });
            response.end();
            return;
        }
        if (['/staff', '/index.html'].includes(pathname)) {
            response.writeHead(302, { Location: '/dashboard' });
            response.end();
            return;
        }
        if (['/supplier-dashboard', '/customer-dashboard'].includes(pathname)) {
            if (!request.account) {
                response.writeHead(302, { Location: '/login' });
                response.end();
                return;
            }
            const dashboardPath = request.account.role === 'customer' ? '/customer-dashboard' : '/supplier-dashboard';
            if (pathname !== dashboardPath) {
                response.writeHead(302, { Location: dashboardPath });
                response.end();
                return;
            }
        }
        const publicFiles = new Set(['receipt-confirmations-ui.js','supplier-invitation.html', 'supplier-connections-ui.js', 'index.html', 'app.js', 'styles.css', 'dashboard-session.js', 'order-request-ui.js', 'logo.png', 'supplier-login.html', 'supplier-portal.css', 'supplier-portal.js']);
        const requestedFile = pathname === '/supplier-invitation' ? 'supplier-invitation.html' : ['/supplier-dashboard', '/customer-dashboard'].includes(pathname) ? 'index.html' : ['/register', '/login', '/dashboard', '/customer-dashboard', '/supplier-register', '/supplier-login', '/supplier-portal', '/supplier-dashboard'].includes(pathname) ? 'supplier-login.html' : pathname.slice(1);
        if (!publicFiles.has(requestedFile)) {
            response.writeHead(404);
            response.end('Not found');
            return;
        }
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Cache-Control', 'no-store');
        if (requestedFile === 'index.html')
            response.setHeader('Cache-Control', 'no-store');
        if (requestedFile === 'supplier-login.html') {
            response.setHeader('Cache-Control', 'no-store');
            response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
        }
        const filePath = path.resolve(root, requestedFile);
        if (!filePath.startsWith(root + path.sep) && filePath !== path.join(root, "index.html")) {
            response.writeHead(403);
            response.end("Forbidden");
            return;
        }
        fs.readFile(filePath, (error, content) => {
            if (error) {
                response.writeHead(error.code === "ENOENT" ? 404 : 500);
                response.end(error.code === "ENOENT" ? "Not found" : "Server error");
                return;
            }
            const extension = path.extname(filePath).toLowerCase();
            const contentType = extension === ".html" ? "text/html; charset=utf-8"
                : extension === ".css" ? "text/css; charset=utf-8"
                    : extension === ".js" ? "text/javascript; charset=utf-8"
                        : extension === ".png" ? "image/png" : extension === ".jpeg" || extension === ".jpg" ? "image/jpeg" : "application/octet-stream";
            response.writeHead(200, { "Content-Type": contentType });
            response.end(requestedFile === 'index.html' ? content.toString().replace('<body>', '<body data-account-role="' + request.account.role + '">') : content);
        });
    };
    const server = http.createServer(async (request, response) => {
        const pathname = new URL(request.url, 'http://localhost').pathname;
        if(pathname==='/healthz'){try{await database.query('SELECT 1');response.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});response.end('{"ready":true}');}catch{response.writeHead(503,{'Content-Type':'application/json','Cache-Control':'no-store'});response.end('{"ready":false}');}return;}
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Referrer-Policy', 'no-referrer');
        try {
            if (pathname.startsWith('/api/')) {
                response.setHeader('Cache-Control','no-store');
                await database.transaction(async () => {
                    await handleRequest(request, response);
                    const pending = response.pendingJson;
                    if (!pending)
                        throw new Error('API response missing.');
                    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && pending.status < 400)
                        await database.prepare('INSERT INTO audit_events(account_id,method,path,status) VALUES(?,?,?,?)').run(request.account?.id || null, request.method, pathname, pending.status);
                    if (pending.status >= 400) {
                        const error = new Error('Request rejected');
                        error.businessRejection = true;
                        throw error;
                    }
                }, { write: !['GET', 'HEAD', 'OPTIONS'].includes(request.method) });
                const pending = response.pendingJson;
                response.writeHead(pending.status, { 'Content-Type': 'application/json; charset=utf-8' });
                response.end(JSON.stringify(pending.payload));
            }
            else
                await handleRequest(request, response);
        }
        catch (error) {
            if (error.businessRejection && response.pendingJson) {
                const pending = response.pendingJson;
                response.writeHead(pending.status, { 'Content-Type': 'application/json; charset=utf-8' });
                response.end(JSON.stringify(pending.payload));
                return;
            }
            console.error('Request failed', error.code || error.name);
            if (process.env.NODE_ENV === 'test')
                console.error(error.stack);
            if (!response.headersSent) {
                response.removeHeader('Set-Cookie');
                response.writeHead(['55P03', '57014', '40001', '40P01', '08006'].includes(error.code) ? 503 : 500, { 'Content-Type': 'application/json', 'Retry-After': '2' });
                response.end(JSON.stringify({ error: 'Could not complete this request. Refresh to check its status before retrying.' }));
            }
            else
                response.end();
        }
    });
    server.requestTimeout = 30000;
    server.headersTimeout = 15000;
    server.persistPurchaseOrderItems = persistPurchaseOrderItems;
    return server;
}
module.exports = { createApplication };
