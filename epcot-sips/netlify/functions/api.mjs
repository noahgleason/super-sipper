// Main API for Epcot Sips (all four Walt Disney World theme parks). Shared family data + the auto-refreshed menu live in Netlify Blobs.
//
//   GET    /api/state            menus for every park (EPCOT festival + year-round, MK/HS/AK) + your group's check-ins + refresh status
//   POST   /api/group/create     start a group (name + password) → token. claimLegacy + x-refresh-code moves pre-groups data in
//   POST   /api/group/join       sign in to a group (name + password) → token
//
// Everything below except refresh needs x-group-token and only touches that group's data.
// unlock/import let any group update its own menu by running the claude.ai prompt: the upload is
// saved for that group only. Shared menus come from the API refresh (menu password).
//   POST   /api/profile          create/update a family member
//   POST   /api/checkin          tried / rating / wishlist / note for one drink
//   POST   /api/drinks           add a drink the menu is missing
//   DELETE /api/drinks/:id       remove a family-added drink
//   POST   /api/status           mark a drink sold out today (clears itself tomorrow)
//   POST   /api/refresh          re-research the menu now
//   POST   /api/unlock           check the refresh password → a claude.ai prompt per park for manual updates
//   POST   /api/import           preview (dryRun) or save a menu pasted back from claude.ai (body.park picks the park)
//   POST   /api/tab              set how many of a drink the family bought (per size) this visit
//   POST   /api/visit/new        archive this visit (tried drinks, ratings, top-3 favorites), then start fresh
//
// Optional env vars: EPCOT_SIPS_CLAUDE_KEY (your own Anthropic key;
// enables "Refresh now"), REFRESH_CODE (password for "Refresh now"), AUTO_REFRESH=on (also refresh on a schedule), ANTHROPIC_MODEL, REFRESH_DAYS.

import { COUNTRIES, COUNTRY_IDS, RING, TYPES } from "../../data/places.mjs";
import { ALL_ANCHORS, PARK_META, PARKS, OTHER_PARK_IDS } from "../../data/parks.mjs";
import {
  store, readMenus, flatten, festivalId, todayET, dueJobs, triggerRefresh, readStatus, REFRESH_DAYS, daysBetween, claudeKey, autoRefreshOn, markFirstSeen,
} from "../lib/menu.mjs";
import { buildPrompt, buildParkPrompt, parseImport } from "../lib/manual.mjs";
import { groupId, groupKey, makeGroup, passwordMatches, issueToken, groupFromRequest, legacyKeys, claimLegacy } from "../lib/groups.mjs";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const clean = (v, max = 200) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
const memberKey = (name) => `member/${encodeURIComponent(clean(name, 24).toLowerCase())}`;

// The store, seen from inside one group: keys are read and written under g/<id>/.
function scoped(s, gid) {
  const k = (key) => groupKey(gid, key);
  const base = k("");
  return {
    get: (key, o) => s.get(k(key), o),
    set: (key, v) => s.set(k(key), v),
    setJSON: (key, v) => s.setJSON(k(key), v),
    delete: (key) => s.delete(k(key)),
    list: async ({ prefix }) => {
      const r = await s.list({ prefix: k(prefix) });
      return { blobs: r.blobs.map((b) => ({ ...b, key: b.key.slice(base.length) })) };
    },
  };
}
const EMPTY = { list: async () => ({ blobs: [] }), get: async () => null };

// A group sees the shared menus, except where it uploaded a newer one itself.
const newer = (mine, shared) => (mine?.checkedAt && (!shared?.checkedAt || mine.checkedAt > shared.checkedAt) ? mine : shared);
async function menusFor(root, gs) {
  const shared = await readMenus(root);
  if (gs === EMPTY) return { shared, menus: shared };
  const [fest, yr, ...others] = await Promise.all([
    gs.get("menu/festival", { type: "json" }), gs.get("menu/yearround", { type: "json" }),
    ...OTHER_PARK_IDS.map((id) => gs.get(`menu/park/${id}`, { type: "json" })),
  ]);
  return {
    shared,
    menus: {
      fest: newer(fest, shared.fest), yr: newer(yr, shared.yr),
      parks: Object.fromEntries(OTHER_PARK_IDS.map((id, i) => [id, newer(others[i], shared.parks[id])])),
    },
  };
}

