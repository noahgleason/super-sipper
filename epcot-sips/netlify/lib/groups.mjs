// Groups: each family (or friend group) has a name + password and sees only its own check-ins,
// ratings, tab, visits, added drinks and sold-out marks. The park menus are shared by everyone.
//
//   group/<id>            { id, name, salt, hash, ver, createdAt }
//   g/<id>/member/...     that group's data (same layout the app used before groups)
//
// A signed-in phone holds a token "<id>.<ver>.<hmac>". Changing a group's password bumps ver,
// which signs every phone out.
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { slug } from "./menu.mjs";

// Data that belongs to a group. Before groups existed it lived at the top level of the store.
export const GROUP_PREFIXES = ["member/", "custom/", "status/", "tab/", "visits/", "config/visit"];

export const groupId = (name) => slug(name).slice(0, 40);
export const groupKey = (gid, key) => `g/${gid}/${key}`;

const hashPassword = (password, salt) => scryptSync(String(password).trim(), salt, 32).toString("hex");

export function makeGroup(name, password) {
  const salt = randomBytes(16).toString("hex");
  return { id: groupId(name), name, salt, hash: hashPassword(password, salt), ver: 1, createdAt: new Date().toISOString() };
}

export function passwordMatches(group, password) {
  const a = Buffer.from(hashPassword(password, group.salt), "hex");
  const b = Buffer.from(group.hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function sessionSecret(s) {
  let secret = await s.get("config/session-secret");
  if (!secret) {
    secret = randomBytes(32).toString("hex");
    await s.set("config/session-secret", secret);
  }
  return secret;
}

const sign = (secret, gid, ver) => createHmac("sha256", secret).update(`${gid}.${ver}`).digest("base64url");

export async function issueToken(s, group) {
  return `${group.id}.${group.ver}.${sign(await sessionSecret(s), group.id, group.ver)}`;
}

/** The group a request's x-group-token belongs to, or null. */
export async function groupFromRequest(s, req) {
  const token = (req.headers.get("x-group-token") || "").trim();
  const m = token.match(/^([a-z0-9-]{1,40})\.(\d+)\.([A-Za-z0-9_-]+)$/);
  if (!m) return null;
  const [, gid, ver, sig] = m;
  const expected = Buffer.from(sign(await sessionSecret(s), gid, ver));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const group = await s.get(`group/${gid}`, { type: "json" });
  return group && String(group.ver) === ver ? group : null;
}

/** Keys of the data saved before groups existed (top level of the store). */
export async function legacyKeys(s) {
  const lists = await Promise.all(GROUP_PREFIXES.map((prefix) => s.list({ prefix })));
  return lists.flatMap((l) => l.blobs.map((b) => b.key));
}

/** Move the pre-groups data into a group (copy, then delete the originals). */
export async function claimLegacy(s, gid) {
  const keys = await legacyKeys(s);
  for (const key of keys) {
    const value = await s.get(key, { type: "json" });
    if (value != null) await s.setJSON(groupKey(gid, key), value);
  }
  for (const key of keys) await s.delete(key);
  return keys.length;
}
