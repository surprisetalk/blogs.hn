# [blogs.hn](https://blogs.hn)

[blogs.hn](https://blogs.hn) is for _personal_ blogs! Non-technical blogs are
okay too, but remember that the community is mostly folks from
[HackerNews](https://news.ycombinator.com).

## Adding Blogs

This repo comes with a helper script `refresh.ts` to automatically grab blog
info from a URL. But feel free to manually add/edit information to `blogs.json`!

1. Run the script ([deno](https://deno.com)):

```bash
deno run --allow-net refresh.ts "https://taylor.town" "https://gwern.net"
```

2. Clean the output:

```json
[
  {
    "url": "https://taylor.town",
    "title": "Taylor Troesh",
    "desc": "🐸🐸🐸🐸🐸🐸🐸🐸🐸🐸🐸🐸🐸🐸",
    "about": "https://taylor.town/about",
    "now": "https://taylor.town/now",
    "feed": "https://taylor.town/feed.xml",
    "active_at": "2026-08-01T10:00:00Z",
    "posts": 42,
    "cadence": 9.5,
    "hn": [
      {
        "created_at": "2023-04-04T11:42:33.000Z",
        "title": "How to be a -10x Engineer",
        "url": "https://taylor.town/-10x",
        "points": 875,
        "comments": 494,
        "id": "35438068"
      }
    ]
  },
  {
    "url": "https://gwern.net",
    "title": "Essays · Gwern.net",
    "desc": "Personal website of Gwern Branwen (writer, self-experimenter, and programmer): topics: psychology, statistics, technology, deep learning, anime. This index page is a categorized list of Gwern.net pages.",
    "keywords": "meta",
    "about": "https://gwern.net/about",
    "feed": "https://gwern.substack.com/feed",
    "hn": [
      {
        "created_at": "2019-01-21T12:08:15.000Z",
        "title": "On whether changes in bedroom CO2 levels affect sleep quality",
        "url": "https://www.gwern.net/zeo/CO2",
        "points": 576,
        "comments": 306,
        "id": "18959796"
      }
    ]
  }
]
```

3. Add to
   [blogs.json](https://github.com/surprisetalk/blogs.hn/blob/main/blogs.json)
   in a pull request. To prevent merge conflicts, please don't append to the top
   or bottom!

Run `refresh.ts` without URLs to refresh every blog in `blogs.json` in place:

```bash
deno run --env-file=.env --allow-env=SHELOB_ACCOUNT_ID,SHELOB_ACCESS_KEY_ID,SHELOB_SECRET_ACCESS_KEY,SHELOB_BUCKET --allow-net --allow-read=blogs.json,.env --allow-write=blogs.json refresh.ts
```

The full refresh reads each blog's `active_at`, `posts`, and `cadence` from
shelob's `feed_item` table (a read-only R2 bucket) and fetches no known feed.
`active_at` is the newest post's date, `posts` counts every dated item shelob
has seen (once each, at its newest version), and `cadence` is the median days
between posts. A blog with no feed has none of the three. A blog that advertises
no feed gets the conventional paths (`/feed.xml`, `/index.xml`,
`/feeds/posts/default`, …) probed. `.env` (git-ignored) needs
`SHELOB_ACCOUNT_ID`, `SHELOB_ACCESS_KEY_ID`, `SHELOB_SECRET_ACCESS_KEY`, and
`SHELOB_BUCKET`. A blog whose feed has no rows there keeps its stats, but the
run fails when no blog feed has rows, when the table is over 48 hours old, or
when the rows read differ from the manifest's count. A feed found by the scrape
in a full run gets its stats once shelob has fetched it. Adding blogs by URL
needs no keys.

The refresh fills in missing fields (title, desc, feed, about, now, and
github/bluesky/x/mastodon profiles found on the blog's homepage or /about page)
and updates HackerNews stories and the feed stats. It never overwrites any other
value, so hand-curated edits are safe.

`tags` holds 1 to 3 topics from `topics.json`, strongest first. Only a
deliberate run of `deno task topics` on pc sets them; the refresh keeps them as
they are. It reads the title and body of each blog's newest 50 posts from
shelob's `feed_item` (the body only for those rows), embeds each with
nomic-embed-text on pc's `llama-cpp-embed` (`127.0.0.1:8081`), and adds one more
point from the blog's desc, keywords, and top HN titles. Each point votes for
its nearest topic. A blog takes its top topic, plus any topic with 20% of its
points. `vectors.tsv` (gitignored) caches the post vectors, so a rerun embeds
only new posts and a crashed run resumes. Without `topics.json`, the run first
fits 40 topics with k-means over the post vectors and names each with Gemma on
pc (`127.0.0.1:8080`). Gemma's names repeat and run long, so shorten each by
hand to a unique tag, such as `css`, `week`, or `pl`, then commit `topics.json`
and run again to tag. Delete it to fit again. A new blog gets tags at the next
run.

`city`, such as `San Jose, US` or `Portland, Maine, US`, is curated. It was
filled once from GitHub profile locations and nownownow.com, then checked by
hand, and no refresh changes it. Add or fix it in a pull request as `City, CC`,
with the ISO country code. A town takes its nearby big city: Brooklyn is
`New York City, US`.

Every write also normalizes the whole file: fields are sorted, text is trimmed,
and anything that cannot be attributed to the blog is dropped (off-site /about
and /now links, comment feeds and feeds belonging to somebody else, placeholder
titles such as "Home", HackerNews stories pointing at another domain). A story
that fits two listed blogs stays with the closer address. CI rejects a pull
request whose `blogs.json` is not normalized. Normalize it by hand with:

```bash
deno run --allow-read=blogs.json --allow-write=blogs.json refresh.ts --fmt
```

Run `deno install` and `git config core.hooksPath .githooks` once per clone.
Then every commit runs the same checks as CI, plus gitleaks and shellcheck.
`deno task check` runs the formatter, linter, typechecker, and tests offline: it
reads only deno's cache, which `deno install` fills.

## Status

`deno task status` grades production blogs.hn and exits 1 when any condition
scores below 1.0. snitch runs it every hour on pc. It times the front page and
asks GitHub for the oldest open pull request. It reads `blogs.json` at
`origin/main`, which pc's `developer-pull` fetches every hour. The
`blogs-deploy` timer on pc (`flake.nix` in surprisetalk/pc) POSTs the Cloudflare
Pages deploy hook every 2 hours. The hook URL is a secret in `.env.deploy`.

## What the site shows

`blogs.json` is the whole directory, and the
[OPML export](https://blogs.hn/blogs.hn.opml) carries every feed in it. The
front page is smaller on purpose: a blog is eligible only if it has a feed, has
posted within two years, and says something about itself, and the page then
draws a weighted random sample of 1000 from that pool — better blogs are
likelier to appear, but the page rebuilds every 2 hours, so the rest get their
turn. Being left off the page is not a judgement on a blog; it missed one of
these or the draw.

[/all](https://blogs.hn/all) lists every blog on one page, one line each, for
the browser's find-in-page. [/city/](https://blogs.hn/city/) lists every city.

Each tag gets a page at `/c/<tag>` with the same eligibility and sample, and
every listing page starts with a line of links to every tag. Each city gets a
page at `/city/<city>`. A blog's card links its tags and city.