// Separate password for starting a (paid) menu refresh. Kept in Netlify, never in the repo.
function refreshAllowed(req) {
  const code = process.env.REFRESH_CODE;
  if (!code) return true;
  return (req.headers.get("x-refresh-code") || "").trim().toLowerCase() === code.trim().toLowerCase();
}

async function listJSON(s, prefix) {
  const { blobs } = await s.list({ prefix });
  const rows = await Promise.all(blobs.map((b) => s.get(b.key, { type: "json" })));
  return rows.filter(Boolean);
}

async function getState(req, group) {
  const s = store();
  const gs = group ? scoped(s, group.id) : EMPTY;   // signed out: the menus only, nobody's check-ins
  const today = todayET();
  const [{ menus, shared }, custom, statuses, members, firstSeen, sharedStatus, groupStatus, visit, visits, tab, legacy] = await Promise.all([
    menusFor(s, gs), listJSON(gs, "custom/"), listJSON(gs, "status/"), listJSON(gs, "member/"),
    s.get("menu/firstseen", { type: "json" }), readStatus(s), gs.get("refresh/status", { type: "json" }),
    gs.get("config/visit", { type: "json" }), listJSON(gs, "visits/"), listJSON(gs, "tab/"),
    group ? [] : legacyKeys(s),
  ]);
  const { fest, yr, parks } = menus;
  const fid = festivalId(fest.festival);

  // Self-healing: if the scheduled check hasn't refreshed an overdue menu, start it now.
  const refresh = groupStatus && (groupStatus.finishedAt || "") > (sharedStatus.finishedAt || sharedStatus.startedAt || "") ? groupStatus : sharedStatus;
  const due = dueJobs(shared);
  let autoTrigger = null;
  if (due.jobs.length && autoRefreshOn()) {
    autoTrigger = await triggerRefresh({ siteUrl: new URL(req.url).origin, ...due }).catch((e) => ({ started: false, why: e.message }));
  }

  const soldOut = Object.fromEntries(statuses.filter((x) => x.date === today).map((x) => [x.drinkId, x]));
  const seen = firstSeen || {};
  const newCutoff = fest.festival?.starts ? addDays(fest.festival.starts, 3) : "0000";
  const decorate = (d) => {
    const fs = seen[d.id] || null;
    return { ...d, status: soldOut[d.id] || null, firstSeen: fs, isNew: !!fs && fs > newCutoff && daysBetween(fs, today) <= 10 };
  };
  const drinks = [
    ...flatten(fest.booths, fid).map((d) => ({ ...d, source: "festival" })),
    ...flatten(yr.booths, "yr").map((d) => ({ ...d, source: "yearround" })),
    ...OTHER_PARK_IDS.flatMap((id) => flatten(parks[id].booths, id).map((d) => ({ ...d, source: "yearround" }))),
    ...custom.filter((c) => c.festivalId === fid || c.festivalId === "yr" || !c.festivalId),
  ].map(decorate);

  return {
    today,
    festival: fest.festival,
    festivalId: fid,
    nextFestival: fest.nextFestival || null,
    menu: {
      checkedAt: fest.checkedAt, origin: fest.origin, sources: fest.sources || [],
      yearRoundCheckedAt: yr.checkedAt, yearRoundSources: yr.sources || [],
      parks: Object.fromEntries(OTHER_PARK_IDS.map((id) => [id, { checkedAt: parks[id].checkedAt, origin: parks[id].origin, sources: parks[id].sources || [] }])),
    },
    refresh: {
      ...refresh,
      enabled: !!claudeKey(),
      needsCode: !!process.env.REFRESH_CODE,
      auto: autoRefreshOn(),
      everyDays: REFRESH_DAYS(),
      due: due.jobs, dueReason: due.reason, autoTrigger,
    },
    countries: COUNTRIES,
    anchors: ALL_ANCHORS,
    parks: PARK_META,
    ring: RING,
    types: TYPES,
    drinks,
    members,
    visit: visit || { startedAt: null },
    tab: Object.fromEntries(tab.map((t) => [t.drinkId, t])),
    visits: visits.sort((a, b) => String(b.endedAt).localeCompare(String(a.endedAt))),
    group: group ? { id: group.id, name: group.name } : null,
    legacyData: legacy.length > 0,   // data from before groups is waiting to be claimed
  };
}

