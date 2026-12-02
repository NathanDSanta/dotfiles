// Telegram bot for the OpenPres repositories (docs/TELEGRAM.md): the server (OpenPres), the
// Manager (M), the viewer app (V), the Stream Deck plugin (SD) and the Translation app (T).
// Optionally also a Discord bot with an /overview command.
//
//   node scripts/telegram/bot.mjs
//
// Runs on Nathan's own machine as a service, until it's stopped (or for RUN_SECONDS, if set).
// It works in one Telegram group with topics: a topic for each repository and General.
//   - Every new pull request is announced in its repository's topic, with a "Merge" button.
//   - Commands in a repository's topic act on that repository; in General (or Nathan's private
//     chat with the bot) they take M, V, SD or T, and nothing means the server:
//       Merge button / "/merge 33"   merges #33 ("/merge M 4" in General: #4 of the Manager)
//       "/merge"                     asks which one, with a button for each open pull request
//       "/merge all" / "/mergeall"   merges every open one into develop, oldest first (in a
//                                    topic: that repository's; in General: all of them)
//       "/prs"                       lists the open pull requests, each with its button
//       "/release M" / "/release"    a stable release: develop goes into main (Y+1). A bare
//                                    "/release" asks first, with a button
//       "/hotfix 12" / "/hotfix M 12" merges hotfix pull request #12 into main (Z+1); a beta
//                                    with the fix follows by itself (docs/RELEASING.md)
//       "/overview"                  where every repository stands, sent to General
//       "/settopic M"                makes the topic it's sent in the Manager's topic
//       "/help"                      the commands
//   - Only Nathan is obeyed: a message or a tap counts only if Nathan (TELEGRAM_USER_ID) sent it,
//     in the group or in his private chat with the bot. Everything else is ignored (and logged,
//     with the chat's id, which helps setting it up).
//   - Typing "/" shows the commands as a menu (only to Nathan).
//
// Env:
//   TELEGRAM_BOT_TOKEN   the bot's token
//   TELEGRAM_USER_ID     Nathan's Telegram user id (the old TELEGRAM_CHAT_ID: the same number)
//   TELEGRAM_GROUP_ID    the group (with topics). Without it the bot works in the private chat only
//   GH_TOKEN             a token that may merge in all five repositories (see the doc)
//   GITHUB_REPOSITORY    owner/OpenPres (optional)
//   RUN_SECONDS          optional: exit after this long (default: run until stopped)
//   BOT_STATE_FILE       optional: where the topic ids are kept
//                        (default ~/.config/openpres-bot/state.json)
//   DISCORD_BOT_TOKEN, DISCORD_USER_ID, DISCORD_GUILD_ID, DISCORD_CHANNEL_ID (optional): the
//                        Discord bot. Its /overview answers only Nathan (DISCORD_USER_ID), and with
//                        DISCORD_CHANNEL_ID only in that channel. Needs Node 22+.
//
// Only one copy may listen to the Telegram bot at a time. On SIGTERM/SIGINT it confirms what it
// handled and exits, so a restart never runs a command twice.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const env = process.env;
const TG = env.TELEGRAM_BOT_TOKEN;
const USER = env.TELEGRAM_USER_ID || env.TELEGRAM_CHAT_ID;
const GROUP = env.TELEGRAM_GROUP_ID || null;
const GH = env.GH_TOKEN;
const OWNER = (env.GITHUB_REPOSITORY ?? "NathanDSanta/OpenPres").split("/")[0];
const RUN_SECONDS = Number(env.RUN_SECONDS || 0);
const STATE_FILE = env.BOT_STATE_FILE || join(homedir(), ".config", "openpres-bot", "state.json");
const LABEL = "telegram-announced";

// Short name → repository, what it's called in messages, and its topic's name.
const REPOS = [
  { key: "", repo: "OpenPres", product: "OpenPres Server", topic: "Server" },
  { key: "M", repo: "OpenPres-M", product: "OpenPres Manager", topic: "Manager (M)" },
  { key: "V", repo: "OpenPres-V", product: "OpenPres Viewer", topic: "Viewer (V)" },
  { key: "SD", repo: "OpenPres-SD", product: "the Stream Deck plugin", topic: "Stream Deck plugin (SD)" },
  { key: "T", repo: "OpenPres-T", product: "OpenPres Translation", topic: "Translation (T)" },
];
const keyOf = (r) => r.key || "server";

if (!TG || !USER || !GH) {
  console.log("Telegram bot not set up: set TELEGRAM_BOT_TOKEN, TELEGRAM_USER_ID and GH_TOKEN (docs/TELEGRAM.md).");
  process.exit(1);
}

/** "M", "m", "OpenPres-M", "server", "" → the repository's entry (null: unknown). */
function repoOf(word = "") {
  const w = word.trim().toLowerCase().replace(/^openpres-?/, "");
  if (w === "" || w === "server" || w === "s") return REPOS[0];
  return REPOS.find((r) => r.key.toLowerCase() === w) ?? null;
}

// ---- State: which topic belongs to which repository ----

