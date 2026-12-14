// Mocked tests for the password reset flow (PUT /auth/reset-password), task 80.
// The reset must send the email before the new password is committed:
//   1. Email sent: the transaction is committed once, never rolled back, and the request succeeds.
//   2. Email fails: the transaction is rolled back once, never committed, and the request gets a 503.
//   3. The rollback is awaited: the response waits until the rollback has finished.
//   4. The rollback fails: the request still gets the email 503 and does not hang.
//   5. The commit fails: the request gets an error response and does not hang.
//   6. The reset SMTP transport gives up after 15 seconds to connect and to send data.
//
// The real express router, BLL, DAL and emails module run. The database (mssql) is replaced by
// test/mock/fake-mssql.js and nodemailer by a stub, so no SQL Server or SMTP server is needed.
//
// Run from the auth folder:  node --test test/mock/reset-password.mock.test.js

const Module = require('module');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const fakeSql = require('./fake-mssql');
const { state } = fakeSql;

const authDir = path.resolve(__dirname, '..', '..');

// Swap the mssql package for the fake before the DAL loads it.
const mssqlPath = require.resolve('mssql', { paths: [authDir] });
const fakeMssql = new Module(mssqlPath);
fakeMssql.filename = mssqlPath;
fakeMssql.loaded = true;
fakeMssql.exports = fakeSql;
require.cache[mssqlPath] = fakeMssql;

// Swap nodemailer for a stub that records each transport and sends through state.sendMail.
const transports = [];
const sent = [];
state.sendMail = (message, callback) => callback(null, { accepted: [message.to] });

const nodemailerPath = require.resolve('nodemailer', { paths: [authDir] });
const fakeNodemailer = new Module(nodemailerPath);
fakeNodemailer.filename = nodemailerPath;
fakeNodemailer.loaded = true;
fakeNodemailer.exports = {
	createTransport(options) {
		transports.push(options);
		return {
			use() {},
			sendMail(message, callback) {
				sent.push(message);
				state.sendMail(message, callback);
			}
		};
	}
};
require.cache[nodemailerPath] = fakeNodemailer;

global.__database = {};
global.__responder = new (require('../../lib/responder')).module();
global.__settings = {
	production: true,
	smtp: JSON.stringify({ host: 'smtp.example.test', port: 587 }),
	client: { auth: 'https://auth.example.test', appId: 'mock-app', metgovisAppName: 'metgovis' }
};

const express = require('express');

const app = express();
app.use(express.json());
app.use('/auth', require('../../api/auth'));

const USER = {
	userId: 42,
	email: 'tester@example.test'
};

// The row the v1_Auth_Reset_Password procedure returns for a user it found. The DAL unwinds the
// CamelCase column names into the nested result (NameFirst -> name.first).
function resetRow() {
	return {
		userId: USER.userId,
		email: USER.email,
		NameFirst: 'Test',
		NameLast: 'User',
		AppTemplateOverride: null
	};
}

function defaultHandler(procedure) {
	switch (procedure) {
		case 'v1_Auth_Reset_Password':
			return { returnValue: 1, recordset: [resetRow()], recordsets: [[resetRow()]] };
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
	state.txLog.length = 0;
	state.handler = defaultHandler;
	state.onCommit = null;
	state.onRollback = null;
	state.sendMail = (message, callback) => callback(null, { accepted: [message.to] });
	transports.length = 0;
	sent.length = 0;
});

// Same request shape as the reset page: a PUT with a header block and no Authorization.
function reset() {
	return fetch(base + '/auth/reset-password', {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			header: { appId: 'mock-app', email: USER.email }
		}),
		signal: AbortSignal.timeout(3000)
	}).then(async response => ({ status: response.status, body: await response.json() }));
}

const sendFailure = (message, callback) => callback(new Error('connect ECONNREFUSED smtp.example.test'));

test('1. email sent: the transaction is committed once, never rolled back, and the request succeeds', async () => {
	const res = await reset();

	assert.equal(res.status, 200, JSON.stringify(res.body));
	assert.equal(sent.length, 1, 'one email is sent');
	assert.deepEqual(state.txLog, ['commit']);
});

test('2. email fails: the transaction is rolled back once, never committed, and the request gets a 503', async () => {
	state.sendMail = sendFailure;

	const res = await reset();

	assert.equal(res.status, 503);
	assert.equal(res.body.errors[0].reason, 'Unable to send the password reset email. An unexpected error has occurred.');
	assert.deepEqual(state.txLog, ['rollback']);
});

test('3. the rollback is awaited: the response waits until the rollback has finished', async () => {
	state.sendMail = sendFailure;
	let releaseRollback;
	state.onRollback = () => new Promise(resolve => { releaseRollback = resolve; });

	const pending = reset();
	let answered = false;
	pending.then(() => { answered = true; });

	// Give the server time to answer if it were going to. It must still be waiting for the rollback.
	await new Promise(resolve => setTimeout(resolve, 150));
	assert.equal(answered, false, 'no response before the rollback has finished');
	assert.deepEqual(state.txLog, ['rollback']);

	releaseRollback();
	const res = await pending;
	assert.equal(res.status, 503);
	assert.equal(res.body.errors[0].reason, 'Unable to send the password reset email. An unexpected error has occurred.');
});

test('4. the rollback fails: the request still gets the email 503 and does not hang', async () => {
	state.sendMail = sendFailure;
	state.onRollback = () => Promise.reject(new Error('rollback failed'));

	const res = await reset();

	assert.equal(res.status, 503);
	assert.equal(res.body.errors[0].reason, 'Unable to send the password reset email. An unexpected error has occurred.');
	assert.deepEqual(state.txLog, ['rollback']);
});

test('5. the commit fails: the request gets an error response and does not hang', async () => {
	state.onCommit = () => Promise.reject(new Error('commit failed'));

	const res = await reset();

	assert.equal(res.status, 503);
	assert.equal(res.body.errors[0].reason, 'Unable to save the new password. An unexpected error has occurred.');
	assert.equal(res.body.errors[0].message, 'commit failed');
	assert.deepEqual(state.txLog, ['commit']);
});

test('6. the reset SMTP transport gives up after 15 seconds to connect and to send data', async () => {
	await reset();

	assert.equal(transports.length, 1);
	assert.equal(transports[0].connectionTimeout, 15000);
	assert.equal(transports[0].socketTimeout, 15000);
	assert.equal(transports[0].host, 'smtp.example.test', 'the other SMTP settings are kept');
});