function addDays(iso, n) {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export default async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
  const method = req.method.toUpperCase();

  try {
    const root = store();
    const group = await groupFromRequest(root, req);
    if (method === "GET" && path === "state") return json(await getState(req, group));

    const body = method === "POST" ? await req.json().catch(() => ({})) : {};

    if (method === "POST" && (path === "group/create" || path === "group/join")) {
      const name = clean(body.name, 40);
      const password = String(body.password ?? "").trim();
      const gid = groupId(name);
      if (!gid) return json({ error: "Give your group a name" }, 400);
      const existing = await root.get(`group/${gid}`, { type: "json" });
      if (path === "group/join") {
        if (!existing || !passwordMatches(existing, password)) return json({ error: "That group name and password don't match" }, 400);
        return json({ ok: true, group: { id: existing.id, name: existing.name }, token: await issueToken(root, existing) });
      }
      if (password.length < 4) return json({ error: "Use a password of at least 4 characters" }, 400);
      if (existing) return json({ error: "That group name is taken. Pick another, or join it with its password." }, 409);
      if (body.claimLegacy && !refreshAllowed(req)) return json({ error: "Wrong menu password, so the earlier check-ins weren't moved" }, 400);
      const g = makeGroup(name, password);
      await root.setJSON(`group/${gid}`, g);
      const moved = body.claimLegacy ? await claimLegacy(root, gid) : 0;
      return json({ ok: true, group: { id: g.id, name: g.name }, token: await issueToken(root, g), moved });
    }

    // The paid API refresh updates the shared menus, so it's guarded by the menu password instead.
    if (method === "POST" && path === "refresh") {
      if (!refreshAllowed(req)) return json({ error: "Wrong refresh password" }, 403);
      const allowed = ["festival", "yearround", ...OTHER_PARK_IDS.map((id) => `park:${id}`)];
      const jobs = Array.isArray(body.jobs) ? body.jobs.filter((j) => allowed.includes(j)) : ["festival", "yearround"];
      const out = await triggerRefresh({ siteUrl: url.origin, jobs, reason: `requested by ${clean(body.member, 24) || "someone"}`, manual: true });
      return json(out, out.started ? 200 : 409);
    }

    if (!group) return json({ error: "Join or create a group first" }, 401);
    const s = scoped(root, group.id);
    const menus = () => menusFor(root, s).then((m) => m.menus);

    if (method === "POST" && path === "profile") {
      const name = clean(body.member, 24);
      if (!name) return json({ error: "member is required" }, 400);
      const key = memberKey(name);
      const rec = (await s.get(key, { type: "json" })) || { name, items: {} };
      rec.name = name;
      rec.emoji = clean(body.emoji, 8) || rec.emoji || "🥤";
      rec.updated = new Date().toISOString();
      await s.setJSON(key, rec);
      return json({ ok: true, member: rec });
    }

    if (method === "POST" && path === "checkin") {
      const name = clean(body.member, 24);
      const drinkId = clean(body.drinkId, 200);
      if (!name || !drinkId) return json({ error: "member and drinkId are required" }, 400);
      const key = memberKey(name);
      const rec = (await s.get(key, { type: "json" })) || { name, emoji: "🥤", items: {} };
      if (body.emoji) rec.emoji = clean(body.emoji, 8);
      const next = { ...(rec.items[drinkId] || {}) };
      if ("tried" in body) next.tried = !!body.tried;
      if ("want" in body) next.want = !!body.want;
      if ("rating" in body) next.rating = Math.max(0, Math.min(5, Number(body.rating) || 0));
      if ("note" in body) next.note = clean(body.note, 280);
      // Buzz is rated per drink (0–10), right after "Tried it" and the stars.
      if ("buzz" in body) {
        if (body.buzz === null) { delete next.buzz; delete next.buzzAt; }
        else { next.buzz = Math.max(0, Math.min(10, Math.round(Number(body.buzz) || 0))); next.buzzAt = new Date().toISOString(); }
      }
      if (next.rating > 0) next.tried = true;
      // A snapshot keeps your passport readable after the festival (and its menu) moves on.
      if (body.snapshot && typeof body.snapshot === "object") {
        const sn = body.snapshot;
        next.snap = {
          name: clean(sn.name, 100), booth: clean(sn.booth, 80), price: clean(sn.price, 40),
          type: TYPES.includes(sn.type) ? sn.type : "cocktail",
          country: COUNTRY_IDS.includes(sn.country) ? sn.country : "park",
          park: PARKS[sn.park] ? sn.park : "epcot",
          festival: clean(sn.festival, 80),
        };
      }
      next.at = new Date().toISOString();
      if (!next.tried && !next.want && !next.rating && !next.note) delete rec.items[drinkId];
      else rec.items[drinkId] = next;
      rec.updated = next.at;
      await s.setJSON(key, rec);
      return json({ ok: true, member: rec });
    }

    if (method === "POST" && path === "drinks") {
      const name = clean(body.name, 90);
      if (!name) return json({ error: "Drink name is required" }, 400);
      const { fest } = await menus();
      const park = PARKS[body.park] ? body.park : "epcot";
      const country = park === "epcot" && COUNTRY_IDS.includes(body.country) ? body.country : "park";
      const anchor = ALL_ANCHORS[body.anchor]?.park === park ? body.anchor : null;
      const id = `custom--${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const drink = {
        id, name, country, park,
        anchor: anchor || (park !== "epcot" ? PARK_META[park].home : { usa: "america" }[country] || (ALL_ANCHORS[country] ? country : "showcase-plaza")),
        type: TYPES.includes(body.type) ? body.type : "cocktail",
        price: (() => { const p = clean(body.price, 30); return p ? (/^\d/.test(p) ? `$${p}` : p) : null; })(),
        desc: clean(body.desc, 240),
        booth: clean(body.booth, 60) || "Found by the family",
        where: "", opens: null, closes: null, yearRound: !!body.yearRound, note: "",
        source: "family", addedBy: clean(body.member, 24), addedAt: new Date().toISOString(),
        hidden: !!body.hidden, // logged for the family (tried, tab, stamps) but kept off the map
        festivalId: body.yearRound ? "yr" : festivalId(fest.festival),
      };
      await s.setJSON(`custom/${id}`, drink);
      return json({ ok: true, drink });
    }

    if (method === "DELETE" && path.startsWith("drinks/")) {
      const id = clean(decodeURIComponent(path.slice(7)), 200);
      if (!id.startsWith("custom--")) return json({ error: "Only family-added drinks can be deleted" }, 400);
      await s.delete(`custom/${id}`);
      return json({ ok: true });
    }

    if (method === "POST" && path === "status") {
      const drinkId = clean(body.drinkId, 200);
      if (!drinkId) return json({ error: "drinkId is required" }, 400);
      const key = `status/${encodeURIComponent(drinkId)}`;
      if (body.soldOut) await s.setJSON(key, { drinkId, soldOut: true, date: todayET(), by: clean(body.member, 24), at: new Date().toISOString() });
      else await s.delete(key);
      return json({ ok: true });
    }

    if (method === "POST" && path === "unlock") {
      const { fest } = await menus();
      const today = todayET();
      const prompts = { epcot: buildPrompt({ today, current: fest.festival?.name ? `${fest.festival.name} ${fest.festival.year || ""}`.trim() : "" }) };
      for (const id of OTHER_PARK_IDS) prompts[id] = buildParkPrompt({ today, park: id });
      return json({ ok: true, prompt: prompts.epcot, prompts });
    }

    if (method === "POST" && path === "import") {
      if (String(body.text || "").length > 2_000_000) return json({ error: "That file is too big (2 MB max)." }, 413);
      const park = PARKS[body.park] ? body.park : "epcot";
      const parsed = parseImport(body.text, park);
      if (park !== "epcot") {
        const preview = { park, errors: parsed.errors, warnings: parsed.warnings, sources: parsed.sources?.length || 0, parkMenu: parsed.park ? { booths: parsed.park.booths.length, drinks: parsed.park.drinks } : null };
        if (body.dryRun || !parsed.park) return json({ ok: !!parsed.park, saved: false, preview });
        const now = new Date().toISOString();
        const menu = { booths: parsed.park.booths, sources: parsed.sources, checkedAt: now, origin: "manual" };
        await s.setJSON(`menu/park/${park}`, menu);
        await markFirstSeen(root, flatten(menu.booths, park), { baseline: true });
        await s.setJSON("refresh/status", { state: "ok", startedAt: now, finishedAt: now, jobs: [], reason: `uploaded by ${clean(body.member, 24) || "someone"}`, message: `Manual update · ${PARKS[park].short}: ${parsed.park.drinks} drinks`, manual: true });
        return json({ ok: true, saved: true, preview });
      }
      const preview = {
        errors: parsed.errors, warnings: parsed.warnings, sources: parsed.sources?.length || 0,
        festival: parsed.festival ? { ...parsed.festival.festival, nextFestival: parsed.festival.nextFestival, booths: parsed.festival.booths.length, drinks: parsed.festival.drinks } : null,
        yearRound: parsed.yearRound ? { booths: parsed.yearRound.booths.length, drinks: parsed.yearRound.drinks } : null,
      };
      if (body.dryRun || !(parsed.festival || parsed.yearRound)) return json({ ok: !!(parsed.festival || parsed.yearRound), saved: false, preview });

      const now = new Date().toISOString();
      const who = clean(body.member, 24) || "someone";
      const saved = [];
      if (parsed.festival) {
        const { fest: prevFest } = await menus();
        const next = { festival: parsed.festival.festival, nextFestival: parsed.festival.nextFestival, booths: parsed.festival.booths, sources: parsed.sources, checkedAt: now, origin: "manual" };
        await s.setJSON("menu/festival-previous", prevFest);
        await s.setJSON("menu/festival", next);
        await markFirstSeen(root, flatten(next.booths, festivalId(next.festival)));
        saved.push(`festival: ${next.festival.name || "none"} — ${parsed.festival.drinks} drinks`);
      }
      if (parsed.yearRound) {
        const yr = { booths: parsed.yearRound.booths, sources: parsed.sources, checkedAt: now, origin: "manual" };
        await s.setJSON("menu/yearround", yr);
        await markFirstSeen(root, flatten(yr.booths, "yr"));
        saved.push(`year-round: ${parsed.yearRound.drinks} drinks`);
      }
      await s.setJSON("refresh/status", { state: "ok", startedAt: now, finishedAt: now, jobs: [], reason: `uploaded by ${who}`, message: `Manual update · ${saved.join(" · ")}`, manual: true });
      return json({ ok: true, saved: true, preview });
    }

    // Family purchases are separate from "tried it": several people can share one drink.
    if (method === "POST" && path === "tab") {
      const drinkId = clean(body.drinkId, 200);
      if (!drinkId) return json({ error: "drinkId is required" }, 400);
      const counts = (Array.isArray(body.counts) ? body.counts : [body.counts]).slice(0, 6).map((n) => Math.max(0, Math.min(50, Math.round(Number(n) || 0))));
      const entry = { drinkId, counts, by: clean(body.member, 24), at: new Date().toISOString() };
      await s.setJSON(`tab/${encodeURIComponent(drinkId)}`, entry);
      return json({ ok: true, entry });
    }

    if (method === "POST" && path === "visit/new") {
      const st = await getState(req, group);
      const byId = Object.fromEntries(st.drinks.map((d) => [d.id, d]));
      const festName = st.festival?.name ? `${st.festival.name.replace(/^EPCOT\s+(International\s+)?/i, "")} ${st.festival.year || ""}`.trim() : "Year-round";
      const resolve = (id, it) => {
        const d = byId[id], sn = it.snap || {};
        return {
          id, name: d?.name || sn.name || "A drink", booth: d?.booth || sn.booth || "", price: d?.price || sn.price || "",
          type: d?.type || sn.type || "cocktail", country: d?.country || sn.country || "park", park: d?.park || sn.park || "epcot",
          festival: d ? (d.park && d.park !== "epcot" ? PARKS[d.park].short : d.yearRound ? "Year-round" : festName) : sn.festival || "",
          rating: it.rating || 0, note: it.note || "", at: it.at || null,
          buzz: Number.isFinite(it.buzz) ? it.buzz : null, buzzAt: it.buzzAt || null,
        };
      };
      const archived = st.members.map((m) => ({
        name: m.name, emoji: m.emoji || "",
        tried: Object.entries(m.items || {}).filter(([, it]) => it.tried).map(([id, it]) => resolve(id, it)),
      }));
      const triedCount = archived.reduce((n, m) => n + m.tried.length, 0);
      if (!triedCount) return json({ error: "Nobody has tried anything yet, so there's nothing to save." }, 400);

      // Top 3 family favorites for the visit (same ranking as the Family tab).
      const agg = {};
      for (const m of archived) for (const t of m.tried) if (t.rating) {
        const a = (agg[t.id] ||= { name: t.name, booth: t.booth, country: t.country, type: t.type, sum: 0, n: 0 });
        a.sum += t.rating; a.n++;
      }
      const favorites = Object.values(agg).map((a) => ({ name: a.name, booth: a.booth, country: a.country, type: a.type, avg: Math.round(a.sum / a.n * 10) / 10, n: a.n }))
        .sort((a, b) => b.avg - a.avg || b.n - a.n).slice(0, 3);

      const now = new Date().toISOString();
      const firstAt = archived.flatMap((m) => m.tried.map((t) => t.at)).filter(Boolean).sort()[0] || now;
      const startedAt = st.visit?.startedAt && st.visit.startedAt < firstAt ? st.visit.startedAt : firstAt;
      const id = `v-${now.replace(/[^0-9]/g, "").slice(0, 14)}`;
      // What the family bought: every drink anyone tried (1 assumed if nobody set a count).
      const priceList = (p) => [...String(p || "").matchAll(/\$\s?(\d+(?:\.\d{1,2})?)/g)].map((m) => parseFloat(m[1]));
      const triedIds = [...new Set(archived.flatMap((m) => m.tried.map((t) => t.id)))];
      const any = Object.fromEntries(archived.flatMap((m) => m.tried.map((t) => [t.id, t])));
      const purchases = triedIds.map((did) => {
        const t = any[did], ps = priceList(t.price), e = st.tab?.[did];
        const counts = e ? e.counts : [1];
        const cost = ps.length ? counts.reduce((sum, n, i) => sum + n * ps[Math.min(i, ps.length - 1)], 0) : null;
        return { id: did, name: t.name, booth: t.booth, country: t.country, type: t.type, price: t.price, counts, assumed: !e, cost };
      });
      const spend = { drinks: purchases.reduce((n, p) => n + p.counts.reduce((a, b) => a + b, 0), 0), dollars: Math.round(purchases.reduce((n, p) => n + (p.cost || 0), 0) * 100) / 100 };
      const visitRec = {
        id, name: clean(body.name, 60) || `${festName} visit`, festival: festName,
        startedAt, endedAt: now, endedBy: clean(body.member, 24), favorites, members: archived, purchases, spend,
      };
      await s.setJSON(`visits/${id}`, visitRec);

      // Fresh start: clear check-ins, keep wishlist items nobody has tried yet.
      for (const m of st.members) {
        const keep = {};
        for (const [did, it] of Object.entries(m.items || {})) if (it.want && !it.tried) keep[did] = { want: true, ...(it.snap ? { snap: it.snap } : {}), at: it.at };
        const { buzz: _old, ...rest } = m;   // drop the old standalone buzz log if present
        await s.setJSON(memberKey(m.name), { ...rest, items: keep, updated: now });
      }
      for (const did of Object.keys(st.tab || {})) await s.delete(`tab/${encodeURIComponent(did)}`);
      await s.setJSON("config/visit", { startedAt: now });
      return json({ ok: true, visit: { id, name: visitRec.name, tried: triedCount, favorites } });
    }

    return json({ error: "Not found" }, 404);
  } catch (err) {
    console.error(err);
    return json({ error: "Server error", detail: String(err?.message || err) }, 500);
  }
};

export const config = { path: "/api/*" };