let state = { topics: {} };
try {
  state = { topics: {}, ...JSON.parse(readFileSync(STATE_FILE, "utf8")) };
} catch {}
// Topics made in another group don't count.
if (state.group !== GROUP) state = { group: GROUP, topics: {} };

function saveState() {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    console.log(`Couldn't save ${STATE_FILE}: ${e.message}`);
  }
}

const topicOf = (r) => (GROUP ? state.topics[keyOf(r)] : undefined);
const repoOfTopic = (thread) => REPOS.find((r) => state.topics[keyOf(r)] === thread) ?? null;

// ---- APIs ----

async function tg(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${TG}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  if (!json.ok) console.log(`Telegram ${method}: ${json.description}`);
  return json;
}

async function gh(r, path, { method = "GET", body } = {}) {
  const res = await fetch(`https://api.github.com/repos/${OWNER}/${r.repo}${path}`, {
    method,
    headers: { Authorization: `Bearer ${GH}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "openpres-telegram-bot" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = res.status === 204 ? {} : await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, json };
}

// Where messages go by default: the group's General topic, or the private chat without a group.
const HOME = GROUP ?? USER;

/** Sends a message. `thread`: a topic (none = General). Falls back to General if the topic is gone. */
async function say(text, { chat = HOME, thread, replyTo, markup } = {}) {
  const body = { chat_id: chat, text, parse_mode: "HTML", link_preview_options: { is_disabled: true } };
  if (thread) body.message_thread_id = thread;
  if (replyTo) body.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
  if (markup) body.reply_markup = markup;
  let res = await tg("sendMessage", body);
  if (!res.ok && thread && /thread|topic/i.test(res.description ?? "")) {
    delete body.message_thread_id;
    delete body.reply_parameters;
    res = await tg("sendMessage", body);
  }
  return res;
}

// ---- Pull requests ----

// The branches pull requests go into: develop, main (stable releases and hotfixes) and gh-pages
// (the website). Any other base is another pull request's branch: a stacked one.
const MERGE_INTO = /^(main|develop|gh-pages|[a-z0-9-]+\/develop)$/;

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
/** "#33" for the server, "M#4" for the others. */
const label = (r, n) => `${r.key}#${n}`;
const button = (r, n) => ({ inline_keyboard: [[{ text: `✅ Merge ${label(r, n)}`, callback_data: r.key ? `merge:${r.repo}:${n}` : `merge:${n}` }]] });

function describe(r, pr) {
  const where = pr.base.ref === "main" && pr.head.ref === "develop" ? "develop → main (merging it publishes a stable release)" : `${pr.head.ref} → ${pr.base.ref}`;
  return `<b>${label(r, pr.number)}</b> ${esc(pr.title)}\n${esc(where)}${r.key ? ` (${r.repo})` : ""}${pr.draft ? " · draft" : ""}\n${pr.html_url}`;
}

async function openPulls(r) {
  const { ok, json } = await gh(r, "/pulls?state=open&per_page=100");
  return ok && Array.isArray(json) ? json : [];
}

// New pull requests → one message each in their repository's topic, with the button. The label
// marks them as announced.
async function announce() {
  for (const r of REPOS) {
    for (const pr of await openPulls(r)) {
      if (pr.draft || pr.labels.some((l) => l.name === LABEL)) continue;
      const sent = await say(`🆕 New pull request\n${describe(r, pr)}`, { thread: topicOf(r), markup: button(r, pr.number) });
      if (!sent.ok) continue;
      const res = await gh(r, `/issues/${pr.number}/labels`, { method: "POST", body: { labels: [LABEL] } });
      if (!res.ok) console.log(`Couldn't label ${r.repo}#${pr.number}: ${res.json.message}`);
    }
  }
}

async function merge(r, n, { title } = {}) {
  const { ok, json: pr } = await gh(r, `/pulls/${n}`);
  const name = label(r, n);
  if (!ok) return `❌ ${name}: no such pull request${r.key ? ` in ${r.repo}` : ""}.`;
  if (pr.merged) return `ℹ️ ${name} was already merged.`;
  if (pr.state !== "open") return `ℹ️ ${name} is closed.`;
  if (pr.draft) return `❌ ${name} is a draft. Mark it ready for review first.`;
  if (!MERGE_INTO.test(pr.base.ref))
    return `❌ ${name} is stacked on <code>${esc(pr.base.ref)}</code>. Merge that pull request first; GitHub then moves ${name} onto the branch it went into.`;
  const res = await gh(r, `/pulls/${n}/merge`, { method: "PUT", body: { merge_method: "merge", sha: pr.head.sha, ...(title ? { commit_title: title } : {}) } });
  if (res.ok) return `✅ Merged ${name} into ${esc(pr.base.ref)}: ${esc(pr.title)}${pr.base.ref === "main" ? `\n🚀 ${esc(r.product)}'s release is being built now.` : ""}`;
  let why = res.json.message ?? `HTTP ${res.status}`;
  if (res.status === 405 && pr.mergeable === false) why = "it has conflicts with its base branch";
  else if (res.status === 409) why = "it changed while merging; try again";
  else if (/status check|expected/i.test(why)) why = `the required checks haven't passed yet (${why})`;
  return `❌ Couldn't merge ${name}: ${esc(why)}.\n${pr.html_url}`;
}

// "/merge all": every open pull request into develop (or gh-pages), oldest first. Not the ones
// into main: those are releases and hotfixes (/release, /hotfix). Only a fresh message counts:
// one the bot gets to later must not merge what was opened in the meantime. The same goes for
// buttons that publish a release.
const FRESH_SECONDS = 10 * 60;

async function mergeAll(sentAt, repos) {
  const age = Date.now() / 1000 - sentAt;
  if (age > FRESH_SECONDS) return `ℹ️ That /merge all is from ${Math.round(age / 60)} minutes ago, so I left it. Send it again to merge what's open now.`;
  const lines = [];
  const left = [];
  for (const r of repos) {
    const open = (await openPulls(r)).filter((pr) => !pr.draft).sort((a, b) => a.number - b.number);
    for (const pr of open) {
      if (pr.base.ref === "main") left.push(label(r, pr.number));
      else lines.push(await merge(r, pr.number));
    }
  }
  if (left.length) lines.push(`Left alone (into main: use /release or /hotfix): ${left.join(", ")}.`);
  if (!lines.length) return `ℹ️ No open pull requests${repos.length === 1 ? ` in ${esc(repos[0].product)}` : ""}.`;
  const text = lines.join("\n");
  return text.length > 4000 ? `${text.slice(0, 3990)}…` : text;
}

async function listPulls(repos, ctx) {
  let any = false;
  for (const r of repos) {
    for (const pr of await openPulls(r)) {
      any = true;
      await say(describe(r, pr), { chat: ctx.chat, thread: ctx.thread, markup: button(r, pr.number) });
    }
  }
  if (!any) await say(`No open pull requests${repos.length === 1 ? ` in ${esc(repos[0].product)}` : ""}.`, { chat: ctx.chat, thread: ctx.thread });
}

// ---- Releases ----

/** The newest stable version (vX.Y.Z tags), or the stable the newest beta builds on. */
async function newestStable(r) {
  const { json } = await gh(r, "/tags?per_page=100");
  const versions = (Array.isArray(json) ? json : [])
    .map((t) => /^v(\d+)\.(\d+)\.(\d+)(?:\.\d+-beta)?$/.exec(t.name))
    .filter(Boolean)
    .map((m) => m.slice(1, 4).map(Number));
  versions.sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  return versions[0] ?? null;
}

// "/release": develop goes into main through a pull request opened and merged right away;
// release.yaml then builds and publishes X.Y+1.0 from main.
async function release(r) {
  const cmp = await gh(r, "/compare/main...develop");
  if (!cmp.ok) return `❌ ${esc(r.product)}: couldn't compare develop with main (${esc(cmp.json.message ?? cmp.status)}).`;
  if (!cmp.json.ahead_by) return `ℹ️ ${esc(r.product)}: develop has nothing that main doesn't, so there's nothing to release.`;
  // develop's checks have to be green.
  const sha = cmp.json.commits?.at(-1)?.sha;
  const runs = sha ? await gh(r, `/actions/runs?head_sha=${sha}&per_page=50`) : { json: {} };
  const checks = (runs.json.workflow_runs ?? []).filter((w) => w.name === "Checks");
  if (checks.some((w) => w.status !== "completed")) return `⏳ ${esc(r.product)}: develop's checks are still running. Send /release${r.key ? ` ${r.key}` : ""} again when they're done.`;
  const failed = checks.filter((w) => w.conclusion !== "success");
  if (failed.length) return `❌ ${esc(r.product)}: develop's checks failed, so it isn't released.\n${failed[0].html_url}`;
  const stable = await newestStable(r);
  const next = stable ? `${stable[0]}.${stable[1] + 1}.0` : null;
  const title = next ? `Release v${next}` : "Release";
  let pr = (await gh(r, "/pulls?state=open&base=main&head=" + encodeURIComponent(`${OWNER}:develop`))).json?.[0];
  if (!pr) {
    const opened = await gh(r, "/pulls", { method: "POST", body: { title, head: "develop", base: "main", body: "Asked for on Telegram with /release. Merging it publishes the stable release (docs/RELEASING.md)." } });
    if (!opened.ok) return `❌ ${esc(r.product)}: couldn't open the release pull request (${esc(opened.json.message ?? opened.status)}).`;
    pr = opened.json;
  }
  const merged = await merge(r, pr.number, { title });
  if (!merged.startsWith("✅")) return merged;
  return `🚀 ${esc(r.product)}${next ? ` ${next}` : ""}: develop went into main (${label(r, pr.number)}). The release is being built and is out in about 15 minutes.\nhttps://github.com/${OWNER}/${r.repo}/actions/workflows/release.yaml`;
}

// "/hotfix N": hotfix pull request N goes into main; release.yaml publishes X.Y.Z+1, brings it
// into develop and publishes a beta with it.
async function hotfix(r, n) {
  const { ok, json: pr } = await gh(r, `/pulls/${n}`);
  if (!ok) return `❌ ${label(r, n)}: no such pull request${r.key ? ` in ${r.repo}` : ""}.`;
  if (pr.state === "open" && (pr.base.ref !== "main" || !pr.head.ref.startsWith("hotfix/")))
    return `❌ ${label(r, n)} isn't a hotfix: a hotfix is a <code>hotfix/…</code> branch into main (this one is ${esc(pr.head.ref)} → ${esc(pr.base.ref)}).`;
  const merged = await merge(r, n);
  if (!merged.startsWith("✅")) return merged;
  return `🩹 ${esc(r.product)}: hotfix ${label(r, n)} is in main. The fixed release is being built, then the fix goes into develop and a beta with it follows.`;
}

// Picking /release from the menu sends it at once, so a bare /release asks first.
const releaseButtons = (repos) => ({
  inline_keyboard: [repos.map((r) => ({ text: repos.length === 1 ? `🚀 Release ${r.product}` : r.key || "Server", callback_data: `release:${keyOf(r)}` }))],
});

// ---- Overview (Telegram and Discord) ----

/** Where one repository stands: releases, what develop has that isn't released, its checks,
 *  open pull requests and what was merged in the last 7 days. */
async function repoOverview(r) {
  const [rel, cmp, runs, open, closed] = await Promise.all([
    gh(r, "/releases?per_page=30"),
    gh(r, "/compare/main...develop"),
    gh(r, "/actions/runs?branch=develop&per_page=30"),
    openPulls(r),
    gh(r, "/pulls?state=closed&sort=updated&direction=desc&per_page=50"),
  ]);
  if (rel.status === 404 && cmp.status === 404) return { r, missing: true };
  const releases = Array.isArray(rel.json) ? rel.json.filter((x) => !x.draft) : [];
  const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
  return {
    r,
    stable: releases.find((x) => !x.prerelease) ?? null,
    beta: releases.find((x) => x.prerelease) ?? null,
    ahead: cmp.ok ? cmp.json.ahead_by : null,
    checks: (runs.json.workflow_runs ?? []).find((w) => w.name === "Checks") ?? null,
    open: open.sort((a, b) => a.number - b.number),
    merged: (Array.isArray(closed.json) ? closed.json : []).filter((p) => p.merged_at && Date.parse(p.merged_at) > weekAgo).length,
  };
}

const overview = () => Promise.all(REPOS.map(repoOverview));
const day = (iso) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Europe/Madrid" });
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The lines for one repository. `f` formats: bold, link and escaping differ per app. */
function overviewLines(o, f) {
  if (o.missing) return [f.esc("Not reachable (does the token include this repository?)")];
  const lines = [];
  let rel = o.stable ? `Stable ${f.link(o.stable.tag_name, o.stable.html_url)} (${day(o.stable.published_at)})` : "No stable release yet";
  if (o.beta && (!o.stable || Date.parse(o.beta.published_at) > Date.parse(o.stable.published_at))) rel += ` · beta ${f.link(o.beta.tag_name, o.beta.html_url)} (${day(o.beta.published_at)})`;
  lines.push(rel);
  const c = o.checks;
  const checks = !c ? "" : c.status !== "completed" ? " · checks ⏳ running" : c.conclusion === "success" ? " · checks ✅" : ` · checks ❌ ${f.link("failed", c.html_url)}`;
  const ahead = o.ahead == null ? "develop: ?" : o.ahead ? `develop: ${o.ahead} commit${o.ahead === 1 ? "" : "s"} not released yet` : "develop: nothing new since the last release";
  lines.push(ahead + checks);
  if (!o.open.length) lines.push("Open pull requests: none");
  else {
    lines.push(`Open pull requests (${o.open.length}):`);
    for (const pr of o.open.slice(0, 5)) lines.push(`• ${f.link(label(o.r, pr.number), pr.html_url)} ${f.esc(cut(pr.title, 70))}${pr.draft ? " (draft)" : ""}`);
    if (o.open.length > 5) lines.push(`• …and ${o.open.length - 5} more`);
  }
  lines.push(`Merged in the last 7 days: ${o.merged}`);
  return lines;
}

function overviewTelegram(data) {
  const f = { esc, link: (t, u) => `<a href="${esc(u)}">${esc(t)}</a>` };
  const parts = [`📊 <b>OpenPres overview</b> · ${day(new Date().toISOString())}`];
  for (const o of data) parts.push(`<b>${esc(o.r.topic)}</b> · <a href="https://github.com/${OWNER}/${o.r.repo}">${o.r.repo}</a>\n${overviewLines(o, f).join("\n")}`);
  let text = parts.join("\n\n");
  if (text.length > 4096) text = `${text.slice(0, 4090)}…`;
  return text;
}

// Discord: one card (embed) per repository, coloured by how it's doing, with Discord's own
// timestamps (shown in the reader's time zone, e.g. "2 hours ago").
const DISCORD_ICON = { server: "🖥️", M: "🎛️", V: "📺", SD: "🎚️", T: "🌐" };
const COLOR = { ok: 0x3ba55d, running: 0xfaa61a, failed: 0xed4245, missing: 0x747f8d, brand: 0x8f7cff };
const dEsc = (s) => String(s).replace(/([*_~`|\[\]\\<>])/g, "\\$1");
const dLink = (t, u) => `[${String(t).replace(/[\[\]]/g, "")}](${u})`;
const ago = (iso) => `<t:${Math.floor(Date.parse(iso) / 1000)}:R>`;

function repoEmbed(o, { prs = 5 } = {}) {
  const r = o.r;
  const embed = { title: `${DISCORD_ICON[keyOf(r)]}  ${r.topic}`, url: `https://github.com/${OWNER}/${r.repo}` };
  if (o.missing) return { ...embed, color: COLOR.missing, description: "Not reachable: does the bot's GitHub token include this repository?" };
  const c = o.checks;
  const state = !c ? "ok" : c.status !== "completed" ? "running" : c.conclusion === "success" ? "ok" : "failed";
  const checks = !c ? "—" : state === "running" ? `⏳ ${dLink("running", c.html_url)}` : state === "ok" ? `✅ ${dLink("passing", c.html_url)}` : `❌ ${dLink("failed", c.html_url)}`;
  const newerBeta = o.beta && (!o.stable || Date.parse(o.beta.published_at) > Date.parse(o.stable.published_at));
  const fields = [
    { name: "Stable", value: o.stable ? `${dLink(o.stable.tag_name, o.stable.html_url)}\n${ago(o.stable.published_at)}` : "none yet", inline: true },
    { name: "Beta", value: newerBeta ? `${dLink(o.beta.tag_name, o.beta.html_url)}\n${ago(o.beta.published_at)}` : "—", inline: true },
    { name: "develop", value: `${o.ahead == null ? "?" : o.ahead ? `**${o.ahead}** commit${o.ahead === 1 ? "" : "s"} to release` : "all released"}\nchecks ${checks}`, inline: true },
  ];
  const list = o.open.slice(0, prs).map((pr) => `${dLink(label(r, pr.number), pr.html_url)} ${dEsc(cut(pr.title, 80))}${pr.draft ? " *(draft)*" : ""}`);
  if (o.open.length > prs) list.push(`…and ${o.open.length - prs} more`);
  fields.push({ name: `Open pull requests · ${o.open.length}`, value: cut(list.join("\n") || "None 🎉", 1024) });
  return { ...embed, color: COLOR[state], fields, footer: { text: `${o.merged} merged in the last 7 days` } };
}

/** The whole message: a summary card, a card per repository, and the buttons. */
function overviewDiscord(data, { single = false } = {}) {
  const open = data.reduce((n, o) => n + (o.open?.length ?? 0), 0);
  const merged = data.reduce((n, o) => n + (o.merged ?? 0), 0);
  const failing = data.filter((o) => o.checks?.status === "completed" && o.checks.conclusion !== "success").length;
  const head = {
    color: COLOR.brand,
    author: { name: "OpenPres", url: `https://github.com/${OWNER}/OpenPres`, icon_url: `https://github.com/${OWNER}.png` },
    title: single ? `📊 ${data[0].r.product}` : "📊 Project overview",
    description: `**${open}** open pull request${open === 1 ? "" : "s"} · **${merged}** merged this week${failing ? ` · ❌ **${failing}** failing` : " · ✅ all checks passing"}`,
    timestamp: new Date().toISOString(),
    footer: { text: "Refresh for the latest" },
  };
  const embeds = single ? [{ ...repoEmbed(data[0], { prs: 15 }), author: head.author, timestamp: head.timestamp }] : [head, ...data.map((o) => repoEmbed(o))];
  const refresh = single ? `overview:${keyOf(data[0].r)}` : "overview";
  const components = [
    { type: 1, components: [{ type: 2, style: 2, label: "Refresh", emoji: { name: "🔄" }, custom_id: refresh }] },
    { type: 1, components: data.map((o) => ({ type: 2, style: 5, label: o.r.key || "Server", emoji: { name: DISCORD_ICON[keyOf(o.r)] }, url: `https://github.com/${OWNER}/${o.r.repo}` })) },
  ];
  return { embeds, components };
}

async function sendOverview(ctx) {
  const sent = await say(overviewTelegram(await overview()));
  const inHome = String(ctx.chat) === String(HOME) && !ctx.thread;
  if (!inHome) await reply(ctx, sent.ok ? `📊 Sent the overview to ${GROUP ? "General" : "this chat"}.` : "❌ Couldn't send the overview.");
}

// ---- Topics ----

/** Makes a topic for every repository that has none yet (the bot has to be an admin of the
 *  group allowed to manage topics). */
async function setUpTopics() {
  if (!GROUP) return;
  const failed = [];
  for (const r of REPOS) {
    if (state.topics[keyOf(r)]) continue;
    const res = await tg("createForumTopic", { chat_id: GROUP, name: r.topic });
    if (res.ok) {
      state.topics[keyOf(r)] = res.result.message_thread_id;
      saveState();
    } else failed.push(r);
  }
  if (failed.length)
    await say(
      `⚠️ I couldn't make the topics for ${failed.map((r) => esc(r.topic)).join(", ")}. Make me an admin who can manage topics and restart me, or make each topic yourself and send <code>/settopic M</code> in it (M, V, SD, T, or server).`,
    );
}

// ---- Telegram: who may use it, and the commands ----

const COMMANDS = [
  { command: "prs", description: "Open pull requests (in a topic: that repository's)" },
  { command: "merge", description: "Merge one: /merge 33 (in General: /merge M 4), or pick" },
  { command: "mergeall", description: "Merge every open pull request into develop" },
  { command: "release", description: "Stable release (develop into main): asks first" },
  { command: "hotfix", description: "Merge a hotfix into main: /hotfix 12" },
  { command: "overview", description: "Where every repository stands, sent to General" },
  { command: "settopic", description: "Make this topic a repository's: /settopic M" },
  { command: "help", description: "What the bot can do" },
];

const HELP = [
  "Commands (type / to see them). In a repository's topic they act on that repository; in General add M, V, SD or T (nothing = the server):",
  "/prs: the open pull requests, each with a Merge button",
  "/merge 33 (/merge M 4 in General): merge a pull request. /merge on its own: pick from the list",
  "/mergeall (or merge all): merge every open pull request into develop, oldest first. In a topic only that repository's; in General all of them. Not the ones into main",
  "/release: a stable release (develop into main, X.Y+1.0), after a button. /release M releases the Manager at once",
  "/hotfix 12 (/hotfix M 12 in General): merge hotfix pull request #12 into main (X.Y.Z+1); a beta with the fix follows",
  "/overview: where every repository stands, sent to General",
  "/settopic M: make the topic you send it in the Manager's (M, V, SD, T or server)",
].join("\n");

let me = ""; // the bot's username, to tell its commands from other bots' in the group

async function registerCommands() {
  const scopes = [{ type: "chat", chat_id: USER }];
  if (GROUP) scopes.push({ type: "chat_member", chat_id: GROUP, user_id: Number(USER) });
  for (const scope of scopes) await tg("setMyCommands", { commands: COMMANDS, scope });
}

/** Only Nathan, and only in the group or his private chat with the bot. */
const allowed = (chat, from) => String(from?.id) === String(USER) && (String(chat.id) === String(USER) || (GROUP && String(chat.id) === String(GROUP)));

/** Where a message is: its chat, its topic (if it's in one) and that topic's repository. */
function contextOf(message) {
  const thread = message.is_topic_message ? message.message_thread_id : undefined;
  const repo = thread && GROUP && String(message.chat.id) === String(GROUP) ? repoOfTopic(thread) : null;
  return { chat: message.chat.id, thread, repo, replyTo: message.message_id };
}

const reply = (ctx, text, extra = {}) => say(text, { chat: ctx.chat, thread: ctx.thread, replyTo: ctx.replyTo, ...extra });

async function onButton(q, ctx) {
  const rel = /^release:([\w-]+)$/.exec(q.data ?? "");
  if (rel) {
    const r = repoOf(rel[1]);
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: r ? `Releasing ${r.product}…` : "" });
    await tg("editMessageReplyMarkup", { chat_id: ctx.chat, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } });
    if (!r) return;
    // Buttons stay in the chat: only a fresh one may publish a release.
    const age = Date.now() / 1000 - q.message.date;
    if (age > FRESH_SECONDS) await reply(ctx, `ℹ️ That button is from ${Math.round(age / 60)} minutes ago, so I didn't release anything. Send /release again.`);
    else await reply(ctx, await release(r));
    return;
  }
  const m = /^merge:(?:([\w-]+):)?(\d+)$/.exec(q.data ?? "");
  const r = m ? repoOf(m[1] ?? "") : null;
  await tg("answerCallbackQuery", { callback_query_id: q.id, text: r ? `Merging ${label(r, m[2])}…` : "" });
  if (!r) return;
  const result = await merge(r, Number(m[2]));
  if (result.startsWith("✅") || result.startsWith("ℹ️")) await tg("editMessageReplyMarkup", { chat_id: ctx.chat, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } });
  await reply(ctx, result);
}

async function onCommand(msg, ctx) {
  const text = (msg.text ?? "").trim();
  if (/^merge\s*all$/i.test(text)) return reply(ctx, await mergeAll(msg.date, ctx.repo ? [ctx.repo] : REPOS));
  const c = /^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/.exec(text);
  if (!c) return; // ordinary chat, not for the bot
  if (c[2] && me && c[2].toLowerCase() !== me.toLowerCase()) return; // another bot's command
  const cmd = c[1].toLowerCase();
  const args = (c[3] ?? "").trim();
  const scope = ctx.repo ? [ctx.repo] : REPOS;
  // A repository named in the command wins; otherwise the topic's, otherwise the server.
  const resolve = (word) => (word ? repoOf(word) : (ctx.repo ?? REPOS[0]));
  const unknownRepo = (word) => reply(ctx, `❌ I don't know "${esc(word)}": use M, V, SD or T (or server).`);
  let m;

  if (cmd === "mergeall" || (cmd === "merge" && /^all$/i.test(args))) return reply(ctx, await mergeAll(msg.date, scope));
  if (cmd === "merge") {
    if (!args) {
      await reply(ctx, `Which one? Tap its button, or send /merge 33${ctx.repo ? "" : " (/merge M 4 for the Manager's #4)"}.`);
      return listPulls(scope, ctx);
    }
    if ((m = /^(?:([\w-]+)\s+)?#?(\d+)$/.exec(args))) {
      const r = resolve(m[1]);
      return r ? reply(ctx, await merge(r, Number(m[2]))) : unknownRepo(m[1]);
    }
    return reply(ctx, "Use /merge 33, /merge M 4 or /merge all.");
  }
  if (cmd === "prs") return listPulls(scope, ctx);
  if (cmd === "release") {
    if (!args) return reply(ctx, ctx.repo ? `Release ${esc(ctx.repo.product)} now? (develop goes into main, X.Y+1.0)` : "Release which one? (develop goes into main, X.Y+1.0)", { markup: releaseButtons(scope) });
    const r = repoOf(args);
    return r ? reply(ctx, await release(r)) : unknownRepo(args);
  }
  if (cmd === "hotfix") {
    if ((m = /^(?:([\w-]+)\s+)?#?(\d+)$/.exec(args))) {
      const r = resolve(m[1]);
      return r ? reply(ctx, await hotfix(r, Number(m[2]))) : unknownRepo(m[1]);
    }
    return reply(ctx, `Which pull request? /hotfix 12${ctx.repo ? "" : ", or /hotfix M 12 for the Manager's #12"}.`);
  }
  if (cmd === "overview") return sendOverview(ctx);
  if (cmd === "settopic") {
    if (!GROUP || String(ctx.chat) !== String(GROUP) || !ctx.thread) return reply(ctx, "Send /settopic M inside the topic that should be the Manager's (M, V, SD, T or server).");
    const r = args ? repoOf(args) : null;
    if (!r) return args ? unknownRepo(args) : reply(ctx, "Which repository? /settopic M (M, V, SD, T or server).");
    for (const k of Object.keys(state.topics)) if (state.topics[k] === ctx.thread) delete state.topics[k];
    state.topics[keyOf(r)] = ctx.thread;
    saveState();
    return reply(ctx, `✅ This is now ${esc(r.product)}'s topic: its pull requests are announced here, and commands here act on it.`);
  }
  if (cmd === "start" || cmd === "help") return reply(ctx, HELP);
  return reply(ctx, `I don't know that command.\n\n${HELP}`);
}

async function handle(update) {
  const q = update.callback_query;
  const msg = update.message;
  const message = q?.message ?? msg;
  if (!message?.chat) return;
  const from = q?.from ?? msg?.from;
  if (!allowed(message.chat, from)) {
    if (q) await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Only Nathan can use these buttons." });
    else if (msg?.text) console.log(`Ignored a message in chat ${message.chat.id} (${message.chat.title ?? message.chat.type}) from user ${from?.id}.`);
    return;
  }
  const ctx = contextOf(message);
  if (q) return onButton(q, ctx);
  return onCommand(msg, ctx);
}

// ---- Discord: /overview ----

// The permissions the bot asks for when invited: View Channels, Send Messages, Embed Links,
// Read Message History and Use Application Commands.
const DISCORD_PERMISSIONS = 1024 + 2048 + 16384 + 65536 + 2147483648;

async function startDiscord() {
  const TOKEN = env.DISCORD_BOT_TOKEN;
  if (!TOKEN) return;
  const DUSER = env.DISCORD_USER_ID;
  const CHANNEL = env.DISCORD_CHANNEL_ID;
  if (!DUSER) return console.log("Discord: set DISCORD_USER_ID too (only that user may use it).");
  if (typeof WebSocket === "undefined") return console.log("Discord: needs Node 22 or newer.");
  const api = async (path, { method = "GET", body } = {}) => {
    const res = await fetch(`https://discord.com/api/v10${path}`, {
      method,
      headers: { Authorization: `Bot ${TOKEN}`, "Content-Type": "application/json", "User-Agent": "DiscordBot (https://github.com/NathanDSanta/OpenPres, 1)" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = res.status === 204 ? {} : await res.json().catch(() => ({}));
    if (!res.ok) console.log(`Discord ${method} ${path}: ${res.status} ${json.message ?? ""}`);
    return { ok: res.ok, status: res.status, json };
  };
  const app = await api("/oauth2/applications/@me");
  if (!app.ok) return;
  const appId = app.json.id;
  console.log(`Discord: invite link https://discord.com/oauth2/authorize?client_id=${appId}&scope=bot+applications.commands&permissions=${DISCORD_PERMISSIONS}`);

  // /overview, with an optional repository. In the server (DISCORD_GUILD_ID, shows at once) or
  // everywhere, including a direct message with the bot.
  const commands = [
    {
      name: "overview",
      description: "Where the OpenPres repositories stand",
      type: 1,
      contexts: [0, 1, 2],
      integration_types: [0],
      options: [{ type: 3, name: "repo", description: "Only this one, with all its pull requests", required: false, choices: REPOS.map((r) => ({ name: r.topic, value: keyOf(r) })) }],
    },
  ];
  await api(env.DISCORD_GUILD_ID ? `/applications/${appId}/guilds/${env.DISCORD_GUILD_ID}/commands` : `/applications/${appId}/commands`, { method: "PUT", body: commands });

  const answer = (i, type, data) => api(`/interactions/${i.id}/${i.token}/callback`, { method: "POST", body: { type, ...(data ? { data } : {}) } });
  // Answers only the one who asked sees (flags 64).
  const privately = (i, content) => answer(i, 4, { content, flags: 64 });

  async function build(key) {
    const r = key ? repoOf(key) : null;
    return r ? overviewDiscord([await repoOverview(r)], { single: true }) : overviewDiscord(await overview());
  }

  async function onInteraction(i) {
    // 2: the slash command. 3: a button on one of its messages (Refresh).
    const command = i.type === 2 && i.data?.name === "overview";
    const button = i.type === 3 && /^overview(?::[\w-]+)?$/.test(i.data?.custom_id ?? "");
    if (!command && !button) return;
    const user = i.member?.user ?? i.user;
    if (String(user?.id) !== String(DUSER)) return privately(i, "🔒 Only Nathan can use this bot.");
    if (CHANNEL && String(i.channel_id ?? i.channel?.id) !== String(CHANNEL)) return privately(i, `Use /overview in <#${CHANNEL}>.`);
    const key = command ? i.data.options?.find((o) => o.name === "repo")?.value : i.data.custom_id.split(":")[1];
    // Answer within 3 seconds ("thinking…", or "updating" for a button), then fill it in.
    await answer(i, command ? 5 : 6);
    await api(`/webhooks/${appId}/${i.token}/messages/@original`, { method: "PATCH", body: await build(key) });
  }

  // The gateway: Discord sends the commands and button taps over it, and it's what shows the bot
  // as online. No intents are needed for them.
  const connect = () => {
    let seq = null;
    let beat;
    const ws = new WebSocket("wss://gateway.discord.gg/?v=10&encoding=json");
    const send = (p) => ws.readyState === 1 && ws.send(JSON.stringify(p));
    ws.onmessage = (ev) => {
      const p = JSON.parse(ev.data);
      if (p.s != null) seq = p.s;
      if (p.op === 10) {
        beat = setInterval(() => send({ op: 1, d: seq }), p.d.heartbeat_interval);
        send({
          op: 2,
          d: {
            token: TOKEN,
            intents: 0,
            properties: { os: "linux", browser: "openpres-bot", device: "openpres-bot" },
            presence: { status: "online", since: null, afk: false, activities: [{ name: "OpenPres · /overview", type: 3 }] }, // "Watching …"
          },
        });
      } else if (p.op === 1) send({ op: 1, d: seq });
      else if (p.op === 7 || p.op === 9) ws.close();
      else if (p.op === 0 && p.t === "READY") console.log(`Discord: connected as ${p.d.user?.username}.`);
      else if (p.op === 0 && p.t === "INTERACTION_CREATE") onInteraction(p.d).catch((e) => console.log(`Discord: ${e.message}`));
    };
    ws.onclose = (ev) => {
      clearInterval(beat);
      // 4004: wrong token. 4010–4014: a setting that won't change by retrying.
      if (ev.code === 4004 || (ev.code >= 4010 && ev.code <= 4014)) return console.log(`Discord: closed (${ev.code} ${ev.reason}); not retrying.`);
      setTimeout(connect, 5000);
    };
    ws.onerror = () => {};
  };
  connect();
}

// ---- Main loop ----

const end = RUN_SECONDS > 0 ? Date.now() + RUN_SECONDS * 1000 : Infinity;
let offset;

// Stopped by the service or Ctrl+C: confirm the handled updates first, so the next start
// doesn't run them again.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    if (offset) await tg("getUpdates", { offset, timeout: 0, limit: 1 }).catch(() => {});
    process.exit(0);
  });
}

me = (await tg("getMe", {})).result?.username ?? "";
// Make the label once in each repository (it's fine if it already exists), the topics and the
// "/" menu.
for (const r of REPOS) await gh(r, "/labels", { method: "POST", body: { name: LABEL, color: "2aabee", description: "Sent to Telegram by the bot" } });
await setUpTopics();
await registerCommands();
startDiscord().catch((e) => console.log(`Discord: ${e.message}`));

let nextAnnounce = 0;
while (Date.now() < end) {
  if (Date.now() >= nextAnnounce) {
    await announce().catch((e) => console.log(`Announcing: ${e.message}`));
    nextAnnounce = Date.now() + 60_000;
  }
  const wait = Math.max(1, Math.min(50, Math.floor((end - Date.now()) / 1000) - 5));
  const res = await tg("getUpdates", { offset, timeout: wait, allowed_updates: ["message", "callback_query"] }).catch((e) => ({ ok: false, description: e.message }));
  for (const update of res.result ?? []) {
    offset = update.update_id + 1; // Telegram forgets updates below the next offset
    try {
      await handle(update);
    } catch (e) {
      console.log(`Update ${update.update_id}: ${e.message}`);
    }
  }
  if (!res.ok) await new Promise((r) => setTimeout(r, 5000));
}
// Confirm the last updates, so the next run doesn't see them again.
if (offset) await tg("getUpdates", { offset, timeout: 0, limit: 1 });
process.exit(0);
