// deno run --env-file=.env --allow-env=SHELOB_ACCOUNT_ID,SHELOB_ACCESS_KEY_ID,SHELOB_SECRET_ACCESS_KEY,SHELOB_BUCKET --allow-net --allow-read=blogs.json,.env --allow-write=blogs.json refresh.ts
//   (no args)     refresh every blog in blogs.json in place, feed stats from shelob's feed_item
//   (URL mode needs no keys: deno run --allow-net refresh.ts <url>...)
//   --fmt         reserialize blogs.json, no network
//   <url>...      print fresh entries for new blogs to stdout

import { AwsClient } from "aws4fetch";
// Strict: a bare "&copy" in a URL's query string stays as it is.
import { decodeHTMLStrict as decodeEntities } from "entities";
import { Parser } from "htmlparser2";
import { parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";

const CONCURRENCY = 8;
const TIMEOUT = 10_000;
const MAX_HTML = 512 * 1024;
const MAX_BODY = 16 * 1024 * 1024;
const STORE_TIMEOUT = 60_000;
const STORE_DEADLINE = 600_000;
const MAX_PARTS = 1000; // shelob's appending fold alarms at 1,000 parts
const MAX_AGE = 48 * 3_600_000; // a stalled shelob build must not read as inactive blogs
const UA = "blogs.hn-bot/1 (+https://blogs.hn)";

export type Hn = {
  created_at: string;
  title: string;
  url: string;
  points: number;
  comments: number;
  id: string;
};

const FILLABLE = [
  "title",
  "desc",
  "keywords",
  "about",
  "now",
  "feed",
  "github",
  "bluesky",
  "x",
  "mastodon",
] as const;

// Derived from the feed, not scraped: active_at is the newest post date,
// posts is how many dated entries the feed carries, and cadence is the median
// gap between consecutive posts in days. Median rather than mean so one
// six-year hiatus does not describe a weekly blog as dormant.
export type Blog =
  & {
    url: string;
    hn?: Hn[];
    active_at?: string;
    posts?: number;
    cadence?: number;
    tags?: string[];
    city?: string;
  }
  & {
    [K in (typeof FILLABLE)[number]]?: string;
  };

// Bot-blocks, plus unedited theme/host boilerplate that describes the
// generator instead of the blog.
const JUNK =
  /^(just a moment|attention required|access denied|checking your browser|please wait|verifying you are human|prove you.re a human|403 forbidden|404|example domain|a blog powered by hashnode|examplesite description|description will go into a meta tag|a minimal, responsive and feature-rich jekyll theme|minimal hugo blog theme|jekyll twitter bootstrap is a jekyll theme|front page content this website is powered by gitlab pages|what.s a website description like you doing|some homepage text|making sure you.re not a bot|verifying([^\p{L}\p{N}]*$| your)|redirecting([^\p{L}\p{N}]*$| to | you )|loading( posts)?[^\p{L}\p{N}]*$|just another wordpress|thoughts, stories and ideas[^\p{L}\p{N}]*$|pika is a pretty good blogging platform|.{1,80} is a blog on the pika blogging platform|follow @\S+ on micro\.blog|visit the post for more|your_site_description|description( of page)?$|desc$|none$|undefined$|lorem ipsum|notion blog$|forked from gatsby|a simple, retro theme for hugo|a clean, minimal blog powered by hugo|(please )?ignore all previous instructions)/iu;

// Page names and theme defaults that say nothing about whose blog it is. The site shows the address instead.
const PLACEHOLDER_TITLE =
  /^(home ?page|home|blog|my ?blog|my blog_title_here|my test page|index|posts|all posts|articles|about( me)?|notes|welcome|portfolio|writing|start here|feed|redirect|medium|bluesky|pckt|download-circle)[^\p{L}\p{N}]*$/iu;

// Some themes (Bear Blog above all) leave their own machinery in the
// description meta tag instead of rendering it: an HTML comment whose "<"
// already got stripped by a prior pass, unrendered {{ liquid }} syntax, a
// tracking snippet, or a tag that lost its "<" and reads as bare
// name="value" text. Everything from the first such marker onward is
// generator noise, not the author's words, so it is cut rather than kept.
const LEAK =
  /<!--|!--|\{\{|\{%|window\.\w+\s*=|document\.\w+\(|\bgtag\(|(?:\b(?:div|span|p|a|img|iframe|script|style|button|input|form)\s+)?(?:style|href|src|class|width|height|alt|id)\s*=\s*"/i;

// A stylesheet scraped as text.
const CSS = /@keyframes\b|\{\s*[\w-]+\s*:[^{}]*;/i;

export const clean = (s?: string): string | undefined => {
  if (!s) return undefined;
  let t = decodeEntities(s)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    // deno-lint-ignore no-control-regex
    .replace(/[<>\x00-\x1f\x7f]/g, " ")
    .trim()
    .replace(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s+/i,
      "",
    );
  const leak = LEAK.exec(t);
  if (leak) t = t.slice(0, leak.index);
  if (CSS.test(t)) return undefined;
  t = t.replace(/\s+/g, " ")
    .replace(/ ?[|:–—-] ?just another wordpress(\.com)? (site|weblog)\W*$/i, "")
    .trim().slice(0, 300).replace(
      /[\ud800-\udbff]$/,
      "",
    ).trim();
  // Requires a letter, a digit, or an emoji: "..." and "…" are theme filler,
  // but a wall of frogs is a real description.
  return !t || JUNK.test(t) || !/[\p{L}\p{N}\p{So}]/u.test(t) ? undefined : t;
};

type Link = { tag: string; href: URL; rel: string; type: string };

type Element = { name: string; attribs: Record<string, string>; text: string };

// NOTE: Collect elements from htmlparser2's callbacks. Alternative: parseDocument. It takes 4 times as long on 100,000 unclosed divs, and the extractors need no tree.
const elements = (html: string, names: string[]): Element[] => {
  const found: Element[] = [];
  let open: Element | undefined;
  new Parser({
    onopentag(name, attribs) {
      open = { name, attribs, text: "" };
      if (names.includes(name)) found.push(open);
    },
    ontext(data) {
      if (open) open.text += data;
    },
    onclosetag() {
      open = undefined;
    },
    // Raw: htmlparser2 decodes a bare "&copy" in a URL's query string.
  }, { decodeEntities: false }).end(html);
  return found;
};

const attr = (e: Element, name: string): string | undefined =>
  decodeEntities(e.attribs[name] ?? "") || undefined;

export const extractLinks = (html: string, base: string): Link[] => {
  const links: Link[] = [];
  for (const e of elements(html, ["a", "link"])) {
    const href = attr(e, "href");
    const url = href && URL.parse(href, base);
    if (!url || !/^https?:$/.test(url.protocol)) continue;
    url.hash = "";
    links.push({
      tag: e.name,
      href: url,
      rel: (attr(e, "rel") ?? "").toLowerCase(),
      type: (attr(e, "type") ?? "").toLowerCase(),
    });
  }
  return links;
};

// An unclosed <title> holds the rest of the page as text, so the title ends at the first "<" outside a comment.
export const extractTitle = (html: string): string | undefined => {
  const title = clean(
    elements(html, ["title"])[0]?.text.replace(/<!--[\s\S]*?-->/g, " ").split(
      "<",
    )[0],
  );
  return [title, clean(extractMeta(html, "og:site_name"))]
    .find((t) => t && !PLACEHOLDER_TITLE.test(t));
};

export const extractMeta = (html: string, key: string): string | undefined => {
  const meta = elements(html, ["meta"]).find((e) =>
    (attr(e, "name") ?? attr(e, "property"))?.toLowerCase() === key
  );
  return meta && attr(meta, "content");
};

export const extractDesc = (html: string): string | undefined =>
  clean(
    extractMeta(html, "description") ?? extractMeta(html, "og:description"),
  );

const FEED_PATH =
  /(\/index\.xml|\/rss\.xml|\/feed\.xml|\/atom\.xml|\/rss|\/feed|\.atom)$/;

export const extractFeed = (
  all: Link[],
  own: Link[],
  blogUrl: string,
): string | undefined => {
  const ok = (l: Link) => feedOk(l.href.href, blogUrl);
  const alt = all.find(
    (l) =>
      ok(l) && l.tag === "link" &&
      l.rel.split(/\s+/).includes("alternate") &&
      /application\/(rss|atom)\+xml/.test(l.type),
  );
  return (alt ?? own.find((l) => ok(l) && FEED_PATH.test(l.href.pathname)))
    ?.href.href;
};

export const extractPage = (own: Link[], name: string): string | undefined =>
  own.find((l) => l.href.pathname.replace(/\/$/, "") === `/${name}`)?.href.href;

export const stripWww = (host: string): string =>
  host.toLowerCase().replace(/^(www|mobile)\./, "").replace(/\.$/, "");

export const sameSite = (a: string, b: string): boolean => {
  const [x, y] = [stripWww(a), stripWww(b)];
  return x === y || x.endsWith("." + y) || y.endsWith("." + x);
};

// panr authors a popular Hugo theme; ghost/svbtle/tumblr are host platforms.
// Their links ride along in footers and get mistaken for the blog's author.
const GH_DENY = new Set(
  "about apps blog collections contact customer-stories enterprise events explore features join login marketplace notifications orgs panr pricing readme search security settings site sponsors team topics trending"
    .split(" "),
);
const X_DENY = new Set(
  "buttondown explore ghost hashnode hashtag home i intent login messages notifications panr privacy search settings share signup social substack svbtle tos tumblr"
    .split(" "),
);
// mastodon.* and mstdn.* hosts match by prefix; this list is the rest.
const MASTO_HOSTS = new Set(
  "fosstodon.org hachyderm.io infosec.exchange mas.to chaos.social indieweb.social techhub.social mathstodon.xyz sigmoid.social functional.cafe merveilles.town octodon.social social.coop scholar.social fediscience.org hci.social discuss.systems types.pl ruby.social phpc.social front-end.social social.tchncs.de tech.lgbt universeodon.com masto.ai c.im toot.community social.vivaldi.net metalhead.club social.linux.pizza mamot.fr norden.social troet.cafe det.social aus.social mastodonapp.uk tilde.zone vis.social peoplemaking.games gamedev.lgbt pawoo.net"
    .split(" "),
);
const isMastoInstance = (host: string): boolean =>
  MASTO_HOSTS.has(host) || /^(mastodon|mstdn)\./.test(host);
const RELME_DENY = new Set(
  "medium.com youtube.com threads.net tiktok.com instagram.com facebook.com linkedin.com twitch.tv twitter.com x.com bsky.app github.com"
    .split(" "),
);

type Socials = {
  github?: string;
  bluesky?: string;
  x?: string;
  mastodon?: string;
};

export const githubFromUrl = (url: string): string | undefined => {
  const m = stripWww(new URL(url).hostname).match(
    /^([a-z\d](?:[a-z\d-]*[a-z\d])?)\.github\.io$/,
  );
  return m ? `https://github.com/${m[1]}` : undefined;
};

const xHandle = (s?: string): string | undefined => {
  if (!s) return undefined;
  const h = s.trim()
    .replace(/^https?:\/\/(www\.)?(twitter|x)\.com\//i, "")
    .replace(/^@/, "")
    .split(/[/?]/)[0];
  return /^\w{1,15}$/.test(h) && !X_DENY.has(h.toLowerCase()) ? h : undefined;
};

// Candidates are tiered by author intent: rel="me" identity claims beat
// twitter:creator/site meta, which beat plain anchors (could link anyone).
// Within the winning tier, exactly one distinct profile must remain.
type Tiers = {
  me: Map<string, string>;
  meta: Map<string, string>;
  plain: Map<string, string>;
};

export const extractSocials = (
  links: Link[],
  selfHost = "",
  html = "",
): Socials => {
  const tiers = (): Tiers => ({
    me: new Map(),
    meta: new Map(),
    plain: new Map(),
  });
  const found: Record<keyof Socials, Tiers> = {
    github: tiers(),
    bluesky: tiers(),
    x: tiers(),
    mastodon: tiers(),
  };
  for (const { href, rel } of links) {
    const me = rel.split(/\s+/).includes("me");
    const host = stripWww(href.hostname);
    const path = href.pathname.replace(/\/$/, "");
    const seg = path.split("/").filter(Boolean);
    const put = (net: keyof Socials, key: string, url: string) =>
      found[net][me ? "me" : "plain"].set(key.toLowerCase(), url);
    if (
      host === "github.com" &&
      seg.length === 1 &&
      /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i.test(seg[0]) &&
      !GH_DENY.has(seg[0].toLowerCase())
    ) {
      put("github", seg[0], `https://github.com/${seg[0]}`);
    }
    if (
      (host === "x.com" || host === "twitter.com") &&
      seg.length === 1 &&
      /^\w{1,15}$/.test(seg[0]) &&
      !X_DENY.has(seg[0].toLowerCase())
    ) {
      put("x", seg[0], `https://x.com/${seg[0]}`);
    }
    if (host === "bsky.app" && seg.length === 2 && seg[0] === "profile") {
      put("bluesky", seg[1], `https://bsky.app/profile/${seg[1]}`);
    }
    if (/^\/(@[^/]+|users\/[^/]+)$/.test(path) && host !== selfHost) {
      if (me && !RELME_DENY.has(host)) {
        found.mastodon.me.set(host + path.toLowerCase(), href.origin + path);
      } else if (!me && isMastoInstance(host)) {
        found.mastodon.plain.set(host + path.toLowerCase(), href.origin + path);
      }
    }
  }
  const creator = xHandle(
    extractMeta(html, "twitter:creator") ?? extractMeta(html, "twitter:site"),
  );
  if (creator) {
    found.x.meta.set(creator.toLowerCase(), `https://x.com/${creator}`);
  }
  const one = (t: Tiers) => {
    for (const m of [t.me, t.meta, t.plain]) {
      if (m.size) return m.size === 1 ? m.values().next().value : undefined;
    }
  };
  return {
    github: one(found.github),
    bluesky: one(found.bluesky),
    x: one(found.x),
    mastodon: one(found.mastodon),
  };
};

// Platforms where a blog's feed legitimately lives off-site (a custom domain
// fronting a newsletter). Everything else off-site is a build artifact, a
// placeholder, or somebody else's blog.
const FEED_HOSTS =
  "feedburner.com feedpress.me buttondown.email buttondown.com substack.com beehiiv.com ghost.io blogspot.com wordpress.com micro.blog bearblog.dev write.as tumblr.com"
    .split(" ");

const isFeedHost = (host: string): boolean =>
  FEED_HOSTS.some((f) => host === f || host.endsWith("." + f));

const feedOk = (feed: string, blogUrl: string): boolean => {
  const u = URL.parse(feed);
  // WordPress and Blogger also advertise a feed of reader comments.
  return !!u && canonUrl(feed) !== canonUrl(blogUrl) &&
    !/\/comments\/(feed|default)(\/|$)|[?&]feed=comments-/.test(
      u.pathname + u.search,
    ) &&
    (sameSite(u.hostname, new URL(blogUrl).hostname) ||
      isFeedHost(stripWww(u.hostname)));
};

const KEYS = [
  "url",
  "title",
  "desc",
  "keywords",
  "tags",
  "city",
  "about",
  "now",
  "feed",
  "active_at",
  "posts",
  "cadence",
  "github",
  "bluesky",
  "x",
  "mastodon",
  "hn",
] as const;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export const TAG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const CITY = /^\S[^\t\n\r]*, [A-Z]{2}$/;

export const canonUrl = (raw: string): string => {
  const u = new URL(raw.trim());
  u.hostname = u.hostname.replace(/\.$/, "");
  return (u.origin + u.pathname).replace(/\/+$/, "") + u.search;
};

// Round-trips a stored handle through the extractor so saved socials obey
// the same rules as scraped ones. rel=me because a stored value is a claim.
const canonSocial = (
  net: keyof Socials,
  raw: string,
  selfHost: string,
): string | undefined => {
  const href = URL.parse(raw);
  return href
    ? extractSocials([{ tag: "a", href, rel: "me", type: "" }], selfHost)[net]
    : undefined;
};

// The single gate every blog passes before it is written. Refresh fills
// fields optimistically; this is what decides they are allowed to stay.
export const normalize = (blog: Blog): Blog => {
  const url = canonUrl(blog.url);
  const host = stripWww(new URL(url).hostname);
  const out: Blog = { url };
  const onSite = (raw: string): boolean => {
    const u = URL.parse(raw);
    return !!u && sameSite(u.hostname, host);
  };
  // extractPage only ever returns links whose host matches exactly, so
  // anything looser is stale. It is how medium.com/about ends up filed
  // under a dozen *.medium.com blogs.
  const sameHost = (raw: string): boolean => {
    const u = URL.parse(raw);
    return !!u && stripWww(u.hostname) === host;
  };
  for (const key of KEYS) {
    if (key === "url") continue;
    if (key === "hn") {
      const hn = (blog.hn ?? [])
        .filter((h) => onSite(h.url))
        .map((h) => ({
          ...h,
          title: h.title.replace(/\s+/g, " ").trim(),
        }));
      if (hn.length) out.hn = hn;
      continue;
    }
    // Activity stats describe the stored feed. Without one they cannot be
    // refreshed or checked, so they do not get to outlive it.
    if (key === "active_at" || key === "posts" || key === "cadence") {
      const v = blog[key];
      if (!out.feed) continue;
      if (key === "active_at") {
        if (typeof v === "string" && ISO.test(v) && !isNaN(Date.parse(v))) {
          out.active_at = v;
        }
      } else if (typeof v === "number" && isFinite(v) && v >= 0) {
        out[key] = v;
      }
      continue;
    }
    // topics.ts writes 1 to 3 names from topics.json, strongest first. The blogs.json test checks them against it.
    if (key === "tags") {
      const v = blog.tags;
      if (
        Array.isArray(v) && v.length >= 1 && v.length <= 3 &&
        v.every((t) => typeof t === "string" && TAG.test(t)) &&
        new Set(v).size === v.length
      ) out.tags = v;
      continue;
    }
    // NOTE: city is curated: "City, CC", filled once from GitHub profiles and nownownow.com, and by hand in pull requests. Alternative: a weekly GitHub lookup. It needs a GitHub token in every refresh and a 2 MB city table, and its free-text rules kept missing. build.js escapes the city and folds it into a file name.
    if (key === "city") {
      const v = blog.city;
      if (typeof v === "string" && CITY.test(v)) out.city = v;
      continue;
    }
    const v: unknown = blog[key];
    if (v === undefined) continue;
    if (typeof v !== "string") {
      throw new Error(
        `${blog.url}: expected ${key} as a string, received ${
          JSON.stringify(v)
        }. Fix: correct or remove it in blogs.json.`,
      );
    }
    const raw = v.trim();
    const val = key === "title" || key === "desc" || key === "keywords"
      ? clean(raw)
      : key === "about" || key === "now"
      ? (sameHost(raw) ? raw : undefined)
      : key === "feed"
      ? (feedOk(raw, url) ? raw : undefined)
      : canonSocial(key, raw, host);
    if (!val) continue;
    // KEYS puts title first, so out.title is settled by now. A desc that only
    // repeats it renders as the same line twice.
    if (key === "title" && PLACEHOLDER_TITLE.test(val)) continue;
    if (key === "desc" && val.toLowerCase() === out.title?.toLowerCase()) {
      continue;
    }
    out[key] = val;
  }
  return out;
};

// How closely a blog's address fits a story's: its own host and folder, then a parent domain, then the rest.
const fit = (blogUrl: string, storyUrl: string): number => {
  const [b, s] = [new URL(blogUrl), new URL(storyUrl)];
  const [bh, sh] = [stripWww(b.hostname), stripWww(s.hostname)];
  const dir = b.pathname.replace(/\/$/, "");
  if (sh === bh) {
    return (s.pathname + "/").startsWith(dir + "/") ? 1000 + dir.length : 0;
  }
  return sh.endsWith("." + bh) ? bh.length : 0;
};

// HN search matches parent and child domains, so example.com and p.example.com both collect a story on p.example.com.
// NOTE: A story stays with the listed blog that fits it best. Alternative: match hosts exactly. A blog that moved to a subdomain then loses its older stories.
export const normalizeAll = (blogs: Blog[]): Blog[] => {
  const out = blogs.map(normalize);
  const best = new Map<string, number>();
  for (const b of out) {
    for (const h of b.hn ?? []) {
      best.set(h.id, Math.max(best.get(h.id) ?? 0, fit(b.url, h.url)));
    }
  }
  return out.map(({ hn, ...b }) => {
    const own = hn?.filter((h) => fit(b.url, h.url) === best.get(h.id));
    return own?.length ? { ...b, hn: own } : b;
  });
};

// Counts decoded bytes, because content-length is the gzip size or absent.
const readBody = (res: Response): Promise<string> => {
  let n = 0;
  const capped = res.body?.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, out) {
        n += chunk.length;
        if (n > MAX_BODY) {
          throw new Error(
            `body: expected at most ${MAX_BODY} bytes, received ${n} and more`,
          );
        }
        out.enqueue(chunk);
      },
    }),
  );
  return new Response(capped).text();
};

// base is the address after redirects: https://h/~bob serves relative links under https://h/~bob/.
const fetchHtml = async (
  url: string,
): Promise<{ html: string; base: string }> => {
  const res = await fetch(url, {
    headers: { "user-agent": UA, accept: "text/html" },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const body = await readBody(res);
  if (!res.ok) throw new Error(`http ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  if (type && !/text\/html|application\/xhtml/.test(type)) {
    throw new Error(`content-type ${type}`);
  }
  if (!sameSite(new URL(res.url).hostname, new URL(url).hostname)) {
    throw new Error(`redirected to ${res.url}`);
  }
  if (body.includes("�")) throw new Error("mojibake");
  // Anubis answers 200 with its own title and its author's profiles.
  if (/<title>\s*(making sure you|verifying your|just a moment)/i.test(body)) {
    throw new Error("a bot check, not the blog");
  }
  return { html: body.slice(0, MAX_HTML), base: res.url };
};

// Entry dates only. A channel-level <lastBuildDate> ticks every time the
// generator runs, so it says nothing about whether anyone is still writing.
const feedDates = (xml: string): number[] => {
  const out: number[] = [];
  for (
    const m of xml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1\s*>/gi)
  ) {
    const block = m[2];
    const raw = block.match(
      /<(?:pubDate|published|dc:date)>\s*(?:<!\[CDATA\[)?([^<\]]+)/i,
    )?.[1] ??
      block.match(/<updated>\s*(?:<!\[CDATA\[)?([^<\]]+)/i)?.[1];
    const t = raw && Date.parse(raw.trim());
    if (t && !isNaN(t)) out.push(t);
  }
  return out;
};

type FeedStats = { active_at: string; posts: number; cadence?: number };

// REVIEW: posts counts every dated item shelob has seen (undated items are ignored), not the feed's current window (about 10-50 items). A weekly blog now reads in the hundreds after a few years. Alternative: count only items published in the last 365 days. It keeps the old scale but hides a blog's history.
export const statsOf = (times: number[]): FeedStats | undefined => {
  const now = Date.now();
  // Clock-skewed and placeholder dates are worse than no date at all.
  const dates = times
    .filter((t) => t > Date.UTC(1990, 0, 1) && t < now + 86_400_000)
    .sort((a, b) => b - a);
  if (!dates.length) return undefined;
  const gaps = dates.slice(1).map((t, i) => (dates[i] - t) / 86_400_000).sort((
    a,
    b,
  ) => a - b);
  const mid = gaps.length &&
    (gaps.length % 2
      ? gaps[(gaps.length - 1) / 2]
      : (gaps[gaps.length / 2 - 1] + gaps[gaps.length / 2]) / 2);
  return {
    active_at: new Date(dates[0]).toISOString().replace(/\.\d+Z$/, "Z"),
    posts: dates.length,
    ...(gaps.length ? { cadence: Math.round(mid as number * 10) / 10 } : {}),
  };
};

export const feedStats = (xml: string): FeedStats | undefined =>
  statsOf(feedDates(xml));

const fetchFeed = async (
  url: string,
): Promise<FeedStats | undefined> => {
  const res = await fetch(url, {
    headers: {
      "user-agent": UA,
      accept:
        "application/rss+xml, application/atom+xml, application/xml, text/xml",
    },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  // Never truncate a feed. Plenty of them list oldest entries first, so a
  // prefix of a big archive dates a live blog to whenever it started.
  const body = await readBody(res);
  if (!res.ok) throw new Error(`http ${res.status}`);
  return feedStats(body);
};

export type Store = {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
};

export const storeFromEnv = (): Store => {
  const get = (name: string): string => {
    const v = Deno.env.get(name);
    if (!v) {
      throw new Error(
        `${name} is not set. Expected: SHELOB_ACCOUNT_ID, SHELOB_ACCESS_KEY_ID, SHELOB_SECRET_ACCESS_KEY, SHELOB_BUCKET. ` +
          `Source: environment. Likely fix: copy ${name} into .env and run with --env-file=.env.`,
      );
    }
    return v;
  };
  return {
    endpoint: `https://${get("SHELOB_ACCOUNT_ID")}.r2.cloudflarestorage.com`,
    accessKeyId: get("SHELOB_ACCESS_KEY_ID"),
    secretAccessKey: get("SHELOB_SECRET_ACCESS_KEY"),
    bucket: get("SHELOB_BUCKET"),
  };
};

const storeError = (
  what: string,
  expected: string,
  received: string,
  source: string,
): Error =>
  new Error(
    `${what}. Expected: ${expected}. Received: ${received}. Source: ${source}. ` +
      `Likely fix: check the SHELOB_* keys in .env and that the shelob table exists. ` +
      `If a shelob build was running, it replaced a part under this read: rerun.`,
  );

const storeGet = (store: Store) => {
  // retries: 1 keeps aws4fetch from backing off ten times on a 5xx.
  const client = new AwsClient({
    accessKeyId: store.accessKeyId,
    secretAccessKey: store.secretAccessKey,
    service: "s3",
    region: "auto",
    retries: 1,
  });
  return async (key: string, init: RequestInit = {}) => {
    const url = `${store.endpoint}/${store.bucket}/${key}`;
    const res = await client.fetch(url, {
      ...init,
      signal: AbortSignal.timeout(STORE_TIMEOUT),
    }).catch((err) => {
      throw storeError(
        "Cannot reach the store",
        `a reply within ${STORE_TIMEOUT / 1000}s`,
        msg(err),
        url,
      );
    });
    return { res, url };
  };
};

// A feed_item part as a range-read file for hyparquet.
export const feedItemPart = async (store: Store, key: string) => {
  const get = storeGet(store);
  const { res: head, url } = await get(key, { method: "HEAD" });
  const byteLength = Number(head.headers.get("content-length"));
  if (!head.ok || !byteLength) {
    throw storeError(
      "Cannot size a feed_item part",
      "http 200 with content-length",
      `http ${head.status}, length ${byteLength}`,
      url,
    );
  }
  return {
    url,
    byteLength,
    slice: async (start: number, end?: number) => {
      const stop = end ?? byteLength;
      const { res } = await get(key, {
        headers: { range: `bytes=${start}-${stop - 1}` },
      });
      if (res.status !== 206) {
        await res.body?.cancel();
        throw storeError(
          "Cannot range-read a feed_item part",
          "http 206",
          `http ${res.status}`,
          url,
        );
      }
      return res.arrayBuffer();
    },
  };
};

// Reads `columns` of every feed_item part with range requests and hands each part's rows, in part order, to `each`.
// shelob writes zstd parquet. The raw column is 95% of the bytes, so only topics.ts reads it, and only for the rows it needs.
export const readFeedItem = async (
  store: Store,
  columns: string[],
  each: (rows: Record<string, unknown>[], url: string, key: string) => void,
): Promise<number> => {
  const get = storeGet(store);
  const { res: mres, url: murl } = await get("table/feed_item.json");
  if (!mres.ok) {
    await mres.body?.cancel();
    throw storeError(
      "Cannot read the feed_item manifest",
      "http 200",
      `http ${mres.status}`,
      murl,
    );
  }
  let manifest;
  try {
    manifest = await mres.json();
  } catch (err) {
    throw storeError(
      "Cannot parse the feed_item manifest",
      "JSON",
      msg(err),
      murl,
    );
  }
  const { table, rows: want, parts, built_at } = manifest ?? {};
  const age = Date.now() - Date.parse(built_at);
  if (
    table !== "feed_item" || typeof want !== "number" ||
    !Array.isArray(parts) || !parts.length ||
    !parts.every((p) =>
      typeof p === "string" && p.startsWith("table/feed_item/")
    ) || !(age < MAX_AGE)
  ) {
    throw storeError(
      "Malformed or stale feed_item manifest",
      `table feed_item, a numeric rows, a non-empty parts array of table/feed_item/ keys, built_at under ${
        MAX_AGE / 3_600_000
      } hours ago`,
      JSON.stringify({
        table,
        rows: want,
        parts: Array.isArray(parts) ? `${parts.length} parts` : parts,
        built_at,
      }).slice(0, 300),
      murl,
    );
  }
  if (parts.length > MAX_PARTS) {
    throw storeError(
      "Too many feed_item parts",
      `at most ${MAX_PARTS}`,
      String(parts.length),
      murl,
    );
  }

  const started = Date.now();
  let read = 0;
  for (const [n, key] of (parts as string[]).entries()) {
    if (Date.now() - started > STORE_DEADLINE) {
      throw storeError(
        "Reading feed_item took too long",
        `all ${parts.length} parts within ${STORE_DEADLINE / 1000}s`,
        `${n} parts in ${Math.round((Date.now() - started) / 1000)}s`,
        murl,
      );
    }
    const file = await feedItemPart(store, key);
    const url = file.url;
    let rows;
    try {
      rows = await parquetReadObjects({
        file,
        columns,
        compressors,
      });
    } catch (err) {
      throw storeError(
        "Cannot decode a feed_item part",
        `parquet with ${columns.join(", ")}`,
        msg(err),
        url,
      );
    }
    read += rows.length;
    each(rows, url, key);
  }
  if (read !== want) {
    throw storeError(
      "Read a partial feed_item table",
      `${want} rows, as the manifest says`,
      `${read} rows`,
      murl,
    );
  }
  return read;
};

// A feed_item row's published_at: null when undated, else a valid Date.
export const publishedAt = (r: Record<string, unknown>, url: string) => {
  if (r.published_at === null) return null;
  if (!(r.published_at instanceof Date)) {
    throw storeError(
      "Malformed feed_item row",
      "published_at as a timestamp",
      typeof r.published_at,
      url,
    );
  }
  if (Number.isNaN(r.published_at.getTime())) {
    throw storeError(
      "Malformed feed_item row",
      "a valid published_at",
      "an invalid date",
      url,
    );
  }
  return r.published_at.getTime();
};

// Published times, in ms, of every item whose feed is in `feeds`.
// NOTE: feed_item holds a row per version of an item, and the newest fetched_at wins. Alternative: count each row. An edited post then counts many times and pulls the median gap to 0.
export const loadFeedTimes = async (
  store: Store,
  feeds: Set<string>,
): Promise<Map<string, number[]>> => {
  const items = new Map<
    string,
    Map<string, { fetched: number; t: number | null }>
  >();
  const read = await readFeedItem(
    store,
    ["feed", "item", "fetched_at", "published_at"],
    (rows, url) => {
      for (const r of rows) {
        if (
          typeof r.feed !== "string" || typeof r.item !== "string" ||
          !(r.fetched_at instanceof Date)
        ) {
          throw storeError(
            "Malformed feed_item row",
            "feed and item as strings, and fetched_at as a timestamp",
            JSON.stringify([r.feed, r.item, r.fetched_at]),
            url,
          );
        }
        const t = publishedAt(r, url);
        if (!feeds.has(r.feed)) continue;
        const byItem = items.get(r.feed) ?? new Map();
        items.set(r.feed, byItem);
        const fetched = r.fetched_at.getTime();
        if (fetched >= (byItem.get(r.item)?.fetched ?? -Infinity)) {
          byItem.set(r.item, { fetched, t });
        }
      }
    },
  );
  // A wrong bucket or a feed URL form that differs from shelob's feed_list matches nothing.
  if (feeds.size && !items.size) {
    throw storeError(
      "No feed_item row matches any blog feed",
      `rows for some of ${feeds.size} feeds`,
      `none in ${read} rows`,
      `${store.endpoint}/${store.bucket}/table/feed_item.json`,
    );
  }
  return new Map(
    [...items].map(([feed, byItem]) => [
      feed,
      [...byItem.values()].flatMap(({ t }) => (t === null ? [] : [t])),
    ]),
  );
};

// Plenty of blogs serve a feed without advertising it in <head>. Probing the
// conventional paths finds one for roughly two in five of them.
const FEED_PROBES = [
  "feed.xml",
  "rss.xml",
  "atom.xml",
  "index.xml",
  "feed",
  "rss",
  "feeds/posts/default",
];

export const discoverFeed = async (
  base: string,
): Promise<{ feed: string; stats: FeedStats } | undefined> => {
  // The root of a /~user host belongs to somebody else, so probe the user's folder.
  const path = new URL(base).pathname;
  const dir = /\/(~|%7E)/i.test(path)
    ? path.replace(/(\/(?:~|%7E)[^/]*\/.*?)[^/]*\.\w+$/i, "$1")
      .replace(/\/?$/, "/")
    : "/";
  for (const p of FEED_PROBES) {
    const url = new URL(dir + p, base).href;
    try {
      const stats = await fetchFeed(url);
      if (stats) return { feed: url, stats };
    } catch {
      // not a feed at this path
    }
  }
};

const fetchHn = async (blogUrl: string): Promise<Hn[]> => {
  const res = await fetch(
    `https://hn.algolia.com/api/v1/search` +
      `?tags=story` +
      `&restrictSearchableAttributes=url` +
      `&query=${encodeURIComponent(blogUrl.replace(/^https?:\/\//, ""))}`,
    { signal: AbortSignal.timeout(TIMEOUT) },
  );
  if (!res.ok) throw new Error(`hn.algolia.com ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data.hits)) {
    throw new Error(
      `hn.algolia.com: no hits array: ${JSON.stringify(data).slice(0, 200)}`,
    );
  }
  const blogHost = new URL(blogUrl).hostname;
  const hits: Hn[] = [];
  for (const hit of data.hits) {
    if (typeof hit.url !== "string") continue;
    let host;
    try {
      host = new URL(hit.url).hostname;
    } catch {
      continue;
    }
    if (!sameSite(host, blogHost)) continue;
    if ((hit.points ?? 0) < 10 && (hit.num_comments ?? 0) < 5) continue;
    if (
      typeof hit.created_at !== "string" ||
      typeof hit.title !== "string" ||
      typeof hit.objectID !== "string"
    ) {
      throw new Error(
        `hn.algolia.com: unexpected hit shape: ${
          JSON.stringify(hit).slice(0, 200)
        }`,
      );
    }
    hits.push({
      created_at: hit.created_at,
      // Decode here, once. In normalize, a doubly escaped title would change on every pass and fail CI.
      title: decodeEntities(hit.title).trim(),
      url: hit.url,
      points: hit.points ?? 0,
      comments: hit.num_comments ?? 0,
      id: hit.objectID,
    });
  }
  return hits;
};

// Union by story id: hand-curated stories survive, points/comments refresh.
export const mergeHn = (oldHn: Hn[] | undefined, newHn: Hn[]): Hn[] => {
  const byId = new Map((oldHn ?? []).map((h) => [h.id, h]));
  for (const h of newHn) byId.set(h.id, h);
  return [...byId.values()];
};

export const fillMissing = (
  blog: Blog,
  fill: { [K in (typeof FILLABLE)[number]]?: string },
): number => {
  let n = 0;
  for (const k of FILLABLE) {
    if (fill[k] && !blog[k]) {
      blog[k] = fill[k];
      n++;
    }
  }
  return n;
};

type Counters = {
  filled: number;
  pageOk: number;
  pageFail: number;
  hnOk: number;
  hnFail: number;
  feedOk: number;
  feedUnseen: number;
};

export const msg = (
  err: unknown,
): string => (err instanceof Error ? err.message : String(err));

// Only the fetches are guarded: a broken extractor must crash the run, not
// masquerade as 160 dead websites.
export const enrich = async (
  blog: Blog,
  c: Counters,
  times?: Map<string, number[]>,
): Promise<void> => {
  const known = !!blog.feed;
  let page: { html: string; base: string } | undefined;
  try {
    page = await fetchHtml(blog.url);
    c.pageOk++;
  } catch (err) {
    c.pageFail++;
    console.error(`${blog.url}: ${msg(err)}`);
  }
  const host = stripWww(new URL(blog.url).hostname);
  c.filled += fillMissing(blog, { github: githubFromUrl(blog.url) });
  if (page) {
    const { html, base } = page;
    const links = extractLinks(html, base);
    // example.com may redirect to blog.example.com, and relative links live there.
    const served = stripWww(new URL(base).hostname);
    const own = links.filter((l) => stripWww(l.href.hostname) === host);
    c.filled += fillMissing(blog, {
      title: extractTitle(html),
      desc: extractDesc(html),
      keywords: clean(extractMeta(html, "keywords")),
      about: extractPage(own, "about"),
      now: extractPage(own, "now"),
      feed: extractFeed(
        links,
        links.filter((l) => stripWww(l.href.hostname) === served),
        blog.url,
      ),
      ...extractSocials(links, served, html),
    });
  }
  // People often keep social links on /about instead of the homepage.
  if (!(blog.github || blog.bluesky || blog.x || blog.mastodon) && blog.about) {
    try {
      const { html, base } = await fetchHtml(blog.about);
      c.filled += fillMissing(blog, {
        ...extractSocials(extractLinks(html, base), host, html),
      });
    } catch (err) {
      console.error(`${blog.about}: ${msg(err)}`);
    }
  }
  // Unlike scraped fields, activity is live data: it overwrites every run,
  // the same way HN points do. A feed that shelob has no rows for keeps its stats.
  // REVIEW: A feed found in this run gets live stats only in URL mode. A full run sets the feed and waits for shelob's rows, so posts keeps one scale. Alternative: fetch it now. The blog then shows a window of 10-50 items until shelob catches up.
  if (known) {
    if (!times) {
      throw new Error(
        `enrich: ${blog.url} has a feed but no store times. Expected: a Map from loadFeedTimes. Source: refresh.ts main.`,
      );
    }
    const stats = statsOf(times.get(blog.feed!) ?? []);
    if (stats) {
      delete blog.cadence;
      Object.assign(blog, stats);
      c.feedOk++;
    } else c.feedUnseen++;
  } else if (blog.feed) {
    if (!times) {
      try {
        const stats = await fetchFeed(blog.feed);
        if (stats) Object.assign(blog, stats);
      } catch (err) {
        console.error(`${blog.feed}: ${msg(err)}`);
      }
    }
  } else {
    const found = await discoverFeed(blog.url);
    if (found) {
      blog.feed = found.feed;
      if (!times) Object.assign(blog, found.stats);
      c.filled++;
    }
  }
  try {
    blog.hn = mergeHn(blog.hn, await fetchHn(blog.url));
    c.hnOk++;
  } catch (err) {
    c.hnFail++;
    console.error(`${blog.url} hn: ${msg(err)}`);
  }
};

const pool = async <T>(
  items: T[],
  n: number,
  fn: (item: T) => Promise<void>,
) => {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    }),
  );
};

if (import.meta.main) {
  const fmt = Deno.args.length === 1 && Deno.args[0] === "--fmt";
  const urls = fmt ? [] : Deno.args;
  for (const a of urls) {
    if (!a.startsWith("https://") || !URL.canParse(a)) {
      throw new Error(
        `refresh.ts: expected no arguments, --fmt alone, or blog URLs that start with https://, received ${
          JSON.stringify(a)
        } in the arguments. Fix: correct or remove it.`,
      );
    }
  }
  const c: Counters = {
    filled: 0,
    pageOk: 0,
    pageFail: 0,
    hnOk: 0,
    hnFail: 0,
    feedOk: 0,
    feedUnseen: 0,
  };
  const summary = (prefix: string) =>
    console.error(
      `${prefix}${c.filled} fields filled, ` +
        `${c.pageOk} pages ok, ${c.pageFail} pages failed, ` +
        `${c.feedOk} feeds ok, ${c.feedUnseen} feeds unseen, ` +
        `${c.hnOk} hn ok, ${c.hnFail} hn failed`,
    );
  if (urls.length) {
    const entries: Blog[] = [];
    for (const url of urls) {
      const blog: Blog = { url };
      await enrich(blog, c);
      entries.push(blog);
    }
    console.log(JSON.stringify(entries.map(normalize), null, 2));
    summary(`${urls.length} urls: `);
    if (c.pageOk + c.hnOk === 0) Deno.exit(1);
  } else {
    const raw = await Deno.readTextFile("blogs.json");
    const blogs: Blog[] = JSON.parse(raw);
    if (!Array.isArray(blogs)) {
      throw new Error("blogs.json: expected a top-level array");
    }
    blogs.forEach((b, i) => {
      if (typeof b?.url !== "string") {
        throw new Error(
          `blogs.json[${i}]: missing url: ${JSON.stringify(b)?.slice(0, 100)}`,
        );
      }
      if (!URL.canParse(b.url)) {
        throw new Error(
          `blogs.json[${i}]: unparseable url: ${JSON.stringify(b.url)}`,
        );
      }
    });
    const targets = fmt ? [] : blogs;
    const feeds = new Set(targets.flatMap((b) => (b.feed ? [b.feed] : [])));
    const times = targets.length
      ? await loadFeedTimes(storeFromEnv(), feeds)
      : undefined;
    const feedless = targets.filter((b) => !b.feed);
    await pool(targets, CONCURRENCY, (b) => enrich(b, c, times));
    // A homepage can advertise the feed of the author's other blog, and the blogs.json test allows one entry per feed.
    for (const b of feedless) {
      if (!b.feed) continue;
      if (feeds.has(b.feed)) {
        console.error(`${b.url}: ${b.feed} belongs to another listed blog`);
        delete b.feed;
      } else feeds.add(b.feed);
    }
    if (targets.length && (c.pageOk === 0 || c.hnOk === 0)) {
      throw new Error(
        `systemic failure (${c.pageOk}/${targets.length} pages, ${c.hnOk}/${targets.length} hn); ` +
          `refusing to write blogs.json`,
      );
    }
    const out = JSON.stringify(normalizeAll(blogs), null, 2) + "\n";
    if (out !== raw) await Deno.writeTextFile("blogs.json", out);
    summary(`${targets.length} blogs: `);
  }
}
