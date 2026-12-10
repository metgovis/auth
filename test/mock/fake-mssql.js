// In-memory stand-in for the `mssql` package. The real DAL (dal/dal.js) runs unchanged
// against it, so the old-password check, the hash update and the sign-in check are all
// exercised by the mock tests. Nothing here touches a database.

const state = {
	users: [],
	calls: [],
	handler: null
};

class Transaction {
	constructor() {
		this.handlers = { commit: [], rollback: [] };
	}

	on(event, fn) {
		this.handlers[event].push(fn);
	}

	begin() {
		return Promise.resolve();
	}

	commit() {
		this.handlers.commit.forEach(fn => fn());
	}

	rollback() {
		this.handlers.rollback.forEach(fn => fn());
	}
}

class Request {
	constructor() {
		this.params = {};
	}

	input(name, value) {
		this.params[name] = value;
		return this;
	}

	execute(procedure) {
		state.calls.push({ procedure, params: { ...this.params } });
		return Promise.resolve(state.handler(procedure, this.params));
	}
}

module.exports = { state, Transaction, Request };
