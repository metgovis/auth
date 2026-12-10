// Mocked tests for MET-105 (PUT /auth/change-password). They replace the three manual checks
// Pieter asked for on PR #19, so the PR can be reviewed without the auth app or a reset email:
//   1. Change password: correct old password works; wrong old password is refused and changes nothing.
//   2. Reset password: the temporary password from the link works as the old password.
//   3. Sign in with the new password works after 1 and after 2.
//
// The real express router, BLL and DAL run. Only the database (mssql) is replaced by
// test/mock/fake-mssql.js. Requests match api.service.ts: a PUT with no Authorization header.
//
// Run from the auth folder:  node --test test/mock/change-password.mock.test.js

const Module = require('module');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const fakeSql = require('./fake-mssql');
const { state } = fakeSql;

// Swap the mssql package for the fake before the DAL loads it.
const mssqlPath = require.resolve('mssql', { paths: [path.resolve(__dirname, '..', '..')] });
const fakeModule = new Module(mssqlPath);
fakeModule.filename = mssqlPath;
fakeModule.loaded = true;
fakeModule.exports = fakeSql;
require.cache[mssqlPath] = fakeModule;

global.__database = {};
global.__responder = new (require('../../lib/responder')).module();

const tools = require('../../lib/tools');
const express = require('express');

const app = express();
app.use(express.json());
app.use('/auth', require('../../api/auth'));

const USER = {
	userId: 42,
	email: 'tester@example.test',
	validated: 1
};
const OLD_PASSWORD = 'Current-Pass1';
const TEMP_PASSWORD = 'Temp-Link1!';
const NEW_PASSWORD = 'Brand-New2@';

function setPassword(user, password) {
	const hashed = tools.encryption.saltHashPassword(password);
	user.salt = hashed.salt;
	user.hash = hashed.hash;
}

function row(user) {
	return {
		userId: user.userId,
		email: user.email,
		salt: user.salt,
		hash: user.hash,
		validated: user.validated
	};
}

function defaultHandler(procedure, params) {
	const byId = state.users.find(u => String(u.userId) === String(params.userId));
	const byEmail = state.users.find(u => u.email === params.email);

	switch (procedure) {
		case 'v1_Users_Get': {
			if (!byId) return { returnValue: 0, recordset: [] };
			return { returnValue: 1, recordset: [row(byId)], recordsets: [[row(byId)]] };
		}
		case 'v1_Users_Get_By_Email': {
			if (!byEmail) return { returnValue: 0, recordset: [{ code: 404, message: 'User not found!' }] };
			return { returnValue: 1, recordset: [row(byEmail)], recordsets: [[row(byEmail)]] };
		}
		case 'v1_Auth_Change_Password': {
			if (!byId) return { returnValue: 0, recordset: [{ message: 'User not found!' }] };
			byId.salt = params.salt;
			byId.hash = params.hash;
			return { returnValue: 1, recordset: [], recordsets: [[{ n: 1 }]] };
		}
		case 'v1_Apps_Validate':
		case 'v1_Usage_Add':
		default:
			return { returnValue: 1, recordset: [{ code: 200, message: 'OK' }], recordsets: [[{ n: 1 }]] };
	}
}

let server;
let base;

test.before(async () => {
	await new Promise(resolve => {
		server = app.listen(0, '127.0.0.1', () => {
			base = `http://127.0.0.1:${server.address().port}`;
			resolve();
		});
	});
});

test.after(async () => {
	await new Promise(resolve => server.close(resolve));
});

test.beforeEach(() => {
	state.calls.length = 0;
	state.handler = defaultHandler;
	state.users.length = 0;
	const user = { ...USER };
	setPassword(user, OLD_PASSWORD);
	state.users.push(user);
});

// Same request shape as api.service.ts put(): JSON body, header block, no Authorization.
async function put(urlPath, payload) {
	const body = { ...payload, header: { appId: 'mock-app', email: USER.email, userId: USER.userId } };
	const response = await fetch(base + urlPath, {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body)
	});
	return { status: response.status, body: await response.json() };
}

const changePassword = (payload) => put('/auth/change-password', {
	email: USER.email,
	userId: USER.userId,
	confirm: NEW_PASSWORD,
	new: NEW_PASSWORD,
	...payload
});

const storedUser = () => state.users[0];

const changeCalls = () => state.calls.filter(c => c.procedure === 'v1_Auth_Change_Password');

