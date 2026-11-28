const {isAllowedOrigin}=require('./database/security');
const { asyncMap, asyncFilter, asyncFind, asyncSome, asyncEvery, asyncForEach, asyncReduce } = require('./database/async-arrays');
const crypto = require('node:crypto');
function createSupplierConnections(db, readJson, sendJson) {
    const hash = token => crypto.createHash('sha256').update(token).digest('hex');
    return async (req, res, path) => {
        if (!path.startsWith('/api/supplier-connections'))
            return false;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        const account = req.account;
        const token = new URL(req.url, 'http://localhost').searchParams.get('token');
        const lookup = async (t) => /^[a-f0-9]{64}$/.test(t || '') ? (await db.prepare(`SELECT c.*,s.supplier_name AS supplierName,b.supplier_name AS customerName FROM supplier_connections c JOIN supplier_master s ON s.id=c.supplier_master_id JOIN supplier_accounts a ON a.id=c.customer_account_id JOIN supplier_master b ON b.id=a.supplier_id WHERE token_hash=?`).get(hash(t))) : null;
        const customerLookup = async (t) => /^[a-f0-9]{64}$/.test(t || '') ? (await db.prepare(`SELECT c.*,s.supplier_name AS customerName,b.supplier_name AS supplierName FROM customer_invitations c JOIN supplier_master s ON s.id=c.customer_master_id JOIN supplier_accounts a ON a.id=c.supplier_account_id JOIN supplier_master b ON b.id=a.supplier_id WHERE token_hash=?`).get(hash(t))) : null;
        try {
            if (path === '/api/supplier-connections/invitation' && req.method === 'GET') {
                const customerInvite = (await customerLookup(token));
                const row = customerInvite || (await lookup(token));
                if (!row || row.expires_at < Date.now()) {
                    (await sendJson(res, 404, { error: 'This invitation has expired or was replaced. Ask the sender for a new invitation.' }));
                    return true;
                }
                (await sendJson(res, 200, { supplierName: row.supplierName, customerName: row.customerName, status: row.status, existingAccount: !!row.target_account_id, targetRole: customerInvite ? 'customer' : 'supplier' }));
                return true;
            }
            if (!account) {
                (await sendJson(res, 401, { error: 'Sign in to continue.' }));
                return true;
            }
            if (req.method !== 'GET' && !isAllowedOrigin(req)) {
                (await sendJson(res, 403, { error: 'Open the app directly to continue.' }));
                return true;
            }
            if (path === '/api/supplier-connections' && req.method === 'GET') {
                const rows = account.role === 'customer' ? (await db.prepare(`SELECT s.id AS masterId,s.supplier_name AS name,c.id,c.status,c.email,c.expires_at AS expiresAt,c.supplier_account_id AS accountId FROM supplier_master s LEFT JOIN supplier_connections c ON c.supplier_master_id=s.id AND c.customer_account_id=? WHERE s.owner_account_id=? ORDER BY s.supplier_name`).all(account.id, account.id)) : (await db.prepare(`SELECT c.id,c.status,b.supplier_name AS name FROM supplier_connections c JOIN supplier_accounts a ON a.id=c.customer_account_id JOIN supplier_master b ON b.id=a.supplier_id WHERE c.supplier_account_id=? OR (c.target_account_id=? AND c.status='Pending')`).all(account.id, account.id));
                (await sendJson(res, 200, rows));
                return true;
            }
            if (path === '/api/supplier-connections/invite' && req.method === 'POST' && account.role === 'supplier') {
                const body = await readJson(req), master = (await db.prepare('SELECT id FROM supplier_master WHERE id=? AND owner_account_id=? AND NOT EXISTS(SELECT 1 FROM supplier_accounts WHERE supplier_id=supplier_master.id)').get(Number(body.masterId), account.id));
                if (!master) {
                    (await sendJson(res, 404, { error: 'Customer record not found.' }));
                    return true;
                }
                const email = String(body.email || '').trim(), username = String(body.username || '').trim();
                if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
                    throw new Error('Enter a valid email address.');
                const target = (await db.prepare("SELECT id FROM supplier_accounts WHERE lower(username)=lower(?::text) AND role='customer'").get(username || email));
                if (username && !target)
                    throw new Error('That customer username was not found. Leave it blank for a new customer.');
                const current = (await db.prepare('SELECT status FROM customer_invitations WHERE supplier_account_id=? AND customer_master_id=?').get(account.id, master.id));
                if (current?.status === 'Active')
                    throw new Error('This customer is already connected.');
                const raw = crypto.randomBytes(32).toString('hex'), expires = Date.now() + 7 * 86400000;
                (await db.prepare(`INSERT INTO customer_invitations(supplier_account_id,customer_master_id,email,target_account_id,token_hash,expires_at) VALUES(?,?,?,?,?,?) ON CONFLICT(supplier_account_id,customer_master_id) DO UPDATE SET email=excluded.email,target_account_id=excluded.target_account_id,token_hash=excluded.token_hash,expires_at=excluded.expires_at`).run(account.id, master.id, email, target?.id || null, hash(raw), expires));
                const origin = process.env.APP_PUBLIC_URL || new URL(process.env.APP_PUBLIC_URL || 'http://' + req.headers.host).origin;
                (await sendJson(res, 201, { url: origin.replace(/\/$/, '') + '/supplier-invitation?token=' + raw, email, expiresAt: expires }));
                return true;
            }
            if (path === '/api/supplier-connections/accept' && req.method === 'POST' && account.role === 'customer') {
                const body = await readJson(req), row = (await customerLookup(body.token));
                if (!row && (await lookup(body.token))) {
                    (await sendJson(res, 403, { error: 'Accept this invitation with a supplier account.' }));
                    return true;
                }
                if (!row || (row.status !== 'Active' && row.expires_at < Date.now())) {
                    (await sendJson(res, 404, { error: 'Invitation unavailable or expired.' }));
                    return true;
                }
                if ((row.target_account_id && row.target_account_id !== account.id) || (row.customer_account_id && row.customer_account_id !== account.id)) {
                    (await sendJson(res, 403, { error: 'This invitation belongs to another customer account.' }));
                    return true;
                }
                (await db.exec('BEGIN IMMEDIATE'));
                try {
                    let connection = (await db.prepare("SELECT id FROM supplier_connections WHERE customer_account_id=? AND supplier_account_id=? AND status='Active'").get(account.id, row.supplier_account_id));
                    if (!connection) {
                        const business = (await db.prepare('SELECT s.* FROM supplier_accounts a JOIN supplier_master s ON s.id=a.supplier_id WHERE a.id=?').get(row.supplier_account_id));
                        let contact = (await db.prepare('SELECT supplier_master_id AS id FROM supplier_connections WHERE customer_account_id=? AND target_account_id=? ORDER BY id LIMIT 1').get(account.id, row.supplier_account_id));
                        if (!contact) {
                            const result = (await db.prepare('INSERT INTO supplier_master(supplier_name,phone_number,gst_number,address,payment_mode,owner_account_id) VALUES(?,?,?,?,?,?)').run(business.supplier_name, business.phone_number, business.gst_number, business.address, business.payment_mode, account.id));
                            contact = { id: Number(result.lastInsertRowid) };
                        }
                        (await db.prepare("INSERT INTO supplier_connections(customer_account_id,supplier_master_id,supplier_account_id,target_account_id,status) VALUES(?,?,?,?,'Active') ON CONFLICT(customer_account_id,supplier_master_id) DO UPDATE SET status='Active',supplier_account_id=excluded.supplier_account_id,target_account_id=excluded.target_account_id").run(account.id, contact.id, row.supplier_account_id, row.supplier_account_id));
                    }
                    (await db.prepare("UPDATE customer_invitations SET status='Active',customer_account_id=? WHERE id=?").run(account.id, row.id));
                    (await db.exec('COMMIT'));
                }
                catch (error) {
                    (await db.exec('ROLLBACK'));
                    throw error;
                }
                (await sendJson(res, 200, { status: 'Active' }));
                return true;
            }
            if (path === '/api/supplier-connections/invite' && req.method === 'POST' && account.role === 'customer') {
                const body = await readJson(req), master = (await db.prepare('SELECT id FROM supplier_master WHERE id=? AND owner_account_id=?').get(Number(body.masterId), account.id));
                if (!master) {
                    (await sendJson(res, 404, { error: 'Supplier record not found.' }));
                    return true;
                }
                const email = String(body.email || '').trim();
                if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
                    throw new Error('Enter a valid email address.');
                const username = String(body.username || '').trim();
                const target = (await db.prepare("SELECT id FROM supplier_accounts WHERE lower(username)=lower(?::text) AND role='supplier'").get(username || email));
                if (username && !target)
                    throw new Error('That supplier username was not found. Leave it blank for a new supplier.');
                const current = (await db.prepare('SELECT status FROM supplier_connections WHERE customer_account_id=? AND supplier_master_id=?').get(account.id, master.id));
                if (current?.status === 'Active')
                    throw new Error('This supplier is already connected.');
                const raw = crypto.randomBytes(32).toString('hex'), expires = Date.now() + 7 * 86400000;
                (await db.prepare(`INSERT INTO supplier_connections(customer_account_id,supplier_master_id,email,target_account_id,token_hash,expires_at) VALUES(?,?,?,?,?,?) ON CONFLICT(customer_account_id,supplier_master_id) DO UPDATE SET email=excluded.email,target_account_id=excluded.target_account_id,token_hash=excluded.token_hash,expires_at=excluded.expires_at`).run(account.id, master.id, email, target?.id || null, hash(raw), expires));
                const origin = process.env.APP_PUBLIC_URL || new URL(process.env.APP_PUBLIC_URL || 'http://' + req.headers.host).origin;
                (await sendJson(res, 201, { url: origin.replace(/\/$/, '') + '/supplier-invitation?token=' + raw, email, expiresAt: expires }));
                return true;
            }
            if (path === '/api/supplier-connections/accept' && req.method === 'POST' && account.role === 'supplier') {
                const body = await readJson(req);
                const row = body.token ? (await lookup(body.token)) : (await db.prepare('SELECT * FROM supplier_connections WHERE id=? AND target_account_id=?').get(Number(body.id), account.id));
                if (!row || (row.status !== 'Active' && row.expires_at < Date.now())) {
                    (await sendJson(res, 404, { error: 'Invitation unavailable or expired.' }));
                    return true;
                }
                if ((row.target_account_id && row.target_account_id !== account.id) || (row.supplier_account_id && row.supplier_account_id !== account.id)) {
                    (await sendJson(res, 403, { error: 'This invitation belongs to another supplier account.' }));
                    return true;
                }
                (await db.prepare("UPDATE supplier_connections SET status='Active',supplier_account_id=? WHERE id=?").run(account.id, row.id));
                (await sendJson(res, 200, { status: 'Active' }));
                return true;
            }
            (await sendJson(res, 403, { error: 'This action is unavailable for your account.' }));
        }
        catch (error) {
            (await sendJson(res, 400, { error: error.message }));
        }
        return true;
    };
}
module.exports = { createSupplierConnections };
