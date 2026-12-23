import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(os.tmpdir(), "clearnote-contacts-"));
process.env.CLEARNOTE_DB = path.join(dir, "t.db");
process.env.CLEARNOTE_SETTINGS = path.join(dir, "settings.json");
process.env.CLEARNOTE_AUDIO_DIR = path.join(dir, "audio");
const { db, openMeeting, closeMeeting } = await import("../db.js");
const config = await import("../config.js");
const people = await import("../people.js");
const contacts = await import("../contacts.js");
const google = await import("../google.js");
config.update({ displayName: "Scott", otherEmails: "scott@example.com" });

const call = (key, speakers) => {
  const id = openMeeting({ meetingKey: key, platform: "google_meet", platformLabel: "Google Meet", title: key, url: "", startedAt: Date.now() - 3600_000 });
  closeMeeting(id, { endedAt: Date.now(), speakers });
  people.syncMeetingPeople(id);
  return id;
};
const named = (n) => db.prepare(`SELECT * FROM people WHERE name = ?`).all(n);

test("a contact from Google becomes a row per address, with name, company and title", () => {
  const rows = contacts.rowsFor(
    {
      resourceName: "people/c1",
      names: [{ displayName: "Dana Okonkwo-Reyes", metadata: { primary: true } }],
      emailAddresses: [{ value: "Dana@Example.com" }, { value: "dana.personal@example.org" }, { value: "not an address" }],
      organizations: [{ name: "Harbour Works", title: "Operations Lead" }],
    },
    "saved",
  );
  assert.deepEqual(rows.map((r) => r.email), ["dana@example.com", "dana.personal@example.org"]);
  assert.deepEqual({ ...rows[0] }, { email: "dana@example.com", name: "Dana Okonkwo-Reyes", company: "Harbour Works", title: "Operations Lead", card: "people/c1", source: "saved" });
  // An unsaved contact whose "name" is only the address has no name.
  assert.equal(contacts.rowsFor({ names: [{ displayName: "x@example.com" }], emailAddresses: [{ value: "x@example.com" }] }, "other")[0].name, null);
});

test("someone known only by their address takes the contact's name, and an empty profile is filled", () => {
  people.resolvePerson("dokonkwo", "dokonkwo@example.com");
  const typed = people.resolvePerson("Remy Castellan", "remy@example.com");
  people.updatePerson(typed.id, { company: "Typed By Hand" });
  const r = people.applyContacts([
    { email: "dokonkwo@example.com", name: "Dana Okonkwo-Reyes", company: "Harbour Works", title: "Operations Lead", card: "c1" },
    { email: "remy@example.com", name: "Remy C.", company: "From Contacts", title: "Advisor", card: "c2" },
    { email: "scott@example.com", name: "Scott Example", company: "Mine", title: null, card: "c3" },
  ]);
  assert.equal(r.named, 1);
  const dana = named("Dana Okonkwo-Reyes")[0];
  assert.equal(dana.company, "Harbour Works");
  assert.equal(dana.role, "Operations Lead");
  const remy = named("Remy Castellan")[0];
  assert.ok(remy, "a real name already there is kept");
  assert.equal(remy.company, "Typed By Hand", "what you typed is never replaced");
  assert.equal(remy.role, "Advisor");
  assert.equal(people.applyContacts([{ email: "dokonkwo@example.com", name: "Dana Okonkwo-Reyes", company: "Harbour Works", title: "Operations Lead", card: "c1" }]).named, 0, "a second pass changes nothing");
});

