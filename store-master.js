const {isAllowedOrigin}=require('./database/security');
const { asyncMap, asyncFilter, asyncFind, asyncSome, asyncEvery, asyncForEach, asyncReduce } = require('./database/async-arrays');
function createStoreMasterHandler(database, readJson, sendJson) {
    return async function handleStoreMaster(request, response, pathname) {
        if (!/^\/api\/stores(?:\/|$)/.test(pathname))
            return false;
        response.setHeader('Cache-Control', 'no-store');
        const account = request.account;
        if (!account) {
            (await sendJson(response, 401, { error: 'Sign in to access your stores.' }));
            return true;
        }
        const route = pathname.match(/^\/api\/stores(?:\/(\d+))?$/);
        if (!route) {
            (await sendJson(response, 404, { error: 'Store not found.' }));
            return true;
        }
        if (request.method !== 'GET' && !isAllowedOrigin(request)) {
            (await sendJson(response, 403, { error: 'Open the app directly to continue.' }));
            return true;
        }
        const id = Number(route[1]);
        const record = id ? (await database.prepare('SELECT id,name,description FROM stores WHERE id=? AND owner_account_id=? AND deleted=0').get(id, account.id)) : null;
        if (id && !record) {
            (await sendJson(response, 404, { error: 'Store not found.' }));
            return true;
        }
        try {
            if (request.method === 'GET') {
                (await sendJson(response, 200, record || (await database.prepare('SELECT id,name,description FROM stores WHERE owner_account_id=? AND deleted=0 ORDER BY id').all(account.id))));
                return true;
            }
            if (request.method === 'DELETE' && record) {
                (await database.prepare('UPDATE stores SET deleted=1 WHERE id=? AND owner_account_id=?').run(id, account.id));
                (await sendJson(response, 200, { id, deleted: true }));
                return true;
            }
            if ((request.method === 'POST' && !id) || (request.method === 'PUT' && record)) {
                const body = await readJson(request);
                const name = String(body.name || '').trim(), description = String(body.description || '').trim();
                if (!name || name.length > 160 || description.length > 1000) {
                    (await sendJson(response, 400, { error: 'Enter a store name up to 160 characters and a description up to 1,000 characters.' }));
                    return true;
                }
                if (record) {
                    const result = (await database.prepare('UPDATE stores SET name=?,description=? WHERE id=? AND owner_account_id=? AND deleted=0').run(name, description, id, account.id));
                    if (!result.changes) {
                        (await sendJson(response, 404, { error: 'Store not found.' }));
                        return true;
                    }
                    (await sendJson(response, 200, { id, name, description }));
                }
                else {
                    const result = (await database.prepare('INSERT INTO stores(owner_account_id,name,description) VALUES(?,?,?)').run(account.id, name, description));
                    (await sendJson(response, 201, { id: Number(result.lastInsertRowid), name, description }));
                }
                return true;
            }
            (await sendJson(response, 405, { error: 'Method not allowed.' }));
        }
        catch (error) {
            (await sendJson(response, String(error.message).includes('UNIQUE') ? 409 : 400, { error: String(error.message).includes('UNIQUE') ? 'A store with this name already exists.' : 'Could not save the store. Please try again.' }));
        }
        return true;
    };
}
module.exports = { createStoreMasterHandler };
