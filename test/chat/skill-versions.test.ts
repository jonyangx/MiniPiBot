import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { SkillVersionStore, type SkillVersionInput } from "../../src/chat/skill-versions.ts";

const alice = "bot:u:alice";
const bob = "bot:u:bob";
const base: SkillVersionInput = {
	name: "daily-report",
	title: "Daily report",
	summary: "Summarize the day's work",
	draft: "Collect and summarize results.\n```bash\nprintf 'reviewed'\n```",
	owner: alice,
	scope: "chat",
};

async function setup(t: TestContext) {
	const dir = await fs.mkdtemp(path.join(tmpdir(), "mpb-skill-versions-"));
	t.after(() => fs.rm(dir, { force: true, recursive: true }));
	let now = 0;
	const store = new SkillVersionStore(dir, () => now++);
	return { dir, store };
}

async function publish(store: SkillVersionStore, input: SkillVersionInput) {
	const staged = await store.stage(input);
	await store.markTested(input.owner, input.name, staged.version, "Passed with local test data");
	return store.activate(input.owner, input.name, staged.version);
}

test("stage keeps reviewed source private until explicitly tested and activated", async (t) => {
	const { dir, store } = await setup(t);
	const examples = ["Alice's input"];
	const check = { kind: "contains", text: "reviewed" };
	const staged = await store.stage({ ...base, examples, checks: [check] });
	examples[0] = "changed input";
	check.text = "changed source";
	assert.equal(staged.createdAt, 0);
	assert.equal(staged.draft, base.draft);
	assert.equal(staged.activatedAt, undefined);
	assert.deepEqual(staged.examples, ["Alice's input"]);
	assert.deepEqual(staged.checks, [{ kind: "contains", text: "reviewed" }]);
	assert.ok(Object.isFrozen(staged));
	assert.ok(Object.isFrozen(staged.examples));
	assert.ok(Object.isFrozen(staged.checks?.[0]));
	assert.equal(await store.get(alice, base.name), undefined);
	assert.deepEqual(await store.list(alice), []);
	assert.deepEqual(await store.pending(alice, base.name), staged);
	assert.deepEqual(await store.get(alice, base.name, staged.version), staged);
	assert.equal(await store.get(bob, base.name, staged.version), undefined);
	assert.equal(await store.pending(bob, base.name), undefined);
	await assert.rejects(store.activate(alice, base.name, staged.version), /tested/i);
	await assert.rejects(store.markTested(bob, base.name, staged.version, "Passed"));
	await assert.rejects(store.markTested(alice, base.name, staged.version, " "));
	await store.markTested(alice, base.name, staged.version, "Passed");
	await store.markTested(alice, base.name, staged.version, "Passed");
	const active = await store.activate(alice, base.name, staged.version);
	assert.equal(active.verifiedAt, 1);
	assert.equal(active.testResult, "Passed");
	assert.equal(active.activatedAt, 2);
	assert.equal(active.sourceHash, staged.sourceHash);
	assert.equal(staged.verifiedAt, undefined);
	assert.equal(await store.pending(alice, base.name), undefined);
	const reopened = new SkillVersionStore(dir);
	assert.deepEqual(await reopened.get(alice, base.name), active);
	assert.deepEqual(await reopened.list(alice), [active]);
	assert.deepEqual(await reopened.list(bob), []);
});

test("global publishing reserves the name and redacts examples and test results", async (t) => {
	const { store } = await setup(t);
	const privateDraft = await store.stage(base);
	const staged = await store.stage({ ...base, scope: "global", examples: ["private example"] });
	assert.deepEqual(await store.pending(alice, base.name), staged);
	assert.deepEqual(await store.pending(alice, base.name, "chat"), privateDraft);
	assert.equal(await store.get(bob, base.name, staged.version), undefined);
	assert.equal(await store.get(bob, base.name), undefined);
	await assert.rejects(store.stage({ ...base, scope: "global", owner: bob }), /global.*name/i);
	await assert.rejects(store.markTested(bob, base.name, staged.version, "Passed"));
	await store.markTested(alice, base.name, staged.version, "private evidence");
	await assert.rejects(store.activate(bob, base.name, staged.version));
	const global = await store.activate(alice, base.name, staged.version);
	const publicView = await store.get(bob, base.name);
	assert.equal(publicView?.draft, base.draft);
	assert.deepEqual(publicView?.examples, []);
	assert.equal(publicView?.testResult, undefined);
	assert.deepEqual((await store.get(alice, base.name))?.examples, ["private example"]);
	assert.deepEqual(await store.get(bob, base.name, global.version), publicView);
	await assert.rejects(store.rollback(bob, base.name));

	const privateBob = await publish(store, { ...base, owner: bob, draft: "Bob's workflow" });
	const privateAlice = await publish(store, { ...base, draft: "Alice's workflow" });
	assert.deepEqual(await store.list(bob), [privateBob]);
	assert.deepEqual(await store.list(alice), [privateAlice]);
	assert.deepEqual(await store.get(bob, base.name, global.version), publicView);
	assert.equal(await store.get(bob, base.name, privateAlice.version), undefined);
	assert.equal(await store.get(alice, base.name, privateBob.version), undefined);
});