test('1a. change password: correct old password succeeds and returns no hash or salt', async () => {
	const res = await changePassword({ old: OLD_PASSWORD });

	assert.equal(res.status, 200);
	assert.deepEqual(res.body, { updated: 1 });
	assert.equal(JSON.stringify(res.body).includes(storedUser().hash), false);
	assert.equal(changeCalls().length, 1);
});

test('1b. change password: wrong old password is refused and nothing changes', async () => {
	const before = { salt: storedUser().salt, hash: storedUser().hash };

	const res = await changePassword({ old: 'not-the-password' });

	assert.equal(res.status, 401);
	assert.equal(res.body.errors[0].message, 'Password is incorrect!');
	assert.equal(changeCalls().length, 0, 'the update must not run');
	assert.deepEqual({ salt: storedUser().salt, hash: storedUser().hash }, before);
});

test('1c. change password: a missing old password is refused with 400', async () => {
	const res = await changePassword({ old: '' });

	assert.equal(res.status, 400);
	assert.equal(changeCalls().length, 0);
});

test('1d. change password: an unknown user id gets the same answer as a wrong password', async () => {
	const res = await changePassword({ old: OLD_PASSWORD, userId: 999999 });

	assert.equal(res.status, 401);
	assert.equal(res.body.errors[0].message, 'Password is incorrect!');
	assert.equal(changeCalls().length, 0);
});

test('1e. change password: a wrong attempt does not stop a later correct attempt', async () => {
	const wrong = await changePassword({ old: 'nope' });
	const right = await changePassword({ old: OLD_PASSWORD });

	assert.equal(wrong.status, 401);
	assert.equal(right.status, 200);
});

test('2a. reset password: the temporary password from the link works as the old password', async () => {
	// The reset flow writes the temporary password as the account's current password.
	setPassword(storedUser(), TEMP_PASSWORD);

	const res = await changePassword({ old: TEMP_PASSWORD, userId: USER.userId });

	assert.equal(res.status, 200);
	assert.deepEqual(res.body, { updated: 1 });
});

test('2b. reset password: a wrong temporary password is refused', async () => {
	setPassword(storedUser(), TEMP_PASSWORD);

	const res = await changePassword({ old: 'wrong-temp', userId: USER.userId });

	assert.equal(res.status, 401);
	assert.equal(changeCalls().length, 0);
});

test('2c. reset password: the temporary password cannot be reused once the password is changed', async () => {
	setPassword(storedUser(), TEMP_PASSWORD);
	const first = await changePassword({ old: TEMP_PASSWORD, userId: USER.userId });
	const second = await changePassword({ old: TEMP_PASSWORD, userId: USER.userId, new: 'Another-One3#' });

	assert.equal(first.status, 200);
	assert.equal(second.status, 401);
});

test('3a. sign in with the new password works after a change from the change-password page (1a)', async () => {
	await changePassword({ old: OLD_PASSWORD });

	const res = await put('/auth/authenticate', {
		email: USER.email,
		password: NEW_PASSWORD,
		description: 'mock',
		expiry: new Date(Date.now() + 86400000).toISOString()
	});

	assert.equal(res.status, 200, JSON.stringify(res.body));
	assert.ok(res.body.token && res.body.token.bearer, 'a bearer token is returned');
});

test('3b. sign in with the old password fails after a change', async () => {
	await changePassword({ old: OLD_PASSWORD });

	const res = await put('/auth/authenticate', {
		email: USER.email,
		password: OLD_PASSWORD,
		description: 'mock',
		expiry: new Date(Date.now() + 86400000).toISOString()
	});

	// Sign-in returns 503 for a wrong password (responder maps the status from the
	// ErrorResponse, which authenticate leaves at 503). The reason is in errors[0].
	assert.notEqual(res.status, 200);
	assert.equal(res.body.token, undefined, 'no token is issued');
	assert.equal(res.body.errors[0].message, 'Password is incorrect!');
});

test('3c. sign in with the new password works after the reset flow (2a)', async () => {
	setPassword(storedUser(), TEMP_PASSWORD);
	await changePassword({ old: TEMP_PASSWORD, userId: USER.userId });

	const res = await put('/auth/authenticate', {
		email: USER.email,
		password: NEW_PASSWORD,
		description: 'mock',
		expiry: new Date(Date.now() + 86400000).toISOString()
	});

	assert.equal(res.status, 200, JSON.stringify(res.body));
	assert.ok(res.body.token && res.body.token.bearer, 'a bearer token is returned');
});