test("two people who are one contact card become one, and stay one on later calls", () => {
  const a = people.resolvePerson("Ines Valdaro", "ines@work.example.com");
  const b = people.resolvePerson("ines.v", "ines.v@home.example.org");
  call("ines-call-1", []);
  db.prepare(`INSERT INTO meeting_people (meeting_id, person_id, spoke, invited) SELECT id, ?, 1, 0 FROM meetings WHERE meeting_key = 'ines-call-1'`).run(a.id);
  const r = people.applyContacts([
    { email: "ines@work.example.com", name: "Ines Valdaro", card: "c9" },
    { email: "ines.v@home.example.org", name: "Ines Valdaro", card: "c9" },
  ]);
  assert.equal(r.merged, 1);
  assert.equal(named("Ines Valdaro").length, 1);
  assert.equal(people.getPerson(b.id), null);
  assert.equal(people.resolvePerson("Ines V", "ines.v@home.example.org").id, a.id, "her other address still finds her");
  assert.equal(named("Ines Valdaro").length, 1);
});

test("merging by hand keeps the second address too", () => {
  const a = people.resolvePerson("Tobias Renner", "tobias@one.example.com");
  const b = people.resolvePerson("T Renner", "tr@two.example.com");
  people.mergePeople(b.id, a.id);
  assert.equal(people.resolvePerson("Someone", "tr@two.example.com").id, a.id);
});

test("someone known by a full name only gets the one matching contact's address", () => {
  call("mullins-call", ["Corinne Ashdown", "Sam"]);
  const r = people.applyContacts([
    { email: "cashdown@example.com", name: "Corinne Ashdown", card: "c20" },
    { email: "sam.one@example.com", name: "Sam", card: "c21" },
  ]);
  assert.equal(r.linked, 1);
  assert.equal(named("Corinne Ashdown")[0].email, "cashdown@example.com");
  assert.equal(named("Sam")[0].email, null, "a first name alone is not enough");
  // Two contacts share a name: neither is used.
  call("twins-call", ["Jordan Pike"]);
  people.applyContacts([
    { email: "jordan@a.example.com", name: "Jordan Pike", card: "c30" },
    { email: "jordan@b.example.com", name: "Jordan Pike", card: "c31" },
  ]);
  assert.equal(named("Jordan Pike")[0].email, null);
});

test("reading contacts is asked for only on request, then kept on reconnect", () => {
  config.update({ googleClientId: "id.apps.googleusercontent.com", googleClientSecret: "s" });
  const scope = (u) => new URL(u).searchParams.get("scope");
  assert.ok(!scope(google.authUrl("s1")).includes("contacts"));
  assert.ok(scope(google.authUrl("s1", { contacts: true })).includes("contacts.readonly"));
  assert.ok(scope(google.authUrl("s1", { contacts: true })).includes("contacts.other.readonly"));
  assert.equal(contacts.canRead(), false);
  db.prepare(`INSERT OR REPLACE INTO google_account (id, email, refresh_token, scope) VALUES (1, 'scott@example.com', 'r', ?)`).run(`openid ${contacts.CONTACTS_SCOPE}`);
  assert.equal(contacts.canRead(), true);
  assert.ok(scope(google.authUrl("s2")).includes("contacts.readonly"), "a plain reconnect keeps it");
});

test("a label tacked onto the name is dropped; a company that is the person's own name isn't used", () => {
  people.resolvePerson("Mira Kestrel - Kestrel Consulting", "mira@kestrel.example.com");
  people.resolvePerson("Otto Brandt", "otto@brandt.example.com");
  people.applyContacts([
    { email: "mira@kestrel.example.com", name: "Mira Kestrel", company: "Kestrel Consulting", title: null, card: "c40" },
    { email: "otto@brandt.example.com", name: "Otto Brandt", company: "Otto Brandt", title: "Owner", card: "c41" },
  ]);
  assert.equal(named("Mira Kestrel").length, 1);
  const otto = named("Otto Brandt")[0];
  assert.equal(otto.company, null);
  assert.equal(otto.role, "Owner");
});

test("a first-name speaker finds an invitee whose address starts with it, hyphen included", async () => {
  const { reconcileParticipants } = await import("../matching.js");
  const hy = reconcileParticipants(["Nadia"], [{ email: "nadia-farrow@example.com", name: null }]);
  assert.equal(hy.spoke[0].email, "nadia-farrow@example.com");
});