test("rollback restores the preceding active version and preserves approved workflow pins", async (t) => {
	const { dir, store } = await setup(t);
	const first = await publish(store, base);
	assert.deepEqual(await store.pin(alice, base.name, first.version), first);
	const second = await publish(store, { ...base, draft: "Second draft" });
	assert.deepEqual(await store.rollback(alice, base.name), first);
	assert.deepEqual(await store.rollback(alice, base.name), second);
	for (let version = 0; version < 12; version++) {
		await publish(store, { ...base, draft: `Draft ${version}` });
	}
	const reopened = new SkillVersionStore(dir);
	assert.equal((await reopened.get(alice, base.name))?.draft, "Draft 11");
	assert.equal((await reopened.rollback(alice, base.name)).draft, "Draft 10");
	assert.deepEqual(await reopened.get(alice, base.name, first.version), first);
	assert.equal(await reopened.get(alice, base.name, second.version), undefined);
	assert.equal(await reopened.get(bob, base.name, first.version), undefined);
	const pending = await store.stage(base);
	await assert.rejects(store.pin(alice, base.name, pending.version), /published|activated/i);
});

test("concurrent calls serialize across store instances and reserve a global name once", async (t) => {
	const { dir, store } = await setup(t);
	const other = new SkillVersionStore(dir);
	const competing = await Promise.allSettled([
		store.stage({ ...base, scope: "global" }),
		other.stage({ ...base, scope: "global", owner: bob }),
	]);
	assert.deepEqual(competing.map(({ status }) => status), ["fulfilled", "rejected"]);
	await Promise.all([
		publish(store, { ...base, name: "alice-daily" }),
		publish(other, { ...base, name: "bob-daily", owner: bob }),
	]);
	assert.equal((await store.get(alice, "alice-daily"))?.owner, alice);
	assert.equal((await other.get(bob, "bob-daily"))?.owner, bob);
});

test("unpin releases a binding without disturbing another chat's pin", async (t) => {
	const { store } = await setup(t);
	const first = await publish(store, { ...base, scope: "global" });
	await store.pin(alice, base.name, first.version, "weekly");
	await store.pin(bob, base.name, first.version, "weekly");
	await store.unpin(alice, base.name, first.version, "weekly");
	for (let version = 0; version < 8; version++) {
		await publish(store, { ...base, scope: "global", draft: `Draft ${version}` });
	}
	assert.ok(await store.get(bob, base.name, first.version));
	await store.unpin(bob, base.name, first.version, "weekly");
	await publish(store, { ...base, scope: "global", draft: "Another draft" });
	assert.equal(await store.get(bob, base.name, first.version), undefined);
});

test("archive hides active and pending versions while keeping workflow pins usable", async (t) => {
	const { dir, store } = await setup(t);
	const active = await publish(store, { ...base, scope: "global" });
	await store.pin(bob, base.name, active.version);
	await store.stage({ ...base, scope: "global", draft: "Pending revision" });
	await assert.rejects(store.archive(bob, base.name));
	await store.archive(alice, base.name);
	const reopened = new SkillVersionStore(dir);
	assert.equal(await reopened.get(bob, base.name), undefined);
	assert.deepEqual(await reopened.list(alice), []);
	assert.equal(await reopened.pending(alice, base.name), undefined);
	assert.equal((await reopened.get(bob, base.name, active.version))?.draft, active.draft);
	await assert.rejects(reopened.stage({ ...base, scope: "global", owner: bob }), /global.*name/i);
});

test("usage is persisted for the owner without disclosing it to public readers", async (t) => {
	const { dir, store } = await setup(t);
	const active = await publish(store, { ...base, scope: "global" });
	await store.recordUse(bob, base.name, active.version);
	assert.equal((await store.get(alice, base.name))?.lastUsedAt, undefined);
	await store.recordUse(alice, base.name, active.version);
	await store.recordUse(alice, "legacy-skill", "legacy-version");
	const reopened = new SkillVersionStore(dir);
	assert.equal((await reopened.get(alice, base.name))?.lastUsedAt, 3);
	assert.equal((await reopened.get(bob, base.name))?.lastUsedAt, undefined);
	assert.equal(active.lastUsedAt, undefined);
});

test("unsafe names, overlarge drafts and changed on-disk source fail closed", async (t) => {
	const { dir, store } = await setup(t);
	for (const name of ["../escape", "Leading-Uppercase", "a\nb", "-leading", "a--b", "a-"]) {
		await assert.rejects(store.stage({ ...base, name }), /name/i);
	}
	await assert.rejects(store.stage({ ...base, draft: "文".repeat(16 * 1024) }), /draft/i);
	const active = await publish(store, base);
	const file = path.join(dir, "skill-versions.json");
	if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
	const original = await fs.readFile(file, "utf8");
	const changed = original.replace("printf 'reviewed'", "printf 'tampered'");
	assert.notEqual(changed, original);
	await fs.writeFile(file, changed);
	await assert.rejects(store.get(alice, base.name, active.version), /integrity/i);
	await assert.rejects(store.stage(base), /integrity/i);
	assert.equal(await fs.readFile(file, "utf8"), changed);
});
